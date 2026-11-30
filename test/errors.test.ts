import { describe, expect, it } from 'vitest';
import { ToolError, isRevisionConflict, mapGoogleError, toToolResult } from '../src/utils/errors.js';
import { createLogger } from '../src/utils/logger.js';
import { redact } from '../src/utils/redact.js';
import { googleApiError, networkError, oauthError } from './helpers.js';

const SECRETS = {
  access: 'ya29.a0AfH6SMBx-very_secret.token-value',
  refresh: '1//0gFAKErefreshTOKENvalue_abc-123',
  code: '4/0AY0e-g7FAKEauthorizationCODE',
  secret: 'GOCSPX-FakeClientSecretValue123',
};

describe('redact', () => {
  it('removes tokens, codes, secrets and bearer headers', () => {
    const text = [
      `access=${SECRETS.access}`,
      `"refresh_token": "${SECRETS.refresh}"`,
      `http://127.0.0.1:5555/?state=s&code=${SECRETS.code}`,
      `client_secret=${SECRETS.secret}`,
      'Authorization: Bearer abc.def.ghi',
      '"code_verifier":"plainverifiervalue"',
    ].join('\n');
    const out = redact(text);
    for (const s of Object.values(SECRETS)) expect(out).not.toContain(s);
    expect(out).not.toContain('abc.def.ghi');
    expect(out).not.toContain('plainverifiervalue');
    expect(out).toContain('[REDACTED');
  });

  it('leaves ordinary text alone', () => {
    expect(redact('Email sent to a@example.com. Message ID 18c2f')).toBe('Email sent to a@example.com. Message ID 18c2f');
  });
});

describe('logger', () => {
  it('writes redacted JSON lines and respects the level', () => {
    const lines: string[] = [];
    const logger = createLogger('info', (l) => lines.push(l));
    logger.debug('hidden');
    logger.info('visible', { note: `token ${SECRETS.refresh}` });
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]!);
    expect(entry.event).toBe('visible');
    expect(lines[0]).not.toContain(SECRETS.refresh);
  });
});

describe('ToolError', () => {
  it('redacts its own message', () => {
    expect(new ToolError('UPSTREAM_ERROR', `bad ${SECRETS.access}`).message).not.toContain(SECRETS.access);
  });

  it('becomes an isError tool result', () => {
    const result = toToolResult(new ToolError('NOT_FOUND', 'No doc'));
    expect(result).toEqual({ isError: true, content: [{ type: 'text', text: 'NOT_FOUND: No doc' }] });
  });
});

describe('mapGoogleError', () => {
  const send = { operation: 'gmail_send', mutation: true } as const;
  const read = { operation: 'docs_get', mutation: false, documentId: 'doc' } as const;

  it('maps revoked/expired grants', () => {
    expect(mapGoogleError(oauthError('invalid_grant'), send).code).toBe('AUTH_REVOKED');
    expect(mapGoogleError(googleApiError(401), read).code).toBe('AUTH_REVOKED');
  });

  it('maps disabled APIs to a setup hint', () => {
    const err = mapGoogleError(googleApiError(403, { reason: 'SERVICE_DISABLED', message: 'Docs API has not been used' }), read);
    expect(err.code).toBe('PERMISSION_DENIED');
    expect(err.message).toMatch(/not enabled/);
  });

  it('distinguishes uncertain mutations from safe reads', () => {
    expect(mapGoogleError(googleApiError(502), send).code).toBe('OUTCOME_UNKNOWN');
    expect(mapGoogleError(googleApiError(502), read).code).toBe('UPSTREAM_UNAVAILABLE');
    expect(mapGoogleError(networkError('ECONNRESET'), send).code).toBe('OUTCOME_UNKNOWN');
    expect(mapGoogleError(networkError('ECONNREFUSED'), send).code).toBe('UPSTREAM_UNAVAILABLE');
  });

  it('never leaks secrets from Google error messages', () => {
    const err = mapGoogleError(googleApiError(400, { message: `bad token ${SECRETS.access}` }), send);
    expect(err.message).not.toContain(SECRETS.access);
  });

  it('passes ToolErrors through unchanged', () => {
    const original = new ToolError('INVALID_INPUT', 'x');
    expect(mapGoogleError(original, send)).toBe(original);
  });
});

describe('isRevisionConflict', () => {
  it('detects precondition failures only', () => {
    expect(isRevisionConflict(googleApiError(400, { apiStatus: 'FAILED_PRECONDITION' }))).toBe(true);
    expect(isRevisionConflict(googleApiError(400, { message: 'Required revision does not match' }))).toBe(true);
    expect(isRevisionConflict(googleApiError(400, { message: 'Invalid requests[0].insertText' }))).toBe(false);
    expect(isRevisionConflict(googleApiError(500))).toBe(false);
  });
});
