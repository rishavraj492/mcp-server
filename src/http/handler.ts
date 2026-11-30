/**
 * Remote MCP entry point: a Web-standard `fetch(Request) => Response` handler
 * for Streamable HTTP, used by the Vercel Function in api/mcp.js.
 *
 * Every request passes these gates, in order, before reaching MCP:
 *   1. method must be POST                       -> 405
 *   2. browser Origin must be allow-listed       -> 403
 *   3. server must have auth tokens configured   -> 503 (fail closed)
 *   4. valid `Authorization: Bearer <token>`     -> 401
 *   5. body must be <= MCP_MAX_BODY_BYTES        -> 413
 *
 * Request headers and bodies are never logged.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createMcpHandler, originValidationResponse, type McpHttpHandler } from '@modelcontextprotocol/server';
import { createAuthProvider } from '../auth/googleAuth.js';
import { loadConfig, loadHttpConfig, MIN_AUTH_TOKEN_LENGTH, type HttpConfig } from '../config.js';
import { createGoogleDeps } from '../googleDeps.js';
import { createServer } from '../server.js';
import type { ToolDeps } from '../tools/deps.js';
import { createLogger, type Logger } from '../utils/logger.js';

export type FetchHandler = (request: Request) => Promise<Response>;

export interface FetchHandlerOptions {
  http: HttpConfig;
  deps: ToolDeps;
  logger: Logger;
}

const REALM = 'gmail-docs-mcp';

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Constant-time check of a presented token against every configured token.
 * Comparing SHA-256 digests keeps lengths equal, so timing reveals nothing
 * about the expected token's length or content.
 */
export function isAuthorized(authorizationHeader: string | null, expectedDigests: readonly Buffer[]): boolean {
  if (!authorizationHeader) return false;
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(authorizationHeader);
  if (!match?.[1]) return false;
  const presented = digest(match[1]);
  let ok = false;
  for (const expected of expectedDigests) {
    // No early exit: always compare against every token.
    if (timingSafeEqual(presented, expected)) ok = true;
  }
  return ok;
}

class BodyTooLargeError extends Error {}

/** Read the request body, refusing to buffer more than `limit` bytes. */
async function readBodyWithLimit(request: Request, limit: number): Promise<Uint8Array> {
  const declared = Number.parseInt(request.headers.get('content-length') ?? '', 10);
  if (Number.isFinite(declared) && declared > limit) throw new BodyTooLargeError();
  if (!request.body) return new Uint8Array(0);

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw new BodyTooLargeError();
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export function createFetchHandler(options: FetchHandlerOptions): FetchHandler & { mcp: McpHttpHandler } {
  const { http, deps, logger } = options;

  const validTokens = http.authTokens.filter((t) => t.length >= MIN_AUTH_TOKEN_LENGTH);
  if (validTokens.length < http.authTokens.length) {
    logger.warn('http.auth_token_too_short_ignored', {
      ignored: http.authTokens.length - validTokens.length,
      minLength: MIN_AUTH_TOKEN_LENGTH,
    });
  }
  const expectedDigests = validTokens.map(digest);

  // Built once per instance and reused by warm invocations. Stateless by
  // default: every MCP request gets a fresh server instance from the factory.
  const mcp = createMcpHandler(() => createServer(deps), {
    onerror: (error) => logger.warn('mcp.handler_error', { message: error.message }),
  });

  const handle = async (request: Request): Promise<Response> => {
    if (request.method !== 'POST') {
      return jsonResponse(405, { error: 'method_not_allowed', message: 'Use POST for MCP requests.' }, { Allow: 'POST' });
    }

    const originRejected = originValidationResponse(request, http.allowedOrigins);
    if (originRejected) return originRejected;

    if (expectedDigests.length === 0) {
      logger.error('http.not_configured', { hint: `Set MCP_AUTH_TOKENS (each at least ${MIN_AUTH_TOKEN_LENGTH} characters).` });
      return jsonResponse(503, { error: 'server_not_configured', message: 'This MCP server has no access token configured.' });
    }

    const authorization = request.headers.get('authorization');
    if (!isAuthorized(authorization, expectedDigests)) {
      logger.warn('auth.rejected', { reason: authorization ? 'invalid_token' : 'missing_token' });
      const challenge = authorization ? `Bearer realm="${REALM}", error="invalid_token"` : `Bearer realm="${REALM}"`;
      return jsonResponse(401, { error: 'unauthorized', message: 'A valid bearer token is required.' }, {
        'WWW-Authenticate': challenge,
      });
    }

    let body: Uint8Array;
    try {
      body = await readBodyWithLimit(request, http.maxBodyBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return jsonResponse(413, { error: 'payload_too_large', message: `Request body exceeds ${http.maxBodyBytes} bytes.` });
      }
      throw err;
    }

    const forwarded = new Request(request.url, { method: 'POST', headers: request.headers, body });
    return mcp.fetch(forwarded);
  };

  const fetchHandler = async (request: Request): Promise<Response> => {
    const started = Date.now();
    let status = 500;
    try {
      const response = await handle(request);
      status = response.status;
      return response;
    } catch (err) {
      logger.error('http.unhandled_error', { message: err instanceof Error ? err.message : String(err) });
      return jsonResponse(500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal server error' } });
    } finally {
      logger.info('http.request', { method: request.method, status, durationMs: Date.now() - started });
    }
  };

  return Object.assign(fetchHandler, { mcp });
}

let defaultHandler: FetchHandler | undefined;

/**
 * Handler configured from process.env, created on first use and reused while
 * the serverless instance stays warm. This is what api/mcp.js exports.
 */
export async function fetchHandler(request: Request): Promise<Response> {
  if (!defaultHandler) {
    const config = loadConfig();
    const logger = createLogger(config.logLevel);
    const auth = createAuthProvider(config, logger);
    defaultHandler = createFetchHandler({ http: loadHttpConfig(), deps: createGoogleDeps(auth, logger), logger });
    logger.info('server.started', { transport: 'http' });
  }
  return defaultHandler(request);
}
