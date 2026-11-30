import type { docs_v1 } from 'googleapis';
import { describe, expect, it, vi } from 'vitest';
import {
  appendText,
  computeAppendPlan,
  docUrl,
  type DocsClient,
} from '../src/services/docsService.js';
import { ToolError } from '../src/utils/errors.js';
import { googleApiError, networkError, timeoutError } from './helpers.js';

const DOC_ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd';

/**
 * Build a Docs API document whose body contains the given paragraphs, with
 * UTF-16 indexes computed the same way Google does (JS string length).
 */
function makeDoc(paragraphs: string[], revisionId: string | null = 'rev-1'): docs_v1.Schema$Document {
  const content: docs_v1.Schema$StructuralElement[] = [{ endIndex: 1, sectionBreak: {} }];
  let index = 1;
  for (const p of paragraphs) {
    const text = `${p}\n`;
    content.push({
      startIndex: index,
      endIndex: index + text.length,
      paragraph: { elements: [{ startIndex: index, endIndex: index + text.length, textRun: { content: text } }] },
    });
    index += text.length;
  }
  return { documentId: DOC_ID, ...(revisionId ? { revisionId } : {}), body: { content } };
}

type GetFn = DocsClient['getDocument'];
type UpdateFn = DocsClient['batchUpdate'];

function mockDocs(docs: Array<docs_v1.Schema$Document | Error>, updates: Array<Error | 'ok'> = ['ok']) {
  let getCall = 0;
  let updateCall = 0;
  const getDocument = vi.fn<GetFn>(async () => {
    const next = docs[Math.min(getCall++, docs.length - 1)]!;
    if (next instanceof Error) throw next;
    return { data: next };
  });
  const batchUpdate = vi.fn<UpdateFn>(async () => {
    const next = updates[Math.min(updateCall++, updates.length - 1)]!;
    if (next instanceof Error) throw next;
    return { data: { documentId: DOC_ID } };
  });
  return { client: { getDocument, batchUpdate } satisfies DocsClient, getDocument, batchUpdate };
}

async function expectToolError(p: Promise<unknown>, code: string): Promise<ToolError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe(code);
    return err as ToolError;
  }
  throw new Error(`expected ToolError ${code}`);
}

describe('computeAppendPlan', () => {
  it('inserts before the final newline with a newline boundary after existing text', () => {
    const doc = makeDoc(['Hello world']); // "Hello world\n" occupies 1..13
    const plan = computeAppendPlan(doc, 'More');
    expect(plan).toEqual({ insertAt: 12, payload: '\nMore', addedNewline: true, revisionId: 'rev-1' });
  });

  it('does not add a boundary for an empty document', () => {
    const plan = computeAppendPlan(makeDoc(['']), 'First');
    expect(plan.insertAt).toBe(1);
    expect(plan.payload).toBe('First');
    expect(plan.addedNewline).toBe(false);
  });

  it('does not add a boundary when the document already ends with a blank line', () => {
    const plan = computeAppendPlan(makeDoc(['Title', '']), 'Next');
    expect(plan.payload).toBe('Next');
    expect(plan.insertAt).toBe(7); // "Title\n" = 1..7, then "\n" = 7..8
  });

  it('counts UTF-16 code units for non-BMP characters such as emoji', () => {
    const doc = makeDoc(['Hi 😀', 'Ünïcödé 𝄞']);
    // "Hi 😀\n" = 6 units (emoji is 2), "Ünïcödé 𝄞\n" = 11 units (𝄞 is 2) -> body ends at 1 + 6 + 11 = 18
    const plan = computeAppendPlan(doc, '🎉 done');
    expect(plan.insertAt).toBe(17);
    expect(plan.payload).toBe('\n🎉 done');
  });

  it('normalizes CRLF to LF', () => {
    expect(computeAppendPlan(makeDoc(['']), 'a\r\nb\rc').payload).toBe('a\nb\nc');
  });

  it('falls back to paragraph text when startIndex is missing', () => {
    const doc = makeDoc(['abc']);
    delete doc.body!.content![1]!.startIndex;
    expect(computeAppendPlan(doc, 'x').addedNewline).toBe(true);
  });

  it('rejects unsupported structures', () => {
    expect(() => computeAppendPlan({ documentId: DOC_ID }, 'x')).toThrow(ToolError);
    const tableLast = makeDoc(['abc']);
    tableLast.body!.content!.push({ startIndex: 5, endIndex: 20, table: {} });
    try {
      computeAppendPlan(tableLast, 'x');
      expect.unreachable();
    } catch (err) {
      expect((err as ToolError).code).toBe('UNSUPPORTED_DOCUMENT');
    }
    const noIndex = makeDoc(['abc']);
    delete noIndex.body!.content![1]!.endIndex;
    expect(() => computeAppendPlan(noIndex, 'x')).toThrow(/position/);
  });
});

