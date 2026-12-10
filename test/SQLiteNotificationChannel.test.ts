import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toJobId } from 'agenda';
import type { JobNotification, JobStateNotification } from 'agenda';
import { SQLiteNotificationChannel } from '../src/SQLiteNotificationChannel.js';
import { mockSQLite } from '../src/testing.js';
import type { IMockSQLite } from '../src/testing.js';

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out');
}

describe('SQLiteNotificationChannel', () => {
  let sqlite: IMockSQLite;
  let channel: SQLiteNotificationChannel;

  beforeEach(async () => {
    sqlite = await mockSQLite();
    channel = new SQLiteNotificationChannel({
      client: sqlite.client,
      tableName: 'agenda_notifications',
      channelName: 'agenda_jobs',
      pollIntervalMs: 10,
      source: 'sqlite',
    });
    await channel.connect();
  });

  afterEach(async () => {
    await channel.disconnect();
    await sqlite.disconnect();
  });

  it('publishes job notifications', async () => {
    const received: JobNotification[] = [];
    const unsubscribe = channel.subscribe((notification) => {
      received.push(notification);
    });

    const notification: JobNotification = {
      jobId: toJobId('job-1'),
      jobName: 'test',
      nextRunAt: new Date('2026-01-01T00:00:00.000Z'),
      priority: 3,
      timestamp: new Date('2026-01-01T00:00:00.000Z'),
      source: 'test',
    };

    await channel.publish(notification);
    await waitFor(() => received.length === 1);

    expect(received[0].jobId.toString()).toBe('job-1');
    expect(received[0].jobName).toBe('test');
    expect(received[0].nextRunAt!.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(received[0].priority).toBe(3);
    expect(received[0].source).toBe('test');
    expect(channel.state).toBe('connected');

    unsubscribe();
  });

  it('publishes and subscribes to state notifications', async () => {
    const received: JobStateNotification[] = [];
    const unsubscribe = channel.subscribeState((notification) => {
      received.push(notification);
    });

    const notification: JobStateNotification = {
      type: 'progress',
      jobId: toJobId('job-1'),
      jobName: 'test',
      timestamp: new Date('2026-01-01T00:00:00.000Z'),
      source: 'test',
      progress: 50,
      retryAttempt: 1,
      retryAt: new Date('2026-01-01T00:01:00.000Z'),
      duration: 10,
      lastRunAt: new Date('2026-01-01T00:00:00.000Z'),
      lastFinishedAt: new Date('2026-01-01T00:00:10.000Z'),
      failCount: 1,
      error: 'nope',
    };

    await channel.publishState(notification);
    await waitFor(() => received.length === 1);

    expect(received[0].type).toBe('progress');
    expect(received[0].progress).toBe(50);
    expect(received[0].retryAttempt).toBe(1);
    expect(received[0].retryAt!.toISOString()).toBe('2026-01-01T00:01:00.000Z');
    expect(received[0].duration).toBe(10);
    expect(received[0].lastRunAt!.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(received[0].lastFinishedAt!.toISOString()).toBe('2026-01-01T00:00:10.000Z');
    expect(received[0].failCount).toBe(1);
    expect(received[0].error).toBe('nope');

    unsubscribe();
  });

  it('redacts secrets in state notifications', async () => {
    const received: JobStateNotification[] = [];
    channel.subscribeState((notification) => {
      received.push(notification);
    });

    await channel.publishState({
      type: 'fail',
      jobId: toJobId('job-1'),
      jobName: 'test',
      timestamp: new Date('2026-01-01T00:00:00.000Z'),
      error: 'password=hunter2',
    });
    await waitFor(() => received.length === 1);

    expect(received[0].error).toBe('password=[REDACTED]');
  });

  it('rejects malformed notification payloads', async () => {
    const received: JobNotification[] = [];
    const errors: Error[] = [];
    channel.subscribe((notification) => {
      received.push(notification);
    });
    channel.on('error', (error) => {
      errors.push(error);
    });

    await sqlite.client.execute({
      sql: 'INSERT INTO agenda_notifications (channel, kind, payload, created_at) VALUES (?, ?, ?, ?)',
      args: ['agenda_jobs', 'job', '{"jobId":', Date.now()],
    });

    await waitFor(() => errors.length === 1);
    expect(received).toHaveLength(0);
  });

  it('retries a notification when a subscriber throws', async () => {
    const received: string[] = [];
    const errors: Error[] = [];
    channel.on('error', (error) => {
      errors.push(error);
    });
    channel.subscribe((notification) => {
      received.push(notification.jobId.toString());
      if (received.length === 1) throw new Error('subscriber failed');
    });

    await channel.publish({
      jobId: toJobId('retry-me'),
      jobName: 'test',
      nextRunAt: null,
      priority: 0,
      timestamp: new Date(),
    });

    await waitFor(() => received.length >= 2);
    expect(received[0]).toBe('retry-me');
    expect(received[1]).toBe('retry-me');
    expect(errors.length).toBeGreaterThanOrEqual(1);
  });

  it('deletes expired notifications', async () => {
    const retentionChannel = new SQLiteNotificationChannel({
      client: sqlite.client,
      tableName: 'agenda_notifications_retention',
      channelName: 'agenda_jobs',
      pollIntervalMs: 10,
      retentionMs: 1,
      cleanupIntervalMs: 0,
    });
    await retentionChannel.connect();

    try {
      await sqlite.client.execute({
        sql: 'INSERT INTO agenda_notifications_retention (channel, kind, payload, created_at) VALUES (?, ?, ?, ?)',
        args: [
          'agenda_jobs',
          'job',
          JSON.stringify({
            jobId: 'old-job',
            jobName: 'old',
            nextRunAt: null,
            priority: 0,
            timestamp: new Date(0).toISOString(),
          }),
          Date.now() - 60000,
        ],
      });

      const received: JobNotification[] = [];
      retentionChannel.subscribe((notification) => {
        received.push(notification);
      });
      await retentionChannel.publish({
        jobId: toJobId('new-job'),
        jobName: 'new',
        nextRunAt: null,
        priority: 0,
        timestamp: new Date(),
      });
      await waitFor(() => received.length >= 1);
      await new Promise((resolve) => setTimeout(resolve, 50));

      const result = await sqlite.client.execute('SELECT COUNT(*) as count FROM agenda_notifications_retention');
      expect(Number(result.rows[0]?.count)).toBe(0);
    } finally {
      await retentionChannel.disconnect();
    }
  });

  it('keeps undelivered notifications when retention expires', async () => {
    const slowChannel = new SQLiteNotificationChannel({
      client: sqlite.client,
      tableName: 'agenda_notifications_slow',
      channelName: 'agenda_jobs',
      pollIntervalMs: 5,
      pollBatchSize: 1,
      retentionMs: 50,
      cleanupIntervalMs: 0,
      source: 'a',
    });
    let received = 0;
    await slowChannel.connect();
    slowChannel.subscribe(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      received++;
    });

    try {
      for (let index = 0; index < 3; index++) {
        await slowChannel.publish({
          jobId: toJobId(`job-${index}`),
          jobName: 'slow',
          nextRunAt: null,
          priority: 0,
          timestamp: new Date(),
        });
      }
      await waitFor(() => received === 3);

      const result = await sqlite.client.execute('SELECT COUNT(*) as count FROM agenda_notifications_slow');
      expect(Number(result.rows[0]?.count)).toBe(0);
    } finally {
      await slowChannel.disconnect();
    }
  });

  it('keeps subscribers and pending notifications across reconnect', async () => {
    const received: JobNotification[] = [];
    await channel.disconnect();
    channel.subscribe((notification) => {
      received.push(notification);
    });
    await channel.publish({
      jobId: toJobId('job-offline'),
      jobName: 'offline',
      nextRunAt: null,
      priority: 0,
      timestamp: new Date(),
    });
    await channel.connect();
    await waitFor(() => received.length === 1);
    expect(received[0].jobId.toString()).toBe('job-offline');
  });

  it('reports poll failures and starts reconnecting', async () => {
    const failingChannel = new SQLiteNotificationChannel({
      client: sqlite.client,
      tableName: 'agenda_notifications_failure',
      channelName: 'agenda_jobs',
      pollIntervalMs: 5,
      retentionMs: 0,
      reconnect: { enabled: true, maxAttempts: 2, initialDelayMs: 5, maxDelayMs: 10 },
    });
    const errors: Error[] = [];
    failingChannel.on('error', (error) => {
      errors.push(error);
    });
    await failingChannel.connect();

    try {
      await sqlite.client.execute('DROP TABLE agenda_notifications_failure');
      await waitFor(() => errors.length >= 1);
    } finally {
      await failingChannel.disconnect();
    }
  });

  it('rejects publish and publishState before first connect', async () => {
    const fresh = new SQLiteNotificationChannel({
      client: sqlite.client,
      tableName: 'agenda_notifications_before_connect',
      channelName: 'agenda_jobs',
      pollIntervalMs: 10,
    });
    const received: string[] = [];
    fresh.subscribe((n) => {
      received.push(n.jobName);
    });
    try {
      await expect(
        fresh.publish({
          jobId: toJobId('early'),
          jobName: 'early',
          nextRunAt: null,
          priority: 0,
          timestamp: new Date(),
        })
      ).rejects.toThrow(/not connected/);
      await expect(
        fresh.publishState({
          type: 'start',
          jobId: toJobId('early'),
          jobName: 'early',
          timestamp: new Date(),
        })
      ).rejects.toThrow(/not connected/);

      await fresh.connect();
      await fresh.publish({
        jobId: toJobId('after'),
        jobName: 'after-connect',
        nextRunAt: null,
        priority: 0,
        timestamp: new Date(),
      });
      await waitFor(() => received.length === 1);
      expect(received[0]).toBe('after-connect');
    } finally {
      await fresh.disconnect();
    }
  });

  it('disconnect stops polling', async () => {
    await channel.disconnect();
    expect(channel.state).toBe('disconnected');
  });

  it('reconnects after an initial connection failure', async () => {
    const reconnectChannel = new SQLiteNotificationChannel({
      tableName: 'agenda_notifications',
      channelName: 'agenda_jobs',
      pollIntervalMs: 10,
      reconnect: { enabled: true, maxAttempts: 3, initialDelayMs: 5, maxDelayMs: 10 },
    });
    reconnectChannel.on('error', () => undefined);

    try {
      await expect(reconnectChannel.connect()).rejects.toThrow('requires');
      expect(reconnectChannel.state).toBe('reconnecting');

      reconnectChannel.setClient(sqlite.client);
      await waitFor(() => reconnectChannel.state === 'connected');
    } finally {
      await reconnectChannel.disconnect();
    }
  });

  it('reconnects after a connect failure without an error listener', async () => {
    const ch = new SQLiteNotificationChannel({
      tableName: 'agenda_notifications_nolistener',
      channelName: 'agenda_jobs',
      pollIntervalMs: 10,
      reconnect: { enabled: true, maxAttempts: 3, initialDelayMs: 5, maxDelayMs: 10 },
    });
    // deliberately no ch.on('error', ...)
    try {
      await expect(ch.connect()).rejects.toThrow('requires');
      expect(ch.state).toBe('reconnecting');
      ch.setClient(sqlite.client);
      await waitFor(() => ch.state === 'connected');
    } finally {
      await ch.disconnect();
    }
  });

  it('survives poll failures without an error listener', async () => {
    const ch = new SQLiteNotificationChannel({
      client: sqlite.client,
      tableName: 'agenda_notifications_pollfail',
      channelName: 'agenda_jobs',
      pollIntervalMs: 5,
      reconnect: { enabled: true, maxAttempts: 2, initialDelayMs: 5, maxDelayMs: 5 },
    });
    await ch.connect();
    await sqlite.client.execute('DROP TABLE agenda_notifications_pollfail');
    await waitFor(() => ch.state === 'reconnecting' || ch.state === 'error');
    await ch.disconnect();
  });

  it('polls a swapped client from scratch', async () => {
    const other = await mockSQLite();
    const received: string[] = [];
    channel.subscribe((n) => {
      received.push(n.jobName);
    });
    await channel.disconnect();
    channel.setClient(other.client);
    await channel.connect();
    try {
      await channel.publish({
        jobId: toJobId('j1'),
        jobName: 'swapped',
        nextRunAt: null,
        priority: 0,
        timestamp: new Date(),
      });
      await waitFor(() => received.length === 1);
      expect(received[0]).toBe('swapped');
    } finally {
      await channel.disconnect();
      await other.disconnect();
    }
  });

  it('drops a notification after repeated handler failures and moves on', async () => {
    const received: string[] = [];
    const errors: Error[] = [];
    channel.on('error', (e) => errors.push(e));
    channel.subscribe(async (n) => {
      if (n.jobName === 'bad') throw new Error('always fails');
      received.push(n.jobName);
    });
    await channel.publish({
      jobId: toJobId('bad'),
      jobName: 'bad',
      nextRunAt: null,
      priority: 0,
      timestamp: new Date(),
    });
    await channel.publish({
      jobId: toJobId('good'),
      jobName: 'good',
      nextRunAt: null,
      priority: 0,
      timestamp: new Date(),
    });
    await waitFor(() => received.length === 1);
    expect(received[0]).toBe('good');
    expect(errors.length).toBeLessThanOrEqual(3);
  });

  it('backs off when handler fails with zero delivered rows (poll returns delivered count)', async () => {
    const backoffChannel = new SQLiteNotificationChannel({
      client: sqlite.client,
      tableName: 'agenda_notifications_backoff',
      channelName: 'agenda_jobs',
      pollIntervalMs: 50,
      retentionMs: 0,
    });
    const attempts: number[] = [];
    const delivered: string[] = [];
    backoffChannel.subscribe((n) => {
      if (n.jobName === 'flaky') {
        attempts.push(Date.now());
        if (attempts.length < 3) throw new Error('handler down');
      }
      delivered.push(n.jobName);
    });
    await backoffChannel.connect();
    try {
      await backoffChannel.publish({
        jobId: toJobId('flaky'),
        jobName: 'flaky',
        nextRunAt: null,
        priority: 0,
        timestamp: new Date(),
      });
      await backoffChannel.publish({
        jobId: toJobId('following'),
        jobName: 'following',
        nextRunAt: null,
        priority: 0,
        timestamp: new Date(),
      });

      for (let attempt = 0; attempt < 200 && delivered.length < 2; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      expect(attempts).toHaveLength(3);
      expect(delivered).toEqual(['flaky', 'following']);
      const gap1 = attempts[1] - attempts[0];
      const gap2 = attempts[2] - attempts[1];
      // Backoff: first retry waits 2*pollIntervalMs (~100), second ~200.
      // Old fetched-count code retried at pollIntervalMs each time (~50/~50).
      expect(gap1).toBeGreaterThanOrEqual(80);
      expect(gap2).toBeGreaterThanOrEqual(gap1 + 30);
    } finally {
      await backoffChannel.disconnect();
    }
  });

  it('deletes expired notifications in batches', async () => {
    const base = sqlite.client;
    const seedChannel = new SQLiteNotificationChannel({
      client: base,
      tableName: 'agenda_notifications_batch',
      channelName: 'agenda_jobs',
      pollIntervalMs: 10,
      pollBatchSize: 10,
      retentionMs: 0,
    });
    await seedChannel.connect();
    const received: string[] = [];
    seedChannel.subscribe((n) => {
      received.push(n.jobName);
    });
    for (let i = 0; i < 25; i++) {
      await base.execute({
        sql: 'INSERT INTO agenda_notifications_batch (channel, kind, payload, created_at) VALUES (?, ?, ?, ?)',
        args: [
          'agenda_jobs',
          'job',
          JSON.stringify({
            jobId: `old-${i}`,
            jobName: 'old',
            nextRunAt: null,
            priority: 0,
            timestamp: new Date(0).toISOString(),
          }),
          Date.now() - 60000,
        ],
      });
    }
    await waitFor(() => received.length === 25);
    await seedChannel.disconnect();

    let deleteStatements = 0;
    const wrapped = {
      protocol: base.protocol,
      execute: async (statement: { sql?: string } | string) => {
        const sql = typeof statement === 'string' ? statement : (statement?.sql ?? '');
        if (sql.trim().toUpperCase().startsWith('DELETE')) deleteStatements++;
        return base.execute(statement as never);
      },
    } as unknown as typeof base;
    const batchChannel = new SQLiteNotificationChannel({
      client: wrapped,
      tableName: 'agenda_notifications_batch',
      channelName: 'agenda_jobs',
      pollIntervalMs: 10,
      pollBatchSize: 10,
      retentionMs: 1,
      // One batch per cleanup invocation; interval 0 lets successive polls drain the rest.
      cleanupIntervalMs: 0,
    });
    await batchChannel.connect();
    try {
      for (let attempt = 0; attempt < 200; attempt++) {
        const result = await base.execute('SELECT COUNT(*) as count FROM agenda_notifications_batch');
        if (Number(result.rows[0]?.count) === 0) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      const result = await base.execute('SELECT COUNT(*) as count FROM agenda_notifications_batch');
      expect(Number(result.rows[0]?.count)).toBe(0);
      expect(deleteStatements).toBeGreaterThan(1);
    } finally {
      await batchChannel.disconnect();
    }
  });

  it('deletes at most one batch of expired notifications per poll cleanup', async () => {
    const base = sqlite.client;
    const seedChannel = new SQLiteNotificationChannel({
      client: base,
      tableName: 'agenda_notifications_onebatch',
      channelName: 'agenda_jobs',
      pollIntervalMs: 10,
      pollBatchSize: 10,
      retentionMs: 0,
    });
    await seedChannel.connect();
    const received: string[] = [];
    seedChannel.subscribe((n) => {
      received.push(n.jobName);
    });
    for (let i = 0; i < 25; i++) {
      await base.execute({
        sql: 'INSERT INTO agenda_notifications_onebatch (channel, kind, payload, created_at) VALUES (?, ?, ?, ?)',
        args: [
          'agenda_jobs',
          'job',
          JSON.stringify({
            jobId: `old-${i}`,
            jobName: 'old',
            nextRunAt: null,
            priority: 0,
            timestamp: new Date(0).toISOString(),
          }),
          Date.now() - 60000,
        ],
      });
    }
    await waitFor(() => received.length === 25);
    await seedChannel.disconnect();

    let deletes = 0;
    let probes = 0;
    const wrapped = {
      protocol: base.protocol,
      execute: async (statement: { sql?: string } | string) => {
        const sql = typeof statement === 'string' ? statement : (statement?.sql ?? '');
        const upper = sql.trim().toUpperCase();
        if (upper.startsWith('DELETE')) deletes++;
        else if (upper.startsWith('SELECT 1 FROM')) probes++;
        return base.execute(statement as never);
      },
    } as unknown as typeof base;
    // Long cleanup interval: only the first poll after connect runs cleanup.
    const batchChannel = new SQLiteNotificationChannel({
      client: wrapped,
      tableName: 'agenda_notifications_onebatch',
      channelName: 'agenda_jobs',
      pollIntervalMs: 10,
      pollBatchSize: 10,
      retentionMs: 1,
      cleanupIntervalMs: 60000,
    });
    await batchChannel.connect();
    try {
      for (let attempt = 0; attempt < 100 && deletes === 0; attempt++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      await new Promise((r) => setTimeout(r, 100));
      expect(probes).toBe(1);
      expect(deletes).toBe(1);
      const result = await base.execute('SELECT COUNT(*) as count FROM agenda_notifications_onebatch');
      expect(Number(result.rows[0]?.count)).toBe(15);
    } finally {
      await batchChannel.disconnect();
    }
  });

  it('skips DELETE when no notification is expired', async () => {
    const base = sqlite.client;
    let deletes = 0;
    let probes = 0;
    const wrapped = {
      protocol: base.protocol,
      execute: async (statement: { sql?: string } | string) => {
        const sql = typeof statement === 'string' ? statement : (statement?.sql ?? '');
        const upper = sql.trim().toUpperCase();
        if (upper.startsWith('DELETE')) deletes++;
        else if (upper.startsWith('SELECT 1 FROM')) probes++;
        return base.execute(statement as never);
      },
    } as unknown as typeof base;
    const emptyChannel = new SQLiteNotificationChannel({
      client: wrapped,
      tableName: 'agenda_notifications_nonexpired',
      channelName: 'agenda_jobs',
      pollIntervalMs: 10,
      retentionMs: 1,
      cleanupIntervalMs: 0,
    });
    await emptyChannel.connect();
    try {
      await new Promise((r) => setTimeout(r, 80));
      expect(probes).toBeGreaterThanOrEqual(1);
      expect(deletes).toBe(0);
    } finally {
      await emptyChannel.disconnect();
    }
  });

  it('delivers promptly after an idle period', async () => {
    const received: string[] = [];
    channel.subscribe((n) => {
      received.push(n.jobName);
    });
    await new Promise((r) => setTimeout(r, 120));
    await channel.publish({
      jobId: toJobId('late'),
      jobName: 'late',
      nextRunAt: null,
      priority: 0,
      timestamp: new Date(),
    });
    await waitFor(() => received.length === 1);
    expect(received[0]).toBe('late');
  });

  it('clamps pollIntervalMs so the poll loop can always back off', () => {
    const read = (ch: SQLiteNotificationChannel): number =>
      (ch as unknown as { pollIntervalMs: number }).pollIntervalMs;
    expect(read(new SQLiteNotificationChannel({ tableName: 't', channelName: 'c', pollIntervalMs: 0 }))).toBe(1);
    expect(read(new SQLiteNotificationChannel({ tableName: 't', channelName: 'c', pollIntervalMs: Number.NaN }))).toBe(
      250
    );
    expect(read(new SQLiteNotificationChannel({ tableName: 't', channelName: 'c', pollIntervalMs: 10 }))).toBe(10);
  });

  it('reaches error state after max reconnect attempts against a dead table', async () => {
    const dead = new SQLiteNotificationChannel({
      client: sqlite.client,
      tableName: 'agenda_notifications_dead',
      channelName: 'agenda_jobs',
      pollIntervalMs: 5,
      retentionMs: 0,
      reconnect: { enabled: true, maxAttempts: 2, initialDelayMs: 5, maxDelayMs: 5 },
    });
    const errors: Error[] = [];
    dead.on('error', (e) => errors.push(e));
    await dead.connect();
    try {
      await sqlite.client.execute('DROP TABLE agenda_notifications_dead');
      await waitFor(() => dead.state === 'error');
      expect(errors.length).toBeLessThan(20);
    } finally {
      await dead.disconnect();
    }
  });

  it('keeps the cursor when setClient is called with the same client', async () => {
    const received: string[] = [];
    channel.subscribe((n) => {
      received.push(n.jobName);
    });
    await channel.publish({
      jobId: toJobId('first'),
      jobName: 'first',
      nextRunAt: null,
      priority: 0,
      timestamp: new Date(),
    });
    await waitFor(() => received.length === 1);

    await channel.disconnect();
    await channel.publish({
      jobId: toJobId('pending'),
      jobName: 'pending',
      nextRunAt: null,
      priority: 0,
      timestamp: new Date(),
    });
    // SQLiteBackend.connect() calls setClient with the same client on every connect.
    channel.setClient(sqlite.client);
    await channel.connect();

    await waitFor(() => received.length === 2);
    expect(received[1]).toBe('pending');
  });

  it('warns once that notifications poll instead of using native support', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const ch = new SQLiteNotificationChannel({
      client: sqlite.client,
      tableName: 'agenda_notifications_warn',
      channelName: 'agenda_jobs',
      pollIntervalMs: 10,
    });
    try {
      await ch.connect();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toMatch(/SQLite has no native notification support/);
      expect(String(warn.mock.calls[0][0])).toMatch(/polling/);
      await ch.disconnect();
      await ch.connect();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      await ch.disconnect();
    }
  });
});
