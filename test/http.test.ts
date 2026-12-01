import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadHttpConfig, type HttpConfig } from '../src/config.js';
import { createFetchHandler } from '../src/http/handler.js';
import type { DocsClient } from '../src/services/docsService.js';
import type { GmailClient } from '../src/services/gmailService.js';
import type { ToolDeps } from '../src/tools/deps.js';
import type { Logger } from '../src/utils/logger.js';

const TOKEN = 'test-token-abcdefghijklmnopqrstuvwxyz-0123456789';
const OLD_TOKEN = 'old-token-abcdefghijklmnopqrstuvwxyz-0123456789';
const URL_ = 'https://example.vercel.app/api/mcp';

function setup(http: Partial<HttpConfig> = {}) {
  const logLines: string[] = [];
  const log = (level: string) => (event: string, fields?: Record<string, unknown>) =>
    logLines.push(JSON.stringify({ level, event, ...fields }));
  const logger: Logger = { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };
  const sendRawMessage = vi.fn<GmailClient['sendRawMessage']>(async () => ({ data: { id: 'm-1' } }));
  const getDocument = vi.fn<DocsClient['getDocument']>();
  const batchUpdate = vi.fn<DocsClient['batchUpdate']>();
  const deps: ToolDeps = {
    logger,
    onAuthRevoked: () => {},
    getGmail: async () => ({ sendRawMessage, createDraft: vi.fn<GmailClient['createDraft']>(async () => ({ data: { id: 'r-1' } })) }),
    getDocs: async () => ({ getDocument, batchUpdate }),
  };
  const handler = createFetchHandler({
    http: { authTokens: [TOKEN], allowedOrigins: [], maxBodyBytes: 1_048_576, ...http },
    deps,
    logger,
  });
  return { handler, logLines, sendRawMessage };
}

const initializeBody = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
});

function post(headers: Record<string, string> = {}, body: string = initializeBody): Request {
  return new Request(URL_, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body,
  });
}

let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

describe('HTTP gates', () => {
  it('rejects non-POST methods with 405', async () => {
    const { handler } = setup();
    for (const method of ['GET', 'DELETE', 'PUT', 'OPTIONS']) {
      const res = await handler(new Request(URL_, { method }));
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('POST');
    }
  });

  it('requires a bearer token (401 with WWW-Authenticate)', async () => {
    const { handler, logLines } = setup();
    const missing = await handler(post());
    expect(missing.status).toBe(401);
    expect(missing.headers.get('www-authenticate')).toMatch(/^Bearer realm=/);

    const wrong = await handler(post({ Authorization: 'Bearer not-the-right-token-but-long-enough-123456' }));
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get('www-authenticate')).toMatch(/invalid_token/);

    const wrongScheme = await handler(post({ Authorization: `Basic ${TOKEN}` }));
    expect(wrongScheme.status).toBe(401);

    expect(logLines.join('\n')).not.toContain('not-the-right-token');
    expect(logLines.some((l) => l.includes('auth.rejected'))).toBe(true);
  });

  it('accepts any configured token (rotation)', async () => {
    const { handler } = setup({ authTokens: [TOKEN, OLD_TOKEN] });
    expect((await handler(post({ Authorization: `Bearer ${TOKEN}` }))).status).toBe(200);
    expect((await handler(post({ Authorization: `bearer ${OLD_TOKEN}` }))).status).toBe(200);
  });

  it('fails closed with 503 when no (long enough) token is configured', async () => {
    expect((await setup({ authTokens: [] }).handler(post({ Authorization: `Bearer ${TOKEN}` }))).status).toBe(503);
    const short = setup({ authTokens: ['short'] });
    expect((await short.handler(post({ Authorization: 'Bearer short' }))).status).toBe(503);
    expect(short.logLines.some((l) => l.includes('http.auth_token_too_short_ignored'))).toBe(true);
  });

  it('rejects browser origins unless allow-listed', async () => {
    const { handler } = setup();
    const res = await handler(post({ Authorization: `Bearer ${TOKEN}`, Origin: 'https://evil.example' }));
    expect(res.status).toBe(403);

    const allowed = setup({ allowedOrigins: ['app.example.com'] });
    const ok = await allowed.handler(post({ Authorization: `Bearer ${TOKEN}`, Origin: 'https://app.example.com' }));
    expect(ok.status).toBe(200);
  });

  it('rejects oversized bodies with 413 (declared or streamed)', async () => {
    const { handler } = setup({ maxBodyBytes: 100 });
    const big = 'x'.repeat(500);
    expect((await handler(post({ Authorization: `Bearer ${TOKEN}` }, big))).status).toBe(413);

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 5; i++) controller.enqueue(new TextEncoder().encode('y'.repeat(50)));
        controller.close();
      },
    });
    const streamed = new Request(URL_, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    expect((await handler(streamed)).status).toBe(413);
  });

  it('reads MCP_* settings from the environment', () => {
    expect(
      loadHttpConfig({ MCP_AUTH_TOKENS: ` ${TOKEN} , ${OLD_TOKEN},`, MCP_ALLOWED_ORIGINS: 'a.example, b.example', MCP_MAX_BODY_BYTES: '2048' }),
    ).toEqual({ authTokens: [TOKEN, OLD_TOKEN], allowedOrigins: ['a.example', 'b.example'], maxBodyBytes: 2048 });
    expect(loadHttpConfig({}).authTokens).toEqual([]);
    expect(loadHttpConfig({}).maxBodyBytes).toBe(1_048_576);
  });
});

describe('MCP over the authenticated HTTP handler', () => {
  async function connect(handler: (r: Request) => Promise<Response>, token = TOKEN) {
    const transport = new StreamableHTTPClientTransport(new URL(URL_), {
      fetch: (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set('Authorization', `Bearer ${token}`);
        return handler(new Request(url, { ...init, headers }));
      },
    });
    const client = new Client({ name: 'http-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
    await client.connect(transport);
    cleanup.push(() => client.close());
    return client;
  }

  it('lists exactly the two tools and runs a tool call', async () => {
    const { handler, sendRawMessage, logLines } = setup();
    const client = await connect(handler);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['gmail_create_draft', 'gmail_send_email', 'google_docs_append_text']);

    const result = await client.callTool({
      name: 'gmail_send_email',
      arguments: { to: ['a@example.com'], subject: 'Hi', body: 'Secret body text' },
    });
    expect(result.isError).toBeFalsy();
    expect(sendRawMessage).toHaveBeenCalledTimes(1);

    const logs = logLines.join('\n');
    expect(logs).not.toContain(TOKEN);
    expect(logs).not.toContain('Secret body text');
    expect(logs).toContain('"event":"http.request"');
  });

  it('refuses a client with the wrong token', async () => {
    const { handler } = setup();
    await expect(connect(handler, 'wrong-token-abcdefghijklmnopqrstuvwxyz-0000')).rejects.toThrow();
  });
});
