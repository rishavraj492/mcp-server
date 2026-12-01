import { ToolError, mapGoogleError } from '../utils/errors.js';
import { parseOrThrow, sendEmailInputSchema, type SendEmailInput } from '../utils/validation.js';

/**
 * The tiny slice of the Gmail API client this service uses. The real
 * `gmail_v1.Gmail` client is adapted to this in index.ts; tests pass a mock.
 */
export interface GmailClient {
  sendRawMessage(
    params: { userId: 'me'; requestBody: { raw: string } },
    options: { retry: false; timeout: number },
  ): Promise<{ data: { id?: string | null; threadId?: string | null } }>;
  /** users.drafts.create: saves a draft in the Drafts folder. Never sends anything. */
  createDraft(
    params: { userId: 'me'; requestBody: { message: { raw: string } } },
    options: { retry: false; timeout: number },
  ): Promise<{
    data: { id?: string | null; message?: { id?: string | null; threadId?: string | null } | null };
  }>;
}

export interface CreateDraftResult {
  [key: string]: unknown;
  draftId: string;
  messageId?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
}

export interface SendEmailResult {
  [key: string]: unknown;
  messageId: string;
  threadId?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
}

export const SEND_TIMEOUT_MS = 30_000;

/** Remove case-insensitive duplicates while keeping the first spelling and order. */
function dedupe(list: readonly string[] | undefined): string[] | undefined {
  if (!list || list.length === 0) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const addr of list) {
    const key = addr.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(addr);
    }
  }
  return out;
}

const PRINTABLE_ASCII_RE = /^[\x20-\x7E]*$/;

/**
 * Encode a header value. Plain ASCII is used as-is; anything else becomes one
 * or more RFC 2047 "B" encoded-words (each <= 75 chars), folded onto
 * continuation lines. Characters are never split across encoded-words.
 */
export function encodeHeaderValue(value: string): string {
  if (PRINTABLE_ASCII_RE.test(value)) return value;
  const MAX_BYTES_PER_WORD = 45; // 45 bytes -> 60 base64 chars -> 72-char encoded-word
  const words: string[] = [];
  let chunk = '';
  let chunkBytes = 0;
  for (const ch of value) {
    const bytes = Buffer.byteLength(ch, 'utf8');
    if (chunkBytes + bytes > MAX_BYTES_PER_WORD && chunk) {
      words.push(chunk);
      chunk = '';
      chunkBytes = 0;
    }
    chunk += ch;
    chunkBytes += bytes;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join('\r\n ');
}

/** Build an address header, folding long lists onto continuation lines. */
function addressHeader(name: string, addresses: readonly string[]): string {
  let out = `${name}: `;
  let lineLength = out.length;
  addresses.forEach((addr, i) => {
    const piece = i === addresses.length - 1 ? addr : `${addr},`;
    if (i > 0) {
      if (lineLength + 1 + piece.length > 76) {
        out += '\r\n ';
        lineLength = 1;
      } else {
        out += ' ';
        lineLength += 1;
      }
    }
    out += piece;
    lineLength += piece.length;
  });
  return out;
}

function wrapBase64(b64: string, width = 76): string {
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += width) lines.push(b64.slice(i, i + width));
  return lines.join('\r\n');
}

export interface MimeParts {
  to: readonly string[];
  cc?: readonly string[] | undefined;
  bcc?: readonly string[] | undefined;
  subject: string;
  body: string;
}

/**
 * Build an RFC 5322 / MIME plain-text message (CRLF line endings).
 * `From` is omitted: Gmail fills it in with the authorized account.
 * `Bcc` is included so Gmail delivers to those recipients; Gmail removes it
 * from the copies other recipients receive.
 */
