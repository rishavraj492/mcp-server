import * as z from 'zod/v4';
import { ToolError } from './errors.js';

/** Limits chosen to stay well inside Gmail / Docs API limits. */
export const LIMITS = {
  maxRecipientsTotal: 100,
  maxSubjectLength: 500,
  maxBodyLength: 500_000,
  maxAppendLength: 100_000,
} as const;

/**
 * Pragmatic email check: plain `local@domain.tld` addresses only (no display
 * names, no IP-literal domains, ASCII only). Rejects CR/LF and commas, so a
 * valid address can never inject extra MIME headers.
 */
const EMAIL_RE =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export function isValidEmail(value: string): boolean {
  if (value.length > 254) return false;
  if (!EMAIL_RE.test(value)) return false;
  const local = value.slice(0, value.lastIndexOf('@'));
  if (local.length > 64) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  return true;
}

/** Google Docs IDs are URL-safe base64-ish strings, typically 44 characters. */
const DOC_ID_RE = /^[A-Za-z0-9_-]{20,128}$/;

/** Control characters that the Docs API silently strips or rejects (tab and newlines are allowed). */
// eslint-disable-next-line no-control-regex
const DOC_FORBIDDEN_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F-]/;

const emailAddress = z
  .string()
  .trim()
  .refine(isValidEmail, { message: 'must be a plain email address like name@example.com' });

const recipientList = (field: string, min: number) =>
  z
    .array(emailAddress)
    .min(min, { message: `${field} must contain at least ${min} address` })
    .max(LIMITS.maxRecipientsTotal);

const nonBlank = (field: string, max: number) =>
  z
    .string()
    .max(max, { message: `${field} must be at most ${max} characters` })
    .refine((s) => s.trim().length > 0, { message: `${field} must not be blank` });

export const sendEmailInputSchema = z
  .strictObject({
    to: recipientList('to', 1).describe('One or more recipient email addresses (plain addresses, e.g. "name@example.com").'),
    subject: nonBlank('subject', LIMITS.maxSubjectLength)
      .refine((s) => !/[\r\n]/.test(s), { message: 'subject must be a single line (no line breaks)' })
      .describe('Email subject line. Must not be blank. Single line.'),
    body: nonBlank('body', LIMITS.maxBodyLength).describe('Plain-text email body. Must not be blank.'),
    cc: recipientList('cc', 0).optional().describe('Optional CC recipient email addresses.'),
    bcc: recipientList('bcc', 0).optional().describe('Optional BCC recipient email addresses.'),
  })
  .superRefine((v, ctx) => {
    const total = v.to.length + (v.cc?.length ?? 0) + (v.bcc?.length ?? 0);
    if (total > LIMITS.maxRecipientsTotal) {
      ctx.addIssue({
        code: 'custom',
        message: `too many recipients in total (${total}); the limit is ${LIMITS.maxRecipientsTotal}`,
      });
    }
  });

export type SendEmailInput = z.infer<typeof sendEmailInputSchema>;

export const appendDocInputSchema = z.strictObject({
  documentId: z
    .string()
    .trim()
    .superRefine((id, ctx) => {
      if (DOC_ID_RE.test(id)) return;
      const looksLikeUrl = /^https?:\/\//i.test(id) || id.includes('/');
      ctx.addIssue({
        code: 'custom',
        message: looksLikeUrl
          ? 'documentId must be the document ID, not a URL. Use only the part of the link between "/d/" and "/edit".'
          : 'documentId is not a valid Google Docs document ID (expected 20-128 letters, digits, "-" or "_").',
      });
    })
    .describe('ID of an existing Google Doc: the part of its URL between "/d/" and "/edit". Not a URL.'),
  text: nonBlank('text', LIMITS.maxAppendLength)
    .refine((s) => !DOC_FORBIDDEN_CHARS_RE.test(s), {
      message: 'text contains control or private-use characters that Google Docs cannot store',
    })
    .describe('Plain text to append to the end of the document. Must not be blank.'),
});

export type AppendDocInput = z.infer<typeof appendDocInputSchema>;

/** Validate with a schema and convert failures into a readable INVALID_INPUT ToolError. */
export function parseOrThrow<S extends z.ZodType>(schema: S, input: unknown): z.infer<S> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const details = result.error.issues
    .map((issue) => {
      const path = issue.path.map((p) => (typeof p === 'number' ? `[${p}]` : `.${String(p)}`)).join('');
      return `${path.replace(/^\./, '') || 'input'}: ${issue.message}`;
    })
    .join('; ');
  throw new ToolError('INVALID_INPUT', `Invalid input — ${details}`);
}
