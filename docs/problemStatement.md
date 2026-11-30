# Problem Statement: Basic Gmail + Google Docs MCP Server

## 1. Goal

Build a small, local **Model Context Protocol (MCP) server** that Claude can use to perform two Google Workspace actions on the user's behalf:

1. Send an email using the user's Gmail account.
2. Append plain text content to an existing Google Doc.

The server should be easy to run locally, easy to understand, and suitable as a beginner-friendly MCP project. Keep the implementation focused on these two actions; do not add unrelated Google Workspace features.

## 2. Assumptions and scope

- **Primary MCP client:** Claude Desktop running a local MCP server.
- **Transport:** MCP `stdio` transport. The server is started as a child process by Claude Desktop; it does not need to expose a public HTTP endpoint.
- **Language/runtime:** TypeScript on Node.js.
- **MCP SDK:** Use the current stable v2 TypeScript server SDK (`@modelcontextprotocol/server`) and its documented `stdio` transport API. Do not copy examples written for the older v1 package without checking the migration/current documentation.
- **Google integration:** Use Google's official Node.js API client libraries where practical (`googleapis` and the supported Google OAuth client library).
- **Authentication:** One Google account on the local machine, authorized by the user through Google's OAuth consent screen.
- **Document target:** The caller supplies an existing Google Docs document ID. The server does not search Drive or create documents.
- **Email format:** Plain-text email only. No HTML, attachments, templates, or inline images in this MVP.

If the user is using Claude Code rather than Claude Desktop, provide the appropriate Claude Code MCP configuration separately in the README. Do not change the server's transport unless required by that client.

## 3. Functional requirements

### Tool A: `gmail_send_email`

Register an MCP tool named `gmail_send_email`.

**Purpose:** Send a plain-text email from the Google account that the user authorized.

**Input schema:**

| Field | Type | Required | Description |
|---|---|---:|---|
| `to` | `string[]` | Yes | One or more recipient email addresses. |
| `subject` | `string` | Yes | Email subject. Must not be blank. |
| `body` | `string` | Yes | Plain-text email body. Must not be blank. |
| `cc` | `string[]` | No | Optional CC recipients. |
| `bcc` | `string[]` | No | Optional BCC recipients. |

**Expected behavior:**

1. Validate all required fields and recipient email addresses.
2. Build a standards-compliant MIME email with the `To`, optional `Cc`/`Bcc`, `Subject`, and plain-text body headers/content.
3. Encode the MIME message using Gmail's required Base64URL encoding.
4. Call Gmail API `users.messages.send` with `userId: "me"`.
5. Return a concise success result containing the Gmail `messageId`, `threadId` (when returned), and recipient list. Do not return access or refresh tokens.

**Safety requirements:**

- Sending an email is an external, user-visible side effect. The server must send only when this tool is explicitly invoked with complete recipient, subject, and body values as part of the user's requested action.
- The tool description must clearly say that it sends immediately; it must not imply that it creates a draft.
- Do not send on server startup, in response to an incomplete request, or as an automatic retry after an uncertain send result. Avoid duplicate emails.
- Mark the tool with the appropriate MCP annotations to indicate that it is not read-only and has side effects, using the current SDK's supported annotation shape.
- Do not silently substitute or guess recipients, subject, or body content.

### Tool B: `google_docs_append_text`

Register an MCP tool named `google_docs_append_text`.

**Purpose:** Append plain text to the end of an existing Google Doc without replacing or modifying its existing content.

**Input schema:**

| Field | Type | Required | Description |
|---|---|---:|---|
| `documentId` | `string` | Yes | ID of the existing Google Doc. Accept the ID, not an arbitrary URL. |
| `text` | `string` | Yes | Text to append. Must not be blank. |

**Expected behavior:**

1. Validate the document ID and ensure the text is not blank.
2. Fetch the document with the Google Docs API `documents.get`.
3. Determine the insertion point at the end of the document body. For the MVP, support the document's main body/default tab; clearly report if the document structure is unsupported.
4. Append the supplied text after the existing content. Preserve existing content and add a sensible newline boundary so the appended text does not run into the previous paragraph.
5. Use `documents.batchUpdate` with an `insertText` request. Calculate insertion indexes correctly (Google Docs indexes use UTF-16 code units).
6. Where supported, use the fetched document revision ID as a write-control precondition. If the document changed concurrently, refetch and recalculate the insertion point once; if it changes again, return a clear error rather than risking an incorrect edit.
7. Return a success result containing the document ID, number of characters appended, and a Google Docs URL that opens the target document.

**Safety requirements:**

- Never use a replace-all operation or delete existing document content.
- Never create a new document in this MVP.
- Do not infer or guess a document ID. Require it as an input.
- Do not retry an append blindly after an uncertain API response, because this can duplicate content.

