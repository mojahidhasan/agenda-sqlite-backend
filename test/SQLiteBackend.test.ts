import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agenda, InMemoryNotificationChannel, toJobId } from 'agenda';
import { SQLiteBackend } from '../src/SQLiteBackend.js';
import { SQLiteJobLogger } from '../src/SQLiteJobLogger.js';
import { SQLiteNotificationChannel } from '../src/SQLiteNotificationChannel.js';
import { mockSQLite } from '../src/testing.js';
import type { IMockSQLite } from '../src/testing.js';

describe('SQLiteBackend', () => {
  let sqlite: IMockSQLite;

  beforeEach(async () => {
    sqlite = await mockSQLite();
  });

  afterEach(async () => {
    await sqlite.disconnect();
  });

  it('implements AgendaBackend with logger and notification channel', async () => {
    const backend = new SQLiteBackend({
      client: sqlite.client,
      tableName: 'agenda_jobs',
      logTableName: 'agenda_logs',
      notificationTableName: 'agenda_notifications',
    });
    expect(backend.name).toBe('SQLite');
    expect(backend.ownsConnection).toBe(false);
    expect(backend.logger).toBeInstanceOf(SQLiteJobLogger);
    expect(backend.notificationChannel).toBeUndefined();
    expect(backend.repository).toBeDefined();

    await backend.connect();
    expect(backend.repository).toBeDefined();
    expect(backend.notificationChannel).toBeUndefined();

    const agenda = new Agenda({ backend });
    expect(agenda).toBeDefined();
    await agenda.ready;

    await backend.disconnect();
    expect(sqlite.client.closed).toBe(false);
  });

  it('owns connection when created from url', async () => {
    const backend = new SQLiteBackend({ url: 'file::memory:?cache=shared' });
    expect(backend.ownsConnection).toBe(true);
    await backend.connect();
    await backend.disconnect();
  });

  it('can disable built-in notifications', () => {
    const backend = new SQLiteBackend({ client: sqlite.client, disableNotifications: true });
    expect(backend.notificationChannel).toBeUndefined();
  });

  it('can use external notification channel', () => {
    const channel = new InMemoryNotificationChannel();
    const backend = new SQLiteBackend({ client: sqlite.client, notificationChannel: channel });
    expect(backend.notificationChannel).toBe(channel);
  });

  it('does not inject a default notification source', async () => {
    const backend = new SQLiteBackend({
      client: sqlite.client,
      notificationTableName: 'agenda_notifications_source',
      disableNotifications: false,
    });
    await backend.connect();

    const channel = backend.notificationChannel as SQLiteNotificationChannel;
    await channel.connect();
    await channel.publishState({
      type: 'start',
      jobId: toJobId('job-1'),
      jobName: 'test',
      timestamp: new Date(),
    });

    const rows = await sqlite.client.execute('SELECT payload FROM agenda_notifications_source');
    expect(JSON.parse(String(rows.rows[0]?.payload)).source).toBeUndefined();
    await backend.disconnect();
  });

  it('rejects client combined with url or authToken', () => {
    expect(() => new SQLiteBackend({ client: sqlite.client, url: 'file:./x.db' })).toThrow(/not both/);
    expect(() => new SQLiteBackend({ client: sqlite.client, authToken: 'secret' })).toThrow(/not both/);
  });

  it('rejects client combined with libsql config options', () => {
    expect(() => new SQLiteBackend({ client: sqlite.client, syncUrl: 'https://example.com' })).toThrow(/not both/);
    expect(() => new SQLiteBackend({ client: sqlite.client, timeout: 1000 })).toThrow(/not both/);
    expect(() => new SQLiteBackend({ client: sqlite.client, syncUrl: undefined })).not.toThrow();
  });

  it('rejects auth tokens over plaintext URLs', () => {
    expect(() => new SQLiteBackend({ url: 'http://example.com', authToken: 'secret' })).toThrow(/secure/);
    expect(() => new SQLiteBackend({ url: 'ws://example.com', authToken: 'secret' })).toThrow(/secure/);
  });

  it('names the failing field when an auth URL is insecure', () => {
    expect(
      () =>
        new SQLiteBackend({ url: 'libsql://example.turso.io', syncUrl: 'http://plain.example', authToken: 'secret' })
    ).toThrow(/syncUrl/);
    expect(() => new SQLiteBackend({ url: 'file:./jobs.db', authToken: 'secret' })).toThrow(/url/);
  });

  it('rejects auth tokens over plaintext sync URLs', async () => {
    expect(
      () =>
        new SQLiteBackend({ url: 'libsql://example.turso.io', syncUrl: 'http://plain.example', authToken: 'secret' })
    ).toThrow(/secure/);
    expect(
      () => new SQLiteBackend({ url: 'libsql://example.turso.io', syncUrl: 'ws://plain.example', authToken: 'secret' })
    ).toThrow(/secure/);

    const secure = new SQLiteBackend({
      url: 'libsql://example.turso.io',
      syncUrl: 'https://secure.example',
      authToken: 'secret',
    });
    await secure.disconnect();
  });

  it('allows auth tokens over secure URLs and plaintext URLs without tokens', async () => {
    const secure = new SQLiteBackend({ url: 'libsql://example.turso.io', authToken: 'secret' });
    await secure.disconnect();

    const local = new SQLiteBackend({ url: 'http://localhost:8080' });
    await local.disconnect();
  });

  it('accepts logRetentionMs and still connects', async () => {
    const backend = new SQLiteBackend({ client: sqlite.client, logRetentionMs: 1000 });
    await backend.connect();
    await backend.disconnect();
    expect(sqlite.client.closed).toBe(false);
  });

  it('creates the built-in notification channel only when explicitly enabled', async () => {
    const enabled = new SQLiteBackend({ client: sqlite.client, disableNotifications: false });
    expect(enabled.notificationChannel).toBeInstanceOf(SQLiteNotificationChannel);
    await enabled.connect();
    await enabled.disconnect();
  });

  it('keeps an external channel regardless of the disable flag', () => {
    const channel = new InMemoryNotificationChannel();
    const backend = new SQLiteBackend({
      client: sqlite.client,
      notificationChannel: channel,
      disableNotifications: true,
    });
    expect(backend.notificationChannel).toBe(channel);
  });

  it('redacts failReason in repository by default and stores verbatim with redactSecrets: false', async () => {
    const secret = 'connect failed postgres://user:hunter2@db/x password=swordfish';
    const makeJob = (name: string, failReason: string) => ({
      name,
      priority: 0,
      nextRunAt: new Date('2026-01-01T00:00:00.000Z'),
      type: 'normal' as const,
      data: { hello: 'world' },
      failReason,
    });

    const backend = new SQLiteBackend({ client: sqlite.client });
    await backend.connect();
    const saved = await backend.repository.saveJob(makeJob('backend-fail-redact', secret), undefined);
    await backend.repository.saveJobState({ ...saved, failReason: secret }, undefined);
    const redacted = (await backend.repository.getJobById(saved._id!.toString()))!.failReason;
    expect(redacted).toContain('[REDACTED]');
    expect(redacted).not.toContain('hunter2');
    expect(redacted).not.toContain('swordfish');
    await backend.disconnect();

    const plainBackend = new SQLiteBackend({ client: sqlite.client, redactSecrets: false });
    await plainBackend.connect();
    const plainSaved = await plainBackend.repository.saveJob(makeJob('backend-fail-plain', secret), undefined);
    await plainBackend.repository.saveJobState({ ...plainSaved, failReason: secret }, undefined);
    expect((await plainBackend.repository.getJobById(plainSaved._id!.toString()))!.failReason).toBe(secret);
    await plainBackend.disconnect();
  });

  it('does not rewire or disconnect an external SQLiteNotificationChannel', async () => {
    const externalSqlite = await mockSQLite();
    const channel = new SQLiteNotificationChannel({
      client: externalSqlite.client,
      tableName: 'agenda_notifications_external',
      pollIntervalMs: 60_000,
    });
    const backend = new SQLiteBackend({ client: sqlite.client, notificationChannel: channel });
    try {
      await channel.connect();
      await backend.connect();

      await channel.publishState({
        type: 'start',
        jobId: toJobId('job-1'),
        jobName: 'test',
        timestamp: new Date(),
      });

      const externalRows = await externalSqlite.client.execute('SELECT payload FROM agenda_notifications_external');
      expect(externalRows.rows).toHaveLength(1);

      const backendTables = await sqlite.client.execute({
        sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        args: ['agenda_notifications_external'],
      });
      expect(backendTables.rows).toHaveLength(0);

      const stateBefore = channel.state;
      expect(stateBefore).toBe('connected');
      await backend.disconnect();
      expect(channel.state).toBe(stateBefore);
    } finally {
      await channel.disconnect();
      await externalSqlite.disconnect();
    }
  });
});
