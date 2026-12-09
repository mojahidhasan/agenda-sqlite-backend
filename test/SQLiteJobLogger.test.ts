import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Client } from '@libsql/client';
import { SQLiteJobLogger } from '../src/SQLiteJobLogger.js';
import { mockSQLite } from '../src/testing.js';
import type { IMockSQLite } from '../src/testing.js';

describe('SQLiteJobLogger', () => {
  let sqlite: IMockSQLite;
  let logger: SQLiteJobLogger;

  beforeEach(async () => {
    sqlite = await mockSQLite();
    logger = new SQLiteJobLogger({ client: sqlite.client, tableName: 'agenda_logs', ensureSchema: true });
    await logger.setClient(sqlite.client);
  });

  afterEach(async () => {
    await sqlite.disconnect();
  });

  it('logs, filters, paginates, and clears job events', async () => {
    await logger.log({
      timestamp: new Date('2026-01-01T00:00:00.000Z'),
      level: 'info',
      event: 'start',
      jobId: 'job-1',
      jobName: 'a',
      message: 'started',
      meta: { worker: 'one' },
    });
    await logger.log({
      timestamp: new Date('2026-01-02T00:00:00.000Z'),
      level: 'error',
      event: 'fail',
      jobId: 'job-1',
      jobName: 'a',
      message: 'failed',
      error: 'boom',
      failCount: 1,
      retryDelay: 1000,
      retryAttempt: 1,
      agendaName: 'agenda',
      duration: 5,
    });
    await logger.log({
      timestamp: new Date('2026-01-03T00:00:00.000Z'),
      level: 'info',
      event: 'success',
      jobName: 'b',
      message: 'ok',
    });

    const all = await logger.getLogs({ sort: 'asc' });
    expect(all.total).toBe(3);
    expect(all.entries[0].event).toBe('start');
    expect(all.entries[0].meta).toEqual({ worker: 'one' });
    expect(all.entries[1].error).toBe('boom');
    expect(all.entries[1].failCount).toBe(1);
    expect(all.entries[1].retryDelay).toBe(1000);
    expect(all.entries[1].retryAttempt).toBe(1);
    expect(all.entries[1].agendaName).toBe('agenda');

    const filtered = await logger.getLogs({
      jobId: 'job-1',
      jobName: 'a',
      level: 'error',
      event: 'fail',
      limit: 1,
      offset: 0,
    });
    expect(filtered.total).toBe(1);
    expect(filtered.entries[0].message).toBe('failed');

    const ranged = await logger.getLogs({
      from: new Date('2026-01-02T00:00:00.000Z'),
      to: new Date('2026-01-02T23:59:59.999Z'),
    });
    expect(ranged.total).toBe(1);

    expect(await logger.clearLogs({ jobName: 'a' })).toBe(2);
    expect((await logger.getLogs()).total).toBe(1);
    expect(await logger.clearLogs()).toBe(1);
    expect((await logger.getLogs()).total).toBe(0);
  });

  it('redacts secrets in messages, errors, and metadata by default', async () => {
    await logger.log({
      timestamp: new Date('2026-01-01T00:00:00.000Z'),
      level: 'error',
      event: 'fail',
      jobName: 'a',
      message: 'request failed for Bearer abc.def',
      error: 'password=hunter2 postgres://user:secret@db.example/app',
      meta: { token: 'secret-token', nested: { apiKey: 'xyz' }, safe: 'visible' },
    });

    const result = await logger.getLogs();
    expect(result.entries[0].message).toBe('request failed for Bearer [REDACTED]');
    expect(result.entries[0].error).toBe('password=[REDACTED] postgres://user:[REDACTED]@db.example/app');
    expect(result.entries[0].meta).toEqual({
      token: '[REDACTED]',
      nested: { apiKey: '[REDACTED]' },
      safe: 'visible',
    });
  });

  it('redacts Basic credentials and sensitive metadata keys', async () => {
    await logger.log({
      timestamp: new Date('2026-01-01T00:00:00.000Z'),
      level: 'error',
      event: 'fail',
      jobName: 'a',
      message: 'call failed',
      error: 'Authorization: Basic dXNlcjpwYXNzd29yZA==',
      meta: { tokenValue: 'abc123', authorizationHeader: 'Bearer xyz', safe: 'visible' },
    });

    const result = await logger.getLogs();
    expect(result.entries[0].error).toBe('Authorization: [REDACTED]');
    expect(result.entries[0].meta).toEqual({
      tokenValue: '[REDACTED]',
      authorizationHeader: '[REDACTED]',
      safe: 'visible',
    });
  });

  it('redacts secrets inside non-plain metadata objects', async () => {
    class SecretHolder {
      password = 'hunter2';
    }

    await logger.log({
      timestamp: new Date('2026-01-01T00:00:00.000Z'),
      level: 'error',
      event: 'fail',
      jobName: 'a',
      message: 'failed',
      meta: { extra: new SecretHolder() },
    });

    expect((await logger.getLogs()).entries[0].meta).toEqual({ extra: { password: '[REDACTED]' } });
  });

  it('caps metadata array length and string size', async () => {
    await logger.log({
      timestamp: new Date('2026-01-01T00:00:00.000Z'),
      level: 'info',
      event: 'start',
      jobName: 'a',
      message: 'started',
      meta: { list: Array.from({ length: 200 }, (_, index) => `v${index}`), text: 'x'.repeat(50000) },
    });

    const meta = (await logger.getLogs()).entries[0].meta!;
    expect(meta.list).toHaveLength(101);
    expect((meta.text as string).length).toBeLessThanOrEqual(10000);
  });

  it('treats empty string filters as no matches', async () => {
    await logger.log({
      timestamp: new Date(),
      level: 'info',
      event: 'start',
      jobName: 'a',
      jobId: 'job-1',
      message: 'm',
    });

    expect((await logger.getLogs({ jobName: '' })).total).toBe(0);
    expect((await logger.getLogs({ jobId: '' })).total).toBe(0);
  });

  it('keeps page and total from the same read', async () => {
    await logger.log({
      timestamp: new Date(),
      level: 'info',
      event: 'start',
      jobName: 'a',
      message: 'm',
    });
    const base = sqlite.client;
    let calls = 0;
    const wrapped = {
      execute: async (statement: Parameters<Client['execute']>[0]) => {
        const result = await base.execute(statement);
        if (calls++ === 0) {
          await base.execute({
            sql: 'INSERT INTO agenda_logs (id,timestamp,level,event,job_name,message) VALUES (?,?,?,?,?,?)',
            args: ['extra', Date.now(), 'info', 'start', 'a', 'extra'],
          });
        }
        return result;
      },
    } as unknown as Client;
    const isolated = new SQLiteJobLogger({ client: wrapped, tableName: 'agenda_logs', ensureSchema: false });

    const result = await isolated.getLogs({ jobName: 'a' });

    expect(result.entries).toHaveLength(1);
    expect(result.total).toBe(1);
  });

  it('paginates logs with tied timestamps without repeats', async () => {
    const timestamp = new Date('2026-01-01T00:00:00.000Z');
    for (let index = 0; index < 5; index++) {
      await logger.log({ timestamp, level: 'info', event: 'start', jobName: 'a', message: `m${index}` });
    }

    const first = await logger.getLogs({ sort: 'desc', limit: 2 });
    const second = await logger.getLogs({ sort: 'desc', limit: 2, offset: 2 });
    const ids = [...first.entries, ...second.entries].map((entry) => entry._id);
    expect(new Set(ids).size).toBe(4);
  });

  it('initializes log schema only on first use', async () => {
    const lazyLogger = new SQLiteJobLogger({ client: sqlite.client, tableName: 'agenda_logs_lazy' });
    await lazyLogger.setClient(sqlite.client);

    const before = await sqlite.client.execute(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='agenda_logs_lazy'"
    );
    expect(before.rows).toHaveLength(0);

    await lazyLogger.log({
      timestamp: new Date('2026-01-01T00:00:00.000Z'),
      level: 'info',
      event: 'start',
      jobName: 'a',
      message: 'started',
    });

    const after = await sqlite.client.execute(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='agenda_logs_lazy'"
    );
    expect(after.rows).toHaveLength(1);
  });

  it('can disable redaction', async () => {
    const rawLogger = new SQLiteJobLogger({
      client: sqlite.client,
      tableName: 'agenda_logs_raw',
      redactSecrets: false,
    });
    await rawLogger.setClient(sqlite.client);
    await rawLogger.log({
      timestamp: new Date('2026-01-01T00:00:00.000Z'),
      level: 'error',
      event: 'fail',
      jobName: 'a',
      message: 'failed',
      error: 'password=hunter2',
    });

    expect((await rawLogger.getLogs()).entries[0].error).toBe('password=hunter2');
  });

  it('clamps negative and oversized limits', async () => {
    await logger.log({
      timestamp: new Date('2026-01-01T00:00:00.000Z'),
      level: 'info',
      event: 'start',
      jobName: 'a',
      message: 'started',
    });

    const negative = await logger.getLogs({ limit: -1 });
    expect(negative.entries).toHaveLength(0);
    expect(negative.total).toBe(1);

    const oversized = await logger.getLogs({ limit: 100000 });
    expect(oversized.entries).toHaveLength(1);
  });

  it('reports real total when offset is past the end', async () => {
    await logger.log({
      timestamp: new Date(),
      level: 'info',
      event: 'start',
      jobName: 'a',
      message: 'm',
    });
    const result = await logger.getLogs({ limit: 10, offset: 100 });
    expect(result.entries).toEqual([]);
    expect(result.total).toBe(1);
  });

  it('throws on corrupt stored meta', async () => {
    await logger.log({ timestamp: new Date(), level: 'info', event: 'start', jobName: 'a', message: 'seed' });
    await sqlite.client.execute({
      sql: 'INSERT INTO agenda_logs (id,timestamp,level,event,job_name,message,meta) VALUES (?,?,?,?,?,?,?)',
      args: ['x1', Date.now(), 'info', 'start', 'a', 'm', '{broken'],
    });
    await expect(logger.getLogs()).rejects.toThrow(/invalid stored JSON/i);
  });

  it('creates schema on a swapped client', async () => {
    const other = await mockSQLite();
    try {
      await logger.log({ timestamp: new Date(), level: 'info', event: 'start', jobName: 'a', message: 'seed' });
      await logger.setClient(other.client);
      await logger.log({
        timestamp: new Date(),
        level: 'info',
        event: 'start',
        jobName: 'a',
        message: 'm2',
      });
      const isolated = new SQLiteJobLogger({ client: other.client, ensureSchema: false });
      expect((await isolated.getLogs()).total).toBe(1);
    } finally {
      await other.disconnect();
    }
  });

  it('does not re-run schema DDL when setClient gets the same client', async () => {
    await logger.log({ timestamp: new Date(), level: 'info', event: 'start', jobName: 'a', message: 'm' });
    let ddl = 0;
    const base = sqlite.client;
    const wrapped = {
      execute: async (statement: { sql: string } | string) => {
        const sql = typeof statement === 'string' ? statement : statement.sql;
        if (sql.trim().toUpperCase().startsWith('CREATE')) ddl++;
        return base.execute(statement as never);
      },
    } as unknown as Client;
    (logger as unknown as { client: Client }).client = wrapped; // same schema already initialized
    await logger.setClient(wrapped);
    await logger.log({ timestamp: new Date(), level: 'info', event: 'start', jobName: 'a', message: 'm2' });
    expect(ddl).toBe(0);
  });

  it('deletes logs older than retention when configured', async () => {
    const retaining = new SQLiteJobLogger({
      client: sqlite.client,
      retentionMs: 1,
      cleanupIntervalMs: 0,
    });
    await retaining.log({
      timestamp: new Date(Date.now() - 60000),
      level: 'info',
      event: 'start',
      jobName: 'old',
      message: 'old',
    });
    await retaining.log({
      timestamp: new Date(),
      level: 'info',
      event: 'start',
      jobName: 'new',
      message: 'new',
    });
    const result = await retaining.getLogs();
    expect(result.total).toBe(1);
    expect(result.entries[0].jobName).toBe('new');
  });

  it('does not fail log when retention cleanup fails', async () => {
    const base = sqlite.client;
    const wrapped = {
      execute: async (statement: { sql: string } | string) => {
        const sql = typeof statement === 'string' ? statement : statement.sql;
        if (sql.trim().toUpperCase().startsWith('DELETE')) throw new Error('SQLITE_BUSY: database is locked');
        return base.execute(statement as never);
      },
    } as unknown as Client;
    const retaining = new SQLiteJobLogger({ client: wrapped, retentionMs: 1, cleanupIntervalMs: 0 });

    await expect(
      retaining.log({ timestamp: new Date(), level: 'info', event: 'start', jobName: 'a', message: 'm' })
    ).resolves.toBeUndefined();

    const isolated = new SQLiteJobLogger({ client: base, ensureSchema: false });
    expect((await isolated.getLogs()).total).toBe(1);
  });
});
