import { randomUUID } from 'node:crypto';
import type { Client, InValue } from '@libsql/client';
import type { JobLogEntry, JobLogEvent, JobLogQuery, JobLogQueryResult, JobLogger, LogLevel } from 'agenda';
import { redactMeta, sanitizeText } from './redact.js';
import { assertTableName, getCreateLogsIndexesSQL, getCreateLogsTableSQL } from './schema.js';
import type { SQLiteJobLoggerConfig, SQLiteLogRow } from './types.js';

const MAX_LOG_LIMIT = 1000;

function num(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function parseJson(value: string | null, context?: string): unknown {
  if (value === null) return undefined;
  try {
    return JSON.parse(value);
  } catch (error) {
    if (context) {
      throw new Error(`Invalid stored JSON in ${context}: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
    return undefined;
  }
}

export class SQLiteJobLogger implements JobLogger {
  private client?: Client;
  private readonly tableName: string;
  private readonly table: string;
  private readonly ensureSchema: boolean;
  private readonly redactSecrets: boolean;
  private readonly retentionMs: number;
  private readonly cleanupIntervalMs: number;
  private initialized = false;
  private lastCleanupAt = 0;

  constructor(options: SQLiteJobLoggerConfig = {}) {
    this.tableName = options.tableName ?? 'agenda_logs';
    this.table = assertTableName(this.tableName);
    this.ensureSchema = options.ensureSchema ?? true;
    this.redactSecrets = options.redactSecrets ?? true;
    this.retentionMs = Number.isFinite(options.retentionMs) ? Math.max(0, Math.trunc(options.retentionMs!)) : 0;
    this.cleanupIntervalMs = Number.isFinite(options.cleanupIntervalMs)
      ? Math.max(0, Math.trunc(options.cleanupIntervalMs!))
      : 60000;
    if (options.client) {
      this.client = options.client;
    }
  }

  async setClient(client: Client): Promise<void> {
    this.client = client;
    this.initialized = false;
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized || !this.client || !this.ensureSchema) return;
    await this.client.execute(getCreateLogsTableSQL(this.tableName));
    for (const sql of getCreateLogsIndexesSQL(this.tableName)) {
      await this.client.execute(sql);
    }
    this.initialized = true;
  }

  async log(entry: Omit<JobLogEntry, '_id'>): Promise<void> {
    if (!this.client) return;
    await this.ensureInitialized();

    const message = this.redactSecrets ? (sanitizeText(entry.message) ?? '') : entry.message;
    const error = this.redactSecrets ? sanitizeText(entry.error) : entry.error;
    const meta = this.redactSecrets && entry.meta ? redactMeta(entry.meta) : entry.meta;

    await this.client.execute({
      sql: `INSERT INTO ${this.table}
        (id, timestamp, level, event, job_id, job_name, message, duration, error, fail_count, retry_delay, retry_attempt, agenda_name, meta)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        randomUUID(),
        entry.timestamp.getTime(),
        entry.level,
        entry.event,
        entry.jobId ?? null,
        entry.jobName,
        message,
        entry.duration ?? null,
        error ?? null,
        entry.failCount ?? null,
        entry.retryDelay ?? null,
        entry.retryAttempt ?? null,
        entry.agendaName ?? null,
        meta ? JSON.stringify(meta) : null,
      ],
    });

    await this.cleanupExpired();
  }

  private async cleanupExpired(): Promise<void> {
    if (!this.client || this.retentionMs <= 0) return;
    const now = Date.now();
    if (now - this.lastCleanupAt < this.cleanupIntervalMs) return;
    this.lastCleanupAt = now;

    for (;;) {
      const result = await this.client.execute({
        sql: `DELETE FROM ${this.table} WHERE id IN (SELECT id FROM ${this.table} WHERE timestamp < ? ORDER BY timestamp LIMIT 500)`,
        args: [now - this.retentionMs],
      });
      if (result.rowsAffected < 500) break;
    }
  }

  async getLogs(query?: JobLogQuery): Promise<JobLogQueryResult> {
    if (!this.client) return { entries: [], total: 0 };
    await this.ensureInitialized();

    const { where, params } = this.buildWhere(query);
    const sort = query?.sort === 'asc' ? 'ASC' : 'DESC';
    const requestedLimit = query?.limit ?? 50;
    const limit = Number.isFinite(requestedLimit)
      ? Math.min(Math.max(Math.trunc(requestedLimit), 0), MAX_LOG_LIMIT)
      : 50;
    const requestedOffset = query?.offset ?? 0;
    const offset = Number.isFinite(requestedOffset) ? Math.max(Math.trunc(requestedOffset), 0) : 0;

    if (limit === 0) {
      const countResult = await this.client.execute({
        sql: `SELECT COUNT(*) as total FROM ${this.table} ${where}`,
        args: params,
      });
      return { entries: [], total: num(countResult.rows[0]?.total) ?? 0 };
    }

    const entriesResult = await this.client.execute({
      sql: `SELECT *, COUNT(*) OVER () AS total FROM ${this.table} ${where} ORDER BY timestamp ${sort}, id ${sort} LIMIT ? OFFSET ?`,
      args: [...params, limit, offset],
    });

    let total = num(entriesResult.rows[0]?.total) ?? 0;
    if (entriesResult.rows.length === 0) {
      // COUNT(*) OVER () only exists on returned rows; a page past the end has none.
      const countResult = await this.client.execute({
        sql: `SELECT COUNT(*) as total FROM ${this.table} ${where}`,
        args: params,
      });
      total = num(countResult.rows[0]?.total) ?? 0;
    }
    return {
      entries: entriesResult.rows.map((row) => this.rowToEntry(row as unknown as SQLiteLogRow)),
      total,
    };
  }

  async clearLogs(query?: JobLogQuery): Promise<number> {
    if (!this.client) return 0;
    await this.ensureInitialized();
    const { where, params } = this.buildWhere(query);
    const result = await this.client.execute({ sql: `DELETE FROM ${this.table} ${where}`, args: params });
    return result.rowsAffected;
  }

  private buildWhere(query?: JobLogQuery): { where: string; params: InValue[] } {
    if (!query) return { where: '', params: [] };
    const conditions: string[] = [];
    const params: InValue[] = [];

    if (query.jobId !== undefined) {
      conditions.push('job_id = ?');
      params.push(query.jobId);
    }
    if (query.jobName !== undefined) {
      conditions.push('job_name = ?');
      params.push(query.jobName);
    }
    if (query.level) {
      if (Array.isArray(query.level)) {
        conditions.push(`level IN (${query.level.map(() => '?').join(',')})`);
        params.push(...query.level);
      } else {
        conditions.push('level = ?');
        params.push(query.level);
      }
    }
    if (query.event) {
      if (Array.isArray(query.event)) {
        conditions.push(`event IN (${query.event.map(() => '?').join(',')})`);
        params.push(...query.event);
      } else {
        conditions.push('event = ?');
        params.push(query.event);
      }
    }
    if (query.from) {
      conditions.push('timestamp >= ?');
      params.push(query.from.getTime());
    }
    if (query.to) {
      conditions.push('timestamp <= ?');
      params.push(query.to.getTime());
    }

    return { where: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '', params };
  }

  private rowToEntry(row: SQLiteLogRow): JobLogEntry {
    return {
      _id: row.id,
      timestamp: new Date(num(row.timestamp) ?? 0),
      level: row.level as LogLevel,
      event: row.event as JobLogEvent,
      jobId: row.job_id ?? undefined,
      jobName: row.job_name,
      message: row.message,
      duration: num(row.duration) ?? undefined,
      error: row.error ?? undefined,
      failCount: num(row.fail_count) ?? undefined,
      retryDelay: num(row.retry_delay) ?? undefined,
      retryAttempt: num(row.retry_attempt) ?? undefined,
      agendaName: row.agenda_name ?? undefined,
      meta: parseJson(row.meta, `meta of log ${row.id}`) as Record<string, unknown> | undefined,
    };
  }
}
