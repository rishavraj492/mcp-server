import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from '../src/server.js';
import type { DocsClient } from '../src/services/docsService.js';
import type { GmailClient } from '../src/services/gmailService.js';
import type { ToolDeps } from '../src/tools/deps.js';
import { ToolError } from '../src/utils/errors.js';
import type { Logger } from '../src/utils/logger.js';
import { oauthError } from './helpers.js';

const DOC_ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd';

function makeDeps(overrides: Partial<ToolDeps> = {}) {
  const logLines: string[] = [];
  const logger: Logger = {
    debug: (e, f) => logLines.push(JSON.stringify({ e, ...f })),
    info: (e, f) => logLines.push(JSON.stringify({ e, ...f })),
    warn: (e, f) => logLines.push(JSON.stringify({ e, ...f })),
    error: (e, f) => logLines.push(JSON.stringify({ e, ...f })),
  };
  const sendRawMessage = vi.fn<GmailClient['sendRawMessage']>(async () => ({ data: { id: 'm-1', threadId: 't-1' } }));
  const createDraft = vi.fn<GmailClient['createDraft']>(async () => ({ data: { id: 'r-1', message: { id: 'm-9' } } }));
  const getDocument = vi.fn<DocsClient['getDocument']>(async () => ({
    data: {
      revisionId: 'r1',
      body: { content: [{ endIndex: 1, sectionBreak: {} }, { startIndex: 1, endIndex: 4, paragraph: { elements: [] } }] },
    },
  }));
  const batchUpdate = vi.fn<DocsClient['batchUpdate']>(async () => ({ data: {} }));
  const onAuthRevoked = vi.fn();
  const deps: ToolDeps = {
    logger,
    onAuthRevoked,
    getGmail: async () => ({ sendRawMessage, createDraft }),
    getDocs: async () => ({ getDocument, batchUpdate }),
    ...overrides,
  };
  return { deps, sendRawMessage, createDraft, getDocument, batchUpdate, onAuthRevoked, logLines };
}

let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

async function connect(deps: ToolDeps) {
  const handler = createMcpHandler(() => createServer(deps));
  const transport = new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  const client = new Client({ name: 'test-harness', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(transport);
  cleanup.push(async () => {
    await client.close();
    await handler.close();
  });
  return client;
}

function text(result: { content?: unknown }): string {
  const content = (result.content ?? []) as Array<{ type: string; text?: string }>;
  return content.map((c) => c.text ?? '').join('\n');
}

describe('MCP server', () => {
  it('exposes exactly the two tools with side-effect annotations', async () => {
    const client = await connect(makeDeps().deps);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['gmail_create_draft', 'gmail_send_email', 'google_docs_append_text']);
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
      expect(tool.inputSchema.type).toBe('object');
    }
    const send = tools.find((t) => t.name === 'gmail_send_email')!;
    expect(send.description).toMatch(/IMMEDIATELY/);
    expect(send.description).toMatch(/NOT a draft/);
    expect(send.inputSchema.required).toEqual(['to', 'subject', 'body']);
    const append = tools.find((t) => t.name === 'google_docs_append_text')!;
    expect(append.inputSchema.required).toEqual(['documentId', 'text']);
  });

  it('sends an email through the tool and returns IDs (no tokens)', async () => {
    const { deps, sendRawMessage } = makeDeps();
    const client = await connect(deps);
    const result = await client.callTool({
      name: 'gmail_send_email',
      arguments: { to: ['a@example.com'], subject: 'Hi', body: 'Hello' },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ messageId: 'm-1', threadId: 't-1', to: ['a@example.com'] });
    expect(text(result)).toContain('m-1');
    expect(sendRawMessage).toHaveBeenCalledTimes(1);
  });

  it('appends to a doc through the tool', async () => {
    const { deps, batchUpdate } = makeDeps();
    const client = await connect(deps);
    const result = await client.callTool({ name: 'google_docs_append_text', arguments: { documentId: DOC_ID, text: 'More' } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ documentId: DOC_ID, charactersAppended: 4 });
    expect(batchUpdate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['gmail_send_email', { to: ['nope'], subject: 'Hi', body: 'Hello' }],
    ['gmail_send_email', { to: ['a@example.com'], subject: '', body: 'Hello' }],
    ['gmail_send_email', { to: ['a@example.com'], body: 'Hello' }],
    ['gmail_send_email', { to: 'a@example.com', subject: 'Hi', body: 'Hello' }],
    ['google_docs_append_text', { documentId: 'https://docs.google.com/document/d/x/edit', text: 'x' }],
    ['google_docs_append_text', { documentId: DOC_ID, text: '' }],
    ['google_docs_append_text', { documentId: DOC_ID }],
  ])('rejects invalid input for %s without calling Google', async (name, args) => {
    const { deps, sendRawMessage, getDocument } = makeDeps();
    const client = await connect(deps);
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError).toBe(true);
    expect(sendRawMessage).not.toHaveBeenCalled();
    expect(getDocument).not.toHaveBeenCalled();
  });

  it('returns AUTH_REQUIRED as a readable tool error', async () => {
    const { deps } = makeDeps({
      getGmail: async () => {
        throw new ToolError('AUTH_REQUIRED', 'Run `npm run auth`.');
      },
    });
    const client = await connect(deps);
    const result = await client.callTool({ name: 'gmail_send_email', arguments: { to: ['a@example.com'], subject: 's', body: 'b' } });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/^AUTH_REQUIRED: .*npm run auth/);
  });

  it('drops the cached auth client when Google says the grant was revoked', async () => {
    const { deps, onAuthRevoked } = makeDeps();
    deps.getGmail = async () => ({
      sendRawMessage: async () => {
        throw oauthError('invalid_grant');
      },
      createDraft: async () => {
        throw oauthError('invalid_grant');
      },
    });
    const client = await connect(deps);
    const result = await client.callTool({ name: 'gmail_send_email', arguments: { to: ['a@example.com'], subject: 's', body: 'b' } });
    expect(text(result)).toMatch(/^AUTH_REVOKED/);
    expect(onAuthRevoked).toHaveBeenCalledTimes(1);
  });

  it('never puts credentials or message content in logs or results', async () => {
    const secret = 'ya29.SECRET_ACCESS_TOKEN_value';
    const { deps, logLines } = makeDeps();
    deps.getGmail = async () => ({
      sendRawMessage: async () => {
        throw Object.assign(new Error(`boom Bearer ${secret}`), { name: 'GaxiosError', status: 400, response: { status: 400, data: { error: { message: `bad ${secret}` } } } });
      },
      createDraft: async () => {
        throw new Error('not used');
      },
    });
    const client = await connect(deps);
    const result = await client.callTool({
      name: 'gmail_send_email',
      arguments: { to: ['a@example.com'], subject: 'Private subject', body: 'Private body' },
    });
    const all = JSON.stringify(result) + logLines.join('\n');
    expect(all).not.toContain(secret);
    expect(logLines.join('\n')).not.toContain('Private body');
    expect(logLines.join('\n')).not.toContain('Private subject');
  });
});
