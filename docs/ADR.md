# Architecture Decision Records

Audience: future maintainers. This file collects the decisions behind the current design, reconstructed from the code and the commit history (initial release `0336e5a`, 2026-11-29; install simplification `f2a7725`, 2026-11-30; metadata `320379d`, 2026-12-07; releases `8aefb79`, `8dbe391`).

How to add a decision: append the next number, date it, and mark any record it replaces as _Superseded by ADR-XXX_. Do not rewrite history in an accepted ADR; corrections that only fix facts may be edited in place.

| #       | Decision                                                                                          | Status                                                               |
| ------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| ADR-001 | Build a community `AgendaBackend` driver on `@libsql/client` for Agenda v6                        | Accepted, 2026-11-29                                                 |
| ADR-002 | Store dates as epoch-ms integers, payloads as JSON text, flags as 0/1                             | Accepted, 2026-11-29; corrupt-JSON consequence superseded by ADR-012 |
| ADR-003 | Claim jobs with one atomic `UPDATE … RETURNING` statement                                         | Accepted, 2026-11-29                                                 |
| ADR-004 | Implement save semantics as an upsert family (by-id, single, unique+debounce)                     | Accepted, 2026-11-29                                                 |
| ADR-005 | Notifications are a durable polling outbox with a per-process cursor                              | Accepted, 2026-11-29                                                 |
| ADR-006 | Redact secrets by default at the log/notification boundary only                                   | Accepted, 2026-11-29; `failReason` scope amended by ADR-013          |
| ADR-007 | Trusted-caller boundary: no auth or tenancy in the library                                        | Accepted, 2026-11-29                                                 |
| ADR-008 | `authToken` only over `libsql:`/`https:`/`wss:` URLs                                              | Accepted, 2026-11-29                                                 |
| ADR-009 | Embed schema management (idempotent DDL + additive migrations + trigger)                          | Accepted, 2026-11-29; startup probing amended by ADR-013             |
| ADR-010 | Client ownership and packaging: bundle `@libsql/client`, peer-depend on `agenda`                  | Accepted, 2026-11-29; install wording refined 2026-11-30             |
| ADR-011 | Notifications opt-in by default, with a one-time polling warning                                  | Accepted, 2026-12-09                                                 |
| ADR-012 | Audit corrections: SQL NULL matching, corrupt-JSON throws, fork preservation, SQL state           | Accepted, 2026-12-09                                                 |
| ADR-013 | Audit corrections II: failReason redaction, filter guards, probe-bounded cleanup, startup probing | Accepted, 2026-12-10                                                 |

---

## ADR-001: Community AgendaBackend driver on `@libsql/client`

**Status:** Accepted, 2026-11-29. **Context:** Agenda v6 defines a custom-backend interface (`AgendaBackend` with `JobRepository`, `JobLogger`, `NotificationChannel`), but its built-in storage expects MongoDB. Users who want Agenda without running Mongo need a driver; the upstream custom-driver guide is background only, so the installed Agenda 6.2.8 declarations are the contract this package codes against.

**Decision:** Implement all four interfaces in TypeScript over `@libsql/client`, covering local file, `:memory:`, and remote libsql/Turso with one driver.

**Alternatives considered:** Forking Agenda's Mongo repository and translating queries (wrong storage engine for the target users; two systems to operate). Two drivers — a synchronous local SQLite driver plus an HTTP libsql client (double the code for the same SQL; local-only features like PRAGMA handling would diverge).

**Consequences:** One SQL codebase serves every deployment; `@libsql/client` is a runtime dependency and `agenda` a peer dependency (ADR-010). Remote-specific limits (no local PRAGMA, `libsql://` instead of `turso://`) become permanent handling concerns.

## ADR-002: Epoch-ms integers, JSON text, 0/1 flags

**Status:** Accepted, 2026-11-29. **Context:** SQLite has no native date or boolean types, and job `data` is arbitrary Agenda payload (object, array, scalar, or null).

