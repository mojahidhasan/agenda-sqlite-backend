import type { Client } from '@libsql/client';
import { BaseNotificationChannel, toJobId } from 'agenda';
import type { JobId, JobNotification, JobStateNotification } from 'agenda';
import { isRecord, num } from './internal.js';
import { sanitizeText } from './redact.js';
import { assertTableName, getCreateNotificationIndexesSQL, getCreateNotificationTableSQL } from './schema.js';
import type { SQLiteNotificationChannelConfig, SQLiteNotificationRow } from './types.js';

const DEFAULT_POLL_BATCH_SIZE = 500;
const DEFAULT_RETENTION_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CLEANUP_INTERVAL_MS = 60_000;
const MAX_ERROR_LENGTH = 2000;
const MAX_HANDLER_ATTEMPTS = 3;
const MAX_POLL_BACKOFF_MS = 5000;
const STATE_TYPES = new Set<JobStateNotification['type']>([
  'start',
  'progress',
  'success',
  'fail',
  'complete',
  'retry',
]);

function requireString(data: Record<string, unknown>, key: string): string {
  const value = data[key];
  if (typeof value !== 'string') throw new Error(`Invalid notification payload: ${key}`);
  return value;
}

function optionalString(data: Record<string, unknown>, key: string): string | undefined {
  const value = data[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`Invalid notification payload: ${key}`);
  return value;
}

function parseDate(value: unknown, key: string): Date {
  if (typeof value !== 'string') throw new Error(`Invalid notification payload: ${key}`);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`Invalid notification payload: ${key}`);
  return date;
}

function optionalDate(data: Record<string, unknown>, key: string): Date | undefined {
  const value = data[key];
  if (value === undefined || value === null) return undefined;
  return parseDate(value, key);
}

function optionalNumber(data: Record<string, unknown>, key: string): number | undefined {
  const value = data[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`Invalid notification payload: ${key}`);
  return value;
}

export class SQLiteNotificationChannel extends BaseNotificationChannel {
  private client?: Client;
  private readonly tableName: string;
  private readonly table: string;
  private readonly ensureSchema: boolean;
  private readonly pollIntervalMs: number;
  private readonly pollBatchSize: number;
  private readonly retentionMs: number;
  private readonly cleanupIntervalMs: number;
  private readonly redactSecrets: boolean;
  private readonly source?: string;
  private timer?: NodeJS.Timeout;
  private cursor = 0;
  private cursorInitialized = false;
  private initialized = false;
  private polling = false;
  private lastCleanupAt = 0;
  private failedRowId = -1;
  private failedAttempts = 0;
  private pollingWarningShown = false;

  constructor(config: SQLiteNotificationChannelConfig = {}) {
    super(config);
    // Emitting 'error' with no listener throws in Node; this keeps
    // emit('error', ...) safe when the user never attaches one.
    this.on('error', () => {});
    this.tableName = config.tableName ?? 'agenda_notifications';
    this.table = assertTableName(this.tableName);
    this.ensureSchema = config.ensureSchema ?? true;
    this.pollIntervalMs = Number.isFinite(config.pollIntervalMs)
      ? Math.max(1, Math.trunc(config.pollIntervalMs!))
      : 250;
    this.pollBatchSize = Number.isFinite(config.pollBatchSize)
      ? Math.max(1, Math.trunc(config.pollBatchSize!))
      : DEFAULT_POLL_BATCH_SIZE;
    this.retentionMs = Number.isFinite(config.retentionMs)
      ? Math.max(0, Math.trunc(config.retentionMs!))
      : DEFAULT_RETENTION_MS;
    this.cleanupIntervalMs = Number.isFinite(config.cleanupIntervalMs)
      ? Math.max(0, Math.trunc(config.cleanupIntervalMs!))
      : DEFAULT_CLEANUP_INTERVAL_MS;
    this.redactSecrets = config.redactSecrets ?? true;
    this.source = config.source;
    if (config.client) {
      this.client = config.client;
    }
  }

  setClient(client: Client): void {
    if (this.client !== client) {
      this.initialized = false;
      this.cursorInitialized = false;
      this.cursor = 0;
    }
    this.client = client;
  }

