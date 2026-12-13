# ATECO WQT runbook

Commands run from the project folder on the server (or a machine with the production `.env`). **Check which database `.env` points at before running anything with `--apply`.** `.env` must contain exactly one `DB=` line (the app warns at startup if it has more).

## Deploying
1. Back up first: `node scripts/backup.js` (database dump + Cloudinary asset list, saved under `backups/`).
2. Make sure `.env` has `JWT_SECRET` (32+ random characters), `FRONTEND_URL` (the public address encoded in QR codes) and `NODE_ENV=production`. Generate a secret with `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`. The app refuses to start in production without them.
3. `npm ci --omit=dev`, then restart the app. Everyone is logged out once when the secret changes.
4. First release that includes the data-safety work only: `node scripts/migrate-001.js` (dry run, read the output), then `node scripts/migrate-001.js --apply`. It aborts if two records share a number.
5. Check `/healthz` and open one public QR page.

## People and sessions
| Task | Command |
|---|---|
| Create users | `node scripts/seed-users.js` |
| Sign one user out everywhere | `node scripts/revoke-sessions.js <userId>` |
| Sign everyone out | `node scripts/revoke-sessions.js --all` |
Login cookies last 8 hours. Demoting or deleting a user also ends their session on their next request.

## AI assistant access (MCP)
| Task | Command |
|---|---|
| Give a supervisor an AI token (shown once) | `node scripts/create-mcp-token.js <userId>` |
| Revoke it | `node scripts/create-mcp-token.js <userId> --revoke` |
| Client setup | `mcp/README.md` |
On the VPS, supervisors connect over SSH (`mcp/README.md`, "Running on the VPS"); `ATECO_MCP_IMAGE_DIR` is then a folder on the VPS. Revoking takes effect on the assistant's next call. Write tools are off unless the client sets `ATECO_MCP_ENABLE_WRITES=true`; turning writes off again means removing that setting and restarting the client.

## ChatGPT (hosted connector)
Enable with `MCP_HTTP_ENABLED=true` (+ `FRONTEND_URL`, https). Setup steps are in `mcp/README.md`. Cut a supervisor's ChatGPT connection immediately with `node scripts/revoke-sessions.js <userId>` (also signs them out of the website). Expired OAuth records clean themselves up (MongoDB TTL). Run a single instance.

## What did the AI (or anyone) change?
Ask the assistant: "show the audit log for certificate_1042", or use `get_audit_log` filtered by `actor_id` / `since`. Every change records who, when, `via` (`web` or `mcp`), and before/after values for edits. Deletions include the reason.

## Undo a deletion
Ask the assistant to run `restore_record` (or `restore_report_row` for a report row), or use the **Restore** button on the supervisor dashboard. Nothing is erased by a normal delete.

## Permanently remove old deleted records
`node scripts/purge-deleted.js` lists records deleted more than 90 days ago (`--days N` to change). Nothing is removed until you add `--apply`. This is the only way records are ever hard-deleted.

## Backups and restore
- Create: `node scripts/backup.js` (add `--skip-assets` for the database only). Needs MongoDB Database Tools (`mongodump`). Schedule it, for example daily with cron:
  `0 2 * * * cd /path/to/ATECOWQT && /usr/bin/node scripts/backup.js >> backups/backup.log 2>&1`
  Copy `backups/` off the server; it contains real data.
- Restore the database: `mongorestore --uri="<connection string>" --archive=backups/<time>/database.archive.gz --gzip`. To check a backup first, restore into a different database name: add `--nsFrom='<db>.*' --nsTo='<db>_check.*'`.
- Photos and QR codes live in Cloudinary, not in the dump. `cloudinary-assets.json` lists every asset URL so you can detect loss. Cloudinary's own backup option protects the files themselves.

## Rolling back the data migration
`migrate-001` only adds fields (`isDeleted`, counters, indexes). To roll back, restore the pre-migration backup, or deploy the previous code: older code ignores the new fields. Do not drop the unique indexes while the new code is running.

## Rollout order for the AI assistant
1. Staging copy of the data: connect a client, read-only, run `dashboard_summary` and `check_data_quality`.
2. One supervisor in production, read-only, for a week.
3. Same supervisor with writes enabled. Read every preview. Review `get_audit_log` daily at first.
4. More supervisors, each with their own token.
