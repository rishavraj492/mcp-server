import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { createDraft } from '../services/gmailService.js';
import { toToolError, toToolResult } from '../utils/errors.js';
import { sendEmailInputSchema } from '../utils/validation.js';
import type { ToolDeps } from './deps.js';

export const CREATE_DRAFT_TOOL = 'gmail_create_draft';

const outputSchema = z.object({
  draftId: z.string(),
  messageId: z.string().optional(),
  to: z.array(z.string()),
  cc: z.array(z.string()).optional(),
  bcc: z.array(z.string()).optional(),
});

export function registerCreateDraftTool(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    CREATE_DRAFT_TOOL,
    {
      title: 'Create a Gmail draft (does not send)',
      description:
        "Saves a plain-text email as a DRAFT in the Drafts folder of the user's authorized Gmail account. " +
        'Nothing is sent: the user reviews and sends the draft themselves in Gmail. ' +
        'Use values the user provided or approved; never guess recipients. Each call creates a new draft, so do not ' +
        'call it again to "retry" after an uncertain result — ask the user to check their Drafts folder first. ' +
        'Plain text only; no HTML or attachments.',
      inputSchema: sendEmailInputSchema,
      outputSchema,
      annotations: {
        title: 'Create a Gmail draft (does not send)',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input) => {
      const started = Date.now();
      const recipientCount = input.to.length + (input.cc?.length ?? 0) + (input.bcc?.length ?? 0);
      try {
        const gmail = await deps.getGmail();
        const result = await createDraft(gmail, input);
        deps.logger.info('tool.success', { tool: CREATE_DRAFT_TOOL, recipientCount, durationMs: Date.now() - started });
        return {
          content: [
            {
              type: 'text' as const,
              text:
                `Draft saved (not sent), addressed to ${result.to.join(', ')}. ` +
                `Gmail draft ID: ${result.draftId}. Open Gmail > Drafts to review and send it.`,
            },
          ],
          structuredContent: result,
        };
      } catch (err) {
        const toolError = toToolError(err);
        if (toolError.code === 'AUTH_REVOKED') deps.onAuthRevoked();
        deps.logger[toolError.code === 'INTERNAL_ERROR' ? 'error' : 'warn']('tool.error', {
          tool: CREATE_DRAFT_TOOL,
          code: toolError.code,
          recipientCount,
          durationMs: Date.now() - started,
          ...(toolError.code === 'INTERNAL_ERROR' && err instanceof Error ? { detail: err.message } : {}),
        });
        return toToolResult(toolError);
      }
    },
  );
}
