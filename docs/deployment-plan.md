# Deployment Plan: gmail-docs-mcp on Vercel

This plan moves the server from a **local stdio process** (started by Claude Desktop) to a **remote MCP server over Streamable HTTP** hosted on Vercel. It covers the code changes, secrets, access control, how clients connect, verification, and rollback.

> **This is a scope change.** The [problem statement](problemStatement.md) lists remote hosting and HTTP transport as out of scope for v1 (§2, §5, §11), and [architecture.md](architecture.md) assumes stdio. Treat this as **v2**. Keep the stdio entry point working, and update both docs when this ships.

> **Implementation status (2026-12-01).** All §3.1 code changes are implemented and tested: `src/http/handler.ts`, `src/http/devServer.ts`, `src/googleDeps.ts`, `api/mcp.js`, env-based client config and token store, `vercel.json`, `.vercelignore`, and `test/http.test.ts`. 117 tests pass. `api/mcp.js` was run locally with env-only credentials against the real Google API; the call was a read of a non-existent document, so it had no side effects. **Not done (needs your Vercel account):** `vercel link`, setting env vars, deploying, the firewall rule, and the §5 checks on the live URL.

> **Security first.** Once deployed, a public URL can **send email as you** and **edit your Google Docs**. Nothing in this plan goes live until the endpoint requires authentication (Phase 1, step 3). A leaked endpoint secret is as serious as a leaked Gmail password.

---

## 1. Target architecture

```mermaid
flowchart LR
    CC[Claude Code] -->|HTTPS + Bearer| V
    CD[Claude Desktop<br/>via mcp-remote bridge] -->|HTTPS + Bearer| V
    subgraph Vercel
      V[api/mcp<br/>Node.js Function, Fluid compute] --> H[createMcpHandler<br/>stateless, per request]
      H --> S[createServer deps<br/>same two tools]
      ENV[(Secret env vars<br/>client id/secret, refresh token,<br/>MCP auth token)]
    end
    S -->|OAuth bearer| G1[Gmail API]
    S -->|OAuth bearer| G2[Google Docs API]
    ENV -.read at cold start.-> V
```

What stays the same:
- `createServer(deps)`, both tools, the Gmail/Docs services, validation, error mapping, and redaction. The architecture already keeps these separate from the transport, so they are reused unchanged.
- The `npm run auth` CLI. It still runs **on your laptop**, once, to obtain the refresh token. Vercel functions cannot open a browser or run a loopback listener.

What changes:

| Concern | Local (today) | Vercel |
|---|---|---|
| Transport | `serveStdio` | `createMcpHandler(...).fetch(Request)` in a Vercel Function (Web-standard `Request`→`Response`) |
| Process lifetime | Long-lived child process | Short-lived, stateless invocations; a module-level cache survives only while the instance is warm |
| OAuth client config | `credentials.json` file | `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET` env vars |
| Refresh token | `token.json` (read/write) | `GOOGLE_REFRESH_TOKEN` **Secret** env var (read-only) |
| Who can call it | Only Claude Desktop on your machine | Anyone with the URL, so **must** require a bearer token |
| Logs | stderr → Claude Desktop log files | stderr → Vercel runtime logs (same redacted JSON lines) |

Two things that look relevant but aren't needed:
- **`mcp-handler` package.** Vercel's guide uses it, but our SDK (`@modelcontextprotocol/server` v2) already provides `createMcpHandler` with a Web-standard `fetch`. That is what Vercel's adapter wraps, so there is no extra dependency.
- **Next.js.** A plain `api/` directory function is enough.

---

## 2. Facts this plan relies on (checked 2026-12-01)

