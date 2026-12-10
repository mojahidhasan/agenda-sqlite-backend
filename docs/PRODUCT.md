# Product: agenda-sqlite-backend

Audience: maintainers and AI agents working on this repository.
Status snapshot: audit-fix series on top of v0.1.2 (see CHANGELOG `[Unreleased]`), reviewed 2026-12-09 against the code and commit history. Companion docs: `ARCHITECTURE.md` (how it works), `ADR.md` (why it works this way), `README.md` (how users install and configure it).

## Problem statement

Agenda is a Node.js job scheduler: it stores jobs (one-off, recurring, cron) in a database, locks due jobs, runs handlers in worker processes, and can notify other processes about new jobs and job state. Agenda's built-in storage assumes a MongoDB deployment.

Many Agenda users do not run MongoDB. They run a single Node service, a small VPS, a serverless function, or an edge deployment, and want persistent jobs without operating a separate database server. SQLite fits those deployments: one file, no server, easy backup. Hosted libsql (Turso) fits the multi-process case with the same SQL.

This package closes that gap with a community backend driver: it implements Agenda v6's documented custom-backend interfaces (`AgendaBackend`, `JobRepository`, `JobLogger`, `NotificationChannel`) on top of `@libsql/client`, so the same code path serves a local SQLite file, an in-memory database for tests, and a remote Turso database. The first release landed in one commit (`0336e5a`, 2026-11-29); later commits only simplified installation (Agenda assumed present, `@libsql/client` bundled as a dependency, `f2a7725`) and improved npm discoverability (`320379d`).

## Personas

| Persona                                | Who they are                                                                                                   | What they need from this package                                                                                                                                                                 |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| App developer embedding Agenda         | Builds a Node/TypeScript service that schedules jobs with Agenda (`agenda.now`, `agenda.every`, cron)          | Jobs survive restarts; recurring and unique jobs behave as Agenda promises; no extra database to operate                                                                                         |
| Operator running workers               | Runs several Agenda worker processes, possibly across machines, watching queues and failures                   | Exactly one worker claims each due job; stale locks from crashed workers are reclaimed; cross-process wakeups so new jobs start promptly; dashboards (Agendash) can query jobs, counts, and logs |
| Direct integrator                      | Uses `SQLiteJobRepository`, `SQLiteJobLogger`, or `SQLiteNotificationChannel` without the full `SQLiteBackend` | Each part works standalone against a caller-supplied `@libsql/client`; schema can be created by hand via the exported DDL helpers                                                                |
| Maintainer / contributor (human or AI) | Changes this package itself                                                                                    | A small, dependency-light codebase; tests that run offline with `mockSQLite()`; decisions recorded in `ADR.md` instead of re-litigated                                                           |

The end user of the embedding application is _not_ a persona here: this library has no end-user accounts, sessions, or tenancy (see Non-goals).

## Feature scope (v0.1.2 plus the audit-fix series in CHANGELOG `[Unreleased]`)

- **Connections:** local SQLite file, `:memory:`, and remote libsql/Turso via `@libsql/client`; caller-supplied client or package-owned client from `url`/`authToken`. `authToken` is accepted only with `libsql:`, `https:`, or `wss:` URLs (checked for both `url` and `syncUrl`).
- **Job repository:** full `JobRepository` surface — save (insert, update-by-id, `type:'single'` upsert, `unique`/`uniqueOpts` including `insertOnly` and leading/trailing debounce), state saves, atomic locking, stale-lock reclaim, unlock, enable/disable/remove/purge (empty `id`/`name` filters match nothing; no-criteria removals change nothing), bounded `queryJobs` with computed states, jobs overview, distinct names, queue size.
- **Job logger:** persistent lifecycle log table with filtered, paginated reads (`getLogs` caps `limit` at 1000; empty `level`/`event` arrays match nothing), `clearLogs`, and opt-in retention (`logRetentionMs`) that deletes aged rows in batches (at most one batch per `log()` call, after a probe).
- **Notifications:** optional durable outbox table with polling (off by default — see Current defaults), job and job-state messages (`publish`/`publishState` before the first `connect()` throw), subscriptions that survive reconnect, batched retention cleanup of delivered rows (probe first, at most one batch per cleanup), and a one-time console warning that SQLite has no native notifications and this channel polls.
- **Secret redaction:** on by default for log message/error/meta, notification state errors, and stored job `failReason` values, with size caps, so credentials in errors do not land in the database in plain text.
- **Schema exports:** `getCreateTableSQL`, index/trigger/migration/drop helpers, and `assertTableName` for users who create the schema themselves (`ensureSchema: false`).
- **Testing helper:** `mockSQLite()` from the `./testing` subpath gives an isolated in-memory client; the package's own tests need no network or credentials.

## Non-goals

- **Authentication, authorization, tenant isolation.** This is a trusted-caller library: anyone with database access can read and change every job and log row. Access control belongs to the embedding application (README states this plainly).
- **Executing jobs.** Scheduling, locking policy, retries, and handler execution are Agenda's job; this package only stores state and moves messages.
- **Push transport.** SQLite has no `LISTEN/NOTIFY`/change streams, so notifications poll. There is no webhook, WebSocket, or external bus.
- **A dashboard UI.** The repository and logger expose the queries Agendash-style tools need; rendering them is out of scope.
- **A migration framework.** Schema creation is idempotent DDL plus three additive `ALTER` migrations; there are no migration files, versions table, or rollback tooling.
- **Automatic log expiry by default.** Logs are kept until `clearLogs()` is called, unless the operator opts into `logRetentionMs`.
- **Runtimes beyond Node.** `engines` requires Node `>=20.0.0`; whatever `@libsql/client` supports beyond that is not a promise this package makes.

## Current defaults (maintainers: this snapshot ages)

| Setting                                | Default today                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------ |
| Built-in notification channel          | **Disabled** (`disableNotifications` unset; enable with `false`)                     |
| Notification poll interval / batch     | 250 ms base, backing off to 5 s when idle / 500 rows                                 |
| Notification retention                 | Delivered rows older than 24 h deleted in batches, at most once a minute             |
| `ensureSchema`                         | `true`                                                                               |
| `maxQueryLimit` (`queryJobs` page cap) | 1000                                                                                 |
| `redactSecrets`                        | `true`                                                                               |
| `logRetentionMs`                       | `0` (disabled)                                                                       |
| Table names                            | `agenda_jobs`, `agenda_logs`, `agenda_notifications`                                 |
| Name lookups                           | Plain index on `name`; `type:'single'` also has a unique partial index               |
| `sort.data` ordering                   | Follows `json_extract` types: numbers numeric; strings and object/array data as text |

## What "working" means for this product

- A job scheduled through Agenda with this backend runs end to end, including across processes (pinned by `test/agenda.integration.test.ts`).
- Two workers racing for the same due job produce one winner, never two (atomic claim, see `ARCHITECTURE.md`).
- The full test suite passes offline: `npm run check` (lint, typecheck, tests, audit) needs no Turso/Resend credentials; live checks happen in a separate consumer app outside this repo.
- The published package stays small: runtime dependencies are `@libsql/client` and `debug`; Agenda is a peer dependency.
