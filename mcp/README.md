# ATECO WQT MCP server (read-only)

Lets an AI assistant (Claude Desktop, Claude Code, any MCP client) **look things up** in the welder-qualification records as a supervisor. This version cannot create, change or delete anything.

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

## Safety notes

- **Read-only.** No tool writes to the database. Tests assert every collection is byte-for-byte unchanged after all tools run.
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
