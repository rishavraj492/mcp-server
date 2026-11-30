import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { parseLogLevel, type LogLevel } from './utils/logger.js';

export const APP_DIR_NAME = 'gmail-docs-mcp';

/**
 * Google credentials supplied directly through environment variables. Used
 * by the remote (Vercel) deployment, where there is no local file system for
 * credentials.json / token.json.
 */
export interface EnvGoogleCredentials {
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
  /** Space-separated scopes the refresh token was granted. */
  grantedScopes?: string;
}

export interface AppConfig {
  /** Path to the Desktop-app OAuth client JSON (undefined if not configured). */
  clientFile?: string;
  /** Path of the local refresh-token file. */
  tokenFile: string;
  /** Credentials from env vars; when present they take precedence over the files. */
  envCredentials: EnvGoogleCredentials;
  logLevel: LogLevel;
}

/** Per-user config directory for this app, following each OS's convention. */
export function defaultConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  if (platform === 'win32') {
    return join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), APP_DIR_NAME);
  }
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', APP_DIR_NAME);
  }
  const xdg = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(home, '.config');
  return join(xdg, APP_DIR_NAME);
}

function nonEmpty(value: string | undefined): string | undefined {
  const v = value?.trim();
  return v ? v : undefined;
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): AppConfig {
  const clientFile = nonEmpty(env.GOOGLE_OAUTH_CLIENT_FILE);
  // Either name sets the token location; GMAIL_DOCS_MCP_TOKEN_FILE wins if both are set.
  const tokenOverride = nonEmpty(env.GMAIL_DOCS_MCP_TOKEN_FILE) ?? nonEmpty(env.GOOGLE_OAUTH_TOKEN_PATH);

  const envCredentials: EnvGoogleCredentials = {};
  const clientId = nonEmpty(env.GOOGLE_OAUTH_CLIENT_ID);
  const clientSecret = nonEmpty(env.GOOGLE_OAUTH_CLIENT_SECRET);
  const refreshToken = nonEmpty(env.GOOGLE_REFRESH_TOKEN);
  const grantedScopes = nonEmpty(env.GOOGLE_GRANTED_SCOPES);
  if (clientId) envCredentials.clientId = clientId;
  if (clientSecret) envCredentials.clientSecret = clientSecret;
  if (refreshToken) envCredentials.refreshToken = refreshToken;
  if (grantedScopes) envCredentials.grantedScopes = grantedScopes;

  const config: AppConfig = {
    tokenFile: tokenOverride ? resolve(tokenOverride) : join(defaultConfigDir(env, platform, home), 'token.json'),
    envCredentials,
    logLevel: parseLogLevel(env.LOG_LEVEL),
  };
  if (clientFile) config.clientFile = resolve(clientFile);
  return config;
}

/** Settings for the remote HTTP (Vercel) entry point. */
export interface HttpConfig {
  /** Accepted bearer tokens (several allowed so they can be rotated without downtime). */
  authTokens: string[];
  /** Hostnames allowed in a browser `Origin` header. Empty = reject every request that sends Origin. */
  allowedOrigins: string[];
  /** Maximum accepted request body, in bytes. */
  maxBodyBytes: number;
}

export const MIN_AUTH_TOKEN_LENGTH = 32;
export const DEFAULT_MAX_BODY_BYTES = 1_048_576; // 1 MB

function splitList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function loadHttpConfig(env: NodeJS.ProcessEnv = process.env): HttpConfig {
  const maxBody = Number.parseInt(env.MCP_MAX_BODY_BYTES ?? '', 10);
  return {
    authTokens: splitList(env.MCP_AUTH_TOKENS),
    allowedOrigins: splitList(env.MCP_ALLOWED_ORIGINS),
    maxBodyBytes: Number.isFinite(maxBody) && maxBody > 0 ? maxBody : DEFAULT_MAX_BODY_BYTES,
  };
}