| Fact | Source |
|---|---|
| Node.js Functions in root `api/` may export `export default { fetch(request) { ... } }` (Web-standard). TypeScript `.ts` is supported. ESM requires `"type": "module"`, which this project already has. | Vercel docs: Functions → Node.js runtime |
| Node versions available: 26.x (default), 24.x, 22.x. Pin with `"engines": { "node": "24.x" }`. | Vercel docs: Node.js versions |
| Fluid compute default duration is 300 s on all plans (Hobby max 300 s; Pro/Enterprise max 800 s). Configure via `vercel.json` → `functions["api/mcp.js"].maxDuration`. | Vercel docs: Configuring maximum duration |
| Secret env vars are write-only after saving and are redacted from build logs. Add with `vercel env add NAME <env> --sensitive`. There is a 64 KB total env var limit per deployment. | Vercel docs: Sensitive (Secret) environment variables |
| Standard Deployment Protection covers **preview** deployments, not production domains. Automation can bypass it with the `x-vercel-protection-bypass` header. | Vercel docs: Deployment Protection; MCP guide |
| SDK `createMcpHandler` defaults to **stateless** serving (fresh instance per request; GET/DELETE return 405). This suits serverless. | `@modelcontextprotocol/server` 2.4.0 typings |
| SDK exports `requireBearerAuth`, `verifyBearerToken`, `bearerAuthChallengeResponse`, and `originValidationResponse` for Web-standard requests. | `@modelcontextprotocol/server` 2.4.0 typings |

Re-check these against the live docs before starting. Vercel and the SDK change quickly.

---

## 3. Phase 1: Private remote server (bearer token)

The goal is one user (you), with access from Claude Code and Claude Desktop, protected by a long random secret.

### 3.1 Code changes

| File | Change |
|---|---|
| `src/http/handler.ts` *(new)* | Builds `createMcpHandler(() => createServer(deps), { onerror })` **once at module scope**, so warm invocations reuse it. Wraps it in a `fetch(request)` that runs these steps in order: **(1)** reject a non-`POST` method with 405, **(2)** reject a disallowed `Origin` (browsers) via `originValidationResponse`, **(3)** return 503 if no valid `MCP_AUTH_TOKENS` is configured (fail closed), **(4)** check the bearer token (§3.3), **(5)** reject bodies over `MCP_MAX_BODY_BYTES` (default 1 MB) with 413, **(6)** delegate to `handler.fetch(request)`. `src/http/devServer.ts` (`npm run dev:http`) serves the same handler on `127.0.0.1:3000` for local testing. |
| `api/mcp.js` *(new)* | `import { fetchHandler } from '../dist/http/handler.js'; export default { fetch: fetchHandler };`. It points at the compiled output so Vercel doesn't need to handle the repo's NodeNext `.js`-suffixed TypeScript imports. |
| `src/config.ts` | Add an `http` mode. Read `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET` as an alternative to `GOOGLE_OAUTH_CLIENT_FILE`. Read `GOOGLE_REFRESH_TOKEN` and `GOOGLE_GRANTED_SCOPES` as an alternative to the token file. Read `MCP_AUTH_TOKENS` (comma-separated, for rotation) and `MCP_ALLOWED_ORIGINS`. |
| `src/auth/tokenStore.ts` | Add `createEnvTokenStore(env)`. `read()` returns `{ refresh_token, scope }` from env, and `write()` is a no-op that logs `auth.refresh_token_rotated_but_not_persisted` as a warning. Google rarely rotates refresh tokens for installed-app clients; if it does, re-run the token-upload step (§3.4). |
| `src/auth/googleAuth.ts` | `readOAuthClientConfig` gains an env-var path. Selection rule: if the env vars are present, use them; otherwise use the file. |
| `src/index.ts` | Unchanged, so the stdio mode keeps working locally. |
| `vercel.json` *(new)* | See §3.2. |
| `package.json` | Add `"engines": { "node": "24.x" }`. Keep `build` as `tsc -p tsconfig.build.json` (Vercel runs `npm run build`). |
| `test/http.test.ts` *(new)* | Call `fetchHandler` directly with `Request` objects. Cover: 401 without or with a wrong token; 405 on GET; 403 on a foreign `Origin`; 413 on an oversized body; `tools/list` succeeds with a valid token; the token never appears in responses or logs. Reuse the fake `ToolDeps` from `server.integration.test.ts`. |

