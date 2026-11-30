/**
 * Removes anything that looks like an OAuth credential from a string before it
 * is logged or returned to the MCP client. This is defence in depth: the code
 * never intentionally puts secrets into messages, but Google error payloads or
 * unexpected exceptions might.
 */
const PATTERNS: Array<[RegExp, string]> = [
  // Google OAuth access tokens
  [/ya29\.[0-9A-Za-z_\-.]+/g, '[REDACTED_ACCESS_TOKEN]'],
  // Google OAuth refresh tokens
  [/1\/\/[0-9A-Za-z_\-]{10,}/g, '[REDACTED_REFRESH_TOKEN]'],
  // Google OAuth authorization codes
  [/4\/[0-9A-Za-z_\-]{10,}/g, '[REDACTED_AUTH_CODE]'],
  // Google OAuth client secrets
  [/GOCSPX-[0-9A-Za-z_\-]+/g, '[REDACTED_CLIENT_SECRET]'],
  // Authorization headers
  [/Bearer\s+[^\s"',]+/gi, 'Bearer [REDACTED]'],
  // key=value / "key": "value" forms for well-known secret fields
  [
    /("?(?:client_secret|refresh_token|access_token|id_token|code_verifier)"?\s*[:=]\s*"?)[^\s"'&,}]+/gi,
    '$1[REDACTED]',
  ],
  // ?code=... in callback URLs
  [/([?&]code=)[^&\s"']+/gi, '$1[REDACTED]'],
];

export function redact(text: string): string {
  let out = text;
  for (const [pattern, replacement] of PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}
