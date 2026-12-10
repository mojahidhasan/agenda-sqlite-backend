# Changelog

## [Unreleased]

### Breaking changes

- `SQLiteBackend` no longer enables the built-in `SQLiteNotificationChannel` by default. Set `disableNotifications: false` (or pass `notificationChannel`) to keep cross-process notifications; single-process use falls back to Agenda's own polling.

### Changed

- `SQLiteBackend` now rejects passing `client` together with `url` or `authToken` instead of silently ignoring them.
- Removed unused public type exports `JsonValue` and `SQLiteExecutor`.
- Added a plain index on the `name` column of the jobs table for name lookups and distinct-name queries.

### Fixed

- Audit fixes across the backend: unique lookups and `lockJob` match `NULL`; `fork` survives `type:'single'` and `unique` re-saves; reading a job or log row with corrupt stored JSON throws instead of returning `null`; redaction covers more secret shapes and key casings and caps its output; notification polling no longer throws on unlistened error events, retries are bounded, and reconnect gives up against a dead database; query limits are aligned so a past-end page reports the real total; partial saves keep `Date` values and skip days; and `unique` data values accept `Date` as ISO text while rejecting objects and arrays.
- Empty `ids`/`names` filters now match nothing even when a singular `id`/`name` filter is also present (filters intersect), and an empty-object `data` filter alone no longer counts as removal criteria for `removeJobs`/`disableJobs`/`enableJobs`. Use `purgeAllJobs`/`agenda.cancelAll()` to delete all jobs.
- `failReason` is now redacted like log errors when `redactSecrets` is on (the default) via a new repository option also wired through `SQLiteBackend`; literals such as standalone JWTs and AWS-style keys are redacted from log/notification text, and metadata redaction bounds now cover object structure and shared references, not just leaf values. The `__proto__` metadata key is preserved instead of dropped.
- `SQLiteNotificationChannel.publish`/`publishState` now throw when called before the first `connect()` instead of silently losing the notification. Notification handler retries back off instead of burning all attempts within a second, and retention cleanup deletes at most one batch per poll/log call after a probe, instead of looping over the whole backlog.
- `SQLiteBackend` no longer rewires or disconnects a caller-supplied `SQLiteNotificationChannel` (only the built-in channel is managed), and passing libsql options such as `syncUrl` or `timeout` together with `client` now throws instead of being silently ignored. Empty-string/empty-array logger `level`/`event` filters match nothing.
- Faster startup and queries: `connect()` batches schema DDL and probes existing columns instead of issuing failing `ALTER`s on every startup, and `queryJobs` data filters prefilter simple scalar fields in SQL (`json_extract`) before the JS containment check.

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
