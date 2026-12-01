import { redact } from './redact.js';

export type ToolErrorCode =
  | 'INVALID_INPUT'
  | 'AUTH_REQUIRED'
  | 'AUTH_REVOKED'
  | 'PERMISSION_DENIED'
  | 'NOT_FOUND'
  | 'RATE_LIMITED'
  | 'UNSUPPORTED_DOCUMENT'
  | 'REVISION_CONFLICT'
  | 'UPSTREAM_UNAVAILABLE'
  | 'UPSTREAM_ERROR'
  | 'OUTCOME_UNKNOWN'
  | 'INTERNAL_ERROR';

/** An error whose message is safe and useful to show to the user / model. */
export class ToolError extends Error {
  readonly code: ToolErrorCode;

  constructor(code: ToolErrorCode, message: string) {
    super(redact(message));
    this.name = 'ToolError';
    this.code = code;
  }
}

export type GoogleOperation = 'gmail_send' | 'gmail_draft' | 'docs_get' | 'docs_append';

export interface MapContext {
  operation: GoogleOperation;
  /**
   * True when the failed call may have changed something on Google's side
   * (sending mail, editing a doc). Ambiguous failures of such calls are
   * reported as OUTCOME_UNKNOWN and are never retried automatically.
   */
  mutation: boolean;
  documentId?: string;
}

/** Network errors that prove the request never reached Google. */
const NOT_SENT_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH']);

const RATE_LIMIT_REASONS = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'quotaExceeded',
  'dailyLimitExceeded',
  'RATE_LIMIT_EXCEEDED',
  'RESOURCE_EXHAUSTED',
]);

const SCOPE_REASONS = new Set(['insufficientPermissions', 'ACCESS_TOKEN_SCOPE_INSUFFICIENT']);

interface GoogleErrorInfo {
  status?: number;
  code?: string;
  apiStatus?: string;
  reasons: string[];
  apiMessage?: string;
  oauthError?: string;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;
}

/** Pull the interesting bits out of a GaxiosError (or anything shaped like one). */
export function inspectGoogleError(err: unknown): GoogleErrorInfo {
  const e = asRecord(err) ?? {};
  const response = asRecord(e.response);
  const data = asRecord(response?.data);
  const info: GoogleErrorInfo = { reasons: [] };

  const status = typeof e.status === 'number' ? e.status : response?.status;
  if (typeof status === 'number') info.status = status;
  if (typeof e.code === 'string') info.code = e.code;

  // OAuth token endpoint errors look like { error: "invalid_grant", error_description: "..." }
  if (typeof data?.error === 'string') info.oauthError = data.error;

  // Google API errors look like { error: { code, message, status, errors: [{ reason }], details: [...] } }
  const apiError = asRecord(data?.error);
  if (apiError) {
    if (typeof apiError.status === 'string') info.apiStatus = apiError.status;
    if (typeof apiError.message === 'string') info.apiMessage = apiError.message;
    if (Array.isArray(apiError.errors)) {
      for (const item of apiError.errors) {
        const reason = asRecord(item)?.reason;
        if (typeof reason === 'string') info.reasons.push(reason);
      }
    }
    if (Array.isArray(apiError.details)) {
      for (const item of apiError.details) {
        const reason = asRecord(item)?.reason;
        if (typeof reason === 'string') info.reasons.push(reason);
      }
    }
  }

  if (!info.oauthError && typeof e.message === 'string' && /invalid_grant/.test(e.message)) {
    info.oauthError = 'invalid_grant';
  }
  return info;
}

/** True when a Docs batchUpdate was rejected because the required revision no longer matches. */
export function isRevisionConflict(err: unknown): boolean {
  const info = inspectGoogleError(err);
  if (info.status !== 400 && info.status !== 409) return false;
  if (info.apiStatus === 'FAILED_PRECONDITION' || info.apiStatus === 'ABORTED') return true;
  return /revision/i.test(info.apiMessage ?? '');
}

function isGmail(ctx: MapContext): boolean {
  return ctx.operation === 'gmail_send' || ctx.operation === 'gmail_draft';
}

function target(ctx: MapContext): string {
  return isGmail(ctx) ? 'Gmail' : 'Google Docs';
}

function uncertainMessage(ctx: MapContext): string {
  if (ctx.operation === 'gmail_draft') {
    return (
      'The connection to Gmail failed after the request was sent, so the draft MAY OR MAY NOT have been created. ' +
      'Check the Drafts folder in Gmail before trying again. It was not retried automatically, to avoid a duplicate draft.'
    );
  }
  return ctx.operation === 'gmail_send'
    ? 'The connection to Gmail failed after the request was sent, so the email MAY OR MAY NOT have been sent. ' +
        'Check the Sent folder in Gmail before trying again. It was not retried automatically, to avoid sending a duplicate.'
    : 'The connection to Google Docs failed after the edit was sent, so the text MAY OR MAY NOT have been appended. ' +
        'Open the document to check before trying again. It was not retried automatically, to avoid duplicating the text.';
}

