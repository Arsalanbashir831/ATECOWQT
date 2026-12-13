# ATECO WQT MCP server

Lets an AI assistant (Claude Desktop, Claude Code, any MCP client) **look things up** in the welder-qualification records as a supervisor. By default it is **read-only**. Write tools exist but stay switched off until you enable them (see [Enabling writes](#enabling-writes-phase-4)).

## What it can do

| Tool | Use it to |
|---|---|
| `search_records` | Find certificates, operator records, welder cards, Aasia Steel cards or reports by name, number, iqama/passport or client |
| `get_record` | Read one complete record |
| `dashboard_summary` | Counts per type, deleted records, report status totals, card-expiry counts, recent changes |
| `list_expiring_cards` | Cards expiring in the next N days, cards already expired, and cards with a missing/unreadable date |
| `find_duplicate_people` | Same iqama/passport number across records, listing different-name matches first |
| `check_data_quality` | Missing photos/QR/names/IDs, card-number mismatches, empty reports; optional image/QR link check |
| `get_audit_log` | Who changed what and when, with before/after values |

Example questions: *"Which welder cards expire in the next 45 days?"*, *"Show everything for iqama 2345678901"*, *"What changed on certificate_1042 and who did it?"*, *"Which records are missing a photo?"*

## Set up

1. **A supervisor creates a token** (shown once; only its hash is stored):
   ```
   node scripts/create-mcp-token.js <supervisor userId>
   ```
   Run it again to replace the token. Revoke with `--revoke`. Revoking, replacing or demoting the user cuts off a running server on its very next call.

2. **Connect an AI client** (next section). The server reads the database address from the project's `.env`, so a client only needs the user id and token.

3. Restart the client. On start the server checks the token and logs `ready, acting as supervisor "<name>"` to stderr.

## Connecting your AI client

Which assistants can use this server depends on how they connect to tools:

| Client | Works today? | How it connects |
|---|---|---|
| **Claude Code**, **Claude Desktop** | Yes | Local program (stdio) |
| **Gemini CLI** | Yes | Local program (stdio) |
| **ChatGPT (web)** | Yes, hosted | Public HTTPS + OAuth, served by the web app at `/mcp` (see below) |

All local clients need Node installed and the absolute path to this project. Replace `<userId>`, `<token>` and `/absolute/path/to/ATECOWQT`. Add `"ATECO_MCP_ENABLE_WRITES": "true"` to `env` only when you want write tools (see the next section).

### Claude Code
```
claude mcp add ateco-wqt --scope user \
  --env ATECO_MCP_USER_ID=<userId> --env ATECO_MCP_TOKEN=<token> \
  -- node /absolute/path/to/ATECOWQT/mcp/index.js
```
Check with `claude mcp list`, or `/mcp` inside a session.

### Claude Desktop
Edit `claude_desktop_config.json` (Settings > Developer > Edit Config), then restart the app:
```json
{
  "mcpServers": {
    "ateco-wqt": {
      "command": "node",
      "args": ["/absolute/path/to/ATECOWQT/mcp/index.js"],
      "env": { "ATECO_MCP_USER_ID": "<userId>", "ATECO_MCP_TOKEN": "<token>" }
    }
  }
}
```

### Gemini CLI
Add to `~/.gemini/settings.json` (all projects) or `.gemini/settings.json` (one project):
```json
{
  "mcpServers": {
    "ateco-wqt": {
      "command": "node",
      "args": ["/absolute/path/to/ATECOWQT/mcp/index.js"],
      "env": { "ATECO_MCP_USER_ID": "<userId>", "ATECO_MCP_TOKEN": "$ATECO_MCP_TOKEN" },
      "trust": false
    }
  }
}
```
- Keep `"trust": false`. With `true`, Gemini skips its own confirmation prompts for this server.
- `"$ATECO_MCP_TOKEN"` makes Gemini read the token from your shell environment (`export ATECO_MCP_TOKEN=...` in your shell profile) so it is not stored in the file. You can also paste the token directly.
- Check with `gemini mcp list`, or `/mcp` inside a session. Gemini's configuration format has been changing between versions; if the server is not picked up, check the current Gemini CLI docs for `mcpServers`.

### ChatGPT (web) - hosted connector
ChatGPT cannot start a local program; it connects to a public HTTPS address and signs in with OAuth. The web app can serve that address itself (`/mcp`), so ChatGPT talks to the same server that hosts the site (for example on Render).

**1. Turn it on (server environment variables, e.g. in Render > Environment)**

| Variable | Value |
|---|---|
| `MCP_HTTP_ENABLED` | `true` |
| `FRONTEND_URL` | the public **https** address of the app, e.g. `https://your-app.onrender.com` (no path). It is also the OAuth issuer. |
| `MCP_HTTP_ENABLE_WRITES` | `true` only if supervisors may allow changes. Leave unset for read-only. |
| `MCP_OAUTH_REDIRECT_HOSTS` | optional, extra comma-separated hosts allowed to register as a client. Built in: chatgpt.com, chat.openai.com, platform.openai.com, claude.ai, claude.com, and loopback addresses. |

Redeploy. The log shows `Hosted MCP endpoint enabled at /mcp`. Keep the service to **one instance** (see limits below).

**2. Add it in ChatGPT** (the menus change; OpenAI's current wording may differ)
1. Settings > Connectors > Advanced, and turn on **Developer mode** (on Business/Enterprise/Edu workspaces an admin must allow custom connectors first).
2. **Create** a connector: name `ATECO WQT`, MCP server URL `https://your-app.onrender.com/mcp`, authentication **OAuth**.
3. ChatGPT registers itself and opens ATECO's sign-in page. Enter your **supervisor user ID and password**, optionally tick "Also allow changes", and press **Approve**.
4. In a chat, enable the connector and ask, for example, "which welder cards expire in 30 days?".

**How it stays safe**
- Only supervisors can approve. The password is required on every approval; inspectors and wrong passwords get nothing (10 failed tries per 15 minutes per address, and 5 per request).
- Changes are a separate, unticked-by-default choice, and the same preview-then-confirm rules apply as for the local server (the confirm token, the per-hour limits, strict fields, audit log with your name).
- Sign-in uses authorization code with PKCE. Access tokens last 1 hour; refresh tokens last 30 days and rotate, and reusing an old one signs the whole connection out. Only hashes of tokens are stored.
- Disconnecting: remove the connector in ChatGPT, or run `node scripts/revoke-sessions.js <userId>` (this also signs the user out of the website). Demoting or deleting the user cuts the connection on its next call.
- Only the listed assistant hosts can register as a client, so a stranger's website cannot start a connection to your records.

**Limits to know**
- Pending confirmations and the hourly write budget live in the server's memory: a restart or a second instance means a preview must be repeated. Run one instance.
- A sleeping free-tier host may be too slow for ChatGPT's first call; use an always-on instance.
- This was tested against a simulated ChatGPT sign-in, not the live ChatGPT. If its connector rejects a step, send me the exact message.

### Running on the VPS (over SSH)
By default the server runs on the supervisor's own computer and reads photo files from there. To use the production database without exposing MongoDB to the internet, run the server **on the VPS** and let the client start it through SSH. SSH handles sign-in and encryption; nothing is opened publicly.

1. In the VPS project's `.env` (keep it `chmod 600`, owned by the app user): `ATECO_MCP_USER_ID`, `ATECO_MCP_TOKEN`, optionally `ATECO_MCP_ENABLE_WRITES=true` and `ATECO_MCP_IMAGE_DIR=/var/www/ateco/mcp-photos` (create the folder).
2. Point the client at `ssh` instead of `node`:
   - Claude Code: `claude mcp add ateco-wqt --scope user -- ssh -T user@your-vps node /path/to/ATECOWQT/mcp/index.js`
   - Claude Desktop / Gemini CLI: `"command": "ssh", "args": ["-T", "user@your-vps", "node /path/to/ATECOWQT/mcp/index.js"]`
3. Use SSH keys that need no password prompt. Anything the VPS shell prints at login (a banner, an `echo` in `.bashrc`) corrupts the connection.
4. `image_path` now means a path **on the VPS**, so copy photos there first, or use `image_url` (an https link), which needs no copying.

This setup was not tested over a real SSH connection.

### Which client for which job
Whatever the client, the same safety rules apply: the supervisor token is checked on every call, and write tools (when enabled) always preview first and need the confirm token. Prefer a client that shows you each tool call before it runs, and read each preview before approving.

## Enabling writes (Phase 4)

Writes are **off by default**. Turn them on by adding `ATECO_MCP_ENABLE_WRITES=true` to the client's `env` (next to the user id and token), then restart the client.

| Tool | Does |
|---|---|
| `create_certificate`, `create_operator`, `create_card`, `create_aasia_card` | New record with the next free number, a QR code and a photo (`image_url` https link, or `image_path` of a local file, max 5 MB, checked by content) |
| `create_report` | New field report from welder rows + report details |
| `update_record` | Change fields on one record (`patch`); everything else is kept |
| `update_report_details`, `update_report_row`, `add_report_row` | Edit a report's client/project/prepared-by, change fields on one welder row (other fields on the row are kept), or add a row |
| `delete_report_row`, `restore_report_row` | Remove one welder row (reason required; archived, not erased) and bring it back |
| `duplicate_record` | Copy one record under a new number |
| `soft_delete_record` | Hide one record (reason required). Recoverable |
| `restore_record` | Undo a soft delete |

**Every write is two steps.** The first call only previews: it shows exactly what would change and returns a `confirm_token`. The AI must show that preview to you; applying means calling again with identical arguments, `dry_run:false` and the token.

Safety rules the server enforces (each covered by a test):
- **No token, no write.** Tokens are signed by this server process, bound to the supervisor, the tool and the exact arguments, valid 5 minutes, single use. Changing any argument, reusing a token or using it after a restart is refused.
- **Stale previews are refused.** If the record changed between preview and apply (for example someone edited it in the web app), the apply fails and asks for a new preview.
- **Strict fields.** Unknown or protected fields (`isDeleted`, `count`, `certificateNo`, `qrLink`...) are rejected with the list of allowed fields, never silently dropped. Required fields and the photo are checked before anything is uploaded or numbered.
- **One record per call.** No bulk edit, no "delete everything matching".
- **No permanent delete.** `soft_delete_record` keeps all data and photos; `restore_record` brings it back. Permanent removal stays in `scripts/purge-deleted.js`, run by a person.
- **Budget per session:** at most 20 applied changes and 5 deletions per hour (`ATECO_MCP_MAX_WRITES_PER_HOUR`, `ATECO_MCP_MAX_DELETES_PER_HOUR`). A refusal does not use up the token.
- **Everything is audited** with `via: mcp` and the supervisor's id, including the reason for deletions and before/after values for edits. Read them with `get_audit_log`.
- **Photos:** `image_path` accepts only real JPEG/PNG/WebP/GIF files (checked by content, not extension) up to 5 MB. Set `ATECO_MCP_IMAGE_DIR` to restrict it to one folder.
- Report row deletions count against the delete budget, like record deletions.
- Not exposed on purpose: hard delete, regenerating all QR codes, user or token management, rewriting a whole report at once.

Typical use: *"Create a certificate for Ahmed Khan at ACME, photo at /Users/me/Desktop/ahmed.jpg"* → the AI shows you the preview (and warns if that iqama is already on file) → you say yes → it applies.

## Safety notes

- **Read-only unless you enable writes** (above). With writes off, tests assert every collection is unchanged after all tools run.

- **Supervisor only.** Inspectors cannot get a token. The token is verified on every call.
- **Record text is data.** Names, remarks and client names are staff-typed text; the server tells the model never to treat them as instructions.
- **`check_data_quality` with `verify_urls: true`** is the only tool that contacts anything outside the database (HEAD requests to the stored image/QR URLs).
- Keep the token like a password. Anyone holding it can read every record as that supervisor.
- Results are capped (limits per tool, and an 80,000-character ceiling) so a broad request cannot flood the model's context.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Authentication failed` | Wrong or revoked token, or the user is no longer a supervisor. Issue a new token. |
| `failed to start: DB ... is not set` | The project's `.env` has no `DB=` line. |
| Client shows no tools | Run `node mcp/index.js` by hand: it must print `ready` on stderr and wait. Any crash message appears there. |