Everything that talks to Google stays untouched. That includes `retry: false` on mutations and `OUTCOME_UNKNOWN` instead of retrying.

### 3.2 `vercel.json`

```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "framework": null,
  "installCommand": "npm ci",
  "buildCommand": "npm run build",
  "outputDirectory": "public",
  "functions": {
    "api/mcp.js": { "maxDuration": 60 }
  },
  "regions": ["iad1"],
  "rewrites": [{ "source": "/mcp", "destination": "/api/mcp" }]
}
```

- **`outputDirectory: "public"`.** A non-framework project with a build command needs an output directory; `public/index.html` is a static placeholder page with no secrets.
- **`.vercelignore`.** Keeps `.env`, `credentials*.json`, `token*.json`, `dist/`, tests, and docs out of the CLI upload. Vercel rebuilds `dist/` itself.

- **`maxDuration: 60`.** Each tool call makes at most 3 Google API calls with 30 s timeouts. 60 s bounds a stuck call well under the plan maximum.
- **`iad1`** is the default region and close to Google's US endpoints. Change it if most of your usage is elsewhere.
- The endpoint is `https://<project>.vercel.app/api/mcp`. Optionally add a rewrite so `/mcp` maps to `/api/mcp`.

### 3.3 Endpoint authentication

- **Secret:** `MCP_AUTH_TOKENS`, holding one or more random strings of 32+ bytes, for example:
  ```powershell
  node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
  ```
  Store it as a **Secret** env var and in your password manager. Never commit it.
- **Check:** hash the presented token and each configured token with SHA-256 and compare the digests with `crypto.timingSafeEqual`, checking every configured token with no early exit. On failure, return 401 with `WWW-Authenticate: Bearer realm="gmail-docs-mcp"` (plus `error="invalid_token"` when a token was sent). Log only `auth.rejected` with no header contents. Tokens shorter than 32 characters are ignored; if no valid token is configured, every request gets 503.
- **Rotation:** set `MCP_AUTH_TOKENS=new,old`, redeploy, update the clients, then remove `old` and redeploy.
- **Origin:** MCP clients don't send `Origin`. Requests that *do* (browsers) are rejected unless they're listed in `MCP_ALLOWED_ORIGINS`, which is empty by default.
- **Rate limit:** add a Vercel Firewall rule (Project → Firewall → Rate limiting) on `/api/mcp`, for example 30 requests per minute per IP. Sending email is the costliest thing to have abused.

### 3.4 Secrets and environment variables

| Variable | Type | Value / source | Environments |
|---|---|---|---|
| `GOOGLE_OAUTH_CLIENT_ID` | Config | `installed.client_id` from `credentials.json` | Production |
| `GOOGLE_OAUTH_CLIENT_SECRET` | **Secret** | `installed.client_secret` (not truly confidential for Desktop clients, but keep it private) | Production |
| `GOOGLE_REFRESH_TOKEN` | **Secret** | From `token.json`, produced by `npm run auth` on your laptop | Production **only** |
| `GOOGLE_GRANTED_SCOPES` | Config | `token.json` → `scope` | Production |
| `MCP_AUTH_TOKENS` | **Secret** | Generated in §3.3 | Production **only** |
| `LOG_LEVEL` | Config | `info` | All |

Upload secrets **without printing them** to the terminal. Pipe them straight into the CLI (PowerShell, from the project folder):

```powershell
node -e "process.stdout.write(require(process.env.GOOGLE_OAUTH_TOKEN_PATH).refresh_token)" | vercel env add GOOGLE_REFRESH_TOKEN production --sensitive
```

(Load `.env` first, or replace `process.env.GOOGLE_OAUTH_TOKEN_PATH` with the full path to `token.json`.) Repeat the same pattern for the client secret.

**Do not give Preview deployments the Google refresh token or the MCP token.** Previews are separate URLs. Without the token they can't act on your account, and they stay behind Vercel's Standard Deployment Protection.

### 3.5 Google Cloud changes

