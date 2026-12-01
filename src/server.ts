import { McpServer } from '@modelcontextprotocol/server';
import { registerAppendDocTool } from './tools/appendDoc.js';
import { registerCreateDraftTool } from './tools/createDraft.js';
import type { ToolDeps } from './tools/deps.js';
import { registerSendEmailTool } from './tools/sendEmail.js';

export const SERVER_NAME = 'gmail-docs-mcp';
export const SERVER_VERSION = '1.0.0';

/**
 * Build an MCP server exposing exactly three tools. No I/O happens here, so
 * tests can connect it to any transport with fake dependencies.
 */
export function createServer(deps: ToolDeps): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        'Three tools with real side effects: gmail_send_email sends an email immediately (not a draft), ' +
        'gmail_create_draft saves an email as a draft without sending it, and ' +
        'google_docs_append_text appends text to an existing Google Doc. Prefer gmail_create_draft whenever the user ' +
        'wants to review an email before it goes out. Only call them when the user explicitly asks, ' +
        'with values the user provided or approved. Never retry automatically after an OUTCOME_UNKNOWN error.',
    },
  );
  registerSendEmailTool(server, deps);
  registerCreateDraftTool(server, deps);
  registerAppendDocTool(server, deps);
  return server;
}
