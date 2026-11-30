import { McpServer } from '@modelcontextprotocol/server';
import { registerAppendDocTool } from './tools/appendDoc.js';
import type { ToolDeps } from './tools/deps.js';
import { registerSendEmailTool } from './tools/sendEmail.js';

export const SERVER_NAME = 'gmail-docs-mcp';
export const SERVER_VERSION = '1.0.0';

/**
 * Build an MCP server exposing exactly two tools. No I/O happens here, so
 * tests can connect it to any transport with fake dependencies.
 */
export function createServer(deps: ToolDeps): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        'Two tools with real side effects: gmail_send_email sends an email immediately (not a draft), and ' +
        'google_docs_append_text appends text to an existing Google Doc. Only call them when the user explicitly asks, ' +
        'with values the user provided or approved. Never retry automatically after an OUTCOME_UNKNOWN error.',
    },
  );
  registerSendEmailTool(server, deps);
  registerAppendDocTool(server, deps);
  return server;
}
