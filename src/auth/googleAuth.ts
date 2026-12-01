import { readFile } from 'node:fs/promises';
import { OAuth2Client } from 'google-auth-library';
import type { AppConfig } from '../config.js';
import { ToolError } from '../utils/errors.js';
import type { Logger } from '../utils/logger.js';
import { ReadOnlyTokenStoreError, createEnvTokenStore, createFileTokenStore, type TokenStore } from './tokenStore.js';

/** The ONLY scopes this app ever requests. */
export const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
export const DOCS_SCOPE = 'https://www.googleapis.com/auth/documents';
/** Needed only to create drafts (gmail_create_draft). It cannot read your inbox. */
export const GMAIL_COMPOSE_SCOPE = 'https://www.googleapis.com/auth/gmail.compose';
export const SCOPES = [GMAIL_SEND_SCOPE, DOCS_SCOPE, GMAIL_COMPOSE_SCOPE] as const;

export interface OAuthClientConfig {
  clientId: string;
  /** Desktop-app client secrets are NOT confidential; Google still expects them at the token endpoint. */
  clientSecret?: string;
}

/**
 * Read the "Desktop app" OAuth client JSON downloaded from Google Cloud Console.
 * Expected shape: { "installed": { "client_id": "...", "client_secret": "...", ... } }
 */
export async function readOAuthClientConfig(path: string | undefined): Promise<OAuthClientConfig> {
  if (!path) {
    throw new ToolError(
      'AUTH_REQUIRED',
      'GOOGLE_OAUTH_CLIENT_FILE is not set. Point it at the Desktop-app OAuth client JSON from Google Cloud Console (see README).',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'));
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
    throw new ToolError(
      'AUTH_REQUIRED',
      missing
        ? `OAuth client file not found at ${path}. Check GOOGLE_OAUTH_CLIENT_FILE.`
        : `OAuth client file at ${path} is not valid JSON. Download it again from Google Cloud Console.`,
    );
  }
  const root = parsed as Record<string, unknown> | null;
  if (root && typeof root === 'object' && 'web' in root && !('installed' in root)) {
    throw new ToolError(
      'AUTH_REQUIRED',
      `OAuth client file at ${path} is for a "Web application". Create an OAuth client of type "Desktop app" instead.`,
    );
  }
  const installed = (root?.installed ?? null) as Record<string, unknown> | null;
  const clientId = installed?.client_id;
  if (typeof clientId !== 'string' || clientId.length === 0) {
    throw new ToolError(
      'AUTH_REQUIRED',
      `OAuth client file at ${path} does not look like a Desktop-app client (missing "installed.client_id").`,
    );
  }
  const config: OAuthClientConfig = { clientId };
  if (typeof installed?.client_secret === 'string') config.clientSecret = installed.client_secret;
  return config;
}

/**
 * OAuth client settings from env vars (GOOGLE_OAUTH_CLIENT_ID / _SECRET) when
 * set, otherwise from the Desktop-app client JSON file.
 */
export async function resolveOAuthClientConfig(config: AppConfig): Promise<OAuthClientConfig> {
  const { clientId, clientSecret } = config.envCredentials;
  if (clientId) return clientSecret ? { clientId, clientSecret } : { clientId };
  return readOAuthClientConfig(config.clientFile);
}

/** Env-var token store when GOOGLE_REFRESH_TOKEN is set, otherwise the local token file. */
export function defaultTokenStore(config: AppConfig): TokenStore {
  const { refreshToken, grantedScopes } = config.envCredentials;
  return refreshToken ? createEnvTokenStore(refreshToken, grantedScopes) : createFileTokenStore(config.tokenFile);
}

export function missingScopes(granted: string): string[] {
  const set = new Set(granted.split(/\s+/).filter(Boolean));
  return SCOPES.filter((s) => !set.has(s));
}

export interface AuthProvider {
  /** Returns an authorized client, loading saved credentials on first use. */
  getClient(): Promise<OAuth2Client>;
  /** Drop the cached client (e.g. after Google reports the grant was revoked). */
  invalidate(): void;
}

/**
 * Lazily builds an OAuth2Client from the client file + saved refresh token.
 * Never starts an interactive flow: if anything is missing, it throws a
 * ToolError telling the user to run `npm run auth`.
 */
export function createAuthProvider(
  config: AppConfig,
  logger: Logger,
  tokenStore: TokenStore = defaultTokenStore(config),
): AuthProvider {
  let cached: Promise<OAuth2Client> | undefined;

  const load = async (): Promise<OAuth2Client> => {
    const clientConfig = await resolveOAuthClientConfig(config);
    const token = await tokenStore.read();
    if (!token) {
      throw new ToolError(
        'AUTH_REQUIRED',
        config.envCredentials.clientId
          ? 'Google account not authorized on this deployment: set the GOOGLE_REFRESH_TOKEN and GOOGLE_GRANTED_SCOPES ' +
              'environment variables (from a token.json created by `npm run auth` on your computer) and redeploy.'
          : 'Google account not authorized yet. In the server folder run `npm run auth`, approve access in the browser, then try again.',
      );
    }
    const missing = missingScopes(token.scope);
    if (missing.length > 0) {
      throw new ToolError(
        'AUTH_REQUIRED',
        `The saved authorization is missing required permission(s): ${missing.join(', ')}. Run \`npm run auth -- --reset\`.`,
      );
    }

    const client = new OAuth2Client({
      clientId: clientConfig.clientId,
      ...(clientConfig.clientSecret ? { clientSecret: clientConfig.clientSecret } : {}),
    });
    client.setCredentials({ refresh_token: token.refresh_token });

    // Google may rotate the refresh token; persist the new one if so.
    client.on('tokens', (tokens) => {
      if (tokens.refresh_token && tokens.refresh_token !== token.refresh_token) {
        tokenStore
          .write({
            refresh_token: tokens.refresh_token,
            scope: tokens.scope ?? token.scope,
            created_at: new Date().toISOString(),
          })
          .then(() => logger.info('auth.refresh_token_rotated'))
          .catch((err: unknown) =>
            logger.warn(
              err instanceof ReadOnlyTokenStoreError
                ? 'auth.refresh_token_rotated_but_not_persisted'
                : 'auth.refresh_token_persist_failed',
              { hint: 'Re-run npm run auth locally and update GOOGLE_REFRESH_TOKEN.' },
            ),
          );
      }
    });

    logger.debug('auth.client_loaded', { tokenFile: tokenStore.location });
    return client;
  };

  return {
    getClient() {
      if (!cached) {
        const pending = load();
        cached = pending;
        // Don't cache failures: the user may run `npm run auth` and retry.
        pending.catch(() => {
          if (cached === pending) cached = undefined;
        });
      }
      return cached;
    },
    invalidate() {
      cached = undefined;
    },
  };
}
