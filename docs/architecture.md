# Architecture: Gmail + Google Docs MCP Server

This document describes how the server in [problemStatement.md](problemStatement.md) is built: its components, how a tool call flows through them, how authentication and secrets are handled, and how the safety rules (no duplicate sends, no destructive edits) are enforced in code.

> **Implementation status.** Implemented against `@modelcontextprotocol/server` 2.4.0 (stdio via `serveStdio` from `@modelcontextprotocol/server/stdio`; tools via `registerTool` with Zod v4 schemas), `googleapis` 190 and `google-auth-library` 11. Sections below reflect the implemented design.

> **v2: remote mode.** Besides stdio, the same `createServer(deps)` can be served over Streamable HTTP from a Vercel Function (`api/mcp.js` → `src/http/handler.ts`), protected by a bearer token. In that mode, Google credentials come from environment variables (`GOOGLE_OAUTH_CLIENT_ID`/`_SECRET`, `GOOGLE_REFRESH_TOKEN`, `GOOGLE_GRANTED_SCOPES`) through a read-only env token store. Everything below about tools, services, errors, and logging applies unchanged. See [deployment-plan.md](deployment-plan.md).

---

## 1. System context

```mermaid
flowchart LR
    User((User)) -->|chat| Claude[Claude Desktop]
    Claude -->|spawns child process<br/>JSON-RPC over stdio| Server[gmail-docs-mcp<br/>Node.js process]
    Server -->|HTTPS + OAuth bearer| Gmail[Gmail API<br/>users.messages.send]
    Server -->|HTTPS + OAuth bearer| Docs[Google Docs API<br/>documents.get / batchUpdate]
    Server -->|read| Token[(Token file<br/>user config dir, 0600)]
    Server -->|read| Client[(OAuth client JSON<br/>Desktop app)]

    AuthCLI[npm run auth<br/>one-time CLI] -->|opens browser| Google[Google OAuth consent]
    Google -->|redirect to 127.0.0.1:random| AuthCLI
    AuthCLI -->|write refresh token| Token
```

Two separate entry points share the same auth module:

| Entry point | Started by | Purpose | Talks on stdout? |
|---|---|---|---|
| `dist/index.js` | Claude Desktop | MCP server over `stdio`; exposes the two tools | **Yes — MCP protocol only** |
| `dist/auth/cli.js` (`npm run auth`) | The user, in a terminal | Interactive OAuth consent; writes the token file | Yes (human-readable instructions) |

The MCP server **never** starts an interactive OAuth flow. If credentials are missing or revoked, tools return an error telling the user to run `npm run auth`. This keeps the server non-interactive, avoids an OAuth listener living inside a long-running process, and means stdout is never polluted with prompts.

### Out of scope (by design)
No HTTP transport, no database, no web UI, no Drive access, no reading mail, no drafts, no document creation. See §11 of the problem statement.

---

## 2. Module layout and responsibilities

```text
gmail-docs-mcp/
├── src/
│   ├── index.ts                 # Entry: build deps, serveStdio(() => createServer(deps)), shutdown hooks
│   ├── server.ts                # createServer(deps): registers exactly two tools; no I/O of its own (testable)
│   ├── config.ts                # Resolve paths from env + OS defaults; no secrets in env
│   ├── auth/
│   │   ├── googleAuth.ts        # loadAuthorizedClient(): OAuth2Client from client file + stored refresh token
│   │   ├── tokenStore.ts        # read/write/delete token file with restricted permissions
│   │   ├── loopbackFlow.ts      # PKCE + state + 127.0.0.1 loopback listener (used only by the CLI)
│   │   └── cli.ts               # `npm run auth` / `npm run auth -- --reset`
│   ├── services/
│   │   ├── gmailService.ts      # buildMimeMessage(), toBase64Url(), sendEmail()
│   │   └── docsService.ts       # computeAppendPlan(), appendText() with revision precondition
│   ├── tools/
│   │   ├── deps.ts              # ToolDeps interface (injected Gmail/Docs clients, logger)
│   │   ├── sendEmail.ts         # gmail_send_email: schema, description, annotations, handler
│   │   └── appendDoc.ts         # google_docs_append_text: schema, description, annotations, handler
│   └── utils/
│       ├── validation.ts        # email / header-safety / document-ID validators (shared by schemas)
│       ├── errors.ts            # ToolError + mapGoogleError() + toToolResult()
│       ├── logger.ts            # stderr-only logger with secret redaction
│       └── redact.ts            # token / secret redaction patterns
├── test/
│   ├── gmailService.test.ts
│   ├── docsService.test.ts
│   ├── validation.test.ts
│   ├── errors.test.ts
│   └── server.integration.test.ts
├── .env.example  .gitignore  package.json  tsconfig.json  README.md
```