  async connect(): Promise<void> {
    this.clearReconnect();
    try {
      if (!this.client) throw new Error('SQLiteNotificationChannel requires a @libsql/client Client');
      this.setState('connecting');
      await this.ensureInitialized();
      if (!this.cursorInitialized) {
        this.cursor = await this.currentMaxId();
        this.cursorInitialized = true;
      } else {
        // Probe the table before declaring 'connected': the base class resets the
        // reconnect budget on that state, so a dead database must fail here or the
        // reconnect loop never reaches maxAttempts and retries forever.
        await this.client.execute(`SELECT id FROM ${this.table} LIMIT 1`);
      }
      if (!this.pollingWarningShown) {
        this.pollingWarningShown = true;
        console.warn(
          `[agenda-sqlite-backend] WARNING: SQLite has no native notification support (no LISTEN/NOTIFY). ` +
            `The built-in notification channel works by polling the "${this.tableName}" table every ${this.pollIntervalMs}ms ` +
            `on every connected process (backing off to ${MAX_POLL_BACKOFF_MS}ms when idle). ` +
            `On remote Turso/libsql databases this adds continuous read queries. ` +
            `Leave notifications disabled (the default) unless you need cross-process wakeups, or supply your own NotificationChannel.`
        );
      }
      this.lastCleanupAt = 0;
      this.setState('connected');
      this.startPolling();
    } catch (error) {
      this.emit('error', error instanceof Error ? error : new Error(String(error)));
      this.scheduleReconnect();
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    this.clearReconnect();
    this.stopPolling();
    this.setState('disconnected');
  }

  async publish(notification: JobNotification): Promise<void> {
    await this.insertNotification('job', this.serializeNotification(notification));
  }

  async publishState(notification: JobStateNotification): Promise<void> {
    await this.insertNotification('state', this.serializeStateNotification(notification));
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized || !this.client || !this.ensureSchema) return;
    await this.client.execute(getCreateNotificationTableSQL(this.tableName));
    for (const sql of getCreateNotificationIndexesSQL(this.tableName)) {
      await this.client.execute(sql);
    }
    this.initialized = true;
  }

  private async insertNotification(kind: 'job' | 'state', payload: string): Promise<void> {
    if (!this.client || !this.cursorInitialized) throw new Error('SQLiteNotificationChannel not connected');
    await this.ensureInitialized();
    await this.client.execute({
      sql: `INSERT INTO ${this.table} (channel, kind, payload, created_at) VALUES (?, ?, ?, ?)`,
      args: [this.config.channelName, kind, payload, Date.now()],
    });
  }

  private async currentMaxId(): Promise<number> {
    if (!this.client) return 0;
    const result = await this.client.execute(`SELECT COALESCE(MAX(id),0) as id FROM ${this.table}`);
    return num(result.rows[0]?.id) ?? 0;
  }

  private startPolling(): void {
    this.stopPolling();
    let delay = this.pollIntervalMs;
    const tick = async () => {
      let delivered = 0;
      try {
        delivered = await this.poll();
      } catch (error) {
        this.emit('error', error instanceof Error ? error : new Error(String(error)));
        if (this._state === 'connected') this.scheduleReconnect();
      }
      delay = delivered > 0 ? this.pollIntervalMs : Math.min(delay * 2, MAX_POLL_BACKOFF_MS);
      if (this._state === 'connected') {
        this.timer = setTimeout(tick, delay);
        this.timer.unref?.();
      }
    };
    this.timer = setTimeout(tick, delay);
    this.timer.unref?.();
  }

