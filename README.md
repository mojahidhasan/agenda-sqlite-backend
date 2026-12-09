# agenda-sqlite-backend

Community SQLite and libsql/Turso backend for [Agenda](https://github.com/agenda/agenda) v6.2.8, built with the documented `AgendaBackend` custom-backend interface.

One ESM TypeScript package using `@libsql/client`. Implements `AgendaBackend`, `JobRepository`, `NotificationChannel`, and `JobLogger`:

```text
Agenda
  └─ SQLiteBackend  ·  @libsql/client
       ├─ JobRepository        → SQLiteJobRepository
       ├─ JobLogger            → SQLiteJobLogger
       └─ NotificationChannel  → SQLiteNotificationChannel
```

> **Trusted callers only.** This is not a multi-tenant service: no authentication, authorization, or tenant isolation. Anyone with database access can read or change every job and log row. Put access control in the application that embeds Agenda.

## Features

- Local SQLite files, `:memory:`, and libsql/Turso. `authToken` works only with `libsql:`, `https:`, or `wss:` URLs.
- Implements `AgendaBackend` with `JobRepository`, `JobLogger`, and an optional `NotificationChannel`.
- Optional durable notification outbox with polling (off by default; enable with `disableNotifications: false`). Subscriptions and pending rows survive reconnect.
- The backend redacts secrets in logs and errors by default, parameterizes SQL values, and quotes table names.
- Reads stay bounded: `queryJobs` honors `maxQueryLimit`, `getLogs` caps `limit`, and polling uses fixed batches.

## Contents

- [Install](#install)
- [Quick start](#quick-start)
- [Connections](#connections)
- [Options](#options)
- [`SQLiteBackend`](#sqlitebackend)
- [Configure by task](#configure-by-task)
- [Use the backend parts directly](#use-the-backend-parts-directly)
- [Inspect the database](#inspect-the-database)
- [Security](#security)
- [Schema exports](#schema-exports)
- [Testing](#testing)
- [Contributing](#contributing)

## Install

Assumes Agenda `^6.2.8` is already installed.

```bash
npm install agenda-sqlite-backend
```

`@libsql/client` is included. Install it separately only when you want to create your own client and import it directly.

## Quick start

```ts
import { Agenda } from 'agenda';
import { SQLiteBackend } from 'agenda-sqlite-backend';

const agenda = new Agenda({
  backend: new SQLiteBackend({ url: 'file:./jobs.db' }),
});

await agenda.ready;
await agenda.now('sendEmail', { to: 'ops@example.com' });

const { jobs, total } = await agenda.queryJobs({ name: 'sendEmail' });
console.log(total, jobs[0].data.to); // 1, "ops@example.com"
```

Jobs run without a notification channel through Agenda's own polling. Cross-process wakeups need the built-in channel (`disableNotifications: false`) or your own `NotificationChannel`.

## Connections

### Local file

```ts
import { SQLiteBackend } from 'agenda-sqlite-backend';

const backend = new SQLiteBackend({ url: 'file:./jobs.db' });
```

### In-memory

```ts
const backend = new SQLiteBackend({ url: ':memory:' });
```

### libsql / Turso

```ts
const backend = new SQLiteBackend({
  url: 'libsql://[databaseName]-[organizationSlug].turso.io',
  authToken: process.env.TURSO_AUTH_TOKEN,
});
```

Use `libsql://` host URLs. `@libsql/client` rejects `turso://` with `URL_SCHEME_NOT_SUPPORTED`.

### Existing `@libsql/client`

```ts
import { createClient } from '@libsql/client';
import { SQLiteBackend } from 'agenda-sqlite-backend';

const client = createClient({ url: 'file:./jobs.db' });
const backend = new SQLiteBackend({ client });
// ownsConnection=false. backend.disconnect() does not close client.
```

## Options

`SQLiteBackendConfig` extends `@libsql/client` `Config`, omitting `url` and `authToken` in favor of optional `url`/`authToken`.

| Option                          | Default                                  | Purpose                                                                                                                                              |
| ------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `client`                        | —                                        | Existing `@libsql/client`. `ownsConnection=false`.                                                                                                   |
| `url`                           | `:memory:`                               | `ownsConnection=true` when no `client`.                                                                                                              |
| `authToken`                     | —                                        | Auth token for remote libsql.                                                                                                                        |
| `@libsql/client` `Config`       | —                                        | `syncUrl`, `syncInterval`, `timeout`, `encryptionKey`, `remoteEncryptionKey`, `readYourWrites`, `offline`, `intMode`, `tls`, `concurrency`, `fetch`. |
| `tableName`                     | `agenda_jobs`                            | Jobs table.                                                                                                                                          |
| `logTableName`                  | `agenda_logs`                            | Logs table.                                                                                                                                          |
| `notificationTableName`         | `agenda_notifications`                   | Notifications table.                                                                                                                                 |
| `ensureSchema`                  | `true`                                   | Create the schema.                                                                                                                                   |
| `sort`                          | `{ nextRunAt: 'asc', priority: 'desc' }` | Job order.                                                                                                                                           |
| `maxQueryLimit`                 | `1000`                                   | Hard cap for `queryJobs` page size; `limit` above the cap is clamped.                                                                                |
| `redactSecrets`                 | `true`                                   | Redact secrets in logs and notification errors. See [Redact secrets in logs](#redact-secrets-in-logs).                                               |
| `disableNotifications`          | `true`                                   | Built-in channel is created only when set to `false` (or when `notificationChannel` is supplied).                                                    |
| `notificationChannel`           | —                                        | External `NotificationChannel`.                                                                                                                      |
| `notificationPollIntervalMs`    | `250`                                    | Poll interval.                                                                                                                                       |
| `notificationPollBatchSize`     | `500`                                    | Maximum rows read per poll.                                                                                                                          |
| `notificationRetentionMs`       | `86400000` (24 hours)                    | The backend deletes delivered notification rows older than this. `0` disables cleanup.                                                               |
| `notificationCleanupIntervalMs` | `60000`                                  | Minimum gap between cleanup deletes.                                                                                                                 |
| `notificationSource`            | unset                                    | Agenda uses its own instance name when present; leave unset to avoid duplicate local lifecycle events.                                               |
| `logRetentionMs`                | `0` (disabled)                           | Delete log rows older than this on a timer during `log()`. `0` keeps logs until `clearLogs()` is called.                                             |

## `SQLiteBackend`

| Member                | Value                                                                                                                                                                         |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                | `'SQLite'`                                                                                                                                                                    |
| `repository`          | `SQLiteJobRepository`                                                                                                                                                         |
| `logger`              | `SQLiteJobLogger`                                                                                                                                                             |
| `notificationChannel` | `SQLiteNotificationChannel` only when `disableNotifications: false`; otherwise undefined unless supplied                                                                      |
| `ownsConnection`      | —                                                                                                                                                                             |
| `connect()`           | —                                                                                                                                                                             |
| `disconnect()`        | Closes an owned `@libsql/client`. Agenda `stop()` disconnects the notification channel; `SQLiteBackend.disconnect()` also disconnects a built-in `SQLiteNotificationChannel`. |

## Configure by task

### Use custom table names

```ts
import { SQLiteBackend } from 'agenda-sqlite-backend';

const backend = new SQLiteBackend({
  url: 'file:./jobs.db',
  tableName: 'my_jobs',
  logTableName: 'my_logs',
  notificationTableName: 'my_notifications',
});
```

### Create the schema yourself

The schema exports give you the DDL. `ensureSchema: false` stops the backend from running it.

```ts
import { createClient } from '@libsql/client';
import { Agenda } from 'agenda';
import {
  SQLiteBackend,
  assertTableName,
  getCreateTableSQL,
  getCreateIndexesSQL,
  getUpdateTimestampTriggerSQL,
  getMigrationSQL,
} from 'agenda-sqlite-backend';

const client = createClient({ url: 'file:./jobs.db' });

console.log(assertTableName('agenda_jobs')); // "agenda_jobs", quoted for SQL

await client.execute(getCreateTableSQL('agenda_jobs'));
for (const sql of getCreateIndexesSQL('agenda_jobs')) await client.execute(sql);
await client.execute(getUpdateTimestampTriggerSQL('agenda_jobs'));

// Run migrations once on an older table.
for (const sql of getMigrationSQL('agenda_jobs')) await client.execute(sql);

const agenda = new Agenda({
  backend: new SQLiteBackend({ client, ensureSchema: false }),
});
```

The `Agenda` line only shows where the configured backend goes. `getMigrationSQL()` adds newer columns to an older table; run those statements once.

### Cap query results

`maxQueryLimit` clamps `queryJobs` page size. `total` still counts every match.

```ts
import { Agenda } from 'agenda';
import { SQLiteBackend } from 'agenda-sqlite-backend';

const backend = new SQLiteBackend({
  url: 'file:./jobs.db',
  maxQueryLimit: 200,
});
const agenda = new Agenda({ backend });

const { jobs, total } = await agenda.queryJobs({ limit: 10_000 });
console.log(jobs.length); // at most 200
console.log(total); // all matches

await backend.disconnect();
```

### Change job order

```ts
import { SQLiteBackend } from 'agenda-sqlite-backend';

const backend = new SQLiteBackend({
  url: 'file:./jobs.db',
  sort: { nextRunAt: 'asc', priority: 'desc' },
});
```

### Redact secrets in logs

`redactSecrets` defaults to `true`. It redacts bearer and Basic `Authorization` values, `password=`, `token=`, `api_key=`, and URL credentials in log errors and notification payloads. Metadata keys containing `password`, `secret`, `token`, `apiKey`, `auth`, or `credential` are replaced, and string values are capped at 10,000 characters.

```ts
import { SQLiteBackend } from 'agenda-sqlite-backend';

const backend = new SQLiteBackend({
  url: 'file:./jobs.db',
  redactSecrets: true, // default
});
```

Set `redactSecrets: false` only for trusted data.

### Tune notifications

Notifications are off by default. Enable the built-in channel first:

> **Warning:** SQLite has no native notification support (no `LISTEN/NOTIFY`). The built-in channel works by **polling** the notifications table on every connected process (backing off when idle), which on remote Turso/libsql databases means continuous read queries. Leave notifications disabled unless you need cross-process wakeups, or supply your own `NotificationChannel`. Enabling the built-in channel prints this warning once when it connects.

```ts
import { SQLiteBackend } from 'agenda-sqlite-backend';

const backend = new SQLiteBackend({
  url: 'file:./jobs.db',
  disableNotifications: false,
  notificationPollIntervalMs: 500,
  notificationPollBatchSize: 100,
  notificationRetentionMs: 3_600_000,
  notificationCleanupIntervalMs: 60_000,
  notificationSource: 'admin',
});
```

`notificationRetentionMs: 0` disables cleanup. See [Security](#security) before changing the retention window.

### What enabling notifications costs (especially on Turso)

SQLite has no native `LISTEN/NOTIFY`, so the built-in channel is a polling loop. Once it connects, every process does this, forever:

1. One `SELECT … WHERE channel = ? AND id > ? LIMIT batch` poll per interval (250 ms by default, backing off to 5 s when idle). Each poll reads at least the rows it returns, and Turso counts a minimum of one row read per query.
2. One retention `DELETE` per cleanup interval (default once a minute per process), which reads and writes rows.

Turso bills **rows read**, and a row read is a row _scanned_, not returned. Rough monthly numbers for one process:

| Situation                   | Polls per process   | Approx rows read per month, per process |
| --------------------------- | ------------------- | --------------------------------------- |
| Idle                        | ~518k (5 s backoff) | ~0.5M                                   |
| Busy poll (fixed 250 ms)    | ~10.4M              | ~10.4M                                  |
| Each delivered notification | 1 per row           | at least 1 per row                      |

Multiply by the number of connected processes: 20 idle workers are ~10M rows read per month before any job runs, and every delivered notification adds more. The Free plan includes 500M rows read and 10M rows written per month; when a quota is exceeded Turso returns `BLOCKED` and the databases stop serving queries, which takes the job queue down with the notification cost. Paid plans have overages disabled by default, so they block too unless you enable overage billing.

Also note:

- The option `notificationRetentionMs: 0` stops the deletes but not the polls, and the outbox then grows forever.
- If no process is connected, nothing is written or read, but published rows wait until someone connects.
- On a local SQLite file the same polling costs almost nothing (local reads, a wakeup every few seconds); the concern is remote Turso/libsql.
- Agenda's own job scan (every 5 s by default) already wakes workers without the channel; the channel only makes wakeups faster. If you do not need sub-5-second cross-process wakeups, leave it off.

Never expose a Turso database or auth token to end users: a poll loop you did not configure is still a read quota someone pays for (trusted callers only, see [Security](#security)).

### Disable notifications

Notifications are disabled by default, so single-process Agenda setups need no extra configuration and simply rely on Agenda's own polling. To disable explicitly, or to supply your own channel instead of the built-in one:

```ts
import { Agenda, InMemoryNotificationChannel } from 'agenda';
import { SQLiteBackend } from 'agenda-sqlite-backend';

const backend = new SQLiteBackend({
  url: 'file:./jobs.db',
  disableNotifications: true,
});

const agenda = new Agenda({
  backend,
  notificationChannel: new InMemoryNotificationChannel(),
});
```

`InMemoryNotificationChannel` works for single-process use. Any `NotificationChannel` can be supplied through `notificationChannel` or `notifyVia()`.

## Use the backend parts directly

### `SQLiteJobRepository`

Implements every method: `connect`, `queryJobs`, `getJobsOverview`, `getDistinctJobNames`, `getJobById`, `getQueueSize`, `removeJobs`, `saveJob`, `saveJobState`, `lockJob`, `unlockJob`, `unlockJobs`, `getNextJobToRun`, `disableJobs`, `enableJobs`, `purgeAllJobs`.

| Topic       | Detail                                                                                                                                                                                 |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Options     | `SQLiteJobRepositoryConfig` accepts `client`, `tableName`, `ensureSchema`, `sort`, and `maxQueryLimit`. `JobRepositoryOptions.lastModifiedBy` is also supported.                       |
| `saveJob`   | Supports `unique`, `uniqueOpts.insertOnly`, `uniqueOpts.debounce`, and `type='single'`. Omitted `disabled` keeps the stored value; pass `disabled: false` to enable a job.             |
| Persistence | `JobParameters` persisted. `unique`/`uniqueOpts` not persisted.                                                                                                                        |
| `queryJobs` | Returns at most `maxQueryLimit` jobs per call. `limit` defaults to that cap; the backend clamps `skip` and negative values. `total` counts all matches, including rows beyond the cap. |
| Locking     | Atomic SQLite `UPDATE ... WHERE ... RETURNING *`. No `SKIP LOCKED`.                                                                                                                    |
| Writes      | `@libsql/client` does not support local concurrent writes; remote libsql serializes writes.                                                                                            |
| `PRAGMA`    | The backend runs `PRAGMA busy_timeout` and `PRAGMA journal_mode=WAL` only for local `file:` clients; remote Turso rejects `PRAGMA` statements.                                         |

```ts
import { createClient } from '@libsql/client';
import { SQLiteJobRepository } from 'agenda-sqlite-backend';

const client = createClient({ url: 'file:./jobs.db' });
const repository = new SQLiteJobRepository({
  client,
  tableName: 'agenda_jobs',
  maxQueryLimit: 100,
  sort: { nextRunAt: 'asc', priority: 'desc' },
});
await repository.connect();

const { jobs, total } = await repository.queryJobs({
  name: 'sendEmail',
  limit: 10,
});
console.log(jobs, total);
console.log(await repository.getQueueSize());

await repository.disconnect();
```

### `SQLiteJobLogger`

`SQLiteJobLogger` implements `JobLogger` against `agenda_logs`, with `log`, `getLogs`, and `clearLogs`. `JobLogQuery`: `jobId`, `jobName`, `level`, `event`, `from`, `to`, `limit`, `offset`, `sort`. `meta` is JSON text. `getLogs` caps `limit` at `1000` and clamps negative values.

```ts
import { createClient } from '@libsql/client';
import { SQLiteJobLogger } from 'agenda-sqlite-backend';

const client = createClient({ url: 'file:./jobs.db' });
const logger = new SQLiteJobLogger({ client, tableName: 'agenda_logs' });

await logger.log({
  timestamp: new Date(),
  level: 'info',
  event: 'success',
  jobName: 'sendEmail',
  message: 'Sent',
});

const { entries } = await logger.getLogs({ jobName: 'sendEmail', limit: 10 });
console.log(entries);

const removed = await logger.clearLogs({ jobName: 'sendEmail' });
console.log(removed);
```

The logger creates its schema on first use, not in `setClient()`.

### `SQLiteNotificationChannel`

SQLite has no native `LISTEN/NOTIFY`. `SQLiteNotificationChannel` implements `NotificationChannel` through an `agenda_notifications` durable outbox and polling.

| Area                        | Methods / options                                                                 |
| --------------------------- | --------------------------------------------------------------------------------- |
| Lifecycle                   | `connect`, `disconnect`                                                           |
| Subscriptions               | `subscribe`, `unsubscribe`                                                        |
| Publishing                  | `publish`, `publishState`                                                         |
| State                       | `subscribeState`, `state`                                                         |
| Events                      | `on`, `off`                                                                       |
| `NotificationChannelConfig` | `channelName`, `reconnect.enabled`, `maxAttempts`, `initialDelayMs`, `maxDelayMs` |

It is not exactly MongoDB change streams, PostgreSQL `LISTEN/NOTIFY`, or Redis Pub/Sub. Agenda polling remains the fallback. Secrets in notification errors are redacted by default.

Polling is bounded:

- One poll runs at a time.
- Each read uses `LIMIT notificationPollBatchSize`.
- Delivered rows older than `notificationRetentionMs` are deleted at most once per `notificationCleanupIntervalMs`.
- Malformed payloads emit `error` and do not reach subscribers.
- Subscriptions survive `disconnect()`, and reconnect keeps the cursor so notifications published during an outage are delivered.

```ts
import { createClient } from '@libsql/client';
import { toJobId, type JobNotification, type JobStateNotification } from 'agenda';
import { SQLiteNotificationChannel } from 'agenda-sqlite-backend';

const client = createClient({ url: 'file:./jobs.db' });
const channel = new SQLiteNotificationChannel({
  client,
  channelName: 'agenda_jobs',
  source: 'admin',
});

channel.on('error', (error) => console.error(error));
channel.on('stateChange', (state) => console.log(state));

await channel.connect();
console.log(channel.state);

const stopJobs = channel.subscribe((notification) => {
  console.log(`Queued ${notification.jobName}`);
});
const stopStates = channel.subscribeState?.((notification: JobStateNotification) => {
  console.log(`State ${notification.type} for ${notification.jobId}`);
});

const jobNotification: JobNotification = {
  jobId: toJobId('job-1'),
  jobName: 'sendEmail',
  nextRunAt: new Date(),
  priority: 0,
  timestamp: new Date(),
};
await channel.publish(jobNotification);

await channel.publishState({
  type: 'success',
  jobId: toJobId('job-1'),
  jobName: 'sendEmail',
  timestamp: new Date(),
});

stopJobs();
stopStates?.();
await channel.disconnect();
```

## Inspect the database

Dates are integer Unix epoch ms. `data` is JSON text. Keep a client you own so you can query the tables directly.

```ts
import { createClient } from '@libsql/client';
import { SQLiteBackend } from 'agenda-sqlite-backend';

const client = createClient({ url: 'file:./jobs.db' });
const backend = new SQLiteBackend({ client });
await backend.connect();

const result = await client.execute({
  sql: 'SELECT id, name, next_run_at, data FROM agenda_jobs ORDER BY next_run_at DESC LIMIT 5',
  args: [],
});
for (const row of result.rows) {
  console.log(row.name, new Date(Number(row.next_run_at)), JSON.parse(String(row.data)));
}

await backend.disconnect();
```

## Security

- The backend accepts `authToken` only with `libsql:`, `https:`, or `wss:` URLs. It checks both `url` and `syncUrl`. It rejects `http:` and `ws:` so the token is never sent in cleartext.
- The backend parameterizes all SQL values. It validates table names against `^[A-Za-z_][A-Za-z0-9_]*$` and quotes them.
- The backend bounds reads. `queryJobs` caps page size, `getLogs` caps `limit`, and notification polling reads fixed batches.
- The backend redacts and truncates logs and notification errors by default. Set `redactSecrets: false` only for trusted data.
- Notification rows expire after `notificationRetentionMs`. Keep the retention window longer than the longest worker outage you must tolerate; the backend never deletes undelivered rows inside the window.

## Schema exports

| Area           | Exports                                                            |
| -------------- | ------------------------------------------------------------------ |
| Tables         | `getCreateTableSQL`, `getCreateIndexesSQL`                         |
| Drop / migrate | `getDropTableSQL`, `getMigrationSQL`                               |
| Triggers       | `getUpdateTimestampTriggerSQL`                                     |
| Notifications  | `getCreateNotificationTableSQL`, `getCreateNotificationIndexesSQL` |
| Logs           | `getCreateLogsTableSQL`, `getCreateLogsIndexesSQL`                 |
| Validation     | `assertTableName`                                                  |

| Stored value       | Format                |
| ------------------ | --------------------- |
| Dates              | integer Unix epoch ms |
| `data`             | JSON text             |
| `skip_days`        | JSON text             |
| `disabled`, `fork` | 0/1                   |
| `repeat_interval`  | text                  |

Type values: `type='normal'|'single'`.

## Testing

```ts
import { mockSQLite } from 'agenda-sqlite-backend/testing';

const sqlite = await mockSQLite();
// sqlite.client, sqlite.url (isolated :memory: database)
await sqlite.disconnect();
```

A full test with the backend:

```ts
import { describe, expect, it } from 'vitest';
import { Agenda } from 'agenda';
import { SQLiteBackend } from 'agenda-sqlite-backend';
import { mockSQLite } from 'agenda-sqlite-backend/testing';

describe('backend', () => {
  it('stores queryable rows', async () => {
    const sqlite = await mockSQLite();
    const backend = new SQLiteBackend({ client: sqlite.client });
    const agenda = new Agenda({ backend });

    await agenda.now('sendEmail', { to: 'ops@example.com' });

    const result = await sqlite.client.execute({
      sql: 'SELECT name, data FROM agenda_jobs',
      args: [],
    });
    expect(JSON.parse(String(result.rows[0].data)).to).toBe('ops@example.com');

    await sqlite.disconnect();
  });
});
```

## Contributing

- Contributions from outside maintainers are welcome.
- Read `CONTRIBUTING.md` before opening an issue or pull request. Use the issue templates for bugs and feature requests, and fill in the pull request template.
- By participating you agree to `CODE_OF_CONDUCT.md`. Report vulnerabilities privately as described in `SECURITY.md`; do not open public issues for secrets or security bugs.
- Local development needs Node `>=20.0.0`. Run `npm install` then `npm run check`. Unit tests use `mockSQLite()` and need no network credentials.
