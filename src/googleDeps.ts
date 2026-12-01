import { docs as docsApi } from 'googleapis/build/src/apis/docs/index.js';
import { gmail as gmailApi } from 'googleapis/build/src/apis/gmail/index.js';
import type { AuthProvider } from './auth/googleAuth.js';
import type { DocsClient } from './services/docsService.js';
import type { GmailClient } from './services/gmailService.js';
import type { ToolDeps } from './tools/deps.js';
import type { Logger } from './utils/logger.js';

/**
 * Real Google API clients for the tools, shared by the stdio and HTTP entry
 * points. Credentials are loaded lazily on the first tool call.
 *
 * Only the Gmail and Docs modules of `googleapis` are imported (not the
 * whole package), which keeps startup / cold-start time low.
 */
export function createGoogleDeps(auth: AuthProvider, logger: Logger): ToolDeps {
  return {
    logger,
    onAuthRevoked: () => auth.invalidate(),
    async getGmail(): Promise<GmailClient> {
      const client = gmailApi({ version: 'v1', auth: await auth.getClient() });
      return {
        sendRawMessage: (params, options) => client.users.messages.send(params, options),
        createDraft: (params, options) => client.users.drafts.create(params, options),
      };
    },
    async getDocs(): Promise<DocsClient> {
      const client = docsApi({ version: 'v1', auth: await auth.getClient() });
      return {
        getDocument: (params, options) => client.documents.get(params, options),
        batchUpdate: (params, options) => client.documents.batchUpdate(params, options),
      };
    },
  };
}
