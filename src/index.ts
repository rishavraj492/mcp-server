#!/usr/bin/env node
/**
 * MCP server entry point (stdio). Started by Claude Desktop as a child process.
 *
 * IMPORTANT: stdout carries MCP protocol messages only. All diagnostics go to
 * stderr through the logger. Never use console.log in this process.
 *
 * The remote (Vercel / HTTP) entry point is src/http/handler.ts.
 */
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createAuthProvider } from './auth/googleAuth.js';
import { loadConfig } from './config.js';
import { createGoogleDeps } from './googleDeps.js';
import { createServer, SERVER_NAME, SERVER_VERSION } from './server.js';
import { createLogger } from './utils/logger.js';

const config = loadConfig();
const logger = createLogger(config.logLevel);
const auth = createAuthProvider(config, logger);

// Credentials are loaded lazily on the first tool call — never at startup.
const deps = createGoogleDeps(auth, logger);

const handle = serveStdio(() => createServer(deps), {
  onerror: (error) => logger.error('transport.error', { message: error.message }),
});

logger.info('server.started', {
  name: SERVER_NAME,
  version: SERVER_VERSION,
  transport: 'stdio',
  clientFileConfigured: Boolean(config.clientFile || config.envCredentials.clientId),
  tokenFile: config.envCredentials.refreshToken ? 'env' : config.tokenFile,
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('server.stopping', { signal });
  try {
    await handle.close();
  } catch (err) {
    logger.error('server.close_failed', { message: err instanceof Error ? err.message : String(err) });
  }
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => {
  logger.error('process.unhandled_rejection', { message: reason instanceof Error ? reason.message : String(reason) });
});
process.on('uncaughtException', (err) => {
  logger.error('process.uncaught_exception', { message: err.message });
});
