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

2. **Add the server to your AI client.** The server reads the database address from the project's `.env`, so the client only needs the user id and token.

   **Claude Code**
   ```
   claude mcp add ateco-wqt \
     --env ATECO_MCP_USER_ID=<userId> --env ATECO_MCP_TOKEN=<token> \
     -- node /absolute/path/to/ATECOWQT/mcp/index.js
   ```

   **Claude Desktop** (`claude_desktop_config.json`)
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

3. Restart the client. On start the server checks the token and logs `ready, acting as supervisor "<name>"` to stderr.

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