/**
 * Convert any error thrown while talking to Google into a ToolError with a
 * clear, secret-free message.
 */
export function mapGoogleError(err: unknown, ctx: MapContext): ToolError {
  if (err instanceof ToolError) return err;

  const info = inspectGoogleError(err);
  const svc = target(ctx);
  const detail = info.apiMessage ? ` Google said: ${info.apiMessage}` : '';

  if (info.oauthError === 'invalid_grant' || info.oauthError === 'invalid_client' || info.status === 401) {
    return new ToolError(
      'AUTH_REVOKED',
      'Google rejected the saved authorization (it was revoked, expired, or the OAuth client changed). ' +
        'Run `npm run auth -- --reset` in the server folder, then try again. Nothing was sent or changed.',
    );
  }

  if (info.status === 429 || info.reasons.some((r) => RATE_LIMIT_REASONS.has(r))) {
    return new ToolError('RATE_LIMITED', `${svc} rate limit or quota exceeded. Wait a while and try again.${detail}`);
  }

  if (info.status === 403) {
    if (info.reasons.some((r) => SCOPE_REASONS.has(r))) {
      return new ToolError(
        'PERMISSION_DENIED',
        `The saved authorization is missing the permission ${svc} needs. Run \`npm run auth -- --reset\` and approve all requested permissions.`,
      );
    }
    if (info.reasons.includes('SERVICE_DISABLED') || info.reasons.includes('accessNotConfigured')) {
      return new ToolError(
        'PERMISSION_DENIED',
        `The ${svc} API is not enabled for your Google Cloud project. Enable it in Google Cloud Console and try again.${detail}`,
      );
    }
    return new ToolError(
      'PERMISSION_DENIED',
      isGmail(ctx)
        ? `Gmail refused to ${ctx.operation === 'gmail_draft' ? 'create this draft' : 'send this message'}.${detail}`
        : `The authorized Google account does not have edit access to document "${ctx.documentId ?? ''}".${detail}`,
    );
  }

  if (info.status === 404) {
    return new ToolError(
      'NOT_FOUND',
      isGmail(ctx)
        ? `Gmail returned "not found".${detail}`
        : `No Google Doc with ID "${ctx.documentId ?? ''}" exists or is visible to the authorized account.`,
    );
  }

  if (info.status !== undefined && info.status >= 400 && info.status < 500) {
    return new ToolError('UPSTREAM_ERROR', `${svc} rejected the request (HTTP ${info.status}).${detail}`);
  }

  if (info.status !== undefined && info.status >= 500) {
    return ctx.mutation
      ? new ToolError('OUTCOME_UNKNOWN', uncertainMessage(ctx))
      : new ToolError('UPSTREAM_UNAVAILABLE', `${svc} is temporarily unavailable (HTTP ${info.status}). Try again later.`);
  }

  // No HTTP status: a network-level failure (timeout, reset, DNS...).
  if (info.code && NOT_SENT_CODES.has(info.code)) {
    return new ToolError(
      'UPSTREAM_UNAVAILABLE',
      `Could not reach ${svc} (${info.code}). Check your internet connection. Nothing was sent or changed.`,
    );
  }
  if (info.status === undefined && (info.code !== undefined || isNetworkishError(err))) {
    return ctx.mutation
      ? new ToolError('OUTCOME_UNKNOWN', uncertainMessage(ctx))
      : new ToolError('UPSTREAM_UNAVAILABLE', `Could not reach ${svc}. Check your internet connection and try again.`);
  }

  return new ToolError(
    ctx.mutation ? 'OUTCOME_UNKNOWN' : 'INTERNAL_ERROR',
    ctx.mutation ? uncertainMessage(ctx) : `Unexpected error while calling ${svc}.`,
  );
}

function isNetworkishError(err: unknown): boolean {
  const e = asRecord(err);
  const name = typeof e?.name === 'string' ? e.name : '';
  return name === 'AbortError' || name === 'TimeoutError' || name === 'GaxiosError' || name === 'FetchError';
}

/** Coerce any thrown value into a ToolError (used by tool handlers as a last resort). */
export function toToolError(err: unknown): ToolError {
  if (err instanceof ToolError) return err;
  return new ToolError('INTERNAL_ERROR', 'An unexpected internal error occurred. Check the server logs (stderr) for details.');
}

export interface ToolErrorResult {
  [key: string]: unknown;
  isError: true;
  content: Array<{ type: 'text'; text: string }>;
}

/** Shape a ToolError as an MCP tool result the model can read. */
export function toToolResult(err: ToolError): ToolErrorResult {
  return {
    isError: true,
    content: [{ type: 'text', text: `${err.code}: ${redact(err.message)}` }],
  };
}
