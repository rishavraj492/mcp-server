import { describe, expect, it, vi } from 'vitest';
import {
  buildMimeMessage,
  encodeHeaderValue,
  sendEmail,
  toBase64Url,
  type GmailClient,
} from '../src/services/gmailService.js';
import { ToolError } from '../src/utils/errors.js';
import { googleApiError, networkError, oauthError, timeoutError } from './helpers.js';

function mockGmail(impl?: GmailClient['sendRawMessage']) {
  const sendRawMessage = vi.fn<GmailClient['sendRawMessage']>(
    impl ?? (async () => ({ data: { id: 'msg-123', threadId: 'thr-456' } })),
  );
  const createDraft = vi.fn<GmailClient['createDraft']>(async () => ({ data: { id: 'r-1' } }));
  return { client: { sendRawMessage, createDraft } satisfies GmailClient, sendRawMessage };
}

/** Decode Gmail's base64url `raw` back to the MIME text. */
function decodeRaw(raw: string): string {
  return Buffer.from(raw, 'base64url').toString('utf8');
}

function parseMime(mime: string) {
  const [head, ...rest] = mime.split('\r\n\r\n');
  const unfolded = (head ?? '').replace(/\r\n[ \t]/g, ' ');
  const headers = new Map<string, string>();
  for (const line of unfolded.split('\r\n')) {
    const i = line.indexOf(':');
    headers.set(line.slice(0, i).toLowerCase(), line.slice(i + 1).trim());
  }
  const body = Buffer.from(rest.join('\r\n\r\n').replace(/\r\n/g, ''), 'base64').toString('utf8');
  return { headers, body };
}

async function expectToolError(p: Promise<unknown>, code: string): Promise<ToolError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe(code);
    return err as ToolError;
  }
  throw new Error(`expected ToolError ${code}`);
}

describe('buildMimeMessage', () => {
  it('builds a plain-text UTF-8 message with CRLF line endings', () => {
    const mime = buildMimeMessage({ to: ['a@example.com'], subject: 'Hi', body: 'line1\nline2' });
    const { headers, body } = parseMime(mime);
    expect(headers.get('to')).toBe('a@example.com');
    expect(headers.get('subject')).toBe('Hi');
    expect(headers.get('mime-version')).toBe('1.0');
    expect(headers.get('content-type')).toBe('text/plain; charset="UTF-8"');
    expect(headers.get('content-transfer-encoding')).toBe('base64');
    expect(headers.has('from')).toBe(false);
    expect(body).toBe('line1\r\nline2');
    expect(mime).not.toMatch(/[^\r]\n/);
  });

  it('RFC 2047-encodes non-ASCII subjects without splitting characters', () => {
    const subject = 'Grüße 👋 ' + 'é'.repeat(40);
    const encoded = encodeHeaderValue(subject);
    const words = encoded.split('\r\n ');
    expect(words.length).toBeGreaterThan(1);
    for (const w of words) {
      expect(w.length).toBeLessThanOrEqual(75);
      expect(w).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
    }
    const decoded = words.map((w) => Buffer.from(w.slice(10, -2), 'base64').toString('utf8')).join('');
    expect(decoded).toBe(subject);
  });

  it('folds long recipient lists', () => {
    const to = Array.from({ length: 10 }, (_, i) => `recipient-number-${i}@example.com`);
    const mime = buildMimeMessage({ to, subject: 's', body: 'b' });
    for (const line of mime.split('\r\n')) expect(line.length).toBeLessThanOrEqual(998);
    expect(parseMime(mime).headers.get('to')!.split(/,\s*/)).toEqual(to);
  });

  it('refuses a subject with line breaks (header injection)', () => {
    expect(() => buildMimeMessage({ to: ['a@example.com'], subject: 'x\r\nBcc: e@x.com', body: 'b' })).toThrow(ToolError);
  });
});

describe('toBase64Url', () => {
  it('uses the URL-safe alphabet without padding', () => {
    const encoded = toBase64Url('ÿþý>>>???');
    expect(encoded).not.toMatch(/[+/=]/);
    expect(Buffer.from(encoded, 'base64url').toString('utf8')).toBe('ÿþý>>>???');
  });
});

