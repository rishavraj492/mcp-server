#!/usr/bin/env node
/**
 * Local HTTP server for testing the remote (Vercel) entry point without
 * deploying: `npm run dev:http`, then point an MCP client at
 * http://127.0.0.1:3000/api/mcp with the bearer token from MCP_AUTH_TOKENS.
 *
 * Binds to 127.0.0.1 only. Loads ./.env if present.
 */
import { existsSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { fetchHandler } from './handler.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const port = Number.parseInt(process.env.PORT ?? '3000', 10);

function toRequest(req: IncomingMessage): Request {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `127.0.0.1:${port}`}`);
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) value.forEach((v) => headers.append(name, v));
    else if (value !== undefined) headers.set(name, value);
  }
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  return new Request(url, {
    method: req.method ?? 'GET',
    headers,
    ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream, duplex: 'half' } : {}),
  } as RequestInit);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname !== '/api/mcp' && url.pathname !== '/mcp') {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found. The MCP endpoint is /api/mcp\n');
    return;
  }
  try {
    const response = await fetchHandler(toRequest(req));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) Readable.fromWeb(response.body as never).pipe(res);
    else res.end();
  } catch {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});

server.listen(port, '127.0.0.1', () => {
  process.stderr.write(`gmail-docs-mcp HTTP dev server: http://127.0.0.1:${port}/api/mcp\n`);
});

const stop = () => server.close(() => process.exit(0));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
