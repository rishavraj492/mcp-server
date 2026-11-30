import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { appendText } from '../services/docsService.js';
import { toToolError, toToolResult } from '../utils/errors.js';
import { appendDocInputSchema } from '../utils/validation.js';
import type { ToolDeps } from './deps.js';

export const APPEND_DOC_TOOL = 'google_docs_append_text';

const outputSchema = z.object({
  documentId: z.string(),
  charactersAppended: z.number(),
  url: z.string(),
});

export function registerAppendDocTool(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    APPEND_DOC_TOOL,
    {
      title: 'Append text to a Google Doc',
      description:
        'Appends plain text to the END of an existing Google Doc, as a new paragraph. ' +
        'It never deletes, replaces, or reformats existing content, and never creates a new document. ' +
        'Requires the document ID (the part of the URL between "/d/" and "/edit"), not a URL — ' +
        'never guess an ID. The change is applied immediately. Do not call it again to "retry" after an uncertain result — ' +
        'ask the user to check the document first, or the text may be duplicated.',
      inputSchema: appendDocInputSchema,
      outputSchema,
      annotations: {
        title: 'Append text to a Google Doc',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input) => {
      const started = Date.now();
      try {
        const docs = await deps.getDocs();
        const result = await appendText(docs, input);
        deps.logger.info('tool.success', {
          tool: APPEND_DOC_TOOL,
          charactersAppended: result.charactersAppended,
          durationMs: Date.now() - started,
        });
        return {
          content: [
            {
              type: 'text' as const,
              text:
                `Appended ${result.charactersAppended} characters to the end of the document ` +
                `(as a new paragraph where needed). Open it: ${result.url}`,
            },
          ],
          structuredContent: result,
        };
      } catch (err) {
        const toolError = toToolError(err);
        if (toolError.code === 'AUTH_REVOKED') deps.onAuthRevoked();
        deps.logger[toolError.code === 'INTERNAL_ERROR' ? 'error' : 'warn']('tool.error', {
          tool: APPEND_DOC_TOOL,
          code: toolError.code,
          durationMs: Date.now() - started,
          ...(toolError.code === 'INTERNAL_ERROR' && err instanceof Error ? { detail: err.message } : {}),
        });
        return toToolResult(toolError);
      }
    },
  );
}
