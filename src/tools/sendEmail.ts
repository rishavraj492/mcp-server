import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { sendEmail } from '../services/gmailService.js';
import { toToolError, toToolResult } from '../utils/errors.js';
import { sendEmailInputSchema } from '../utils/validation.js';
import type { ToolDeps } from './deps.js';

export const SEND_EMAIL_TOOL = 'gmail_send_email';

const outputSchema = z.object({
  messageId: z.string(),
  threadId: z.string().optional(),
  to: z.array(z.string()),
  cc: z.array(z.string()).optional(),
  bcc: z.array(z.string()).optional(),
});

export function registerSendEmailTool(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    SEND_EMAIL_TOOL,
    {
      title: 'Send Gmail email (sends immediately)',
      description:
        "Sends a plain-text email IMMEDIATELY from the user's authorized Gmail account. " +
        'This is NOT a draft: the message is delivered as soon as this tool runs and cannot be recalled. ' +
        'Only call it when the user has explicitly asked to send this exact message, with the recipients, subject and body they approved. ' +
        'Never guess or fill in recipients, subject, or body. Do not call it again to "retry" after an uncertain result — ' +
        'ask the user to check their Sent folder first. Plain text only; no HTML or attachments.',
      inputSchema: sendEmailInputSchema,
      outputSchema,
      annotations: {
        title: 'Send Gmail email (sends immediately)',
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
        const result = await sendEmail(gmail, input);
        deps.logger.info('tool.success', { tool: SEND_EMAIL_TOOL, recipientCount, durationMs: Date.now() - started });
        const parts = [`Email sent to ${result.to.join(', ')}`];
        if (result.cc) parts.push(`cc ${result.cc.join(', ')}`);
        if (result.bcc) parts.push(`bcc ${result.bcc.join(', ')}`);
        return {
          content: [
            {
              type: 'text' as const,
              text: `${parts.join('; ')}. Gmail message ID: ${result.messageId}` +
                (result.threadId ? `, thread ID: ${result.threadId}.` : '.'),
            },
          ],
          structuredContent: result,
        };
      } catch (err) {
        const toolError = toToolError(err);
        if (toolError.code === 'AUTH_REVOKED') deps.onAuthRevoked();
        deps.logger[toolError.code === 'INTERNAL_ERROR' ? 'error' : 'warn']('tool.error', {
          tool: SEND_EMAIL_TOOL,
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
