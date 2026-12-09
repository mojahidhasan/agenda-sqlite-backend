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