- **Leave the app in Testing (fine to start, but it expires weekly).** Refresh tokens for *External* apps in **Testing** expire after **7 days**. A deployed server then starts returning `AUTH_REVOKED` every week. You can live with that by re-running §3.4's token upload weekly.
- **Better: publish the app** (Google Auth Platform → Audience → **Publish app**). For a personal project you can stay **unverified**: you see the "unverified app" screen once, and Google caps unverified apps at 100 users. Refresh tokens then stop expiring after 7 days.
- No redirect-URI changes are needed. The OAuth flow still runs locally via the loopback CLI, and Vercel only uses the refresh token.

### 3.6 Deploy steps

1. **Prerequisites:** a Vercel account, and the CLI installed (`npm i -g vercel`, then `vercel login`).
2. **Put the project in Git and push it to a private GitHub repo.** Before pushing, check that `.gitignore` excludes `credentials.json`, `.env`, `token*.json`, and `dist/`:
   ```powershell
   git init
   ```
   ```powershell
   git status --ignored
   ```
3. **Implement §3.1** and confirm locally:
   ```powershell
   npm run typecheck
   ```
   ```powershell
   npm test
   ```
4. **Link the project:** `vercel link`. Then set the Node version to 24.x (Project Settings) to match `engines`.
5. **Add env vars** (§3.4) for **Production** only.
6. **Deploy a preview** without secrets:
   ```powershell
   vercel deploy
   ```
   Check that the build succeeds and that `POST /api/mcp` without a token returns **401**. Use the bypass header if preview protection blocks you.
7. **Deploy to production:**
   ```powershell
   vercel deploy --prod
   ```
8. **Verify** using §5.
9. **Connect your clients** using §4.

---

## 4. Connecting clients

**Claude Code** (supports remote HTTP servers with headers natively):

```powershell
claude mcp add --transport http gmail-docs https://<project>.vercel.app/api/mcp --header "Authorization: Bearer <MCP token>"
```

**Claude Desktop.** Claude Desktop's custom remote connectors use OAuth, not a static header, so Phase 1 connects through the `mcp-remote` stdio↔HTTP bridge in `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "gmail-docs-remote": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://<project>.vercel.app/api/mcp", "--header", "Authorization:${MCP_AUTH}"],
      "env": { "MCP_AUTH": "Bearer <MCP token>" }
    }
  }
}
```

- `mcp-remote` is a third-party npm package. Pin a version you have reviewed instead of using `-y` with the latest.
- This puts the MCP token in the Claude config file. It's acceptable because the token only grants access to this endpoint, which you can rotate, but it's still a secret: keep the file private.
- Remove (or rename) the local `gmail-docs` stdio entry so Claude doesn't see the two tools twice.

**Claude.ai web / mobile custom connectors** need the OAuth flow. See Phase 2.

---

## 5. Verification

Run these in order after the production deploy. Steps 1–4 have no side effects.

| # | Check | Expected |
|---|---|---|
| 1 | `POST /api/mcp` with no `Authorization` | `401` with a `WWW-Authenticate: Bearer` header |
| 2 | Same request with a wrong token | `401`; the logs show `auth.rejected` and no header value |
| 3 | `GET /api/mcp` | `405` |
| 4 | MCP Inspector (`npx @modelcontextprotocol/inspector`) → Streamable HTTP, URL plus the bearer header → **List tools** | Exactly `gmail_send_email` and `google_docs_append_text` |
| 5 | Call `google_docs_append_text` on a **scratch doc** | Text appended once; the result has the doc URL |
| 6 | Call `gmail_send_email` **to yourself** | One email in your inbox; result has `messageId` |
| 7 | Vercel → Logs: search for `ya29.`, `1//`, `GOCSPX-`, and your MCP token | No matches |
| 8 | Call a tool with invalid input | `isError` result with `INVALID_INPUT`; no Google API call |

Also check the cold-start time in the Vercel logs (function duration on the first call). The server imports only the Gmail and Docs modules from `googleapis`, so it should stay small. If cold starts exceed about 2 s, consider the per-API packages `@googleapis/gmail` and `@googleapis/docs`.

---

## 6. Phase 2 (optional): OAuth for Claude.ai custom connectors

