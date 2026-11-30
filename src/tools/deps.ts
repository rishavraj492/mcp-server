import type { DocsClient } from '../services/docsService.js';
import type { GmailClient } from '../services/gmailService.js';
import type { Logger } from '../utils/logger.js';

/** Everything the tool handlers need, injected so tests can supply fakes. */
export interface ToolDeps {
  getGmail(): Promise<GmailClient>;
  getDocs(): Promise<DocsClient>;
  /** Called when Google reports the saved grant is no longer valid. */
  onAuthRevoked(): void;
  logger: Logger;
}
