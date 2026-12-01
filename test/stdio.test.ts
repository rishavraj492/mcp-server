/**
 * End-to-end check of the BUILT server (dist/index.js) over real stdio.
 * `npm test` runs `npm run build` first (pretest).
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ENTRY = resolve('dist/index.js');
const FAKE_SECRET = 'GOCSPX-ThisIsAFakeClientSecret';
const FAKE_REFRESH = '1//FAKE_refresh_token_should_never_leak';

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gmail-docs-mcp-stdio-'));
  await writeFile(join(dir, 'client.json'), JSON.stringify({ installed: { client_id: 'x.apps.googleusercontent.com', client_secret: FAKE_SECRET } }));
  // Token with only one of the two scopes: the server rejects it locally, so no network call is made.
  await writeFile(
    join(dir, 'token.json'),
    JSON.stringify({ refresh_token: FAKE_REFRESH, scope: 'https://www.googleapis.com/auth/documents', created_at: 'x' }),
  );
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface Exchange {
  stdout: string;
  stderr: string;
  responses: Map<number, Record<string, unknown>>;
}

function runSession(messages: object[]): Promise<Exchange> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [ENTRY], {
      env: {
        ...process.env,
        GOOGLE_OAUTH_CLIENT_FILE: join(dir, 'client.json'),
        GMAIL_DOCS_MCP_TOKEN_FILE: join(dir, 'token.json'),
        LOG_LEVEL: 'debug',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const expectedIds = messages.filter((m) => 'id' in m).length;
    const responses = new Map<number, Record<string, unknown>>();
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`timed out; stdout so far:\n${stdout}\nstderr:\n${stderr}`));
    }, 15_000);

    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString('utf8');
      for (const line of stdout.split('\n').filter(Boolean)) {
        try {
          const msg = JSON.parse(line) as Record<string, unknown>;
          if (typeof msg.id === 'number') responses.set(msg.id, msg);
        } catch {
          /* validated after exit */
        }
      }
      if (responses.size >= expectedIds) child.stdin.end(); // EOF -> server should exit on its own
    });
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    child.on('error', reject);
    child.on('exit', () => {
      clearTimeout(timer);
      resolvePromise({ stdout, stderr, responses });
    });

    for (const m of messages) child.stdin.write(JSON.stringify(m) + '\n');
  });
}

describe.skipIf(!existsSync(ENTRY))('stdio server (dist/index.js)', () => {
  it('speaks only JSON-RPC on stdout, logs to stderr, and never leaks credentials', async () => {
    const { stdout, stderr, responses } = await runSession([
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stdio-test', version: '1.0.0' } },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'gmail_send_email', arguments: { to: ['a@example.com'], subject: 'Hello', body: 'World' } },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'google_docs_append_text', arguments: { documentId: 'not a valid id', text: 'x' } },
      },
    ]);

    // Every stdout line is a JSON-RPC 2.0 message.
    const lines = stdout.split('\n').filter((l) => l.trim().length > 0);
    expect(lines.length).toBeGreaterThanOrEqual(4);
    for (const line of lines) {
      const msg = JSON.parse(line) as Record<string, unknown>;
      expect(msg.jsonrpc).toBe('2.0');
    }

    // Exactly two tools.
    const list = responses.get(2)?.result as { tools: Array<{ name: string }> };
    expect(list.tools.map((t) => t.name).sort()).toEqual(['gmail_create_draft', 'gmail_send_email', 'google_docs_append_text']);

    // Missing scope is reported as a readable tool error, without a network call.
    const call = responses.get(3)?.result as { isError: boolean; content: Array<{ text: string }> };
    expect(call.isError).toBe(true);
    expect(call.content[0]!.text).toMatch(/^AUTH_REQUIRED: .*gmail\.send/);

    const invalid = responses.get(4)?.result as { isError: boolean };
    expect(invalid.isError).toBe(true);

    // Diagnostics went to stderr as JSON lines.
    expect(stderr).toContain('"event":"server.started"');
    for (const line of stderr.split('\n').filter(Boolean)) expect(() => JSON.parse(line)).not.toThrow();

    // No credentials anywhere.
    for (const stream of [stdout, stderr]) {
      expect(stream).not.toContain(FAKE_SECRET);
      expect(stream).not.toContain(FAKE_REFRESH);
    }
  });
});
