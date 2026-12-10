# Architecture: agenda-sqlite-backend

Audience: contributors and AI agents changing this codebase.
Status snapshot: audit-fix series on top of v0.1.2 (see CHANGELOG `[Unreleased]`), reviewed 2026-12-09. Companion docs: `PRODUCT.md` (who and why), `ADR.md` (decision history), `README.md` (user-facing usage), `AGENTS.md` (working rules for agents in this repo).

## System context

```text
Agenda (peer dependency, ^6.2.8)
  actions: save/lock/run jobs, log lifecycle events, publish notifications
  │
  └─ SQLiteBackend                      src/SQLiteBackend.ts
       ├─ SQLiteJobRepository           → agenda_jobs table
       ├─ SQLiteJobLogger               → agenda_logs table
       └─ SQLiteNotificationChannel     → agenda_notifications table (outbox)
            │
            └─ @libsql/client           → SQLite file / :memory: / Turso (libsql://)
```

`SQLiteBackend` is a thin composition root: it creates or adopts one `@libsql/client`, then constructs the three components around that same client. Agenda talks only to the interfaces; the classes also work standalone.

## Codebase layout

| Path                                                                         | Responsibility                                                                                                                                                 |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/SQLiteBackend.ts`                                                       | Composition root. Client ownership (`ownsConnection`), secure-URL check for `authToken`, wiring of repository/logger/channel, `connect()`/`disconnect()`       |
| `src/SQLiteJobRepository.ts`                                                 | All job persistence (largest file): row↔job conversion, queries, saves/upserts, atomic claiming, removals                                                      |
| `src/SQLiteJobLogger.ts`                                                     | Log inserts and filtered/paginated reads; lazy schema creation on first use                                                                                    |
| `src/SQLiteNotificationChannel.ts`                                           | Durable outbox: publish inserts, per-process cursor, polling loop, payload parse/validate, retention cleanup, reconnect via Agenda's `BaseNotificationChannel` |
| `src/schema.ts`                                                              | Pure string builders for DDL: tables, indexes, trigger, migrations, drop; `assertTableName` validates and quotes every table name                              |
| `src/redact.ts`                                                              | Secret redaction and bounds: `sanitizeText` for strings, `redactMeta` for metadata (depth/item/character budgets, BigInt and class-instance safe)              |
| `src/types.ts`                                                               | Public config and row types (`SQLiteBackendConfig`, `SQLiteJobRow`, …) and the internal `SQLiteExecutor` (`Client` or `Transaction` with `execute`)            |
| `src/internal.ts`                                                            | Shared row helpers (`isRecord`, `num`, `parseJson`) used by repository, logger, and channel; not exported publicly                                             |
| `src/index.ts`                                                               | Public entry point: classes, config/row types, schema helpers, plus re-exported `@libsql/client` factories/types for convenience                               |
| `src/testing.ts`                                                             | `./testing` subpath: `mockSQLite()` returns an isolated `:memory:` client                                                                                      |
| `test/*.test.ts`                                                             | One suite per component, run against `mockSQLite()`; `agenda.integration.test.ts` runs a real Agenda job end to end; `query-plan.test.ts` pins index usage     |
| `vitest.config.ts`, `tsconfig*.json`, `eslint.config.js`, `.prettierrc.json` | Test/assertion and build config; coverage thresholds live in `vitest.config.ts`                                                                                |
| `.github/workflows/ci.yml`                                                   | Node 20/22/24 matrix: lint, typecheck, test, audit, build, coverage + pack check on Node 24                                                                    |
| `.github/workflows/release.yml`                                              | On `v*` tags: `npm run check`, publish with provenance                                                                                                         |
| `dist/`                                                                      | Build output (`tsc -b`, NodeNext ESM + declarations). Gitignored; rebuilt by `prepack` and CI                                                                  |
| `verify/`, `.100x/`                                                          | Local, gitignored scratch (not shipped, not in git) — do not depend on them                                                                                    |

## Core abstractions

Agenda defines small interfaces (in `node_modules/agenda/dist/types/`); this package implements each one. When in doubt, the installed declarations win over any guide or memory.

| Agenda interface      | Implementation                                              | Storage                | Connect semantics (the odd part)                                                                                                                                                                                                            |
| --------------------- | ----------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AgendaBackend`       | `SQLiteBackend`                                             | — (owns the client)    | `connect()` delegates to the repository and hands the client to logger/channel via their extra `setClient()` methods; it does **not** connect the notification channel — Agenda's `start()` does                                            |
| `JobRepository`       | `SQLiteJobRepository`                                       | `agenda_jobs`          | Eager: `connect()` runs PRAGMAs (file protocol only), creates table/indexes, applies migrations, recreates the timestamp trigger                                                                                                            |
| `JobLogger`           | `SQLiteJobLogger`                                           | `agenda_logs`          | Lazy: schema is created on first `log`/`getLogs`/`clearLogs`, not in `setClient()`                                                                                                                                                          |
| `NotificationChannel` | `SQLiteNotificationChannel extends BaseNotificationChannel` | `agenda_notifications` | `connect()` ensures schema, seeds the cursor at `MAX(id)` once, prints a one-time warning that SQLite has no native notifications and this channel polls, then starts polling; `setState`/`scheduleReconnect` come from Agenda's base class |

Key internal types: `SQLiteExecutor` lets the unique-save path run the same `exec()` helper against either the client or a write transaction. Row types (`SQLiteJobRow`, `SQLiteLogRow`, `SQLiteNotificationRow`) mirror table columns exactly; conversion lives in `rowToJob`/`rowToEntry` and the `num`/`bool`/`toMs`/`parseJson` helpers.

## Data model

Dates are integer epoch milliseconds; `data`, `skip_days`, and log `meta` are JSON text; booleans are `0`/`1`. IDs are UUID text except notifications, whose `id` is an `AUTOINCREMENT` integer (the polling cursor depends on monotonically increasing ids).

- **`agenda_jobs`** — one row per job. A plain index on `name` serves name lookups and distinct names; partial indexes do the rest of the hot-path work: a unique partial index on `name` for `type='single'`, `(name, next_run_at, priority DESC, locked_at, disabled) WHERE disabled = 0` for claim queries, plus `locked_at` and `next_run_at` partial indexes. An `AFTER UPDATE` trigger forces `updated_at = MAX(old.updated_at, now_ms)`, so timestamps never move backwards; it is recursion-guarded so its own update does not fire it again.
- **`agenda_notifications`** — the outbox. Columns: `id`, `channel`, `kind` (`job`/`state`), `payload` (JSON text), `created_at`. Indexes on `(channel, id)` and `(channel, created_at)` serve polling and cleanup.
- **`agenda_logs`** — one row per lifecycle event; indexes on `timestamp DESC`, `(job_id, timestamp)`, `(job_name, timestamp)` serve the paginated, id-tiebroken reads.

## Data flow

### 1. Startup

User config → `SQLiteBackend` constructor: if a `client` was supplied it is adopted (`ownsConnection=false`; `url`/`authToken` and any other libsql config options must be absent, the constructor throws when they are combined with `client`); otherwise `authToken` triggers the secure-scheme check on `url` and `syncUrl`, then `createClient` runs. All three components share the one client.

Agenda calls `backend.connect()`: the repository sets `PRAGMA busy_timeout`/`journal_mode=WAL` **only** when `client.protocol === 'file'` (remote libsql rejects local PRAGMAs), creates the table and indexes in one batch, probes `sqlite_master` and runs only the missing additive migrations (falling back to swallowing only "duplicate column" errors when the probe fails), and drops/recreates the `updated_at` trigger. When Agenda starts — only if the built-in channel was enabled (`disableNotifications: false`, off by default) or supplied — it connects the notification channel: schema ensured, cursor seeded to the current `MAX(id)` so a fresh process does not replay history, a one-time console warning explains that SQLite has no native notifications and the channel polls, then polling begins.

### 2. Saving a job

Agenda's `Job.save()` → `repository.saveJob` branches by shape:

- **Has `_id`:** `updateJobById` — updates core fields outright, preserves processor-managed fields (`locked_at`, `fail_*`, `progress`, …) via `COALESCE` when the caller passes `undefined`. No matching row → returns the original job unchanged, no insert (a vanished job must not resurrect as a duplicate).
- **`type:'single'`:** one `INSERT … ON CONFLICT(name) WHERE type='single' DO UPDATE` against the partial unique index; a due `nextRunAt` does not overwrite an existing future one.
- **`unique` given:** inside one write transaction, find by name + unique fields (`data.*` via `json_extract`, columns via an allow-list), then update (applying debounce rules: leading keeps the original slot inside the window, trailing pushes to `now + delay` capped by `maxWait`) or insert; `insertOnly` returns the existing row untouched. `unique`/`uniqueOpts` themselves are never persisted.
- **Plain:** insert with a fresh UUID. Every path ends in `RETURNING *` and `rowToJob` converts ms/JSON back to `Date`/data.

All insert paths share one column list and values builder (`jobInsertValues`). Unique matching treats a null column value as `IS NULL`, so nullable fields dedupe correctly. Reading a row whose stored JSON is corrupt throws (naming the job/log row) instead of silently returning `null` data.

### 3. Claiming and running

The processor calls `getNextJobToRun(name, nextScanAt, lockDeadline, now)`, which is a **single atomic statement**: `UPDATE … SET locked_at = now WHERE id = (SELECT id … runnable … LIMIT 1) AND (runnable …) RETURNING *`. "Runnable" means due-and-unlocked **or** lock older than the deadline — stale locks are reclaimed even when `next_run_at` is null or in the future. State changes flow back through `saveJobState`, which updates only state fields and throws if the row vanished. `lockJob` is the same pattern by id; `unlockJob(s)` clears `locked_at`.

### 4. Notifications

`publish`/`publishState` serialize to JSON (falling back to the channel's configured `source`) and insert an outbox row; before the first `connect()` they throw instead of silently losing the notification. Every connected process polls `WHERE channel = ? AND id > ? ORDER BY id LIMIT batch`; the wait starts at `pollIntervalMs`, doubles on empty polls and on handler-failed polls up to 5 s, and resets when rows are delivered (SQLite has no native notifications, hence the polling and the one-time console warning on connect). Rows are parsed and validated (malformed payloads emit `error` and are skipped past), then handed to Agenda's handlers. The per-process cursor advances only after handlers succeed — a throwing handler leaves the cursor in place so the row is retried (blocking later rows), but after 3 failed attempts the row is dropped and delivery moves on. Retention probes first, then deletes only rows the cursor has passed (`id <= cursor`) and only after `retentionMs`: at most one poll-batch-sized batch per cleanup, at most once per cleanup interval. Subscriptions and cursor survive `disconnect()`/reconnect, so messages published during an outage are delivered after.

### 5. Logging

Agenda fire-and-forgets lifecycle events to `logger.log`: message/error pass `sanitizeText`, meta passes `redactMeta` (both honour `redactSecrets`, default on), then one insert. `getLogs` builds one `WHERE` from the query (empty `level`/`event` arrays match nothing), reads a page plus its total in a single statement (`COUNT(*) OVER ()`, with a fallback count for past-end pages), and clamps `limit` to 1000. With `logRetentionMs` set, `log()` also deletes aged rows in batches of 500 on a timer (one batch per call, after a probe). Job `data` is not redacted (trusted payload), but `fail_reason` is sanitized like log errors when `redactSecrets` is on.

### 6. Dashboard queries

`queryJobs` without a `data` filter runs one SQL page read: name/id/search/disabled filters plus a SQL `CASE` computing each job's state (mirroring Agenda's `computeJobState`), with the window-function total and a fallback count for past-end pages. With a `data` filter, simple scalar top-level fields are prefiltered in SQL via `json_extract`, rows are fetched in pages of 500 (state still filtered in SQL), and JSON containment is always verified in JavaScript — that scan is the price of arbitrary containment semantics. `getJobsOverview` is one grouped SQL query over the same state `CASE`; `getQueueSize` is one indexed count.

## Cross-cutting rules (do not regress)

- **SQL safety:** all values parameterized; the only interpolated identifiers are table names that passed `assertTableName()` (`^[A-Za-z_][A-Za-z0-9_]*$`, quoted) and the fixed sort-column clauses.
- **Bounded reads:** `queryJobs` clamps to `maxQueryLimit` (default 1000); state filtering and the overview run in SQL, the `data`-containment scan pages by 500; `getLogs` caps at 1000; polling reads `notificationPollBatchSize` (default 500) rows per tick and backs off to 5 s when idle; retention deletes (notifications and logs) probe first, then run at most one bounded batch per cleanup/log call; redaction caps text at 10,000 chars and metadata at depth 20 / 100 items / 10,000 chars total.
- **Connection ownership:** `SQLiteBackend.disconnect()` disconnects the built-in channel and closes the client only when it created it. `SQLiteJobRepository.disconnect()` is a deliberate no-op.
- **Known gotchas for contributors:** use `libsql://`, not `turso://` (`@libsql/client` rejects the latter); the backend hardcodes channel name `agenda_jobs` (Agenda's base-class default is `agenda:jobs` — direct channel users must pass `channelName` to match); each connect re-runs the batched `CREATE`s and probes `sqlite_master` to skip the three migrations whose columns already exist (falling back to the duplicate-column swallow on probe failure); the trigger overrides explicit `updated_at` values with `MAX(old, now)` and is recursion-guarded; `sort.data` follows `json_extract` types (numbers numeric; strings and object/array data as text, so `10` sorts before `2` for those); `setClient()` on logger/channel resets their lazy-schema flag (and the channel cursor) for the new client. Accepted limits from the 2026-12-10 audit (wontfix for now): concurrent `connect()` calls can race trigger recreation; concurrent unique saves can surface `SQLITE_BUSY` / `TRANSACTION_ACTIVE`; the `redactMeta` budget does not bound long plain-object keys; an invalid `Date` in log meta throws instead of logging.

## Build and release

`npm run build` (`tsc -b`) emits ESM + declarations to `dist/`; package `exports` exposes `.` and `./testing`, and `files` ships only `dist` + `CHANGELOG.md`. `prepack` rebuilds, CI tests Node 20/22/24, and releases publish from `v*` tags with provenance after `npm run check` (lint, typecheck, tests, audit).
