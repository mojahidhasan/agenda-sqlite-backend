# Changelog

## [0.1.0] - 2026-11-29

### Added

- First release of `agenda-sqlite-backend`, a community SQLite and libsql/Turso custom backend driver for Agenda v6.2.8.
- `SQLiteBackend` with `SQLiteJobRepository`, `SQLiteJobLogger`, and `SQLiteNotificationChannel`.
- Local file, in-memory, and remote Turso connections through `@libsql/client`.
- Atomic job locking, unique and single job saves, debounce, bounded queries, and computed job state.
- Durable notification outbox with polling, reconnect, retention, and redaction.
- Secret redaction for logs and notification errors.
- Schema export helpers, a `mockSQLite()` test helper, and usage documentation.
