import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from '../src/server.js';
import { createDraft, type GmailClient } from '../src/services/gmailService.js';
import type { ToolDeps } from '../src/tools/deps.js';
import { ToolError } from '../src/utils/errors.js';
import type { Logger } from '../src/utils/logger.js';
import { googleApiError, networkError, oauthError } from './helpers.js';

const silent: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

function mockGmail(impl?: GmailClient['createDraft']) {
  const sendRawMessage = vi.fn<GmailClient['sendRawMessage']>(async () => ({ data: { id: 'm-1' } }));
  const createDraftFn = vi.fn<GmailClient['createDraft']>(
    impl ?? (async () => ({ data: { id: 'r-123', message: { id: 'm-456', threadId: 't-1' } } })),
  );
  return { client: { sendRawMessage, createDraft: createDraftFn } satisfies GmailClient, sendRawMessage, createDraftFn };
}

function decodeRaw(raw: string): string {
  return Buffer.from(raw, 'base64url').toString('utf8');
}

describe('createDraft service', () => {
  it('creates exactly one draft and never sends', async () => {
    const { client, sendRawMessage, createDraftFn } = mockGmail();
    const result = await createDraft(client, {
      to: ['me@example.com', 'ME@example.com'],
      subject: 'Groww Review Pulse — Week of 30 Nov 2026',
      body: 'Line one\nLine two ₹500',
    });
    expect(result).toEqual({ draftId: 'r-123', messageId: 'm-456', to: ['me@example.com'] });
    expect(createDraftFn).toHaveBeenCalledTimes(1);
    expect(sendRawMessage).not.toHaveBeenCalled();
    const [params, options] = createDraftFn.mock.calls[0]!;
    expect(params.userId).toBe('me');
    expect(options).toEqual({ retry: false, timeout: 30_000 });
    const mime = decodeRaw(params.requestBody.message.raw);
    expect(mime).toContain('To: me@example.com');
    expect(mime).toContain('Subject: =?UTF-8?B?'); // non-ASCII subject is encoded
  });

  it('rejects invalid input before calling Gmail', async () => {
    const { client, createDraftFn } = mockGmail();
    await expect(createDraft(client, { to: ['not-an-address'], subject: 's', body: 'b' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    expect(createDraftFn).not.toHaveBeenCalled();
  });

  it('reports a missing draft id as OUTCOME_UNKNOWN', async () => {
    const { client } = mockGmail(async () => ({ data: {} }));
    await expect(createDraft(client, { to: ['me@example.com'], subject: 's', body: 'b' })).rejects.toMatchObject({
      code: 'OUTCOME_UNKNOWN',
      message: expect.stringContaining('Drafts folder'),
    });
  });

  it('maps a network failure after sending to OUTCOME_UNKNOWN and does not retry', async () => {
    const { client, createDraftFn } = mockGmail(async () => {
      throw networkError('ECONNRESET');
    });
    const err = await createDraft(client, { to: ['me@example.com'], subject: 's', body: 'b' }).catch((e) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect(['OUTCOME_UNKNOWN', 'NETWORK_ERROR']).toContain(err.code);
    expect(createDraftFn).toHaveBeenCalledTimes(1);
  });

  it('maps a 5xx to OUTCOME_UNKNOWN with draft wording', async () => {
    const { client } = mockGmail(async () => {
      throw googleApiError(503);
    });
    await expect(createDraft(client, { to: ['me@example.com'], subject: 's', body: 'b' })).rejects.toMatchObject({
      code: 'OUTCOME_UNKNOWN',
      message: expect.stringContaining('draft MAY OR MAY NOT have been created'),
    });
  });

  it('maps a revoked grant to AUTH_REVOKED', async () => {
    const { client } = mockGmail(async () => {
      throw oauthError('invalid_grant');
    });
    await expect(createDraft(client, { to: ['me@example.com'], subject: 's', body: 'b' })).rejects.toMatchObject({
      code: 'AUTH_REVOKED',
    });
  });
});

describe('gmail_create_draft tool over MCP', () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function connect(gmail: GmailClient) {
    const deps: ToolDeps = {
      logger: silent,
      onAuthRevoked: vi.fn(),
      getGmail: async () => gmail,
      getDocs: async () => {
        throw new Error('not used');
      },
    };
    const handler = createMcpHandler(() => createServer(deps));
    const transport = new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
      fetch: (url, init) => handler.fetch(new Request(url, init)),
    });
    const client = new Client({ name: 't', version: '1' }, { versionNegotiation: { mode: 'auto' } });
    await client.connect(transport);
    close = async () => {
      await client.close();
      await handler.close();
    };
    return client;
  }

  it('is listed with the same input schema as gmail_send_email', async () => {
    const client = await connect(mockGmail().client);
    const { tools } = await client.listTools();
    const draft = tools.find((t) => t.name === 'gmail_create_draft')!;
    expect(draft.inputSchema.required).toEqual(['to', 'subject', 'body']);
    expect(draft.annotations?.idempotentHint).toBe(false);
    expect(draft.description).toMatch(/DRAFT/);
  });

  it('creates a draft and returns structured content', async () => {
    const { client: gmail, sendRawMessage } = mockGmail();
    const client = await connect(gmail);
    const res = await client.callTool({
      name: 'gmail_create_draft',
      arguments: { to: ['me@example.com'], subject: 'Pulse', body: 'Hello' },
    });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toEqual({ draftId: 'r-123', messageId: 'm-456', to: ['me@example.com'] });
    expect(sendRawMessage).not.toHaveBeenCalled();
  });

  it('returns a tool error (not a crash) for bad input', async () => {
    const client = await connect(mockGmail().client);
    const res = await client.callTool({ name: 'gmail_create_draft', arguments: { to: [], subject: 'x', body: 'y' } });
    expect(res.isError).toBe(true);
  });
});
