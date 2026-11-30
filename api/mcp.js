/**
 * Vercel Function: remote MCP endpoint (Streamable HTTP) at /api/mcp.
 *
 * Uses the compiled output (dist/) produced by `npm run build`, which Vercel
 * runs as the build command (see vercel.json). All logic, including bearer
 * authentication, lives in src/http/handler.ts.
 */
import { fetchHandler } from '../dist/http/handler.js';

export default { fetch: fetchHandler };