**Decision:** Persist every date field as integer Unix epoch milliseconds, `data`/`skip_days`/log `meta` as JSON text, and booleans as `0`/`1`. All conversion is centralised in `rowToJob`/`rowToEntry` and small helpers (`num`, `toMs`, `parseJson`, `bool`).

**Alternatives considered:** Storing ISO date strings (breaks numeric ordering and range comparisons in SQL). Splitting job data into an EAV/JSON1-queryable schema (more indexes, more edge cases for containment matching).

**Consequences:** Sorting, queue-size, and claim queries stay plain integer comparisons that indexes can serve. The cost is manual conversion everywhere, and malformed stored JSON currently degrades to `null` data instead of an error — a known weakness recorded here so a future fix is a deliberate change, not a surprise.

## ADR-003: Atomic claiming in a single statement

**Status:** Accepted, 2026-11-29. **Context:** Multiple worker processes share one database, so "find the next due job, then lock it" must not be two steps. SQLite has no `SELECT … FOR UPDATE SKIP LOCKED`.

**Decision:** Claim with one `UPDATE … SET locked_at = ? WHERE id = (SELECT id … WHERE runnable … LIMIT 1) AND (runnable) RETURNING *`, where runnable means due-and-unlocked **or** `locked_at <= lockDeadline`. The outer re-check of the runnable predicate keeps the statement correct under racing writers. `lockJob` uses the same shape by id. A partial index (`name, next_run_at, priority DESC, locked_at, disabled WHERE disabled = 0`) is shaped to this query.

**Alternatives considered:** Read-then-update in application code (two workers can both read the same job and both run it). Process-local lock files or queues (break across machines, the main multi-process case).

**Consequences:** Exactly one winner per job, including stale-lock reclaim for rows whose `next_run_at` is null or in the future. The price is one gnarly SQL statement that must stay aligned with its partial index; changing either without the other silently loses the fast path.

## ADR-004: Save semantics as an upsert family

**Status:** Accepted, 2026-11-29. **Context:** Agenda's `saveJob` carries four distinct contracts: update by `_id` must not clobber processor-managed fields with a stale caller copy; `type:'single'` must keep one row per name; `unique` must find-or-create by arbitrary fields (including `data.*` paths) with `insertOnly` and debounce options; plain saves insert.

**Decision:** Implement each contract in SQL where possible: by-id updates use `COALESCE` to preserve stored processor fields when the caller passes `undefined` (and `saveJob` with a vanished `_id` returns the original job without inserting); singles use `INSERT … ON CONFLICT(name) WHERE type='single' DO UPDATE` against a partial unique index; uniques run find-then-update-or-insert inside one write transaction, matching `data.*` through `json_extract` with bound paths and other fields through a column allow-list, with debounce timing computed in TypeScript.

**Alternatives considered:** `INSERT OR REPLACE` everywhere (resets ids, locks, and failure state — corrupts running jobs). Fetch-modify-write in application code for all paths (reintroduces the races ADR-003 avoids, and loses the single-row guarantee for singles).

**Consequences:** Each contract is atomic where it matters, at the cost of three insert statement shapes and two update shapes that must be kept consistent by hand — including easy-to-miss preserving rules like `disabled`/`fork` `COALESCE`s.

## ADR-005: Notifications as a durable polling outbox

**Status:** Accepted, 2026-11-29. **Context:** Agenda workers need cross-process wakeups ("a job was saved / state changed"). SQLite offers no `LISTEN/NOTIFY` or change streams. Options were an in-memory channel (single process only), relying on Agenda's 5-second polling fallback (works, but every new job waits for the next scan), requiring an external bus such as Redis/Postgres (extra infrastructure — the thing this package exists to avoid), or a table-based outbox.

**Decision:** Publish by inserting a row into `agenda_notifications`; each connected process polls with its own cursor (`id > cursor`, ordered, batched), seeding the cursor once at `MAX(id)` on first connect and preserving it across reconnects so outage-period messages still arrive. Retention deletes only rows the cursor has passed and only after the retention window, so undelivered rows are never cleaned away early. Malformed payloads are skipped with an `error` event; handler failures leave the cursor in place for retry.

