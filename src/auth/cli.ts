#!/usr/bin/env node
/**
 * One-time Google authorization: `npm run auth` (or `npm run auth -- --reset`).
 *
 * This is a separate, interactive process. The MCP server itself never runs
 * this flow. Nothing secret (tokens, codes, client secret) is ever printed.
 */
import { existsSync } from 'node:fs';
import { OAuth2Client } from 'google-auth-library';
import { loadConfig } from '../config.js';
import { ToolError } from '../utils/errors.js';
import { redact } from '../utils/redact.js';
import { SCOPES, missingScopes, readOAuthClientConfig } from './googleAuth.js';
import { ConsentError, runLoopbackFlow } from './loopbackFlow.js';
import { createFileTokenStore } from './tokenStore.js';

const HELP = `Usage: npm run auth [-- --reset]

Authorizes this MCP server to use your Google account with exactly two permissions:
  - ${SCOPES[0]}  (send email as you; cannot read your mail)
  - ${SCOPES[1]}  (view and edit your Google Docs)
  - ${SCOPES[2]}  (create email drafts; cannot read your mail)

Options:
  --reset   Revoke and delete the saved authorization first, then authorize again.
  --help    Show this help.
`;

const print = (msg: string) => process.stdout.write(`${msg}\n`);
const printErr = (msg: string) => process.stderr.write(`${redact(msg)}\n`);

async function main(): Promise<number> {
  const args = new Set(process.argv.slice(2));
  if (args.has('--help') || args.has('-h')) {
    print(HELP);
    return 0;
  }

  // Convenience for the CLI only: load ./.env if present (the MCP server reads real env vars).
  if (existsSync('.env')) process.loadEnvFile('.env');

  const config = loadConfig();
  const store = createFileTokenStore(config.tokenFile);
  const client = await readOAuthClientConfig(config.clientFile);

  if (args.has('--reset')) {
    const existing = await store.read().catch(() => null);
    if (existing) {
      try {
        const oauth = new OAuth2Client({ clientId: client.clientId });
        await oauth.revokeToken(existing.refresh_token);
        print('Revoked the previous authorization with Google.');
      } catch {
        print('Could not revoke the previous authorization with Google (it may already be invalid). Continuing.');
      }
    }
    await store.clear();
    print(`Removed saved authorization at ${store.location}.`);
  }

  const tokens = await runLoopbackFlow({
    client,
    scopes: SCOPES,
    print,
    openBrowser: async (url) => {
      const { default: open } = await import('open');
      await open(url, { wait: false });
    },
  });

  if (!tokens.refresh_token) {
    printErr(
      'Google did not return a refresh token. Remove this app at https://myaccount.google.com/permissions ' +
        'and run `npm run auth -- --reset` again.',
    );
    return 1;
  }

  const grantedScope = tokens.scope ?? '';
  const missing = missingScopes(grantedScope);
  if (missing.length > 0) {
    printErr(
      `Not all required permissions were granted. Missing:\n  ${missing.join('\n  ')}\n` +
        'Both permissions are needed (one per tool). Run `npm run auth -- --reset` and tick every checkbox on the consent screen.',
    );
    return 1;
  }

  await store.write({
    refresh_token: tokens.refresh_token,
    scope: grantedScope,
    created_at: new Date().toISOString(),
  });

  print(`\nSuccess! Authorization saved to:\n  ${store.location}`);
  print('Keep this file private. Restart Claude Desktop (if it is running) so the server picks it up.');
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    if (err instanceof ToolError || err instanceof ConsentError) {
      printErr(`Authorization failed: ${err.message}`);
    } else {
      const message = err instanceof Error ? err.message : String(err);
      printErr(`Authorization failed: ${message}`);
    }
    process.exit(1);
  });
