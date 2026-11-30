import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CodeChallengeMethod, OAuth2Client, type Credentials } from 'google-auth-library';
import type { OAuthClientConfig } from './googleAuth.js';

export interface LoopbackFlowOptions {
  client: OAuthClientConfig;
  scopes: readonly string[];
  /** Opens the consent URL in the user's browser. */
  openBrowser: (url: string) => Promise<void>;
  /** Prints human-readable progress (the CLI uses stdout; this never receives secrets). */
  print: (message: string) => void;
  timeoutMs?: number;
}

export class ConsentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConsentError';
  }
}

function page(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>` +
    `<body style="font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;line-height:1.5">` +
    `<h1>${title}</h1><p>${body}</p></body></html>`;
}

/**
 * Google's installed-app (Desktop) OAuth flow with PKCE (S256) and a one-shot
 * loopback listener on 127.0.0.1:<random port>.
 *
 * The listener accepts one valid callback, then is closed in a `finally`
 * block — also on timeout, denial, or error — so no listener outlives the flow.
 */
export async function runLoopbackFlow(options: LoopbackFlowOptions): Promise<Credentials> {
  const timeoutMs = options.timeoutMs ?? 5 * 60_000;
  const state = randomBytes(32).toString('base64url');

  let settle: { resolve: (code: string) => void; reject: (err: Error) => void } | undefined;
  const codePromise = new Promise<string>((resolve, reject) => {
    settle = { resolve, reject };
  });

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'GET' || url.pathname !== '/') {
      res.writeHead(404).end();
      return;
    }
    const params = url.searchParams;
    if (params.get('state') !== state) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(page('Invalid request', 'This request did not come from the current authorization attempt. You can close this tab.'));
      return;
    }
    const error = params.get('error');
    if (error) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(page('Authorization cancelled', 'Access was not granted. You can close this tab and run the command again.'));
      settle?.reject(new ConsentError(error === 'access_denied' ? 'You denied access on the Google consent screen.' : `Google returned an error: ${error}`));
      return;
    }
    const code = params.get('code');
    if (!code) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(page('Missing code', 'Google did not return an authorization code. Please try again.'));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(page('Authorization complete', 'You can close this tab and return to the terminal.'));
    settle?.resolve(code);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const timer = setTimeout(() => {
    settle?.reject(new ConsentError(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for the browser authorization.`));
  }, timeoutMs);
  const onSigint = () => settle?.reject(new ConsentError('Authorization cancelled (Ctrl+C).'));
  process.once('SIGINT', onSigint);

  try {
    const { port } = server.address() as AddressInfo;
    const redirectUri = `http://127.0.0.1:${port}`;
    const oauth = new OAuth2Client({
      clientId: options.client.clientId,
      ...(options.client.clientSecret ? { clientSecret: options.client.clientSecret } : {}),
      redirectUri,
    });
    const { codeVerifier, codeChallenge } = await oauth.generateCodeVerifierAsync();
    if (!codeChallenge) throw new Error('Could not create a PKCE code challenge.');

    const authUrl = oauth.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: [...options.scopes],
      state,
      code_challenge: codeChallenge,
      code_challenge_method: CodeChallengeMethod.S256,
    });

    options.print('Opening your browser to authorize access to Google...');
    options.print('If it does not open, copy this URL into your browser:\n');
    options.print(`  ${authUrl}\n`);
    await options.openBrowser(authUrl).catch(() => {
      options.print('(Could not open the browser automatically — use the URL above.)');
    });

    const code = await codePromise;
    const { tokens } = await oauth.getToken({ code, codeVerifier, redirect_uri: redirectUri });
    return tokens;
  } finally {
    clearTimeout(timer);
    process.removeListener('SIGINT', onSigint);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