**Consequences:** Notifications survive restarts and work identically on a local file and Turso, with no extra service. The costs are permanent: every idle process polls (default every 250 ms), delivery is at-least-once with head-of-line blocking on a persistently failing handler, and a channel that nobody connects can accumulate rows until retention applies.

## ADR-006: Redaction on by default, at the boundary only

**Status:** Accepted, 2026-11-29. **Context:** Job handlers fail with errors that routinely embed credentials (connection strings, bearer tokens, passwords in metadata). Logs and notifications are the surfaces humans and dashboards read, so they are where secrets leak.

**Decision:** Redact by default (`redactSecrets: true`) in three places — logger message/error/meta and notification state errors — using pattern replacement for text and sensitive-key replacement for metadata, with hard bounds (10,000 chars per string; metadata depth 20, 100 items per level, 10,000 chars total, BigInt/class-instance safe). Job `data` and `fail_reason` are **not** redacted: they are the payload the job needs to run, inside the trusted boundary of ADR-007.

**Alternatives considered:** No redaction (secrets persist in `agenda_logs` forever). Redact everything including job data (breaks jobs whose data legitimately contains tokens meant for downstream APIs, and still cannot distinguish payload from secret).

**Consequences:** The common leak paths are closed with an opt-out (`redactSecrets: false`) for trusted data. Pattern-based redaction is heuristic by nature — it covers the documented shapes and is not a guarantee against novel secret formats.

## ADR-007: Trusted-caller boundary — no auth, no tenancy

**Status:** Accepted, 2026-11-29. **Context:** Agenda's backend interfaces carry no principal, tenant, or permission concepts; a job row is a job row. Adding tenancy would mean inventing a model Agenda itself does not have.

**Decision:** Anyone with database access can read and change every job, log, and notification row. The README states this in its first screen. The embedding application owns access control, database credentials, and deciding which jobs may be scheduled.

**Alternatives considered:** A `tenant` column with filtering in every query (speculative: no caller in Agenda supplies a tenant, and partial filtering would create a false sense of isolation). Refusing to start without credentials (breaks the primary local-file use case).

**Consequences:** The library stays small and honest about its boundary. Deployments that expose the database (shared Turso database, dashboard host) must secure it themselves; a leaked database token is total compromise of the queue.

## ADR-008: Auth tokens only over secure-scheme URLs

**Status:** Accepted, 2026-11-29. **Context:** `@libsql/client` will happily send an `authToken` over `http:`/`ws:`. A token sent in cleartext to a remote endpoint is a credential leak this library would be facilitating.

**Decision:** When the package creates the client and an `authToken` is present, require `libsql:`, `https:`, or `wss:` for **both** `url` and `syncUrl`, and throw naming the offending field. Plaintext URLs remain allowed when no token is used (e.g. a local `http://localhost` libsql server). When the caller supplies their own `client`, no check runs — they configured that client themselves.

**Alternatives considered:** Warning instead of throwing (warnings get ignored; the failure mode is silent credential exposure). Requiring secure schemes unconditionally (breaks legitimate local plaintext development with no token at stake).

**Consequences:** One startup-time guardrail with a clear error. The check is a scheme regex, not URL validation — `@libsql/client` remains responsible for rejecting malformed URLs.

## ADR-009: Embedded schema management

**Status:** Accepted, 2026-11-29. **Context:** The package must work on a brand-new database file, an existing older table, and a Turso database shared by many processes — with no migration runner in the dependency budget.

**Decision:** `connect()` runs idempotent DDL (`CREATE TABLE/INDEX IF NOT EXISTS`), then three additive `ALTER TABLE … ADD COLUMN` migrations whose "duplicate column" failures are swallowed, then drops/recreates the `updated_at` trigger (`MAX(old.updated_at, now_ms)`, monotonic even under clock skew). The same DDL is exported (`getCreateTableSQL`, `getMigrationSQL`, …) for users who manage schema themselves with `ensureSchema: false`. The logger is the exception: it creates its schema lazily on first use, keeping `setClient()` side-effect free.

