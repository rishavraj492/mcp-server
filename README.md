# gmail-docs-mcp

A small, local **Model Context Protocol (MCP) server** that lets Claude do exactly two things with your Google account:

| Tool | What it does |
|---|---|
| `gmail_send_email` | **Sends** a plain-text email immediately from your Gmail (not a draft). |
| `gmail_create_draft` | Saves a plain-text email as a **draft** in your Gmail Drafts folder. Nothing is sent. |
| `google_docs_append_text` | Appends plain text to the **end** of an existing Google Doc. Never deletes or replaces anything. |

It runs on your computer, is started by Claude Desktop over `stdio`, and talks directly to Google's APIs. No hosted backend, no database, no web server.

Optionally, the same tools can be deployed as a **private remote MCP server on Vercel** (Streamable HTTP, protected by a bearer token). See [§11](#11-remote-deployment-on-vercel) and [docs/deployment-plan.md](docs/deployment-plan.md).

- Design: [docs/architecture.md](docs/architecture.md)
- Requirements: [docs/problemStatement.md](docs/problemStatement.md)
- Remote deployment: [docs/deployment-plan.md](docs/deployment-plan.md)

---

## Contents

1. [Requirements](#1-requirements)
2. [Install and build](#2-install-and-build)
3. [Google Cloud setup (one time)](#3-google-cloud-setup-one-time)
4. [Authorize your Google account](#4-authorize-your-google-account)
5. [Connect to Claude Desktop](#5-connect-to-claude-desktop)
6. [Using Claude Code instead](#6-using-claude-code-instead)
7. [Example tool calls](#7-example-tool-calls)
8. [Troubleshooting](#8-troubleshooting)
9. [Security notes](#9-security-notes)
10. [Development](#10-development)
11. [Remote deployment on Vercel](#11-remote-deployment-on-vercel)

---

## 1. Requirements

- **Node.js 24 LTS** (`node --version`). `package.json` pins `24.x` so Vercel uses the same version; Node 20+ works locally with an engine warning. Download from <https://nodejs.org>.
- A Google account (Gmail / Google Workspace).
- **Claude Desktop** (or Claude Code — see §6).

## 2. Install and build

```bash
cd "path/to/this/folder"
npm install
npm run build
```

`npm run build` compiles TypeScript from `src/` into `dist/`. The server entry point is `dist/index.js`.

## 3. Google Cloud setup (one time)

You need a Google Cloud project with the two APIs enabled and an OAuth client of type **Desktop app**. Google renames console menus from time to time; if a label differs, look for the closest match.

1. **Create or select a project.** Open <https://console.cloud.google.com/>, then use the project picker at the top to create a project (for example `gmail-docs-mcp`) or pick an existing one.
2. **Enable the APIs.** Go to **APIs & Services → Library** and enable:
   - **Gmail API**
   - **Google Docs API**
3. **Configure the OAuth consent screen.** Go to **APIs & Services → OAuth consent screen** (also called **Google Auth Platform**).
   - App name: anything, for example `gmail-docs-mcp`. Support email: your email.
   - Audience / user type: **External** for a personal Gmail account. Use **Internal** only if you are in a Google Workspace organization and want to limit the app to it.
   - While the app is in **Testing**, add your own Google address under **Test users**. Only test users can authorize it.
   - You do not have to add scopes here. The app requests them during authorization.
4. **Create the OAuth client.** Go to **APIs & Services → Credentials → Create credentials → OAuth client ID** (or **Google Auth Platform → Clients → Create client**).
   - Application type: **Desktop app**. Name: anything.
   - Click **Create**, then **Download JSON**.
5. **Store the client file somewhere safe outside this repository**, for example:
   - Windows: `C:\Users\<you>\.config\gmail-docs-mcp\client_secret_desktop.json`
   - macOS/Linux: `~/.config/gmail-docs-mcp/client_secret_desktop.json`

   Then tell the server where it is. Copy `.env.example` to `.env` and set:
   ```dotenv
   GOOGLE_OAUTH_CLIENT_FILE=C:\Users\<you>\.config\gmail-docs-mcp\client_secret_desktop.json
   ```
   `.env` is used only by `npm run auth`. Claude Desktop gets the same path through its config (§5).

### Values you supply from Google Cloud Console

| Value | Where it comes from | Where it goes |
|---|---|---|
| OAuth client JSON (contains `client_id`, `client_secret`) | Credentials → your **Desktop app** client → Download JSON | A file on disk; its **path** goes in `GOOGLE_OAUTH_CLIENT_FILE` |
| Your Google address as a test user | OAuth consent screen → Test users | Entered in the console only |

Nothing else is needed. You never paste tokens anywhere.

### The two permissions (scopes) requested

| Scope | What it allows | Used by |
|---|---|---|
| `https://www.googleapis.com/auth/gmail.send` | Send email as you. It **cannot** read, search, list, or delete your mail. | `gmail_send_email` |
| `https://www.googleapis.com/auth/documents` | View and edit your Google Docs. It does **not** give Drive file listing, sharing, or deletion. | `google_docs_append_text` |
| `https://www.googleapis.com/auth/gmail.compose` | Create drafts (and send). It **cannot** read, search or list your mail. | `gmail_create_draft` |

> **Upgrading from the two-tool version:** the draft tool needs the new `gmail.compose` scope. Run `npm run auth -- --reset` once, then (for Vercel) re-upload `GOOGLE_REFRESH_TOKEN` and `GOOGLE_GRANTED_SCOPES`.

No other scopes are requested. In particular, no Drive scopes and no Gmail read scopes.

> **Google's "unverified app" screen.** Both scopes are classified as *sensitive*, so while your app is in Testing, Google shows "Google hasn't verified this app". That's expected for your own personal project. Click **Continue** to proceed.
>
> **7-day expiry in Testing mode.** For *External* apps in **Testing** status, Google expires refresh tokens after 7 days. When that happens, tools return `AUTH_REVOKED`; run `npm run auth -- --reset` again. To avoid this, publish the app (**Audience → Publish app**). Then Google may ask for verification for public use, but you can keep using it yourself.

## 4. Authorize your Google account

```bash
npm run auth
```

This:

1. builds the project,
2. opens your browser at Google's consent screen (if it doesn't open, copy the printed URL),
3. listens **once** on `http://127.0.0.1:<random port>` for Google's redirect (PKCE + `state` protected; the listener closes right after, or after 5 minutes),
4. checks that **both** permissions were granted,
5. saves only the **refresh token** to a private file:

| OS | Token file |
|---|---|
| Windows | `%APPDATA%\gmail-docs-mcp\token.json` |
| macOS | `~/Library/Application Support/gmail-docs-mcp/token.json` |
| Linux | `$XDG_CONFIG_HOME/gmail-docs-mcp/token.json` (default `~/.config/...`) |

Override the location with `GOOGLE_OAUTH_TOKEN_PATH` (or `GMAIL_DOCS_MCP_TOKEN_FILE`, which wins if both are set). On macOS and Linux the file is created with `0600` permissions. On Windows it is protected by your user profile's permissions.

**Re-authorize** (revoked access, expired token, wrong account, missing permission):

```bash
npm run auth -- --reset
```

This revokes the old grant (best effort), deletes the token file, and runs the flow again. You can also remove access at any time at <https://myaccount.google.com/permissions>.

## 5. Connect to Claude Desktop

Anthropic's official guide: <https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop>

1. Find the absolute path to Node.js:
   - Windows (PowerShell): `(Get-Command node).Source` → for example `C:\Program Files\nodejs\node.exe`
   - macOS/Linux: `which node` → for example `/usr/local/bin/node`
2. Open the Claude Desktop config file: in Claude Desktop, go to **Settings → Developer → Edit Config**. It lives at:
   - Windows: `%APPDATA%\Claude\claude_desktop_config.json`
   - macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
3. Add the server under `mcpServers`. Use absolute paths. In JSON on Windows, write each backslash as `\\`.

**Windows example**

```json
{
  "mcpServers": {
    "gmail-docs": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\Users\\<you>\\path\\to\\gmail-docs-mcp\\dist\\index.js"],
      "env": {
        "GOOGLE_OAUTH_CLIENT_FILE": "C:\\Users\\<you>\\.config\\gmail-docs-mcp\\client_secret_desktop.json"
      }
    }
  }
}
```

**macOS example**

```json
{
  "mcpServers": {
    "gmail-docs": {
      "command": "/usr/local/bin/node",
      "args": ["/Users/<you>/path/to/gmail-docs-mcp/dist/index.js"],
      "env": {
        "GOOGLE_OAUTH_CLIENT_FILE": "/Users/<you>/.config/gmail-docs-mcp/client_secret_desktop.json"
      }
    }
  }
}
```

Only **paths** go in `env`. Never put tokens or secrets in the Claude config. If you moved the token file, also set `GMAIL_DOCS_MCP_TOKEN_FILE`. For more detailed logs, add `"LOG_LEVEL": "debug"`.

4. **Fully quit and restart Claude Desktop.** Closing the window isn't enough; quit from the tray or menu bar.
5. Check that the tools appear. Open the tools/connectors menu in the chat box: `gmail-docs` should list **`gmail_send_email`** and **`google_docs_append_text`**.

## 6. Using Claude Code instead

The same stdio server works with Claude Code:

```bash
claude mcp add gmail-docs --scope user \
  --env GOOGLE_OAUTH_CLIENT_FILE=/absolute/path/to/client_secret_desktop.json \
  -- node /absolute/path/to/gmail-docs-mcp/dist/index.js
```

Windows (PowerShell, one line):

```powershell
claude mcp add gmail-docs --scope user --env GOOGLE_OAUTH_CLIENT_FILE=C:\Users\<you>\.config\gmail-docs-mcp\client_secret_desktop.json -- node C:\Users\<you>\path\to\gmail-docs-mcp\dist\index.js
```

Check it with `claude mcp list`, or with `/mcp` inside Claude Code.

## 7. Example tool calls

You normally just ask Claude, for example: *"Email alex@example.com with subject 'Notes' saying the meeting moved to 3pm."* Claude then calls the tools with arguments like these.

**`gmail_send_email`**

```json
{
  "to": ["alex@example.com"],
  "cc": ["sam@example.com"],
  "subject": "Meeting moved",
  "body": "Hi Alex,\n\nThe meeting moved to 3pm.\n\nThanks"
}
```

Result:

```json
{ "messageId": "18c2f0a1b2c3d4e5", "threadId": "18c2f0a1b2c3d4e5", "to": ["alex@example.com"], "cc": ["sam@example.com"] }
```

**`google_docs_append_text`**: the `documentId` is the part of the doc URL between `/d/` and `/edit`:
`https://docs.google.com/document/d/`**`1AbC...xyz`**`/edit`

```json
{ "documentId": "1AbC...xyz", "text": "Action items:\n- Send recap\n- Book room" }
```

Result:

```json
{ "documentId": "1AbC...xyz", "charactersAppended": 38, "url": "https://docs.google.com/document/d/1AbC...xyz/edit" }
```

The text goes at the end of the document's main body (the first tab, for multi-tab documents), as a new paragraph. It takes on the formatting of the previous last paragraph. For example, if the doc ends with a bullet list, the new text continues that list.

## 8. Troubleshooting

Tool errors start with a code; this table says what to do.

| Error code | Meaning / fix |
|---|---|
| `AUTH_REQUIRED` | No saved authorization, the client file is missing or invalid, or a permission is missing. Check `GOOGLE_OAUTH_CLIENT_FILE` in the Claude config, then run `npm run auth`. |
| `AUTH_REVOKED` | Google rejected the saved token (revoked, expired, 7-day Testing expiry, or the OAuth client changed). Run `npm run auth -- --reset`. |
| `PERMISSION_DENIED` | The account can't edit that doc, an API isn't enabled in your Cloud project, or a scope wasn't granted. |
| `NOT_FOUND` | No doc with that ID is visible to the authorized account. Check the ID and which Google account you authorized. |
| `RATE_LIMITED` | Gmail or Docs quota exceeded. Wait and try again. |
| `UNSUPPORTED_DOCUMENT` | The doc's body doesn't end in a normal paragraph. Nothing was changed. |
| `REVISION_CONFLICT` | Someone kept editing the doc during the append. Nothing was appended; try again. |
| `UPSTREAM_UNAVAILABLE` | Google couldn't be reached and nothing was sent or changed. Check your connection and retry. |
| `OUTCOME_UNKNOWN` | The connection failed **after** the request was sent. The email may have been sent, or the text may have been appended. **Check Gmail's Sent folder, or the document, before retrying.** The server never retries these automatically. |
| `INVALID_INPUT` / "Input validation error" | A field is missing, blank, or malformed, for example a bad email address or a URL passed instead of a doc ID. |

Other issues:

- **Tools don't appear in Claude Desktop.** Use absolute paths, make sure you ran `npm run build`, and fully restart Claude Desktop. Logs are in `%APPDATA%\Claude\logs\mcp*.log` (Windows) or `~/Library/Logs/Claude/mcp*.log` (macOS). The server's own diagnostic lines are JSON written to stderr and appear there.
- **"Google did not return a refresh token".** Remove the app at <https://myaccount.google.com/permissions>, then run `npm run auth -- --reset`.
- **`Error 403: access_denied` on the consent screen.** Add your account as a **Test user** (§3, step 3).
- **`redirect_uri_mismatch`.** The OAuth client is not a **Desktop app**. Create a Desktop app client and download its JSON.
- **Browser didn't open during `npm run auth`.** Copy the printed URL into your browser on the same machine.
- **Test without Claude.** `npx @modelcontextprotocol/inspector node dist/index.js` (set `GOOGLE_OAUTH_CLIENT_FILE` in your shell first).

## 9. Security notes

- **Least privilege:** only `gmail.send` and `documents` are requested. The server never builds a Drive client or a Gmail read client.
- **Secrets stay out of Git:** `.gitignore` excludes `.env`, `client_secret*.json`, `token*.json`, and `dist/`. The token file lives in your user config directory, outside the project.
- **Never logged:** tokens, authorization codes, and client secrets are never written to logs or tool results. Logs and errors also pass through a redaction filter. Email subjects/bodies and document text are not logged.
- **Desktop client secret is not confidential:** Google treats Desktop OAuth clients as *public* clients. Protection comes from PKCE (S256), the `state` check, and the loopback-only, single-use redirect listener. Keep the file private anyway.
- **stdout is protocol-only:** all diagnostics go to stderr, so nothing can corrupt the MCP stream.
- **Side effects only on request:** nothing is sent or edited at startup. The tool descriptions say clearly that changes are immediate. Recipients, subject, body, and document IDs are never guessed or filled in.
- **No duplicates:** sends and appends have the HTTP client's automatic retries **turned off**. An ambiguous failure is reported as `OUTCOME_UNKNOWN` instead of being repeated. The only automatic retry is one re-read and re-try of a doc append after Google *rejected* it for a revision mismatch, which means nothing was written.
- **Never destructive in Docs:** the only Docs request ever sent is `insertText`. There is no delete, no replace-all, and no document creation.
- **Revoke any time:** <https://myaccount.google.com/permissions>, or `npm run auth -- --reset`.

## 10. Development

```bash
npm run typecheck   # strict TypeScript check of src/ and test/
npm run build       # compile to dist/
npm test            # builds, then runs all tests (no Google credentials or network needed)
```

The tests mock the Google API clients. They cover MIME/Base64URL encoding, To/Cc/Bcc mapping, input validation, UTF-16 index math with emoji, the single revision-conflict retry, error mapping, the PKCE loopback listener, and the MCP tool surface. One test also runs the built server over real stdio to check that stdout carries only JSON-RPC and that no credentials appear in any output.

**Live Gmail/Docs calls are not covered by the automated tests.** After authorizing, check manually: ask Claude to email yourself, then to append a line to a scratch document.

```text
src/
├── index.ts              stdio entry point (serveStdio), lazy auth, shutdown
├── server.ts             createServer(deps): registers the three tools
├── config.ts             env + per-OS default paths
├── auth/                 googleAuth (client + scopes), tokenStore, loopbackFlow (PKCE), cli (npm run auth)
├── services/             gmailService (MIME, send), docsService (append plan, write)
├── tools/                MCP tool definitions and handlers
└── utils/                validation (zod), errors (mapping), logger (stderr), redact
```

## 11. Remote deployment on Vercel

The full plan, risks and verification steps are in [docs/deployment-plan.md](docs/deployment-plan.md). This section is the short version.

> A deployed server can **send email as you** from anywhere on the internet. It only answers requests that carry your secret bearer token. Treat that token like a password.

**What the code provides**

| File | Role |
|---|---|
| `api/mcp.js` | Vercel Function at `/api/mcp` (also `/mcp` via a rewrite). Re-exports the compiled handler. |
| `src/http/handler.ts` | Streamable HTTP handler. Requires `POST`, rejects browser `Origin`s, requires `Authorization: Bearer <token>` (constant-time check), caps the body at 1 MB, then serves MCP statelessly. |
| `src/http/devServer.ts` | Local test server: `npm run dev:http` serves `http://127.0.0.1:3000/api/mcp`. |
| `vercel.json` | `npm ci` → `npm run build`, function `maxDuration` 60 s, region `iad1`. |
| `.vercelignore` | Keeps `.env`, `credentials*.json`, and `token*.json` from ever being uploaded. |

**Environment variables (Vercel → Project → Settings → Environment Variables, Production only)**

| Variable | Secret? | Value |
|---|---|---|
| `GOOGLE_OAUTH_CLIENT_ID` | no | `installed.client_id` from `credentials.json` |
| `GOOGLE_OAUTH_CLIENT_SECRET` | yes | `installed.client_secret` |
| `GOOGLE_REFRESH_TOKEN` | yes | `refresh_token` from your `token.json` (run `npm run auth` locally first) |
| `GOOGLE_GRANTED_SCOPES` | no | `scope` from `token.json` |
| `MCP_AUTH_TOKENS` | yes | One or more random tokens of 32+ characters, comma-separated (for rotation) |
| `MCP_ALLOWED_ORIGINS` | no | Optional; leave empty |

Generate an MCP token:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Upload the refresh token without printing it (Vercel CLI, from this folder):

```powershell
node -e "process.stdout.write(require(process.argv[1]).refresh_token)" "C:path	o	oken.json" | vercel env add GOOGLE_REFRESH_TOKEN production --sensitive
```

**Deploy**

```powershell
npm test
```
```powershell
vercel link
```
```powershell
vercel deploy --prod
```

**Connect.** Claude Code:

```powershell
claude mcp add --transport http gmail-docs https://<project>.vercel.app/api/mcp --header "Authorization: Bearer <MCP token>"
```

Claude Desktop connects through the `mcp-remote` bridge (see [deployment-plan §4](docs/deployment-plan.md#4-connecting-clients)).

**Test locally first.** Set `MCP_AUTH_TOKENS` in your `.env`, run `npm run dev:http`, and point the MCP Inspector (Streamable HTTP) at `http://127.0.0.1:3000/api/mcp` with the bearer header.

**Responses you may see:** `401` means the token is missing or wrong; `403` means a browser `Origin` was rejected; `405` means the method wasn't POST; `413` means the body was over 1 MB; `503` means `MCP_AUTH_TOKENS` isn't configured (the server refuses to run unprotected).

> **Google Testing mode:** refresh tokens expire after 7 days for apps in *Testing*. Publish the Google app (it can stay unverified for personal use), or re-upload `GOOGLE_REFRESH_TOKEN` weekly.