export function buildMimeMessage(parts: MimeParts): string {
  if (/[\r\n]/.test(parts.subject)) {
    throw new ToolError('INVALID_INPUT', 'subject must be a single line (no line breaks)');
  }
  const headers: string[] = [addressHeader('To', parts.to)];
  if (parts.cc && parts.cc.length > 0) headers.push(addressHeader('Cc', parts.cc));
  if (parts.bcc && parts.bcc.length > 0) headers.push(addressHeader('Bcc', parts.bcc));
  headers.push(`Subject: ${encodeHeaderValue(parts.subject)}`);
  headers.push('MIME-Version: 1.0');
  headers.push('Content-Type: text/plain; charset="UTF-8"');
  headers.push('Content-Transfer-Encoding: base64');

  const normalizedBody = parts.body.replace(/\r\n|\r|\n/g, '\r\n');
  const encodedBody = wrapBase64(Buffer.from(normalizedBody, 'utf8').toString('base64'));
  return `${headers.join('\r\n')}\r\n\r\n${encodedBody}\r\n`;
}

/** Gmail's `raw` field: base64url without padding. */
export function toBase64Url(message: string): string {
  return Buffer.from(message, 'utf8').toString('base64url');
}

/**
 * Send ONE plain-text email. Validates first; makes exactly one API call;
 * never retries (an ambiguous failure is reported as OUTCOME_UNKNOWN).
 */
export async function sendEmail(
  client: GmailClient,
  rawInput: SendEmailInput,
  options: { timeoutMs?: number } = {},
): Promise<SendEmailResult> {
  const input = parseOrThrow(sendEmailInputSchema, rawInput);
  const to = dedupe(input.to) ?? [];
  const cc = dedupe(input.cc);
  const bcc = dedupe(input.bcc);

  const raw = toBase64Url(buildMimeMessage({ to, cc, bcc, subject: input.subject, body: input.body }));

  let data: { id?: string | null; threadId?: string | null };
  try {
    const response = await client.sendRawMessage(
      { userId: 'me', requestBody: { raw } },
      { retry: false, timeout: options.timeoutMs ?? SEND_TIMEOUT_MS },
    );
    data = response.data;
  } catch (err) {
    throw mapGoogleError(err, { operation: 'gmail_send', mutation: true });
  }

  if (!data.id) {
    throw new ToolError(
      'OUTCOME_UNKNOWN',
      'Gmail accepted the request but did not return a message ID, so delivery could not be confirmed. ' +
        'Check the Sent folder in Gmail before trying again.',
    );
  }

  const result: SendEmailResult = { messageId: data.id, to };
  if (data.threadId) result.threadId = data.threadId;
  if (cc) result.cc = cc;
  if (bcc) result.bcc = bcc;
  return result;
}

/**
 * Create ONE plain-text draft in the authorized account's Drafts folder. It is
 * never sent. Same validation and MIME building as sendEmail; exactly one API
 * call; never retried (an ambiguous failure is reported as OUTCOME_UNKNOWN).
 */
export async function createDraft(
  client: GmailClient,
  rawInput: SendEmailInput,
  options: { timeoutMs?: number } = {},
): Promise<CreateDraftResult> {
  const input = parseOrThrow(sendEmailInputSchema, rawInput);
  const to = dedupe(input.to) ?? [];
  const cc = dedupe(input.cc);
  const bcc = dedupe(input.bcc);

  const raw = toBase64Url(buildMimeMessage({ to, cc, bcc, subject: input.subject, body: input.body }));

  let data: { id?: string | null; message?: { id?: string | null; threadId?: string | null } | null };
  try {
    const response = await client.createDraft(
      { userId: 'me', requestBody: { message: { raw } } },
      { retry: false, timeout: options.timeoutMs ?? SEND_TIMEOUT_MS },
    );
    data = response.data;
  } catch (err) {
    throw mapGoogleError(err, { operation: 'gmail_draft', mutation: true });
  }

  if (!data.id) {
    throw new ToolError(
      'OUTCOME_UNKNOWN',
      'Gmail accepted the request but did not return a draft ID, so the draft could not be confirmed. ' +
        'Check the Drafts folder in Gmail before trying again.',
    );
  }

  const result: CreateDraftResult = { draftId: data.id, to };
  if (data.message?.id) result.messageId = data.message.id;
  if (cc) result.cc = cc;
  if (bcc) result.bcc = bcc;
  return result;
}