**Alternatives considered:** A migration framework or version table (new dependency and state to reconcile across processes, for three columns). Checking `PRAGMA table_info` before each `ALTER` (impossible on remote libsql, which rejects PRAGMA — the reason for the file-protocol gate).

**Consequences:** Zero-config first run and painless upgrades for the columns added so far. Every connect pays a handful of DDL statements, three of which fail-and-are-swallowed on current schemas, and migration correctness leans on an error-message substring — both accepted costs, recorded so a future schema change revisits them deliberately.

## ADR-010: Client ownership and packaging

**Status:** Accepted, 2026-11-29; install wording refined 2026-11-30 (`f2a7725`), package metadata 2026-12-07 (`320379d`).

**Context:** Users arrive in two shapes: hand the backend a config and let it connect, or bring their own already-configured `@libsql/client` (shared with their app code for direct queries). Installation also mattered: the first release's instructions asked users to install `agenda`, this package, and `@libsql/client` together.

**Decision:** If no client is supplied, the backend creates one and owns it (`ownsConnection=true`; `disconnect()` closes it, and is the only component allowed to). If a client is supplied, ownership stays with the caller (`ownsConnection=false`; repository `disconnect()` is a no-op). `@libsql/client` is a bundled runtime dependency; `agenda` is a peer dependency (`^6.2.8`), since Agenda is the host framework the user already runs. The initial release also re-exports `createClient` and libsql types from `src/index.ts` so single-client users need no second import.

