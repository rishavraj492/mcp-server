import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SCOPES,
  createAuthProvider,
  missingScopes,
  readOAuthClientConfig,
} from '../src/auth/googleAuth.js';
import { ConsentError, runLoopbackFlow } from '../src/auth/loopbackFlow.js';
import { createFileTokenStore } from '../src/auth/tokenStore.js';
import { defaultConfigDir, loadConfig } from '../src/config.js';
import { ToolError } from '../src/utils/errors.js';
import { silentLogger } from '../src/utils/logger.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gmail-docs-mcp-test-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const DESKTOP_CLIENT = { installed: { client_id: 'abc.apps.googleusercontent.com', client_secret: 'GOCSPX-fake' } };

describe('config', () => {
  it('uses per-user config directories outside the project', () => {
    expect(defaultConfigDir({ APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, 'win32', 'C:\\Users\\u')).toContain('gmail-docs-mcp');
    expect(defaultConfigDir({}, 'darwin', '/Users/u')).toBe(join('/Users/u', 'Library', 'Application Support', 'gmail-docs-mcp'));
    expect(defaultConfigDir({}, 'linux', '/home/u')).toBe(join('/home/u', '.config', 'gmail-docs-mcp'));
    expect(defaultConfigDir({ XDG_CONFIG_HOME: '/xdg' }, 'linux', '/home/u')).toBe(join('/xdg', 'gmail-docs-mcp'));
  });

  it('reads overrides from the environment', () => {
    const c = loadConfig({ GOOGLE_OAUTH_CLIENT_FILE: join(dir, 'c.json'), GMAIL_DOCS_MCP_TOKEN_FILE: join(dir, 't.json'), LOG_LEVEL: 'debug' });
    expect(c.clientFile).toBe(join(dir, 'c.json'));
    expect(c.tokenFile).toBe(join(dir, 't.json'));
    expect(c.logLevel).toBe('debug');
  });

  it('accepts GOOGLE_OAUTH_TOKEN_PATH, with GMAIL_DOCS_MCP_TOKEN_FILE taking precedence', () => {
    expect(loadConfig({ GOOGLE_OAUTH_TOKEN_PATH: join(dir, 'g.json') }).tokenFile).toBe(join(dir, 'g.json'));
    expect(
      loadConfig({ GOOGLE_OAUTH_TOKEN_PATH: join(dir, 'g.json'), GMAIL_DOCS_MCP_TOKEN_FILE: join(dir, 'm.json') }).tokenFile,
    ).toBe(join(dir, 'm.json'));
  });
});

describe('readOAuthClientConfig', () => {
  it('reads a Desktop-app client', async () => {
    const path = join(dir, 'client.json');
    await writeFile(path, JSON.stringify(DESKTOP_CLIENT));
    expect(await readOAuthClientConfig(path)).toEqual({ clientId: 'abc.apps.googleusercontent.com', clientSecret: 'GOCSPX-fake' });
  });

  it('rejects missing, malformed and Web-application clients', async () => {
    await expect(readOAuthClientConfig(undefined)).rejects.toThrow(/GOOGLE_OAUTH_CLIENT_FILE/);
    await expect(readOAuthClientConfig(join(dir, 'missing.json'))).rejects.toThrow(/not found/);
    const bad = join(dir, 'bad.json');
    await writeFile(bad, '{not json');
    await expect(readOAuthClientConfig(bad)).rejects.toThrow(/not valid JSON/);
    const web = join(dir, 'web.json');
    await writeFile(web, JSON.stringify({ web: { client_id: 'x' } }));
    await expect(readOAuthClientConfig(web)).rejects.toThrow(/Desktop app/);
  });
});

describe('tokenStore', () => {
  it('round-trips, writes restrictive permissions, and clears', async () => {
    const path = join(dir, 'nested', 'token.json');
    const store = createFileTokenStore(path);
    expect(await store.read()).toBeNull();
    const token = { refresh_token: '1//abc', scope: SCOPES.join(' '), created_at: '2026-01-01T00:00:00Z' };
    await store.write(token);
    expect(await store.read()).toEqual(token);
    if (process.platform !== 'win32') {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
    await store.clear();
    expect(await store.read()).toBeNull();
  });

  it('reports a damaged token file as AUTH_REQUIRED', async () => {
    const path = join(dir, 'token.json');
    await writeFile(path, '{"foo": 1}');
    await expect(createFileTokenStore(path).read()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  });
});

describe('createAuthProvider', () => {
  async function setup(token?: object) {
    const clientFile = join(dir, 'client.json');
    const tokenFile = join(dir, 'token.json');
    await writeFile(clientFile, JSON.stringify(DESKTOP_CLIENT));
    if (token) await writeFile(tokenFile, JSON.stringify(token));
    return createAuthProvider({ clientFile, tokenFile, envCredentials: {}, logLevel: 'error' }, silentLogger);
  }

  it('uses env-var credentials (remote deployment) without any files', async () => {
    const config = loadConfig({
      GOOGLE_OAUTH_CLIENT_ID: 'env.apps.googleusercontent.com',
      GOOGLE_OAUTH_CLIENT_SECRET: 'GOCSPX-env',
      GOOGLE_REFRESH_TOKEN: '1//envtoken',
      GOOGLE_GRANTED_SCOPES: SCOPES.join(' '),
      GMAIL_DOCS_MCP_TOKEN_FILE: join(dir, 'does-not-exist.json'),
    });
    const client = await createAuthProvider(config, silentLogger).getClient();
    expect(client.credentials.refresh_token).toBe('1//envtoken');
    expect(client._clientId).toBe('env.apps.googleusercontent.com');
  });

  it('explains how to fix a deployment missing the refresh token or scopes', async () => {
    const noToken = loadConfig({ GOOGLE_OAUTH_CLIENT_ID: 'env.apps.googleusercontent.com', GMAIL_DOCS_MCP_TOKEN_FILE: join(dir, 'nope.json') });
    await expect(createAuthProvider(noToken, silentLogger).getClient()).rejects.toThrow(/GOOGLE_REFRESH_TOKEN/);
    const noScopes = loadConfig({ GOOGLE_OAUTH_CLIENT_ID: 'x.apps.googleusercontent.com', GOOGLE_REFRESH_TOKEN: '1//t' });
    await expect(createAuthProvider(noScopes, silentLogger).getClient()).rejects.toThrow(/GOOGLE_GRANTED_SCOPES/);
  });

  it('asks the user to run npm run auth when no token is saved', async () => {
    const auth = await setup();
    const err = await auth.getClient().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe('AUTH_REQUIRED');
    expect((err as ToolError).message).toMatch(/npm run auth/);
  });

  it('requires both scopes', async () => {
    const auth = await setup({ refresh_token: '1//abc', scope: SCOPES[0], created_at: 'x' });
    await expect(auth.getClient()).rejects.toThrow(/missing required permission/);
  });

  it('builds a client holding only the refresh token (no network call)', async () => {
    const auth = await setup({ refresh_token: '1//abc', scope: SCOPES.join(' '), created_at: 'x' });
    const client = await auth.getClient();
    expect(client.credentials.refresh_token).toBe('1//abc');
    expect(await auth.getClient()).toBe(client); // cached
    auth.invalidate();
    expect(await auth.getClient()).not.toBe(client);
  });

  it('computes missing scopes', () => {
    expect(missingScopes(SCOPES.join(' '))).toEqual([]);
    expect(missingScopes(`${SCOPES[1]} openid`)).toEqual([SCOPES[0], SCOPES[2]]);
  });
});

describe('runLoopbackFlow', () => {
  async function startFlow(onUrl: (authUrl: URL) => Promise<void>) {
    let redirect: string | undefined;
    const printed: string[] = [];
    const flow = runLoopbackFlow({
      client: { clientId: 'abc.apps.googleusercontent.com' },
      scopes: SCOPES,
      print: (m) => printed.push(m),
      timeoutMs: 10_000,
      openBrowser: async (url) => {
        const authUrl = new URL(url);
        redirect = authUrl.searchParams.get('redirect_uri') ?? undefined;
        await onUrl(authUrl);
      },
    });
    return { flow, getRedirect: () => redirect, printed };
  }

  it('builds a PKCE S256 consent URL for exactly the two scopes on 127.0.0.1', async () => {
    let captured: URL | undefined;
    const { flow, getRedirect } = await startFlow(async (u) => {
      captured = u;
      // Simulate the user clicking "Cancel" on the consent screen.
      void fetch(`${u.searchParams.get('redirect_uri')}/?state=${u.searchParams.get('state')}&error=access_denied`);
    });
    await expect(flow).rejects.toBeInstanceOf(ConsentError);
    expect(captured!.searchParams.get('code_challenge_method')).toBe('S256');
    expect(captured!.searchParams.get('code_challenge')).toBeTruthy();
    expect(captured!.searchParams.get('access_type')).toBe('offline');
    expect(captured!.searchParams.get('scope')!.split(' ').sort()).toEqual([...SCOPES].sort());
    expect(getRedirect()).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    // The listener must be gone once the flow has finished.
    await expect(fetch(`${getRedirect()}/`)).rejects.toThrow();
  });

  it('ignores callbacks with the wrong state', async () => {
    let wrongStateStatus = 0;
    const { flow } = await startFlow(async (u) => {
      const base = u.searchParams.get('redirect_uri');
      void (async () => {
        wrongStateStatus = (await fetch(`${base}/?state=forged&code=4/forgedcode1234567`)).status;
        await fetch(`${base}/?state=${u.searchParams.get('state')}&error=access_denied`);
      })();
    });
    await expect(flow).rejects.toThrow(/denied/);
    expect(wrongStateStatus).toBe(400);
  });
});