### Dependency direction

```mermaid
flowchart TD
    index[index.ts] --> server[server.ts]
    index --> auth[auth/googleAuth.ts]
    index --> config[config.ts]
    server --> tools[tools/*]
    tools --> services[services/*]
    tools --> utils[utils/*]
    services --> utils
    auth --> tokenStore[auth/tokenStore.ts]
    auth --> config
    cli[auth/cli.ts] --> loopback[auth/loopbackFlow.ts]
    cli --> tokenStore
```

Rules:
- **Tools** know about MCP (schemas, result shape). **Services** know about Google APIs. Neither knows about the other's protocol details beyond typed function signatures.
- **Services receive API clients as parameters** (`gmail_v1.Gmail`, `docs_v1.Docs`, or a narrow interface of the methods used). This is what makes the services unit-testable with plain mocks and no credentials.
- `server.ts` exports `createServer(deps)` and does not touch stdio; `index.ts` wires the real transport. Integration tests can connect `createServer(fakeDeps)` to an in-memory transport.

---

## 3. Runtime and dependencies

| Concern | Choice | Notes |
|---|---|---|
| Runtime | Node.js LTS (≥ 20), ESM | `"type": "module"` |
| Language | TypeScript, `strict: true` | Compiled with `tsc` to `dist/` |
| MCP | `@modelcontextprotocol/server` (v2) | `McpServer` + stdio transport from the v2 package only — no v1 `@modelcontextprotocol/sdk` imports |
| Schemas | The Zod version the v2 SDK supports | Shared validators from `utils/validation.ts` |
| Google APIs | `googleapis` (`gmail_v1`, `docs_v1`) | Created per call from an authorized client |
| OAuth | `google-auth-library` `OAuth2Client` | PKCE via its code-verifier helper |
| Browser launch | `open` (small, widely used) | Only in the auth CLI; fall back to printing the URL |
| Tests | `vitest` | No network; Google clients mocked |
| Test MCP client | `@modelcontextprotocol/client` (dev) | `createMcpHandler` + `StreamableHTTPClientTransport` with in-process `fetch` |

---

## 4. Startup and shutdown

```mermaid
sequenceDiagram
    participant CD as Claude Desktop
    participant IX as index.ts
    participant CFG as config.ts
    participant SV as server.ts
    participant TR as serveStdio (stdio transport)

    CD->>IX: spawn node dist/index.js
    IX->>CFG: resolve client file + token file paths
    Note over IX: Do NOT load/refresh tokens yet (lazy)
    IX->>SV: createServer({ getAuthClient, gmailFactory, docsFactory, logger })
    SV->>SV: registerTool(gmail_send_email), registerTool(google_docs_append_text)
    IX->>TR: serveStdio(() => createServer(deps))
    CD->>TR: initialize / tools/list
    TR-->>CD: exactly two tools
```

