# Changelog

## [0.2.0] - 2026-12-10

### Breaking changes

- The built-in `SQLiteNotificationChannel` is no longer enabled by default. Set `disableNotifications: false` (or pass `notificationChannel`) to keep cross-process notifications; single-process use falls back to Agenda's own polling.
- Passing `client` together with `url`, `authToken`, or other libsql options (such as `syncUrl` or `timeout`) now throws instead of silently ignoring the extra options. Remove the extra options, or drop `client` and let the backend create the connection.
- Removed unused public type exports `JsonValue` and `SQLiteExecutor`. Remove those imports; no replacement is needed.
- `SQLiteNotificationChannel.publish`/`publishState` before the first `connect()` now throw instead of silently losing the notification. Connect first, then publish.
- `SQLiteBackend` no longer rewires or disconnects a caller-supplied `SQLiteNotificationChannel`; only the built-in channel is managed. Connect and disconnect your own channel yourself.

### Added

- `logRetentionMs` (direct `SQLiteJobLogger` option: `retentionMs`): delete log rows older than the window during `log()`. The default `0` keeps logs until `clearLogs()` is called.

### Changed

- Stored job `failReason` values are now redacted like log errors when `redactSecrets` is on (the default), via the new `SQLiteJobRepositoryConfig.redactSecrets` option, also wired through `SQLiteBackend`. Standalone JWTs and AWS-style keys are also redacted from log and notification text.
- Enabling the built-in notification channel prints a one-time warning that it polls the notifications table on every connected process.
- Added a plain index on the jobs table `name` column for name lookups and distinct-name queries.
- Faster startup and data-filter queries: startup no longer issues failing `ALTER`s on current schemas, and simple scalar `data` filters are prefiltered before the containment check.

### Fixed

- Unique lookups and `lockJob` now match `NULL`: unique saves on a nullable field dedupe instead of duplicating, and `lockJob` can lock a job with `nextRunAt: null`.
- `fork` survives `type: 'single'` and `unique` re-saves instead of being silently cleared.
- Reading a job or log row with corrupt stored JSON now throws, naming the row, instead of returning `null` data.
- Metadata redaction now charges structural overhead against its budget, so shared-reference graphs cannot expand without bound, and preserves `__proto__` keys instead of dropping them.
- Notification polling no longer throws when no `'error'` listener is attached. Handler retries are bounded (the row is dropped after 3 failed attempts), back off instead of burning all attempts within a second, and reconnect gives up after the configured attempts against a dead database.
- Past-end pages in `queryJobs` and `getLogs` now report the real match total instead of `0`.
- Partial saves keep `Date` values and skip days when those fields are omitted.
- `unique` data values accept `Date` (matched as ISO text) and reject objects and arrays instead of duplicating rows.
- Empty `ids`/`names` filters match nothing, even beside a singular `id`/`name` filter (filters intersect). An empty-object `data` filter alone is no longer removal criteria for `removeJobs`/`disableJobs`/`enableJobs`; use `purgeAllJobs`/`agenda.cancelAll()` to delete all jobs.
- Empty-string/empty-array logger `level`/`event` filters match nothing.
- Retention cleanup probes first and deletes at most one batch per notification cleanup, or per `log()` call for logs, instead of looping over the whole backlog.
- The `updated_at` timestamp trigger no longer recurses when SQLite `recursive_triggers` is on.

## [0.1.2] - 2026-12-07

### Changed

- Improved npm discoverability: expanded keywords and description, and added homepage and bugs links.

### Security

- Bumped dev dependencies `cross-spawn` to 7.1.2 and `minimatch` to 11.0.10 to clear Dependabot audit alerts.

## [0.1.1] - 2026-11-30

### Changed

- Simplified the install guide: Agenda is assumed present and `@libsql/client` is only installed directly for custom clients.

## [0.1.0] - 2026-11-29

### Added

- First release of `agenda-sqlite-backend`, a community SQLite and libsql/Turso custom backend driver for Agenda v6.2.8.
- `SQLiteBackend` with `SQLiteJobRepository`, `SQLiteJobLogger`, and `SQLiteNotificationChannel`.
- Local file, in-memory, and remote Turso connections through `@libsql/client`.
- Atomic job locking, unique and single job saves, debounce, bounded queries, and computed job state.
- Durable notification outbox with polling, reconnect, retention, and redaction.
- Secret redaction for logs and notification errors.
- Schema export helpers, a `mockSQLite()` test helper, and usage documentation.