describe('sendEmail', () => {
  it('sends one encoded message with userId "me" and no automatic retry', async () => {
    const { client, sendRawMessage } = mockGmail();
    const result = await sendEmail(client, {
      to: ['a@example.com', 'b@example.com'],
      cc: ['c@example.com'],
      bcc: ['d@example.com'],
      subject: 'Status update',
      body: 'All good. ✅',
    });

    expect(sendRawMessage).toHaveBeenCalledTimes(1);
    const [params, options] = sendRawMessage.mock.calls[0]!;
    expect(params.userId).toBe('me');
    expect(options.retry).toBe(false);
    expect(params.requestBody.raw).not.toMatch(/[+/=]/);

    const { headers, body } = parseMime(decodeRaw(params.requestBody.raw));
    expect(headers.get('to')).toBe('a@example.com, b@example.com');
    expect(headers.get('cc')).toBe('c@example.com');
    expect(headers.get('bcc')).toBe('d@example.com');
    expect(headers.get('subject')).toBe('Status update');
    expect(body).toBe('All good. ✅');

    expect(result).toEqual({
      messageId: 'msg-123',
      threadId: 'thr-456',
      to: ['a@example.com', 'b@example.com'],
      cc: ['c@example.com'],
      bcc: ['d@example.com'],
    });
    expect(JSON.stringify(result)).not.toMatch(/token/i);
  });

  it('omits Cc/Bcc headers when not provided and removes duplicate addresses', async () => {
    const { client, sendRawMessage } = mockGmail(async () => ({ data: { id: 'm1' } }));
    const result = await sendEmail(client, { to: ['A@example.com', 'a@example.com'], subject: 's', body: 'b' });
    const { headers } = parseMime(decodeRaw(sendRawMessage.mock.calls[0]![0].requestBody.raw));
    expect(headers.has('cc')).toBe(false);
    expect(headers.has('bcc')).toBe(false);
    expect(result).toEqual({ messageId: 'm1', to: ['A@example.com'] });
  });

  it.each([
    [{ to: [], subject: 's', body: 'b' }],
    [{ to: ['a@example.com'], subject: '', body: 'b' }],
    [{ to: ['a@example.com'], subject: 's', body: '   ' }],
    [{ to: ['not-an-email'], subject: 's', body: 'b' }],
    [{ to: ['a@example.com'], cc: ['bad'], subject: 's', body: 'b' }],
  ])('rejects invalid input before calling the API: %j', async (input) => {
    const { client, sendRawMessage } = mockGmail();
    await expectToolError(sendEmail(client, input as never), 'INVALID_INPUT');
    expect(sendRawMessage).not.toHaveBeenCalled();
  });

  it.each([
    [googleApiError(400, { message: 'Invalid To header' }), 'UPSTREAM_ERROR'],
    [googleApiError(403, { reason: 'insufficientPermissions' }), 'PERMISSION_DENIED'],
    [googleApiError(429, { reason: 'rateLimitExceeded' }), 'RATE_LIMITED'],
    [googleApiError(403, { reason: 'dailyLimitExceeded' }), 'RATE_LIMITED'],
    [oauthError('invalid_grant'), 'AUTH_REVOKED'],
    [networkError('ENOTFOUND'), 'UPSTREAM_UNAVAILABLE'],
  ])('maps Google errors to clear tool errors (%#)', async (error, code) => {
    const { client, sendRawMessage } = mockGmail(async () => {
      throw error;
    });
    await expectToolError(sendEmail(client, { to: ['a@example.com'], subject: 's', body: 'b' }), code);
    expect(sendRawMessage).toHaveBeenCalledTimes(1);
  });

  it.each([[timeoutError()], [networkError('ECONNRESET')], [googleApiError(503)], [googleApiError(500)]])(
    'reports an uncertain outcome and does NOT retry (%#)',
    async (error) => {
      const { client, sendRawMessage } = mockGmail(async () => {
        throw error;
      });
      const err = await expectToolError(
        sendEmail(client, { to: ['a@example.com'], subject: 's', body: 'b' }),
        'OUTCOME_UNKNOWN',
      );
      expect(err.message).toMatch(/Sent folder/);
      expect(sendRawMessage).toHaveBeenCalledTimes(1);
    },
  );

  it('treats a success response without a message ID as uncertain', async () => {
    const { client } = mockGmail(async () => ({ data: {} }));
    await expectToolError(sendEmail(client, { to: ['a@example.com'], subject: 's', body: 'b' }), 'OUTCOME_UNKNOWN');
  });
});
