import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ToolError } from '../utils/errors.js';

/** What is persisted locally. Access tokens are short-lived and never stored. */
export interface StoredToken {
  refresh_token: string;
  /** Space-separated scopes Google reported as granted. */
  scope: string;
  created_at: string;
}

export interface TokenStore {
  readonly location: string;
  read(): Promise<StoredToken | null>;
  write(token: StoredToken): Promise<void>;
  clear(): Promise<void>;
}

function isStoredToken(v: unknown): v is StoredToken {
  if (v === null || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return typeof o.refresh_token === 'string' && o.refresh_token.length > 0 && typeof o.scope === 'string';
}

/** Thrown by stores that cannot persist a rotated refresh token. */
export class ReadOnlyTokenStoreError extends Error {
  constructor() {
    super('This token store is read-only.');
    this.name = 'ReadOnlyTokenStoreError';
  }
}

/**
 * Read-only store backed by environment variables (GOOGLE_REFRESH_TOKEN,
 * GOOGLE_GRANTED_SCOPES). Used by the remote deployment, where secrets live
 * in the host's encrypted env vars instead of a file. A rotated refresh token
 * cannot be written back; googleAuth logs a warning so it can be re-uploaded.
 */
export function createEnvTokenStore(refreshToken: string | undefined, grantedScopes: string | undefined): TokenStore {
  return {
    location: 'environment variable GOOGLE_REFRESH_TOKEN',
    async read() {
      if (!refreshToken) return null;
      if (!grantedScopes) {
        throw new ToolError(
          'AUTH_REQUIRED',
          'GOOGLE_GRANTED_SCOPES is not set. Set it to the "scope" value from token.json (space-separated).',
        );
      }
      return { refresh_token: refreshToken, scope: grantedScopes, created_at: 'env' };
    },
    async write() {
      throw new ReadOnlyTokenStoreError();
    },
    async clear() {
      throw new ReadOnlyTokenStoreError();
    },
  };
}

/**
 * Refresh token stored as a small JSON file in the per-user config directory
 * (outside the project). On POSIX systems the file is 0600 and its directory
 * 0700; on Windows the per-user %APPDATA% ACL protects it.
 *
 * The interface is deliberately small so it can later be swapped for the OS
 * credential store (Keychain / Credential Manager / libsecret).
 */
export function createFileTokenStore(path: string): TokenStore {
  return {
    location: path,

    async read() {
      let raw: string;
      try {
        raw = await readFile(path, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw new ToolError('AUTH_REQUIRED', `Could not read the saved Google authorization at ${path}.`);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = undefined;
      }
      if (!isStoredToken(parsed)) {
        throw new ToolError(
          'AUTH_REQUIRED',
          `The saved Google authorization at ${path} is damaged. Run \`npm run auth -- --reset\` to authorize again.`,
        );
      }
      return parsed;
    },

    async write(token) {
      const dir = dirname(path);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
      const body = JSON.stringify(token, null, 2) + '\n';
      await writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 });
      try {
        await rename(tmp, path);
      } catch (err) {
        await rm(tmp, { force: true });
        throw err;
      }
      // Re-apply in case the file already existed with looser permissions (no-op on Windows).
      await chmod(path, 0o600).catch(() => {});
    },

    async clear() {
      await rm(path, { force: true });
    },
  };
}