## 4. Google authentication and API setup

Create a straightforward one-time local authorization flow, for example an `npm run auth` command, that opens the user's system browser and asks the user to authorize the application.

### Google Cloud setup documented in the README

The README must explain how to:

1. Create or select a Google Cloud project.
2. Enable the **Gmail API** and **Google Docs API**.
3. Configure the OAuth consent screen for the intended test users/account.
4. Create an OAuth client of type **Desktop app**.
5. Provide the generated OAuth client configuration to the local server.
6. Run the authentication command and complete Google's consent flow.

Use the installed/desktop-app OAuth flow and PKCE as recommended by Google's current documentation. A desktop application is a public client: do not treat a client secret embedded in local configuration or source code as confidential.

### Request only the required scopes

- Gmail sending: `https://www.googleapis.com/auth/gmail.send`
- Google Docs editing: `https://www.googleapis.com/auth/documents`

Do not request broad Gmail access or Google Drive access unless a concrete implementation requirement makes it necessary. Explain in the README what each requested scope permits.

### Token storage

- Persist refresh credentials locally so the user does not need to authorize on every server start.
- Prefer the operating system credential store when practical. For a beginner MVP using a local token file, store it outside source control, restrict file permissions where supported, and document its location.
- Add credential and token files to `.gitignore`.
- Never print tokens, authorization codes, or client secrets to logs or MCP tool results.
- Provide a clear re-authentication path for revoked or expired credentials.

## 5. Technical requirements

- Use the current stable MCP TypeScript SDK v2 and its documented server/tool registration APIs.
- Use `stdio` transport for the local Claude Desktop integration.
- Use a schema validator (such as the version supported by the current SDK) for tool inputs.
- Keep Gmail, Google Docs, authentication, and MCP registration code in separate modules so the project is understandable and testable.
- Use asynchronous API calls and handle API errors without crashing the MCP process.
- Write diagnostic logs to **stderr**, never stdout. stdout is reserved for MCP protocol messages when using `stdio`.
- Return clear, user-readable tool errors for invalid input, missing permissions, missing documents, quota/rate-limit issues, and Google API failures. Do not expose secrets or raw token data.
- Handle graceful shutdown and avoid leaving local OAuth callback listeners running after authentication.
- Do not add a database, hosted backend, web UI, or public HTTP server.

## 6. Suggested project structure

The implementation may adjust names, but keep a similarly small separation of concerns:

```text
gmail-docs-mcp/
├── src/
│   ├── index.ts             # MCP server startup and stdio transport
│   ├── auth/
│   │   └── googleAuth.ts    # OAuth setup, token loading, re-authentication
│   ├── services/
│   │   ├── gmailService.ts  # MIME message creation and Gmail API call
│   │   └── docsService.ts   # Read document and append text
│   ├── tools/
│   │   ├── sendEmail.ts     # gmail_send_email tool schema/handler
│   │   └── appendDoc.ts     # google_docs_append_text tool schema/handler
│   └── utils/
│       ├── validation.ts
│       └── errors.ts
├── .env.example
├── .gitignore
├── package.json
├── tsconfig.json
└── README.md
```

Do not commit `.env`, OAuth client files containing sensitive configuration, token files, or build artifacts.

## 7. Claude Desktop configuration

Document how to build the project and register it as a local MCP server in Claude Desktop.

Provide a configuration example that uses:

- `command`: the absolute path to the Node.js executable (or a suitable package runner, if justified).
- `args`: the absolute path to the compiled server entry point.
- `env`: only the required non-secret paths/settings; do not place refresh tokens in the Claude config.

Use the current Claude Desktop configuration location and syntax documented by Anthropic. Explain that the user must restart/reload Claude Desktop and verify that both MCP tools appear in its tools/connectors interface. Include platform-specific config paths or link to Anthropic's official instructions rather than assuming one operating system.

## 8. Error handling

At minimum, handle these cases gracefully:

- Missing or malformed recipient address, subject, body, document ID, or append text.
- User has not completed OAuth authorization.
- User denied consent or revoked access.
- Refresh token is missing, invalid, or expired.
- Gmail API rejects the message or quota is exceeded.
- Google Docs document does not exist or the authorized account lacks edit access.
- Google Docs document has an unsupported body structure.
- Concurrent document edits cause a revision conflict.
- Network timeout or temporary Google API outage.

For any send/append operation whose outcome is uncertain, report that uncertainty and do not automatically repeat the side effect.

## 9. Testing requirements

Add tests that do not require real Google credentials for normal test runs. Mock the Google API clients and verify:

### Gmail tests