describe('appendText', () => {
  it('reads the doc, then sends exactly one insertText with a revision precondition', async () => {
    const { client, getDocument, batchUpdate } = mockDocs([makeDoc(['Existing paragraph'])]);
    const result = await appendText(client, { documentId: DOC_ID, text: 'Appended 😀' });

    expect(getDocument).toHaveBeenCalledTimes(1);
    expect(getDocument.mock.calls[0]![0]).toEqual({ documentId: DOC_ID });
    expect(batchUpdate).toHaveBeenCalledTimes(1);
    const [params, options] = batchUpdate.mock.calls[0]!;
    expect(options.retry).toBe(false);
    expect(params.documentId).toBe(DOC_ID);
    expect(params.requestBody.writeControl).toEqual({ requiredRevisionId: 'rev-1' });
    expect(params.requestBody.requests).toEqual([
      { insertText: { location: { index: 19 }, text: '\nAppended 😀' } },
    ]);

    expect(result).toEqual({ documentId: DOC_ID, charactersAppended: 10, url: docUrl(DOC_ID) });
    expect(result.url).toBe(`https://docs.google.com/document/d/${DOC_ID}/edit`);
  });

  it('never sends delete/replace requests (existing content is preserved)', async () => {
    const { client, batchUpdate } = mockDocs([makeDoc(['a', 'b', 'c'])]);
    await appendText(client, { documentId: DOC_ID, text: 'd' });
    const requests = batchUpdate.mock.calls[0]![0].requestBody.requests ?? [];
    for (const r of requests) expect(Object.keys(r)).toEqual(['insertText']);
    expect(JSON.stringify(requests)).not.toMatch(/delete|replace/i);
  });

  it('omits writeControl when the document has no revisionId', async () => {
    const { client, batchUpdate } = mockDocs([makeDoc(['a'], null)]);
    await appendText(client, { documentId: DOC_ID, text: 'b' });
    expect(batchUpdate.mock.calls[0]![0].requestBody.writeControl).toBeUndefined();
  });

  it('on a revision conflict, refetches and recalculates exactly once', async () => {
    const conflict = googleApiError(400, {
      apiStatus: 'FAILED_PRECONDITION',
      message: 'The required revision ID does not match the latest revision.',
    });
    const { client, getDocument, batchUpdate } = mockDocs(
      [makeDoc(['a'], 'rev-1'), makeDoc(['a', 'someone else typed this'], 'rev-2')],
      [conflict, 'ok'],
    );
    await appendText(client, { documentId: DOC_ID, text: 'mine' });
    expect(getDocument).toHaveBeenCalledTimes(2);
    expect(batchUpdate).toHaveBeenCalledTimes(2);
    const second = batchUpdate.mock.calls[1]![0].requestBody;
    expect(second.writeControl).toEqual({ requiredRevisionId: 'rev-2' });
    expect(second.requests).toEqual([{ insertText: { location: { index: 26 }, text: '\nmine' } }]);
  });

  it('gives up with REVISION_CONFLICT after a second conflict', async () => {
    const conflict = googleApiError(400, { message: 'Required revision rev-1 is not the current revision' });
    const { client, getDocument, batchUpdate } = mockDocs([makeDoc(['a'])], [conflict, conflict, 'ok']);
    await expectToolError(appendText(client, { documentId: DOC_ID, text: 'x' }), 'REVISION_CONFLICT');
    expect(getDocument).toHaveBeenCalledTimes(2);
    expect(batchUpdate).toHaveBeenCalledTimes(2);
  });

  it.each([[timeoutError()], [networkError('ECONNRESET')], [googleApiError(503)]])(
    'does not retry the write after an uncertain failure (%#)',
    async (error) => {
      const { client, batchUpdate } = mockDocs([makeDoc(['a'])], [error, 'ok']);
      const err = await expectToolError(appendText(client, { documentId: DOC_ID, text: 'x' }), 'OUTCOME_UNKNOWN');
      expect(err.message).toMatch(/MAY OR MAY NOT/);
      expect(batchUpdate).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [{ documentId: 'bad id', text: 'x' }],
    [{ documentId: `https://docs.google.com/document/d/${DOC_ID}/edit`, text: 'x' }],
    [{ documentId: DOC_ID, text: '' }],
    [{ documentId: DOC_ID, text: '   ' }],
  ])('rejects invalid input before any API call: %j', async (input) => {
    const { client, getDocument, batchUpdate } = mockDocs([makeDoc(['a'])]);
    await expectToolError(appendText(client, input), 'INVALID_INPUT');
    expect(getDocument).not.toHaveBeenCalled();
    expect(batchUpdate).not.toHaveBeenCalled();
  });

  it('maps a missing document to NOT_FOUND', async () => {
    const { client, batchUpdate } = mockDocs([googleApiError(404, { apiStatus: 'NOT_FOUND' })]);
    const err = await expectToolError(appendText(client, { documentId: DOC_ID, text: 'x' }), 'NOT_FOUND');
    expect(err.message).toContain(DOC_ID);
    expect(batchUpdate).not.toHaveBeenCalled();
  });

  it('maps a permission error to PERMISSION_DENIED', async () => {
    const { client } = mockDocs([googleApiError(403, { apiStatus: 'PERMISSION_DENIED', message: 'The caller does not have permission' })]);
    await expectToolError(appendText(client, { documentId: DOC_ID, text: 'x' }), 'PERMISSION_DENIED');
  });

  it('maps a permission error on the write to PERMISSION_DENIED (view-only doc)', async () => {
    const { client } = mockDocs([makeDoc(['a'])], [googleApiError(403, { message: 'The caller does not have permission' })]);
    await expectToolError(appendText(client, { documentId: DOC_ID, text: 'x' }), 'PERMISSION_DENIED');
  });

  it('maps a read timeout to UPSTREAM_UNAVAILABLE (nothing was written)', async () => {
    const { client, batchUpdate } = mockDocs([timeoutError()]);
    await expectToolError(appendText(client, { documentId: DOC_ID, text: 'x' }), 'UPSTREAM_UNAVAILABLE');
    expect(batchUpdate).not.toHaveBeenCalled();
  });
});