**Alternatives considered:** Always requiring a caller-supplied client (simpler ownership, worse first-run experience, and the common case pays for it). Bundling Agenda as a regular dependency (version drift against the user's Agenda — the interfaces this package targets are theirs to choose).

**Consequences:** Two connection shapes to test forever (owned vs adopted), and the package couples to the `@libsql/client` API surface it re-exports. Discoverability work (`320379d`: homepage, bugs link, keyword set) is packaging, not architecture, and is recorded here only because it explains the metadata now in `package.json`.

---

## ADR-011: Notifications opt-in by default, with a one-time polling warning

**Status:** Accepted, 2026-12-09. Refines ADR-005 (the outbox mechanism itself is unchanged).

**Context:** ADR-005 shipped with the built-in polling channel enabled by default. The 2026-12-09 audit found the costs of that default: every idle process polls forever (250 ms per process — millions of reads a day on a remote Turso database), the channel could crash or stall when used without an `'error'` listener, and one persistently failing handler heads-of-line blocked a process's notifications indefinitely. Most single-process users never needed the channel at all: Agenda's own polling runs their jobs.

**Decision:** The built-in channel is created only when `disableNotifications: false` (or the user supplies their own `notificationChannel`, which always wins). Enabling it is now a deliberate choice, and successfully connecting it prints one `console.warn` — SQLite has no native notifications, this channel polls the table on every process, and on remote databases that is continuous read load — once per channel instance. The fixes that make the opt-in path safe landed with it: `'error'` emission never throws, handler retries are bounded (3 attempts, then the row is dropped), idle polling backs off to 5 s, and retention deletes run in batches.

**Alternatives considered:** Keeping the default on and only fixing the bugs (idle fleets keep paying remote read costs for a capability most single-process apps do not use). A `debug`-namespace log instead of `console.warn` (invisible unless the user already enabled Agenda debug logging — the warning exists precisely for people who did not). An opt-out flag for the warning (more config surface for a once-per-process message).

**Consequences:** Breaking change for anyone relying on default cross-process wakeups — they must set `disableNotifications: false`; everyone else silently falls back to Agenda polling. The polling costs are now paid only by users who opted in knowingly, and the warning makes the trade-off visible at startup instead of in a surprise Turso bill.

## ADR-012: Audit corrections to save/query semantics

**Status:** Accepted, 2026-12-09. Corrects consequences recorded in ADR-002 and ADR-004.

**Context:** The 2026-12-09 audit reproduced four correctness defects in normal API use: unique matching on a null column used `= NULL` (never true, so duplicates were inserted) and `lockJob` could never lock a job with `nextRunAt: null`; re-saving a unique/single job silently cleared `fork`; corrupt stored JSON read back as `null` data, so a job could run its handler with wrong payload; and past-end pages reported `total: 0` in both `queryJobs` and `getLogs`.

**Decision:** Match nulls with `IS NULL` / `IS ?`; preserve omitted `fork` exactly like `disabled` (`COALESCE` on unique and single saves); throw on malformed stored JSON naming the row (the data-removal scan stays lenient so corrupt rows can still be cleaned up by non-data criteria); fall back to a `COUNT(*)` when a page is empty; and push job-state computation into SQL (`CASE` mirroring `computeJobState`, one bound `now`) for `queryJobs` state filters and the jobs overview. Corrupt JSON _throwing_ supersedes ADR-002's recorded consequence that it "degrades to `null`".

**Alternatives considered:** Leaving semantics as shipped and documenting the quirks (unique-on-nullable and fork loss corrupt job state silently — documentation does not stop duplicate runs). Rewriting the `data` containment scan to id-cursor paging in the same pass (rejected: result ordering by the requested sort must be preserved; the scan keeps `OFFSET` paging and only its state check moved to SQL).

**Consequences:** The listed behaviours change (in the breaking-change release notes where public), the three insert paths share one values builder so the preserving rules live in one place, and state logic now exists twice — Agenda's `computeJobState` for returned rows and the SQL `CASE` for filtering — kept honest by tests that pin every state.

## ADR-013: Audit corrections II — redaction scope, filter guards, bounded cleanup, startup probing

**Status:** Accepted, 2026-12-10. Amends ADR-006 (redaction scope) and ADR-009 (startup migrations). Refines ADR-005/ADR-011 (notification cleanup and retry backoff) and ADR-010 (client ownership).

**Context:** A second audit pass over the working tree found doc/code drift and four small correctness gaps: `fail_reason` was stored unredacted while every other human-read error string was sanitized; empty `ids`/`names` beside a singular filter were skipped instead of intersecting to nothing, and `data: {}` alone counted as removal criteria; retention cleanup looped deletes and ran a DELETE even when nothing had expired; and every startup paid failing `ALTER`s. Notification publish before the first `connect()` also silently lost messages, and handler-failure polls reset the backoff delay.

**Decision:** Redact stored `failReason` like log errors whenever `redactSecrets` is on (new `SQLiteJobRepositoryConfig.redactSecrets`, wired through `SQLiteBackend`); job `data` stays unredacted. Empty `ids`/`names` match nothing even beside a singular filter, and an empty-object `data` filter alone is no removal criteria for `removeJobs`/`disableJobs`/`enableJobs` (use `purgeAllJobs` to delete all). `publish`/`publishState` before the first `connect()` throw. Retention cleanup probes for expired rows first, then deletes at most one bounded batch per cleanup (notifications) or per `log()` call (logs). `connect()` batches schema DDL and probes `sqlite_master` to skip migrations whose columns already exist, falling back to the duplicate-column swallow. `queryJobs` data filters prefilter simple scalar fields in SQL via `json_extract` and always verify containment in JavaScript. A caller-supplied `SQLiteNotificationChannel` is not rewired or disconnected by `SQLiteBackend`, and passing any libsql config option together with `client` throws.

**Alternatives considered:** Leaving `fail_reason` unredacted (dashboards read it exactly like log errors, so the leak surface stayed open). Looping retention deletes until the backlog is gone (one call could lock a remote database for seconds; probe-plus-one-batch keeps maintenance bounded and predictable).

**Consequences:** `failReason` values change shape for existing rows only on new writes; callers relying on silent publish-before-connect or on no-criteria removals now get a throw or a no-op. Startup on current schemas pays one batched DDL round-trip plus a probe instead of three failing ALTERs.