- **Lazy auth.** Credentials are loaded on the first tool call, not at startup. A server with no token still starts and lists its tools; calls return `AUTH_REQUIRED` with the fix. No side effect ever happens at startup.
- **Cached client.** After the first successful load, the `OAuth2Client` is cached in memory; `google-auth-library` refreshes access tokens automatically. If Google rotates the refresh token, the `tokens` event handler persists the new one via `tokenStore`.
- **Shutdown.** On `SIGINT`/`SIGTERM`, call `handle.close()` on the `serveStdio` handle and exit. On stdin EOF the transport closes itself and the process exits naturally. Register `process.on('unhandledRejection')` / `uncaughtException` handlers that log to stderr; tool handlers themselves never throw past the error mapper (§8), so one bad call cannot crash the process.

---

## 5. Authentication design

### 5.1 One-time consent (`npm run auth`)

```mermaid
sequenceDiagram
    participant U as User (terminal)
    participant CLI as auth/cli.ts
    participant LB as Loopback listener<br/>127.0.0.1:<random port>
    participant B as System browser
    participant G as Google OAuth

    U->>CLI: npm run auth
    CLI->>CLI: load Desktop OAuth client JSON
    CLI->>CLI: generate PKCE verifier/challenge (S256) + random state
    CLI->>LB: listen on 127.0.0.1, port 0 (OS picks)
    CLI->>B: open auth URL (scopes, code_challenge, state, access_type=offline, prompt=consent)
    B->>G: user signs in, approves 2 scopes
    G->>LB: GET /?code=…&state=…
    LB->>LB: verify state; reject otherwise
    LB-->>B: "Authorization complete. You can close this tab."
    LB->>LB: close listener (also closes on 5-min timeout / Ctrl+C)
    CLI->>G: exchange code + code_verifier for tokens
    G-->>CLI: access_token, refresh_token, granted scopes
    CLI->>CLI: verify granted scopes == required scopes
    CLI->>CLI: tokenStore.write({ refresh_token, scope, … }) with 0600
    CLI-->>U: "Saved credentials to <path>" (no token values printed)
```

Key decisions:
- **Installed-app loopback flow with PKCE (S256)**, per Google's native-app guidance. The Desktop client secret is shipped to the token endpoint because Google requires it, but it is treated as **non-confidential**; security relies on PKCE + `state` + loopback-only binding.
- **Bind to `127.0.0.1` only**, ephemeral port, single request handled, listener closed in a `finally` block and on timeout. No listener survives the CLI.
- **Scope check after exchange.** If the user unticks a scope on the consent screen (granular consent), the CLI reports which capability won't work instead of saving a half-working token silently.
- `npm run auth -- --reset` deletes the stored token (and optionally revokes it) before starting a fresh flow — the documented re-authentication path.

### 5.2 Scopes (exactly two)

| Scope | Used by | What it permits |
|---|---|---|
| `https://www.googleapis.com/auth/gmail.send` | `gmail_send_email` | Send mail as the user. Cannot read, list, or delete mail. |
| `https://www.googleapis.com/auth/documents` | `google_docs_append_text` | View and edit all Google Docs the user can access. No Drive file listing/sharing. |

Defined once as a constant in `auth/googleAuth.ts` and imported by the CLI so the two can't drift.

### 5.3 Credential and token storage

| File | Default location | Contents | Git |
|---|---|---|---|
| OAuth client JSON | Path given by `GOOGLE_OAUTH_CLIENT_FILE` | Desktop client ID + (non-confidential) secret | ignored |
| Token file | `%APPDATA%\gmail-docs-mcp\token.json` (Windows), `~/Library/Application Support/gmail-docs-mcp/token.json` (macOS), `$XDG_CONFIG_HOME/gmail-docs-mcp/token.json` (Linux); override with `GMAIL_DOCS_MCP_TOKEN_FILE` | refresh token, granted scopes, created-at | outside the repo; also ignored as defence in depth |

- Written atomically (write temp file → rename) with mode `0600` and directory `0700` where the OS supports POSIX modes. On Windows, the per-user `%APPDATA%` ACL is relied on; README states this.
- The OS credential store (Keychain / Credential Manager / libsecret) is a documented **future upgrade**; `tokenStore.ts` exposes a small `read/write/clear` interface so it can be swapped without touching anything else.
- Only paths go into Claude Desktop's `env` block — never tokens.