  private stopPolling(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private async poll(): Promise<number> {
    if (!this.client || this._state !== 'connected' || this.polling) return 0;
    this.polling = true;

    try {
      const result = await this.client.execute({
        sql: `SELECT id, channel, kind, payload, created_at FROM ${this.table} WHERE channel = ? AND id > ? ORDER BY id LIMIT ?`,
        args: [this.config.channelName, this.cursor, this.pollBatchSize],
      });

      // Rows whose cursor advanced this tick (delivered, parse-skipped, or
      // dropped after max attempts). A handler failure that breaks the loop
      // is not counted, so startPolling backs off instead of resetting delay.
      let delivered = 0;
      for (const raw of result.rows) {
        if (this._state !== 'connected') break;
        const row = raw as unknown as SQLiteNotificationRow;
        let notification: unknown;
        try {
          notification =
            row.kind === 'job'
              ? this.parseNotification(row.payload)
              : row.kind === 'state'
                ? this.parseStateNotification(row.payload)
                : undefined;
        } catch (error) {
          this.emit('error', error instanceof Error ? error : new Error(String(error)));
          this.cursor = num(row.id) ?? 0;
          delivered += 1;
          continue;
        }

        let handlerErrors = 0;
        const countHandlerError = () => {
          handlerErrors += 1;
        };
        this.on('error', countHandlerError);
        try {
          if (row.kind === 'job') {
            await this.notifyHandlers(notification as JobNotification);
          } else if (row.kind === 'state') {
            await this.notifyStateHandlers(notification as JobStateNotification);
          }
        } finally {
          this.off('error', countHandlerError);
        }
        if (handlerErrors > 0) {
          const rowId = num(row.id) ?? 0;
          if (rowId === this.failedRowId) {
            this.failedAttempts += 1;
          } else {
            this.failedRowId = rowId;
            this.failedAttempts = 1;
          }
          if (this.failedAttempts >= MAX_HANDLER_ATTEMPTS) {
            this.cursor = rowId;
            this.failedRowId = -1;
            this.failedAttempts = 0;
            delivered += 1;
            continue;
          }
          break;
        }
        this.failedRowId = -1;
        this.failedAttempts = 0;
        this.cursor = num(row.id) ?? 0;
        delivered += 1;
      }

      try {
        await this.cleanupExpired();
      } catch (error) {
        this.emit('error', error instanceof Error ? error : new Error(String(error)));
      }
      return delivered;
    } finally {
      this.polling = false;
    }
  }

  private async cleanupExpired(): Promise<void> {
    if (!this.client || this.retentionMs <= 0) return;
    const now = Date.now();
    if (now - this.lastCleanupAt < this.cleanupIntervalMs) return;
    this.lastCleanupAt = now;

    const cutoff = now - this.retentionMs;
    const probe = await this.client.execute({
      sql: `SELECT 1 FROM ${this.table} WHERE channel = ? AND id <= ? AND created_at < ? LIMIT 1`,
      args: [this.config.channelName, this.cursor, cutoff],
    });
    if (probe.rows.length === 0) return;
    await this.client.execute({
      sql: `DELETE FROM ${this.table} WHERE id IN (
          SELECT id FROM ${this.table}
          WHERE channel = ? AND id <= ? AND created_at < ?
          ORDER BY id LIMIT ?
        )`,
      args: [this.config.channelName, this.cursor, cutoff, this.pollBatchSize],
    });
  }

  private serializeNotification(notification: JobNotification): string {
    return JSON.stringify({
      jobId: notification.jobId,
      jobName: notification.jobName,
      nextRunAt: notification.nextRunAt?.toISOString() ?? null,
      priority: notification.priority,
      timestamp: notification.timestamp.toISOString(),
      source: notification.source ?? this.source,
    });
  }

  private serializeStateNotification(notification: JobStateNotification): string {
    return JSON.stringify({
      type: notification.type,
      jobId: notification.jobId,
      jobName: notification.jobName,
      timestamp: notification.timestamp.toISOString(),
      source: notification.source ?? this.source,
      progress: notification.progress,
      error: this.redactSecrets ? sanitizeText(notification.error, MAX_ERROR_LENGTH) : notification.error,
      failCount: notification.failCount,
      retryAt: notification.retryAt?.toISOString(),
      retryAttempt: notification.retryAttempt,
      duration: notification.duration,
      lastRunAt: notification.lastRunAt?.toISOString(),
      lastFinishedAt: notification.lastFinishedAt?.toISOString(),
    });
  }

  private parseNotification(payload: string): JobNotification {
    const data: unknown = JSON.parse(payload);
    if (!isRecord(data)) throw new Error('Invalid notification payload');

    const nextRunAt = data.nextRunAt;
    return {
      jobId: toJobId(requireString(data, 'jobId')) as JobId,
      jobName: requireString(data, 'jobName'),
      nextRunAt: nextRunAt === null || nextRunAt === undefined ? null : parseDate(nextRunAt, 'nextRunAt'),
      priority: optionalNumber(data, 'priority') ?? 0,
      timestamp: parseDate(data.timestamp, 'timestamp'),
      source: optionalString(data, 'source'),
    };
  }

  private parseStateNotification(payload: string): JobStateNotification {
    const data: unknown = JSON.parse(payload);
    if (!isRecord(data)) throw new Error('Invalid notification payload');

    const type = requireString(data, 'type') as JobStateNotification['type'];
    if (!STATE_TYPES.has(type)) throw new Error('Invalid notification payload: type');

    return {
      type,
      jobId: toJobId(requireString(data, 'jobId')) as JobId,
      jobName: requireString(data, 'jobName'),
      timestamp: parseDate(data.timestamp, 'timestamp'),
      source: optionalString(data, 'source'),
      progress: optionalNumber(data, 'progress'),
      error: optionalString(data, 'error'),
      failCount: optionalNumber(data, 'failCount'),
      retryAt: optionalDate(data, 'retryAt'),
      retryAttempt: optionalNumber(data, 'retryAttempt'),
      duration: optionalNumber(data, 'duration'),
      lastRunAt: optionalDate(data, 'lastRunAt'),
      lastFinishedAt: optionalDate(data, 'lastFinishedAt'),
    };
  }
}
