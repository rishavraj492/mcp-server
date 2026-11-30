import type { docs_v1 } from 'googleapis';
import { ToolError, isRevisionConflict, mapGoogleError } from '../utils/errors.js';
import { appendDocInputSchema, parseOrThrow, type AppendDocInput } from '../utils/validation.js';

/**
 * The tiny slice of the Google Docs API client this service uses. The real
 * `docs_v1.Docs` client is adapted to this in index.ts; tests pass a mock.
 */
export interface DocsClient {
  getDocument(
    params: { documentId: string },
    options: { timeout: number },
  ): Promise<{ data: docs_v1.Schema$Document }>;
  batchUpdate(
    params: { documentId: string; requestBody: docs_v1.Schema$BatchUpdateDocumentRequest },
    options: { retry: false; timeout: number },
  ): Promise<{ data: docs_v1.Schema$BatchUpdateDocumentResponse }>;
}

export interface AppendPlan {
  /** UTF-16 index to insert at (just before the body's final newline). */
  insertAt: number;
  /** Exact text sent to insertText (may start with a newline boundary). */
  payload: string;
  /** Whether a "\n" was prepended so the text starts a new paragraph. */
  addedNewline: boolean;
  /** Revision the plan was computed against, used as a write precondition. */
  revisionId?: string;
}

export interface AppendResult {
  [key: string]: unknown;
  documentId: string;
  charactersAppended: number;
  url: string;
}

export const DOCS_TIMEOUT_MS = 30_000;

export function docUrl(documentId: string): string {
  return `https://docs.google.com/document/d/${encodeURIComponent(documentId)}/edit`;
}

/** Normalize Windows/old-Mac line endings to "\n" (Docs paragraph separator). */
export function normalizeText(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/**
 * Work out where and what to insert so `text` lands at the very end of the
 * document body without touching existing content.
 *
 * Google Docs indexes are UTF-16 code units, the same unit as JS `string.length`,
 * so all arithmetic below uses API-provided indexes directly.
 *
 * Every body ends with a paragraph whose last character is a newline that
 * cannot be deleted; we insert immediately before it (endIndex - 1). If that
 * last paragraph already has content, we prepend "\n" so the appended text
 * becomes its own paragraph instead of running into the previous one.
 */
export function computeAppendPlan(document: docs_v1.Schema$Document, text: string): AppendPlan {
  const content = document.body?.content;
  if (!content || content.length === 0) {
    throw new ToolError(
      'UNSUPPORTED_DOCUMENT',
      'The document body could not be read (no body content was returned). Only standard documents are supported.',
    );
  }
  const last = content[content.length - 1];
  if (!last?.paragraph) {
    throw new ToolError(
      'UNSUPPORTED_DOCUMENT',
      'The document body does not end with a normal paragraph (it may end with a table or other structure), ' +
        'so the end position could not be determined safely. Nothing was changed.',
    );
  }
  const endIndex = last.endIndex;
  if (typeof endIndex !== 'number' || !Number.isInteger(endIndex) || endIndex < 2) {
    throw new ToolError(
      'UNSUPPORTED_DOCUMENT',
      'The document body has missing or invalid position information. Nothing was changed.',
    );
  }

  const insertAt = endIndex - 1;
  const startIndex = typeof last.startIndex === 'number' ? last.startIndex : undefined;
  let lastParagraphHasContent: boolean;
  if (startIndex !== undefined) {
    lastParagraphHasContent = endIndex - startIndex > 1;
  } else {
    const paragraphText = (last.paragraph.elements ?? []).map((el) => el.textRun?.content ?? '').join('');
    lastParagraphHasContent = paragraphText.replace(/\n$/, '').length > 0;
  }

  const normalized = normalizeText(text);
  const addedNewline = lastParagraphHasContent;
  const plan: AppendPlan = {
    insertAt,
    payload: addedNewline ? `\n${normalized}` : normalized,
    addedNewline,
  };
  if (document.revisionId) plan.revisionId = document.revisionId;
  return plan;
}

/** Number of user-visible characters (Unicode code points) in a string. */
export function countCodePoints(text: string): number {
  let n = 0;
  for (const _ of text) n++;
  return n;
}

/**
 * Append text to the end of an existing Google Doc.
 *
 * - Uses only an `insertText` request — never deletes or replaces content.
 * - Uses the fetched revision as a write precondition. If the document changed
 *   in between (a definite "not applied" rejection) it refetches and retries
 *   ONCE; a second conflict is reported as REVISION_CONFLICT.
 * - Any ambiguous failure of the write is reported as OUTCOME_UNKNOWN and is
 *   never retried, so text is never appended twice.
 */
export async function appendText(
  client: DocsClient,
  rawInput: AppendDocInput,
  options: { timeoutMs?: number } = {},
): Promise<AppendResult> {
  const input = parseOrThrow(appendDocInputSchema, rawInput);
  const { documentId } = input;
  const timeout = options.timeoutMs ?? DOCS_TIMEOUT_MS;
  const MAX_ATTEMPTS = 2;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let document: docs_v1.Schema$Document;
    try {
      // Without includeTabsContent, Docs returns the first (default) tab in `body`,
      // and an insert location without tabId targets that same tab.
      document = (await client.getDocument({ documentId }, { timeout })).data;
    } catch (err) {
      throw mapGoogleError(err, { operation: 'docs_get', mutation: false, documentId });
    }

    const plan = computeAppendPlan(document, input.text);
    const requestBody: docs_v1.Schema$BatchUpdateDocumentRequest = {
      requests: [{ insertText: { location: { index: plan.insertAt }, text: plan.payload } }],
    };
    if (plan.revisionId) requestBody.writeControl = { requiredRevisionId: plan.revisionId };

    try {
      await client.batchUpdate({ documentId, requestBody }, { retry: false, timeout });
    } catch (err) {
      if (plan.revisionId && isRevisionConflict(err)) {
        if (attempt < MAX_ATTEMPTS) continue; // rejected without applying: safe to recompute once
        throw new ToolError(
          'REVISION_CONFLICT',
          'The document was edited by someone else while appending, twice in a row. Nothing was appended. Try again in a moment.',
        );
      }
      throw mapGoogleError(err, { operation: 'docs_append', mutation: true, documentId });
    }

    return {
      documentId,
      charactersAppended: countCodePoints(normalizeText(input.text)),
      url: docUrl(documentId),
    };
  }
  // Unreachable: the loop either returns or throws.
  throw new ToolError('INTERNAL_ERROR', 'Append loop ended unexpectedly.');
}
