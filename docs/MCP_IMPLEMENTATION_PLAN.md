# ATECO WQT — Hardening + Supervisor MCP Server: Implementation Plan

Status: proposal, based on a read-only audit of the repository (no code was run, production DB was not touched).
Goal: let an AI assistant perform **supervisor operations** (search, create, edit, duplicate, soft-delete/restore of Certificates, Operators, Cards, Aasia Steel Cards, Reports) safely, through an MCP server.

---

## 0. Executive summary

| | |
|---|---|
| Feasible? | Yes. Mongoose models are clean and reusable; operations are CRUD + Cloudinary + QR. |
| Blockers | (a) most mutating routes have **no authentication**, (b) business logic lives inside Express handlers, (c) no audit trail, (d) non-atomic numbering, (e) hard deletes. |
| Approach | Phase 1 fix security → Phase 2 extract service layer + data safety → Phase 3 read-only MCP → Phase 4 write MCP → Phase 5 hardening/rollout. |
| Rule | The MCP server calls the **service layer directly** (same code as the web app). It never drives HTTP routes or scrapes forms. |

---

## 1. Bug & vulnerability register

Severity: **C** critical, **H** high, **M** medium, **L** low. IDs are referenced from the phases below.

### Security

| ID | Sev | Location | Problem | Fix |
|---|---|---|---|---|
| S1 | C | [routes/index.js:209](../routes/index.js#L209) | `POST /auth/register` is unauthenticated; anyone can create a `supervisor` user. | Delete the route. Users are created only via `scripts/seed-users.js` (or a supervisor-only admin tool later). |
| S2 | C | `routes/certificate.js:382`, `operator.js:359`, `card.js:268`, `aasia-steel-card.js:234`, `report.js:146` | Delete routes need no login, are `GET`, and hard-delete DB + Cloudinary assets. | Require supervisor; change to `POST`; replace hard delete with soft delete (see D1). |
| S3 | C | `insert` / `update` / `edit` routes of all 5 modules, all `/report/*` | No auth on create/edit; anyone can write records, upload files. | Add `requireAuth` to every router; `requireSupervisor` for supervisor-only ops; inspectors keep Report insert/edit/view only. Public routes are only `GET */view/*` and `/healthz`. |
| S4 | C | [routes/api.js:10](../routes/api.js#L10) | `POST /api/update-all-qr` unauthenticated; re-uploads every QR to Cloudinary (cost, DoS). | Require supervisor, or remove and make it a CLI script (`scripts/regenerate-qr.js`). |
| S5 | C | [middleware/jwt.js:3](../middleware/jwt.js#L3), [app.js:205](../app.js#L205) | Hardcoded fallback secrets (`'change-this-jwt-secret'`, `'ateco-super-secret-key-2024'`): tokens forgeable if env unset. | Throw at startup if `JWT_SECRET` is missing/short (<32 chars). Remove fallbacks. Rotate secrets after deploy. |
| S6 | H | `routes/operator.js` `/test-upload`, `/upload-test`, `/test`; same in `certificate.js` | Public test endpoints upload to Cloudinary; `/test` serves a file that does not exist. | Delete all test routes and `test-form.html`, `upload-test.html`, `test-certificate.js`. |
| S7 | H | all `...req.body` in `create`/`findOneAndUpdate` | Mass assignment: client can set `count`, `isDeleted`, `createdBy`, `qrLink`, `profilePic`. | Per-model field allowlists (zod schemas) in the service layer; ignore everything else. |
| S8 | H | `app.js` `uploadOperator`, `uploadCard` | `multer` with no `fileFilter`/size limit: any file type/size goes to Cloudinary. | Reuse the cert/aasia `fileFilter` + 5 MB limit for all uploaders. |
| S9 | H | [middleware/jwt.js:11-16](../middleware/jwt.js#L11) | `timingSafeEqual` throws `RangeError` if lengths differ; `JSON.parse` can throw. Runs in global middleware: one malformed cookie → 500 on every page. | Wrap `verify` in try/catch, compare lengths first, return `null`. |
| S10 | M | GET delete + `sameSite: 'lax'` | Lax cookies are sent on top-level GET navigations, so even after S2, a link can trigger deletes (CSRF). | POST-only mutations, plus CSRF token (`csurf` replacement, e.g. double-submit cookie) on form posts. |
| S11 | M | `GET /logout`, `/auth` | No rate limit / lockout on login; no security headers. | `express-rate-limit` on `/auth`; `helmet`; make logout POST. |
| S12 | M | JWT | 24 h token, no revocation. | Add `tokenVersion` on `User`; bump to revoke. Shorten to 8 h. |
| S13 | M | `package.json` | `express ~4.16.1` (old, known CVEs), unused `jade`, `body-parser`, `express-fileupload`, `nodemon` in prod deps. | Upgrade to Express 4.21+, remove unused deps, `npm audit`. |
| S14 | L | `.env` | Three `DB=` lines; dotenv uses the first. Easy to point at the wrong DB. | Keep one `DB`; use `DB_PROD` / `DB_DEV` names with a single selector. |

### Correctness / data integrity

| ID | Sev | Location | Problem | Fix |
|---|---|---|---|---|
| D1 | H | all modules except Certificate | Hard delete is immediate and irreversible (DB + Cloudinary). Certificates: two accidental `GET`s = permanent delete (first soft, second hard). | Add `isDeleted`, `deletedAt`, `deletedBy` to all 5 models. Delete = soft only. Hard delete removed from UI/API; a separate offline `scripts/purge-deleted.js` handles retention. |
| D2 | H | `certificate.js` view route | Soft-deleted certificates are still publicly viewable via QR. | In every view route: `if (record.isDeleted) return res.render('dataLost')`. |
| D3 | H | `computeCertNo`, `computeCardNo`, `computeOperatorNo` | Next number = last doc by `_id` + 1; no unique index → concurrent creates collide. Operator and Cert/Card use different "last" semantics. | Atomic `counters` collection (`findOneAndUpdate {$inc}` with `upsert`), plus **unique indexes** on `certificateNo`, `operatorNo`, `card_no`. Seed counters from current max. |
| D4 | H | [routes/card.js:17](../routes/card.js#L17), [aasia-steel-card.js:9](../routes/aasia-steel-card.js#L9) | `computeCardNo` is `async` with no try/catch. On a DB error the rejection is unhandled (Express 4): request hangs, and on Node ≥15 the process can exit. | try/catch → `next(err)`; or wrap handlers in an `asyncHandler`. Service layer removes this class of bug. |
| D5 | H | `routes/report.js` update (~line 70-140) | Rebuilds `doc_details` from a fixed list and **drops** `contractor_details`, `witness_inspector`, `qc_supervisor`, `project_details`. Editing a report silently erases those fields. | Merge instead of replace: start from existing subdocument, overwrite only submitted fields. |
| D6 | M | `report.js` update | Reads parallel arrays (`requestBody.welder_id.length`). With one row, urlencoded bodies send a string, so it iterates characters. (Likely, verify with a single-row report.) | Normalize with `[].concat(x ?? [])` or switch the form to JSON like insert. |
| D7 | M | `report.js` insert | `data[data.length-1]` throws if the body is not an array; random 8-digit `doc_id` retry loop checks `serial_no` instead of `doc_id`. | Validate body shape; check/unique-index on `doc_id`. |
| D8 | M | `report.js` delete route | Path params are mislabeled (`:doc_id` is actually `welder_id`, `:id` is the doc id); removes a row by welder id, ambiguous if the same welder appears twice. | Delete by subdocument `_id`. |
| D9 | M | update handlers (cert 367, op 344, card 226, aasia 206) | `existing.count` dereferenced without null check, *after* the QR was already uploaded to Cloudinary → orphan asset + 500. | Fetch `existing` first; 404 before any side effect. |
| D10 | M | `certificate.js`, `card.js`, `api.js` | `process.env.FRONTEND_URL` used with no fallback in update paths → QR encodes `undefined/...`. | Validate `FRONTEND_URL` at startup (fail fast); single `buildViewUrl()` helper. |
| D11 | L | `certificate.js:~172`, `card.js:~174` | Magic numbers `951` / `955` for "lost record" ranges. | Move to config (`LOST_RECORD_MAX`) with comment. |
| D12 | L | `operator.js` update | Duplicate/edit of records with no `profilePic` calls `cloudinary.uploader.upload(undefined)`. | Guard: skip image copy when source has none. |
| D13 | L | models | `createdAt` getter returns a locale string, so JSON/`lean()` output and the real Date differ; `createdBy`/`updatedBy` unused. | Drop getters, format in views; populate `createdBy`/`updatedBy` in services. |

### Operations / quality

| ID | Sev | Problem | Fix |
|---|---|---|---|
| Q1 | M | `/supervisor` loads all 5 collections, unpaginated. Pagination is client-side JS. | Server-side pagination + `.lean()` + `select` of list fields. Also needed for MCP tool results. |
| Q2 | M | Almost no tests (only `duplicateRecord`). | Test services with `mongodb-memory-server`; mock Cloudinary. |
| Q3 | L | `express-session` (MemoryStore) duplicates JWT; unnecessary and warns in production. | Remove session; put `req.auth` in `res.locals` and update views/`report.js` (`req.session.user` → `req.auth.role`). |
| Q4 | L | `console.log` debris, blank `if` blocks in `app.js`. | Replace with a small logger; remove dead code. |

---

## 2. Target architecture

```
ATECOWQT/
├─ app.js, routes/, views/            (web app, thin)
├─ services/                          NEW: all business logic
│   ├─ numbering.js                   atomic counters
│   ├─ media.js                       Cloudinary upload/copy/destroy + QR
│   ├─ audit.js                       AuditLog writer
│   ├─ certificateService.js
│   ├─ operatorService.js
│   ├─ cardService.js
│   ├─ aasiaCardService.js
│   └─ reportService.js
├─ schemas/                           NEW: zod schemas = field allowlists (shared by web + MCP)
├─ models/                            + counterModel, auditLogModel
└─ mcp/                               NEW
    ├─ server.js                      MCP entry (stdio first)
    ├─ auth.js                        resolves + verifies the acting supervisor
    ├─ tools/{read,write,destructive}.js
    └─ README.md                      client config examples
```

Principles: routes and MCP tools are both thin adapters over `services/`; every service function takes `actor` (`{userId, name, role}`), validates with zod, performs side effects **after** all checks, and writes an audit entry.

---

## 3. Phases

### Phase 1 — Stop the bleeding (security) · ~1–2 days
**Status: implemented** (see "Phase 1 results" at the end of this section). Deviations from the original list: the inspector keeps the ability to delete report rows (decision pending, open question 2); logout stays a GET link; CSRF relies on POST-only mutations + `sameSite=lax` rather than tokens (token work moved to Phase 5).

Fixes: S1, S2 (auth part), S3, S4, S5, S6, S9, S10 (POST part), S11.

1. **Rotate secrets.** Set strong `JWT_SECRET`, `SESSION_SECRET` in prod `.env`; deploy (invalidates existing logins, expected).
2. **Fail-fast config** (`config.js`): require `DB`, `JWT_SECRET` (≥32 chars), `FRONTEND_URL`, Cloudinary vars; remove fallbacks (S5, D10).
3. **Auth middleware** in `middleware/auth.js`: `requireAuth`, `requireRole(...roles)`. Return 401/redirect for browsers, 403 JSON for API. Replace the three copy-pasted `requireSupervisor` functions.
4. **Apply by route table:**

   | Route group | Access |
   |---|---|
   | `GET */view/*`, `/healthz`, `/` login | public |
   | `/report/*` (insert/edit/update/view) | supervisor + inspector |
   | Certificate/Operator/Card/Aasia insert, edit, update, duplicate, restore | supervisor |
   | delete (now POST) | supervisor |
   | `/api/update-all-qr` | supervisor (or removed) |

5. **Delete** `POST /auth/register`, all `/test`, `/upload-test`, `/test-upload` routes and the stray test HTML files (S1, S6).
6. **Fix `verify()`** (S9) and add a unit test with malformed tokens.
7. **Convert delete links/forms** in `Supervisor.ejs` from `GET href` to `POST` forms with a confirm dialog; make `/logout` POST (S2, S10).
8. **Add** `helmet`, `express-rate-limit` on `/auth` (5/min/IP), CSRF double-submit token on mutating forms (S10, S11).
9. **Tests:** supertest matrix: every mutating route returns 401/403 without a supervisor cookie.

**Exit criteria:** an unauthenticated `curl` against every route in the table above returns 401/403; `/auth/register` returns 404; app refuses to boot with a missing/short secret.

### Phase 2 — Service layer + data safety · ~4–6 days
Fixes: D1–D13, S7, S8, Q1, Q2, Q3 (optional).

1. **Models:** add `isDeleted/deletedAt/deletedBy/createdBy/updatedBy` to all models; new `Counter` and `AuditLog` models:
   ```js
   // AuditLog
   { at, actorId, actorName, actorRole, via: 'web'|'mcp', action: 'create|update|duplicate|softDelete|restore',
     entity: 'certificate|operator|card|aasiaCard|report', entityNo, before, after, requestId }
   ```
2. **Migration script** `scripts/migrate-001.js` (idempotent, supports `--dry-run`):
   - backfill `isDeleted:false` on existing docs;
   - seed counters from `max(count)` per collection (take **max**, not "last by _id");
   - check for duplicate `certificateNo/operatorNo/card_no` and report them **before** creating unique indexes;
   - create unique indexes.
   - Take a `mongodump` first. Run on a staging copy, then production.
3. **`services/numbering.js`:** `nextCount(name)` using `$inc` + `upsert` (D3). Remove all `compute*No` middlewares.
4. **`services/media.js`:** `uploadProfile`, `copyAsset`, `uploadQr(viewUrl, folder, id)`, `destroyAssets`; single `buildViewUrl(type, no)` (D10). Order of operations in services: validate → read existing → (404 if missing) → upload → DB write; on DB failure, roll back uploaded assets (D9).
5. **`schemas/*.js` (zod):** one per entity, listing every editable field; unknown keys stripped (S7). Report schema covers the full `doc_details` row, including the fields currently dropped (D5).
6. **Entity services** (`create`, `update`, `duplicate`, `softDelete`, `restore`, `get`, `search`): port logic from the routes. Report update merges rather than replaces (D5, D6); delete-by-subdoc-`_id` (D8).
7. **Refactor routes** to call services (no logic left in handlers); add `asyncHandler` (D4); uniform `fileFilter`/limits (S8).
8. **View routes:** respect `isDeleted` (D2); move magic numbers to config (D11).
9. **Supervisor dashboard:** server-side pagination, search, `.lean()` (Q1). Add a "Deleted" filter + Restore for all types (D1).
10. **Tests (Q2):** services against `mongodb-memory-server` with Cloudinary mocked: numbering under concurrency (`Promise.all` of 20 creates → 20 unique numbers), soft delete/restore, report merge, audit entries written.

**Exit criteria:** no `Model.create({...req.body})` left in routes; concurrency test passes; unique indexes live; hard delete is unreachable from the web app.

**Phase 2 status: implemented.** Deviations from the steps above:

- Field allowlists are derived from the Mongoose schemas (`services/recordService.js` `sanitize`) instead of hand-written zod schemas, so they cannot drift from the models. Zod arrives in Phase 3 for MCP tool inputs.
- One generic `recordService` driven by per-entity config (`services/entities.js`) instead of four hand-written services; reports have their own `services/reportService.js`.
- Report "delete" archives the row into `deletedRows` (restorable) rather than adding `isDeleted` to rows, so existing report views are unchanged. Report row delete/restore now address the row by `_id` (`/report/delete/:doc_id/row/:row_id`).
- **Not done, moved to Phase 5:** server-side dashboard pagination (Q1), removing `express-session` (Q3), dropping the `createdAt` getters (D13). They need browser-level testing of the dashboard JavaScript.
- Numbers are reserved before the upload middleware runs and handed back if the create fails (`numbering.releaseCount`); a gap can only appear if another record was created in between.
- Hard delete is no longer reachable from the app. `scripts/purge-deleted.js` (dry run by default, 90-day retention) is the only way to remove records permanently.

**Deploy order for Phase 2:** (1) `mongodump`; (2) deploy the code; (3) `node scripts/migrate-001.js` (dry run) and review; (4) `node scripts/migrate-001.js --apply`. The code works before the migration runs (missing `isDeleted` is treated as active, counters seed themselves), but the unique indexes are only guaranteed after the migration has checked for duplicate numbers.

### Phase 3 — MCP server, read-only · ~2–3 days
1. `npm i @modelcontextprotocol/sdk zod`. `mcp/server.js` using stdio transport.
2. **Identity (`mcp/auth.js`):** server starts with `ATECO_MCP_USER_ID` + `ATECO_MCP_TOKEN`. The token is a long random value generated by a supervisor (`scripts/create-mcp-token.js`) and stored **hashed** in `User.mcpTokenHash`. On start, look up the user, require `user_role === 'supervisor'`; refuse to start otherwise. Re-check the user on each call (a demoted/disabled user stops working immediately).
3. **Read tools** (all annotated `readOnlyHint: true`):

   | Tool | Purpose |
   |---|---|
   | `search_records` | `{type, query, status?, dateFrom?, dateTo?, includeDeleted?, limit≤50, cursor}` |
   | `get_record` | full record by type + number, plus public view URL |
   | `dashboard_summary` | counts per type, created this week/month, soft-deleted count |
   | `list_expiring_cards` | cards with `date_of_expiry` within N days |
   | `find_duplicate_people` | same iqama/welder name across records |
   | `check_data_quality` | missing photo/QR, empty required fields, broken Cloudinary URLs |
   | `get_audit_log` | recent changes by entity/actor |

4. Results are compact (list fields only) and capped; text fields from records are returned as data, never as instructions.
5. **Client config** documented in `mcp/README.md` (Claude Desktop/Claude Code `mcpServers` JSON).
6. **Pilot:** one supervisor uses it for a week against staging, then production, read-only.

**Exit criteria:** every read tool has a test; a non-supervisor user cannot start the server.

**Phase 3 status: implemented** (`mcp/`, `services/insights.js`, `scripts/create-mcp-token.js`; setup in `mcp/README.md`). Deviations from the steps above:

- Token storage is on the `User` document (`mcpTokenHash`, SHA-256, `select: false`) and is re-verified on every tool call, so revoking or demoting takes effect on a running server.
- The seven read tools are `search_records`, `get_record`, `dashboard_summary`, `list_expiring_cards`, `find_duplicate_people`, `check_data_quality`, `get_audit_log`. Analysis logic is in `services/insights.js` (reusable by Phase 4 and the web app), not in the MCP layer.
- Card expiry dates are free text, so `list_expiring_cards` parses several formats (dd/mm/yyyy assumed when ambiguous, flagged `ambiguousDate`) and lists cards with missing or unreadable dates instead of silently skipping them.
- Tests include a real stdio subprocess and an assertion that no tool changes any collection.
- Not done yet: a hosted (HTTP) transport; Phase 3 is local stdio only.

### Phase 4 — MCP write tools · ~3–5 days
Every write tool: zod input, **`dry_run` defaults to `true`** (returns a diff and a short-lived `confirmToken`); re-calling with `dry_run:false` + the token applies it. Tokens are bound to the exact input hash and expire in 5 minutes. Every applied call writes an `AuditLog` entry with `via:'mcp'`.

| Tool | Notes | Annotations |
|---|---|---|
| `create_certificate`, `create_operator`, `create_card`, `create_aasia_card`, `create_report` | Photo via `imageUrl` or `imagePath` (validated type/size, uploaded to Cloudinary). Numbers from `numbering`. | write |
| `update_record` | `{type, no, patch}`; patch validated against the entity schema; returns field-level diff. | write, idempotent |
| `duplicate_record` | Reuses the service logic (new number, copied photo, new QR). | write |
| `soft_delete_record` | `{type, no, reason}`; reason required, stored in audit. | destructive |
| `restore_record` | Undo a soft delete. | write |

**Deliberately not exposed:** hard delete, bulk QR regeneration, user management, `update-all-qr`. Operators doing those use scripts with a human at the keyboard.

**Guardrails**
- Per-session write budget (e.g. max 20 applied writes / hour, max 5 soft deletes) — configurable.
- No bulk-by-filter writes; one record per call.
- Required fields enforced by schema (client name, welder name, profile image...) so the AI cannot create half-empty certificates.
- Prompt-injection posture: record text (`remarks`, names) is treated as untrusted data; tool descriptions state that; destructive tools always need the human-visible dry-run step.

**Exit criteria:** tests for dry-run/confirm flow, expired/mismatched token rejection, schema rejection of unknown fields, audit rows for every apply, rate-limit behavior.

**Status: implemented (code, uncommitted at time of writing).** Notes and deviations:
- Writes are **opt-in**: `ATECO_MCP_ENABLE_WRITES=true`. Without it the server exposes only the Phase 3 read tools.
- Confirm tokens are HMAC-signed by a per-process secret (no database state), bound to supervisor + tool + exact arguments, 5-minute TTL, single use, and also to a **fingerprint of the record**, so a preview goes stale if the record changes before it is applied. Code: `mcp/guard.js`.
- The write budget is in memory per server process (default 20 writes and 5 deletes per hour), not stored in the database; a restarted server starts fresh.
- `update_record`, `duplicate_record`, `soft_delete_record`, `restore_record` cover certificate, operator, card and aasiaCard. **Reports:** `create_report`, `update_report_details`, `update_report_row`, `add_report_row`, `delete_report_row` (archives to `deletedRows`, reason required, counts as a delete) and `restore_report_row`. Edits merge into the existing row, so fields without a form input are never wiped (see D5).
- Unknown/protected fields are rejected with the allowed-field list instead of being silently dropped (the web forms still drop them).
- `update_record` does not replace the photo; creating/duplicating does.
- Duplicate-ID warning on create (same iqama already on file) is advisory only.
- Code: `mcp/writeTools.js`, `mcp/images.js`, `services/recordService.js` (`planUpdate`, `rejectedKeys`, `validateCreate`, `fingerprint`), tests `test/mcp-writes.test.js`.

### Phase 5 — Hardening and rollout · ~2–3 days
1. Remaining items: S11–S14, Q3, Q4, D13 (remove `createdAt` getters carefully, update EJS date formatting).
2. `npm audit fix`, upgrade Express, remove unused deps.
3. Backups: scheduled `mongodump` + Cloudinary asset list export; document restore procedure.
4. **Optional remote mode:** streamable-HTTP MCP behind nginx with OAuth/bearer per supervisor, TLS, IP allowlist; only if supervisors cannot run it locally.
5. Runbook: how to issue/revoke MCP tokens, read the audit log, restore a soft-deleted record, roll back migration.
6. Rollout: staging → one supervisor in production (read-only) → writes enabled with dry-run → full team.

**Status: implemented except where noted.**
- Done: S11 (logout is POST-only), S12 (`tokenVersion` revocation checked on every request, tokens last 8 hours, `scripts/revoke-sessions.js`), S13 (Express upgraded to 4.22, unused `jade`, `body-parser`, `express-fileupload`, `debug`, `mongodb` removed, `nodemon` moved to dev), S14 (startup warning when `.env` has several `DB=` lines; your `.env` was not edited), Q3 (`express-session` removed; authorization uses only the signed cookie), Q4 (login-route debris removed; request logging uses `combined` in production), backups (`scripts/backup.js`, tested including a real restore), runbook (`docs/RUNBOOK.md`), client setup for Claude Code/Desktop and Gemini CLI (`mcp/README.md`).
- Done after review: **hosted mode for ChatGPT** (`mcp/http.js`, `mcp/oauth/*`, `models/oauthModel.js`): Streamable HTTP at `/mcp`, OAuth 2.1 code + PKCE, dynamic client registration limited to known assistant hosts, supervisor password at every approval, writes as a separate opt-in, rotating refresh tokens with replay revocation, instant revocation via `tokenVersion`. Tested end to end against a simulated connector (`test/mcp-http.test.js`) and a real `app.js` boot; NOT yet tried against the live ChatGPT.
- Not done: **mongoose 9 upgrade** (the only remaining production `npm audit` findings are in the MongoDB driver bundled with mongoose 7; the fix is a major version), **D13** (`createdAt` getters; display-only, risky to change without browser checks), **Q1** (server-side dashboard pagination), CSRF tokens (mitigated by POST-only + `sameSite=lax`).
- Auth note: logins issued before this release have no `tokenVersion` and keep working until they expire (at most the old 24 hours); they cannot be revoked individually.

---

## 4. Timeline and effort

| Phase | Effort | Depends on |
|---|---|---|
| 1 Security | 1–2 d | — |
| 2 Services + data safety | 4–6 d | 1 |
| 3 MCP read-only | 2–3 d | 2 |
| 4 MCP writes | 3–5 d | 3 |
| 5 Hardening / rollout | 2–3 d | 4 |
| **Total** | **~12–19 working days** | |

Phase 1 is independent of the MCP idea and should ship immediately: S1–S4 are exploitable today.

---

## 5. Key code sketches

**Atomic numbering (D3)**
```js
// services/numbering.js
const Counter = require('../models/counterModel');
exports.nextCount = async (name, floor = 1000) => {
  const doc = await Counter.findOneAndUpdate(
    { _id: name }, { $inc: { seq: 1 } }, { new: true, upsert: true, setDefaultsOnInsert: true });
  return Math.max(doc.seq + floor - 1, floor);   // seed seq so first value = floor (or migrate to max+1)
};
```

**Safe token verify (S9)**
```js
const verify = token => {
  try {
    const [h, b, s] = String(token || '').split('.');
    if (!h || !b || !s) return null;
    const expected = crypto.createHmac('sha256', secret()).update(`${h}.${b}`).digest();
    const given = Buffer.from(s, 'base64url');
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
    const p = JSON.parse(Buffer.from(b, 'base64url').toString());
    return p.exp > Math.floor(Date.now() / 1000) ? p : null;
  } catch { return null; }
};
```

**MCP write tool skeleton (Phase 4)**
```js
server.registerTool('update_record', {
  description: 'Update fields on one record. Returns a diff first; apply with dry_run=false and confirm_token.',
  inputSchema: { type: z.enum(TYPES), no: z.string(), patch: z.record(z.any()),
                 dry_run: z.boolean().default(true), confirm_token: z.string().optional() },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
}, async (args) => {
  const actor = await requireSupervisor();               // re-verified every call
  const svc = services[args.type];
  const plan = await svc.planUpdate(actor, args.no, args.patch);   // validates + diff, no side effects
  if (args.dry_run) return asText({ diff: plan.diff, confirm_token: issueToken(actor, args) });
  checkToken(actor, args);                               // bound to exact input, 5 min TTL
  return asText(await svc.applyUpdate(actor, plan, { via: 'mcp' }));
});
```

---

## 6. Open questions for the owner

1. Is it acceptable to remove hard delete from the product entirely (soft delete + offline purge)?
2. Should inspectors keep full Report edit rights, or view-only after a report is approved?
3. Will supervisors run the MCP locally (stdio), or do you need a hosted endpoint?
4. How long must soft-deleted records be retained before purge?
5. Are the "lost record" ranges (certificates ≤ 951, cards ≤ 955) final, or will recovery continue?
6. Is the production `DB` the first or the last of the three `DB=` lines in `.env`?