### 5.4 Runtime auth failures

| Condition | Detected by | Tool error |
|---|---|---|
| No token file | `tokenStore.read()` returns null | `AUTH_REQUIRED` — "Run `npm run auth`." |
| Client file missing/malformed | config/JSON parse | `AUTH_REQUIRED` with which file is wrong |
| Refresh token revoked/expired | `invalid_grant` from token endpoint | `AUTH_REVOKED` — "Run `npm run auth -- --reset`." Cached client is dropped. |
| Missing scope | 403 `insufficientPermissions` / `ACCESS_TOKEN_SCOPE_INSUFFICIENT` | `PERMISSION_DENIED` naming the needed scope |

---

## 6. Tool: `gmail_send_email`

### 6.1 Registration

- **Description** (verbatim intent): *"Sends a plain-text email immediately from the user's authorized Gmail account. This is not a draft — the message is delivered as soon as the tool runs and cannot be recalled. Only call when the user has explicitly asked to send this exact message."*
- **Annotations:** `readOnlyHint: false`, `destructiveHint: false` (creates, doesn't delete), `idempotentHint: false`, `openWorldHint: true`.
- **Input schema:** `to: string[] (min 1)`, `subject: string`, `body: string`, `cc?: string[]`, `bcc?: string[]`, all strict (unknown keys rejected).

### 6.2 Validation (before any network call)

1. `subject` and `body` non-blank after trim.
2. Every address passes a pragmatic email check (`local@domain.tld`, length limits). No display-name parsing in the MVP — plain addresses only, which removes a whole class of quoting bugs.
3. **Header injection guard:** reject any `\r` or `\n` in `subject` and any address. (Body may contain newlines.)
4. Total recipients ≤ a sane cap (e.g. 100) and duplicates removed case-insensitively within each list.
5. No defaults, no guessing: a missing field is a validation error, never filled in.

### 6.3 MIME construction (`buildMimeMessage`, pure function)

```text
To: a@example.com, b@example.com
Cc: c@example.com
Bcc: d@example.com
Subject: =?UTF-8?B?<base64 of subject>?=      ← RFC 2047 only if non-ASCII
MIME-Version: 1.0
Content-Type: text/plain; charset="UTF-8"
Content-Transfer-Encoding: base64

<body, CRLF-normalized, base64 wrapped at 76 cols>
```

- Line endings normalized to CRLF per RFC 5322.
- `From` is omitted; Gmail fills it with the authorized account.
- `Bcc` is included in the raw message; Gmail uses it for delivery and strips it from what recipients see. (Covered by a test that asserts it is present in the raw input.)
- The whole message is then **Base64URL** encoded (`+`→`-`, `/`→`_`, padding stripped) into `raw`.

### 6.4 Send

```ts
gmail.users.messages.send(
  { userId: 'me', requestBody: { raw } },
  { retry: false, timeout: 30_000 }   // never auto-retry a send
);
```

Result to the model: `{ messageId, threadId?, to, cc?, bcc? }` as both structured content and a one-line text summary.

### 6.5 Duplicate-send protection

| Outcome | Classification | Behaviour |
|---|---|---|
| 2xx with `id` | Success | Return IDs |
| 4xx (400 invalid, 403, 429) | Definite failure — not sent | Return mapped error; caller may retry deliberately |
| Network error / timeout / 5xx after request was written | **Outcome unknown** | Return `OUTCOME_UNKNOWN`: "The email may or may not have been sent. Check your Gmail Sent folder before trying again." **No retry.** |

HTTP client retries are disabled explicitly for this call (`retry: false`), so neither our code nor `gaxios` replays the POST.

---

## 7. Tool: `google_docs_append_text`

### 7.1 Registration

- **Description:** *"Appends plain text to the end of an existing Google Doc. Never deletes or replaces existing content. Requires the document ID (the part of the URL between /d/ and /edit), not a URL."*
- **Annotations:** `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: true`.
- **Input schema:** `documentId: string` matching `^[A-Za-z0-9_-]{20,}$` (rejects URLs, slashes, spaces), `text: string` non-blank.

### 7.2 Append algorithm

Google Docs indexes are **UTF-16 code units**, which is exactly what JavaScript `string.length` measures — so arithmetic is done on raw `length`, never on code-point counts.

```mermaid
flowchart TD
    A[Validate input] --> B[documents.get documentId]
    B --> D{Last element of body<br/>default tab is a paragraph<br/>with endIndex?}
    D -- no --> X[UNSUPPORTED_DOCUMENT]
    D -- yes --> E[insertAt = lastElement.endIndex - 1<br/>before the body's final newline]
    E --> F{Text before final newline<br/>in last paragraph is non-empty?}
    F -- yes --> G[payload = newline + text]
    F -- no, empty doc or blank last line --> H[payload = text]
    G --> I[batchUpdate insertText at insertAt<br/>writeControl.requiredRevisionId = revisionId]
    H --> I
    I --> J{Result}
    J -- 2xx --> OK[Return documentId, charactersAppended, URL]
    J -- revision conflict, first time --> B
    J -- revision conflict, second time --> RC[REVISION_CONFLICT error]
    J -- timeout / 5xx --> UK[OUTCOME_UNKNOWN, no retry]
    J -- 403 / 404 / 429 --> ERR[Mapped error]
```

Details:
- **Tabs.** `documents.get` is called without `includeTabsContent`, so Google returns the first (default) tab in `document.body`. The `insertText` location omits `tabId`, which targets that same tab. Other tabs are never touched.
- **Insertion point.** Every Docs body ends with a newline that cannot be removed; inserting at `endIndex - 1` places text before it, i.e. at the end of the last paragraph. Prefixing `\n` turns the appended text into a new paragraph so it never runs into existing text.
- **Input normalization.** `\r\n` and `\r` → `\n`. Text is inserted as-is otherwise (Docs inherits the last paragraph's style; acceptable for MVP).
- **Unsupported structure.** If the body's last element isn't a paragraph, or `body`/`endIndex` is missing, or tab content isn't returned, fail with `UNSUPPORTED_DOCUMENT` explaining why — never guess an index.
- **`computeAppendPlan(document)`** is a pure function returning `{ insertAt, payload, revisionId }`. All index logic lives there and is unit-tested directly (including emoji like `😀`, which is 2 UTF-16 units).

### 7.3 Concurrency and retry rules

- The write uses `writeControl.requiredRevisionId`. If someone edits between our `get` and `batchUpdate`, Google rejects the request **without applying it** — a *definite* non-write — so one refetch + recompute is safe.
- Exactly **one** such retry. A second conflict returns `REVISION_CONFLICT`.
- Any uncertain outcome (timeout, connection reset, 5xx on `batchUpdate`) returns `OUTCOME_UNKNOWN` ("Open the document to check whether the text was added") and is **never** retried — a blind retry could duplicate the text.
- `batchUpdate` is called with `{ retry: false }`; `documents.get` may use library retries since it is read-only.

### 7.4 Result

```json
{
  "documentId": "1AbC…",
  "charactersAppended": 42,
  "url": "https://docs.google.com/document/d/1AbC…/edit"
}
```

`charactersAppended` counts the user's text (code points), excluding the added newline boundary; this is stated in the text summary to avoid confusion.

### 7.5 Never-do list (enforced by construction and tests)
- The only request type ever sent is `insertText`. Tests assert the `requests` array contains nothing else (no `deleteContentRange`, `replaceAllText`, `replaceNamedRangeContent`).
- No `documents.create`, no Drive API client is ever constructed.

---

## 8. Error model

All handlers follow the same shape:

```ts
async (input) => {
  try {
    const result = await service(...);
    return okResult(result);           // { content: [{type:'text', text}], structuredContent }
  } catch (e) {
    return toToolResult(mapGoogleError(e));  // { isError: true, content: [{type:'text', text}] }
  }
}
```

Errors are returned as tool results with `isError: true` (so the model can read and react), not thrown as protocol errors. Schema-level validation failures are reported by the SDK before the handler runs.

| `ToolError.code` | Source | Message to model (example) |
|---|---|---|
| `INVALID_INPUT` | validators | "`to[1]` is not a valid email address." |
| `AUTH_REQUIRED` | no token / client file | "Not authorized. Run `npm run auth` in the server folder." |
| `AUTH_REVOKED` | `invalid_grant` | "Google access was revoked or expired. Run `npm run auth -- --reset`." |
| `PERMISSION_DENIED` | 403 | "The account can't edit this document (or a scope is missing)." |
| `NOT_FOUND` | 404 | "No Google Doc with that ID is accessible to this account." |
| `RATE_LIMITED` | 429, 403 `rateLimitExceeded` / `userRateLimitExceeded` | "Gmail/Docs quota hit. Try again later." |
| `UNSUPPORTED_DOCUMENT` | `computeAppendPlan` | "Document body has an unsupported structure: …" |
| `REVISION_CONFLICT` | 2nd precondition failure | "Document kept changing; nothing was appended." |
| `UPSTREAM_UNAVAILABLE` | Request never sent (DNS / connection refused), or 5xx / timeout on a read | "Could not reach Google… Nothing was sent or changed." |
| `UPSTREAM_ERROR` | other definite 4xx | Google's error message, sanitized |
| `OUTCOME_UNKNOWN` | timeout / network / 5xx on a mutation | "May or may not have happened — check before retrying." |

`mapGoogleError` reads `GaxiosError.response.status` and `response.data.error.{status,errors[].reason}`, and **sanitizes** messages: strips anything resembling a bearer token, `ya29.` access token, `1//` refresh token, authorization code, or `client_secret`.

---

## 9. Logging and stdout discipline

- `logger.ts` writes only via `process.stderr.write` / `console.error`. A lint rule (`no-console` with `console.error` allowed) plus an integration test enforce that nothing else writes to stdout.
- Log lines are structured (`level`, `event`, `tool`, `durationMs`, `errorCode`). Email bodies and document text are **not** logged; recipients are logged only as counts.
- A redaction pass runs on every log message and error before output (same patterns as §8).
- The auth CLI is a separate process and may use stdout for human instructions; it still never prints token values.

---

## 10. Configuration

`.env.example` (paths and settings only; no secrets):

```dotenv
# Absolute path to the Desktop-app OAuth client JSON downloaded from Google Cloud Console
GOOGLE_OAUTH_CLIENT_FILE=C:\path\to\client_secret_desktop.json
# Optional: override the token location (defaults to the per-user config dir)
# GMAIL_DOCS_MCP_TOKEN_FILE=C:\Users\you\AppData\Roaming\gmail-docs-mcp\token.json
# Optional: debug | info | warn | error
# LOG_LEVEL=info
```

The server reads `process.env` directly (Claude Desktop passes `env`); `.env` loading is used only by the auth CLI for convenience.

Claude Desktop entry (`claude_desktop_config.json`; location per Anthropic's docs, e.g. `%APPDATA%\Claude\` on Windows):

```json
{
  "mcpServers": {
    "gmail-docs": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\path\\to\\gmail-docs-mcp\\dist\\index.js"],
      "env": {
        "GOOGLE_OAUTH_CLIENT_FILE": "C:\\path\\to\\client_secret_desktop.json"
      }
    }
  }
}
```

Claude Code equivalent (documented in README, same stdio transport):

```powershell
claude mcp add gmail-docs --env GOOGLE_OAUTH_CLIENT_FILE=C:\path\to\client_secret_desktop.json -- node C:\path\to\gmail-docs-mcp\dist\index.js
```

---

## 11. Testing strategy

All tests run offline with no Google credentials.

| Layer | What's tested | How |
|---|---|---|
| `validation.ts` | emails, CR/LF injection, doc-ID regex, blank strings | Pure unit tests |
| `gmailService` | MIME headers, To/Cc/Bcc mapping, RFC 2047 subject, CRLF, Base64URL (no `+ / =`), `userId: 'me'`, `retry: false` | Mock `users.messages.send`; decode `raw` and assert |
| `gmailService` errors | 400/403/429 → mapped; timeout → `OUTCOME_UNKNOWN` and **send called exactly once** | Mock rejections with `GaxiosError` shapes |
| `docsService` plan | empty doc, doc ending in text, doc ending in blank line, emoji/non-BMP offsets, tabs, non-paragraph tail → unsupported | Fixture `Document` JSON → `computeAppendPlan` |
| `docsService` write | only `insertText` sent; `requiredRevisionId` set; conflict → one refetch; two conflicts → error, `batchUpdate` called twice max; 404/403 mapped; timeout not retried | Mock `documents.get` / `batchUpdate` |
| `errors.ts` | redaction of token-like strings | Unit tests |
| MCP integration | `tools/list` returns exactly two tools with expected names/annotations; invalid inputs rejected; handler errors are `isError` results | `createServer(fakeDeps)` + SDK client over in-memory transport |
| stdout hygiene | spawn `node dist/index.js`, send `initialize` + `tools/list`, assert every stdout line parses as JSON-RPC; logs appear on stderr; no token patterns in either stream | Child-process test with a fake token file |

---

## 12. Security summary

| Threat | Mitigation |
|---|---|
| Token leakage via logs/results | Redaction in logger and error mapper; results contain only IDs/URLs; tests scan output |
| Token leakage via Git | Token stored outside repo; `.gitignore` covers `token*.json`, `client_secret*.json`, `.env`, `dist/` |
| Over-broad access | Exactly two scopes; no Drive/Gmail-read clients constructed |
| OAuth code interception | PKCE S256, random `state`, `127.0.0.1` ephemeral port, single-use listener with timeout |
| Email header injection | CR/LF rejected in subject and addresses; addresses validated |
| Duplicate side effects | `retry: false` on mutations; `OUTCOME_UNKNOWN` instead of retry; only precondition-rejected Docs writes are retried (once) |
| Destructive doc edits | Only `insertText` ever built; asserted in tests |
| Unrequested actions | No side effects at startup; tool descriptions say "sends immediately"; no defaults for recipients/content |

---

## 13. Key design decisions

| Decision | Alternative considered | Why |
|---|---|---|
| Separate `npm run auth` CLI | OAuth flow triggered inside the MCP server on first call | Server runs headless under Claude Desktop; an interactive flow there would block calls, risk stdout output, and leave a listener running |
| Lazy credential load | Fail fast at startup | Server still lists tools and gives an actionable error, instead of Claude reporting a crashed server |
| Inject API clients into services | Construct `google.gmail()` inside services | Enables credential-free unit tests |
| Pure `buildMimeMessage` / `computeAppendPlan` | Inline logic in handlers | The trickiest logic (encoding, indexes) is tested in isolation |
| Token file (0600) for MVP | OS keychain | Beginner-friendly, no native modules; interface allows later swap |
| Plain addresses only (no display names) | Full RFC 5322 address parsing | Removes quoting/encoding edge cases for MVP |
| Errors as `isError` tool results | Throwing protocol errors | Model can read the message and tell the user what to do |

---

## 14. Implementation order

1. Scaffold (`package.json`, `tsconfig.json`, `.gitignore`, `.env.example`, vitest).
2. `utils/` (validation, errors, logger) + tests.
3. `services/gmailService.ts` + tests.
4. `services/docsService.ts` + tests.
5. `auth/` (tokenStore, googleAuth, loopbackFlow, cli).
6. `tools/` + `server.ts` + `index.ts`; integration tests.
7. `npm run typecheck && npm run build && npm test`; fix all failures.
8. README: Google Cloud setup, scopes, auth, Claude Desktop / Claude Code config, example calls, troubleshooting, security notes.
9. Manual live check (user-run): `npm run auth`, send an email to self, append to a scratch doc. Report only what was actually tested.