- A valid request creates a correctly encoded plain-text MIME message and calls `users.messages.send` with `userId: "me"`.
- `To`, `Cc`, and `Bcc` are mapped correctly.
- Missing subject/body and invalid addresses are rejected before the API call.
- Google API errors become clear tool errors.

### Google Docs tests

- A valid request reads the document and inserts text at the end of its body.
- Existing content is not deleted or replaced.
- A newline boundary is inserted when needed.
- UTF-16 index calculations work for non-BMP characters such as emoji.
- A revision conflict triggers at most one refetch/recalculation attempt.
- Invalid IDs, empty text, missing documents, and permission errors are handled.

### MCP integration checks

- The server starts using `stdio` and exposes exactly the two tools described above.
- Tool input schemas reject invalid inputs.
- stdout contains only valid MCP protocol traffic; diagnostic output goes to stderr.
- No credentials appear in logs or returned tool content.

## 10. Acceptance criteria

The project is complete when all of the following are true:

- [ ] A beginner can install dependencies and build the project using README instructions.
- [ ] A beginner can configure a Google Cloud project and authorize one Google account.
- [ ] Claude Desktop can launch the server locally over `stdio`.
- [ ] Claude can discover `gmail_send_email` and `google_docs_append_text`.
- [ ] Calling `gmail_send_email` sends one plain-text email through the authorized Gmail account and returns a message identifier.
- [ ] Calling `google_docs_append_text` appends text to the specified existing Google Doc without deleting or overwriting existing content.
- [ ] Only the two requested Google API scopes are requested.
- [ ] Tokens and credentials are excluded from Git and are never logged.
- [ ] Unit tests pass without real Google API credentials.
- [ ] README includes setup, authentication, Claude configuration, example tool calls, troubleshooting, and security notes.

## 11. Out of scope for version 1

Do not implement these unless explicitly requested later:

- Reading, searching, listing, labeling, or deleting Gmail messages.
- Creating drafts, replying to threads, forwarding emails, or sending attachments.
- Creating, searching, listing, sharing, or deleting Google Docs/Drive files.
- Rich-text formatting, tables, images, comments, or inserting content at arbitrary positions in Docs.
- Multiple Google accounts or multi-tenant authentication.
- Remote/public MCP hosting, HTTP transport, databases, or a web dashboard.
- Automatic sending or document updates without a direct, explicit tool invocation.

## 12. Implementation instructions for the coding assistant

Before writing code:

1. Inspect the current official MCP TypeScript SDK v2 documentation and use its current imports and APIs. Do not mix v1 and v2 packages or examples.
2. Inspect the current Google Gmail API, Google Docs API, and desktop OAuth documentation.
3. Explain the proposed architecture and the Google Cloud setup steps briefly.
4. Then implement the complete project, tests, `.gitignore`, `.env.example`, and README.

After implementation:

1. Install dependencies and run type-check/build/tests.
2. Fix all errors found by those commands.
3. Show the exact commands to authenticate, build, run, and connect the server to Claude Desktop.
4. Clearly identify the values the user must supply from Google Cloud Console. Never fabricate credentials or claim that live Gmail/Docs actions have been tested without actually testing them.

## 13. Official documentation references

Use these as the source of truth and check for updates before implementation:

- MCP TypeScript SDK v2: https://ts.sdk.modelcontextprotocol.io/v2/
- MCP TypeScript SDK server package: https://ts.sdk.modelcontextprotocol.io/v2/api/@modelcontextprotocol/server/
- Claude Desktop local MCP servers: https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop
- Gmail API `users.messages.send`: https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/send
- Google Docs API `documents.batchUpdate`: https://developers.google.com/workspace/docs/api/reference/rest/v1/documents/batchUpdate
- Google Docs document structure and indexes: https://developers.google.com/workspace/docs/api/concepts/structure
- Google OAuth 2.0 for desktop apps: https://developers.google.com/identity/protocols/oauth2/native-app
- Google OAuth scopes: https://developers.google.com/identity/protocols/oauth2/scopes

## 14. Addendum (v2): optional remote deployment

Added after v1. The server may also be deployed as a **private remote MCP server on Vercel** (Streamable HTTP), as described in [deployment-plan.md](deployment-plan.md). This relaxes the v1 exclusions on HTTP transport and remote hosting (§2, §5, §11) for that mode only, with these conditions:

- The stdio mode and `npm run auth` remain the default and keep working unchanged.
- Every HTTP request must carry a configured bearer token. Without one configured, the server refuses all requests.
- Google secrets live only in the host's encrypted environment variables, never in the repository or uploads.
- All v1 safety rules still apply: only the two scopes, no automatic retries of side effects, no destructive Docs edits, and no secrets in logs or results.
- Still single-user. Multi-user OAuth remains out of scope.
