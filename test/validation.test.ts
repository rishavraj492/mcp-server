import { describe, expect, it } from 'vitest';
import { ToolError } from '../src/utils/errors.js';
import {
  appendDocInputSchema,
  isValidEmail,
  parseOrThrow,
  sendEmailInputSchema,
} from '../src/utils/validation.js';

const DOC_ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd';

describe('isValidEmail', () => {
  it.each(['a@example.com', 'first.last+tag@sub.example.co.uk', "o'brien@example.org"])('accepts %s', (v) => {
    expect(isValidEmail(v)).toBe(true);
  });

  it.each([
    '',
    'plainaddress',
    '@example.com',
    'a@b',
    'a@@example.com',
    'Name <a@example.com>',
    'a@example.com, b@example.com',
    'a@example.com\r\nBcc: evil@example.com',
    '.a@example.com',
    'a..b@example.com',
    `${'x'.repeat(65)}@example.com`,
  ])('rejects %j', (v) => {
    expect(isValidEmail(v)).toBe(false);
  });
});

describe('sendEmailInputSchema', () => {
  const valid = { to: ['a@example.com'], subject: 'Hello', body: 'Hi there' };

  it('accepts a minimal valid request', () => {
    expect(sendEmailInputSchema.safeParse(valid).success).toBe(true);
  });

  it('rejects empty to, blank subject/body, bad addresses, and unknown keys', () => {
    expect(sendEmailInputSchema.safeParse({ ...valid, to: [] }).success).toBe(false);
    expect(sendEmailInputSchema.safeParse({ ...valid, subject: '   ' }).success).toBe(false);
    expect(sendEmailInputSchema.safeParse({ ...valid, body: '\n\t ' }).success).toBe(false);
    expect(sendEmailInputSchema.safeParse({ ...valid, cc: ['nope'] }).success).toBe(false);
    expect(sendEmailInputSchema.safeParse({ ...valid, bcc: ['x@example.com', 'bad@'] }).success).toBe(false);
    expect(sendEmailInputSchema.safeParse({ ...valid, html: '<b>x</b>' }).success).toBe(false);
    const { subject: _s, ...noSubject } = valid;
    expect(sendEmailInputSchema.safeParse(noSubject).success).toBe(false);
  });

  it('rejects header injection via subject', () => {
    expect(sendEmailInputSchema.safeParse({ ...valid, subject: 'Hi\r\nBcc: evil@example.com' }).success).toBe(false);
    expect(sendEmailInputSchema.safeParse({ ...valid, subject: 'Hi\nthere' }).success).toBe(false);
  });

  it('rejects more than 100 recipients in total', () => {
    const many = Array.from({ length: 60 }, (_, i) => `u${i}@example.com`);
    expect(sendEmailInputSchema.safeParse({ ...valid, to: many, cc: many }).success).toBe(false);
  });
});

describe('appendDocInputSchema', () => {
  it('accepts a document ID and text', () => {
    expect(appendDocInputSchema.safeParse({ documentId: DOC_ID, text: 'hello' }).success).toBe(true);
  });

  it('rejects URLs with a helpful message', () => {
    const r = appendDocInputSchema.safeParse({
      documentId: `https://docs.google.com/document/d/${DOC_ID}/edit`,
      text: 'x',
    });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toMatch(/not a URL/);
  });

  it('rejects invalid IDs, blank text and control characters', () => {
    expect(appendDocInputSchema.safeParse({ documentId: 'short', text: 'x' }).success).toBe(false);
    expect(appendDocInputSchema.safeParse({ documentId: 'has spaces in it but is long enough', text: 'x' }).success).toBe(false);
    expect(appendDocInputSchema.safeParse({ documentId: DOC_ID, text: '' }).success).toBe(false);
    expect(appendDocInputSchema.safeParse({ documentId: DOC_ID, text: '  \n ' }).success).toBe(false);
    expect(appendDocInputSchema.safeParse({ documentId: DOC_ID, text: 'bell\u0007' }).success).toBe(false);
    expect(appendDocInputSchema.safeParse({ documentId: DOC_ID, text: 'tab\tand\nnewline' }).success).toBe(true);
  });
});

describe('parseOrThrow', () => {
  it('throws INVALID_INPUT naming the bad field', () => {
    try {
      parseOrThrow(sendEmailInputSchema, { to: ['a@example.com', 'bad'], subject: 's', body: 'b' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ToolError);
      expect((err as ToolError).code).toBe('INVALID_INPUT');
      expect((err as ToolError).message).toContain('to[1]');
    }
  });
});