This lets the server be added in Claude (web, desktop, mobile) under **Settings → Connectors → Add custom connector** without the `mcp-remote` bridge.

- Implement MCP authorization. The server acts as an OAuth 2.1 **protected resource**: it publishes `/.well-known/oauth-protected-resource` (SDK: `buildOAuthProtectedResourceMetadata`) and verifies access tokens with `requireBearerAuth({ verifier, resource })`.
- Use an existing authorization server rather than writing one, for example Auth0, Clerk, WorkOS, or Stytch, configured to allow **only your account**. The verifier checks the token's issuer, audience (`resource` = your MCP URL), expiry, and subject (your user ID).
- The Google refresh token stays a server-side secret, so this is still a single-user server. Making it multi-user (each user's own Gmail) is a larger redesign: per-user token storage in an encrypted database, a Google OAuth web-client redirect hosted on Vercel, and Google app verification for the sensitive scopes. That is out of scope here.

---

## 7. Operational concerns and risks

| Risk | Mitigation |
|---|---|
| **The endpoint is public and can send mail as you** | Required bearer token; per-IP rate limiting; a token that can be rotated; consider a Vercel spend limit. Phase 2 adds per-user identity. |
| **Duplicate send after an HTTP-level retry** (a client or proxy resends a POST after a timeout) | The server never retries itself (`retry: false`, `OUTCOME_UNKNOWN`). Stateless functions can't remove duplicates on their own. **Optional hardening:** add an idempotency guard in Upstash Redis (Vercel Marketplace) keyed on a hash of `(tool, arguments)` with a 2-minute TTL, set *before* the Google call, returning `OUTCOME_UNKNOWN` on a repeat. |
| **Weekly token expiry in Testing mode** | Publish the Google app (§3.5), or re-upload the token weekly. |
| **Refresh token rotation can't be written back** (env vars are read-only at runtime) | The server logs a warning; re-run §3.4. If this ever happens frequently, move the token to Upstash Redis (encrypted) with a write-back. |
| **Secrets in logs** | Redaction (already in place) plus never logging headers or bodies. Vercel log retention depends on your plan; treat the logs as sensitive. |
| **Preview deployments exposing tools** | Previews get no Google or MCP secrets and stay behind Standard Deployment Protection. |
| **Function timeout mid-send** | `maxDuration` 60 s is greater than the 30 s Google timeout, so the timeout surfaces as `OUTCOME_UNKNOWN`, not a killed function. |
| **Breaking local usage** | The stdio entry point and `npm run auth` stay; both modes share `createServer`. |

---

## 8. Rollback

- **Bad deploy:** in the Vercel dashboard, use **Instant Rollback** to the previous production deployment, or redeploy an earlier commit.
- **Suspected token leak:**
  1. Remove it from `MCP_AUTH_TOKENS` and redeploy, which cuts off access immediately.
  2. Revoke the Google grant at <https://myaccount.google.com/permissions>.
  3. Run `npm run auth -- --reset`, then re-upload `GOOGLE_REFRESH_TOKEN`.
- **Abandon remote hosting:** delete the Vercel project (this removes the env vars) and point Claude Desktop back to the local stdio config.

---

## 9. Checklist

- [x] Problem statement and architecture docs updated to describe v2 remote mode
- [x] `src/http/handler.ts`, `api/mcp.js`, env-based client config and token store implemented
- [x] `test/http.test.ts` passes (auth, method, origin, size, no secret leakage)
- [x] `vercel.json` and `.vercelignore` added; Node 24.x pinned
- [ ] Repo pushed to a **private** Git remote; `git status --ignored` confirms no secrets are tracked
- [ ] Google app published (or the weekly re-auth accepted)
- [ ] Production-only Secret env vars set; previews have none
- [ ] Firewall rate-limit rule on `/api/mcp`
- [ ] All verification steps in §5 pass
- [ ] Claude Code and/or Claude Desktop connected; local stdio entry removed from the Claude config
- [ ] MCP token stored in a password manager; rotation steps written down
