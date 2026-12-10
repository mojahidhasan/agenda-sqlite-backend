import debug from 'debug';
import { randomUUID } from 'node:crypto';
import type { Client, InValue, ResultSet } from '@libsql/client';
import { computeJobState, toJobId } from 'agenda';
import type {
  DebounceOptions,
  JobId,
  JobParameters,
  JobRepository,
  JobRepositoryOptions,
  JobsOverview,
  JobsQueryOptions,
  JobsResult,
  JobsSort,
  JobWithState,
  RemoveJobsOptions,
  SortDirection,
  UniqueOpts,
} from 'agenda';
import {
  assertTableName,
  getCreateIndexesSQL,
  getCreateTableSQL,
  getMigrationSQL,
  getUpdateTimestampTriggerSQL,
} from './schema.js';
import { isRecord, num, parseJson } from './internal.js';
import { sanitizeText } from './redact.js';
import type { SQLiteExecutor, SQLiteJobRepositoryConfig, SQLiteJobRow, SQLiteSort } from './types.js';

const log = debug('agenda:sqlite:repository');

const QUERY_PAGE_SIZE = 500;
const DEFAULT_MAX_QUERY_LIMIT = 1000;

const UNIQUE_QUERYABLE_COLUMNS = new Set<string>([
  'id',
  'name',
  'priority',
  'next_run_at',
  'type',
  'locked_at',
  'last_finished_at',
  'failed_at',
  'fail_count',
  'fail_reason',
  'repeat_timezone',
  'last_run_at',
  'repeat_interval',
  'data',
  'repeat_at',
  'disabled',
  'progress',
  'fork',
  'last_modified_by',
  'debounce_started_at',
  'start_date',
  'end_date',
  'skip_days',
  'created_at',
  'updated_at',
]);

const JOB_INSERT_COLUMNS =
  'id, name, priority, next_run_at, type, repeat_timezone, repeat_interval, data, repeat_at, ' +
  'disabled, fork, last_modified_by, start_date, end_date, skip_days, fail_reason, fail_count, failed_at, ' +
  'locked_at, last_run_at, last_finished_at, progress, debounce_started_at, created_at, updated_at';

// One column spec for every job-save UPDATE path. `set`/`excluded` overwrite,
// the coalesce modes keep the stored value when the incoming bind is null.
// Bind order is load-bearing and differs per path, so each path keeps its own
// column order below; the spec only owns the mode and value per column.
type ParamUpdateMode = 'set' | 'coalesce';
type ExcludedUpdateMode = 'excluded' | 'coalesceExcluded' | 'coalesceParam' | 'nextRunAt';
interface JobSaveColumnSpec {
  byId?: ParamUpdateMode;
  single?: ExcludedUpdateMode;
  unique?: ParamUpdateMode;
}
const JOB_SAVE_COLUMNS: Record<string, JobSaveColumnSpec> = {
  name: { byId: 'set' },
  priority: { byId: 'set', single: 'excluded', unique: 'set' },
  next_run_at: { byId: 'set', single: 'nextRunAt', unique: 'set' },
  type: { byId: 'set', unique: 'set' },
  repeat_timezone: { byId: 'set', single: 'excluded', unique: 'set' },
  repeat_interval: { byId: 'set', single: 'excluded', unique: 'set' },
  data: { byId: 'set', single: 'excluded', unique: 'set' },
  repeat_at: { byId: 'set', single: 'excluded', unique: 'set' },
  disabled: { byId: 'coalesce', single: 'coalesceParam', unique: 'coalesce' },
  fork: { byId: 'coalesce', single: 'coalesceParam', unique: 'coalesce' },
  fail_reason: { byId: 'coalesce', single: 'coalesceExcluded', unique: 'coalesce' },
  fail_count: { byId: 'coalesce', single: 'coalesceExcluded', unique: 'coalesce' },
  failed_at: { byId: 'coalesce', single: 'coalesceExcluded', unique: 'coalesce' },
  locked_at: { byId: 'coalesce', single: 'coalesceExcluded', unique: 'coalesce' },
  last_run_at: { byId: 'coalesce', single: 'coalesceExcluded', unique: 'coalesce' },
  last_finished_at: { byId: 'coalesce', single: 'coalesceExcluded', unique: 'coalesce' },
  progress: { byId: 'coalesce', single: 'coalesceExcluded', unique: 'coalesce' },
  debounce_started_at: { byId: 'coalesce', single: 'coalesceExcluded', unique: 'set' },
  last_modified_by: { byId: 'set', single: 'excluded', unique: 'set' },
  start_date: { byId: 'coalesce', single: 'coalesceExcluded', unique: 'coalesce' },
  end_date: { byId: 'coalesce', single: 'coalesceExcluded', unique: 'coalesce' },
  skip_days: { byId: 'coalesce', single: 'coalesceExcluded', unique: 'coalesce' },
  updated_at: { byId: 'set', single: 'excluded', unique: 'set' },
};
const JOB_UPDATE_BY_ID_ORDER = (
  'name priority next_run_at type repeat_timezone repeat_interval data repeat_at disabled fork ' +
  'fail_reason fail_count failed_at locked_at last_run_at last_finished_at progress debounce_started_at ' +
  'last_modified_by start_date end_date skip_days updated_at'
).split(' ');
const JOB_UPDATE_SINGLE_ORDER = (
  'priority next_run_at repeat_timezone repeat_interval data repeat_at disabled fork last_modified_by ' +
  'start_date end_date skip_days fail_reason fail_count failed_at locked_at last_run_at last_finished_at ' +
  'progress debounce_started_at updated_at'
).split(' ');
const JOB_UPDATE_UNIQUE_ORDER = (
  'priority next_run_at type repeat_timezone repeat_interval data repeat_at disabled fork locked_at ' +
  'last_run_at last_finished_at progress fail_reason fail_count failed_at last_modified_by ' +
  'debounce_started_at start_date end_date skip_days updated_at'
).split(' ');
interface JobSaveColumnContext {
  nextRunAt: number | null;
  debounceStartedAt: number | null;
  lastModifiedBy: string | null;
  now: number;
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return a === b;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, index) => jsonEqual(item, b[index]));
  }
  if (isRecord(a) && isRecord(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && jsonEqual(a[key], b[key]));
  }
  return false;
}

function jsonContains(target: unknown, filter: unknown): boolean {
  if (filter === null || typeof filter !== 'object') return jsonEqual(target, filter);
  if (Array.isArray(filter)) {
    if (!Array.isArray(target)) return false;
    return filter.every((item) => target.some((targetItem) => jsonContains(targetItem, item)));
  }
  if (!isRecord(target)) return false;
  return Object.entries(filter).every(
    ([key, value]) => Object.prototype.hasOwnProperty.call(target, key) && jsonContains(target[key], value)
  );
}

function bool(value: unknown): boolean {
  return value === 1 || value === '1' || value === true;
}

function compareSortValues(a: unknown, b: unknown, direction: SortDirection, nullsLast: boolean): number {
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull || bNull) {
    if (aNull && bNull) return 0;
    const nullFirst = !nullsLast && direction === 'asc';
    return aNull === nullFirst ? -1 : 1;
  }
  const left = a instanceof Date ? a.getTime() : a;
  const right = b instanceof Date ? b.getTime() : b;
  let result: number;
  if (typeof left === 'number' && typeof right === 'number') result = left - right;
  else if (typeof left === 'number') result = -1;
  else if (typeof right === 'number') result = 1;
  else {
    // SQLite's BINARY collation compares UTF-8 bytes; JS string order is UTF-16 code units.
    result = Buffer.compare(Buffer.from(String(left)), Buffer.from(String(right)));
  }
  return direction === 'asc' ? result : -result;
}

// Mirrors what json_extract(data, '$') returns for each stored JSON value.
function dataSortValue(data: unknown): unknown {
  if (data === null || data === undefined) return null;
  if (typeof data === 'number' || typeof data === 'string') return data;
  if (typeof data === 'boolean') return data ? 1 : 0;
  return JSON.stringify(data);
}

function toMs(value: Date | number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function toDate(value: number | null): Date | undefined {
  return value === null ? undefined : new Date(value);
}

function toBindable(value: unknown): InValue {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return toMs(value);
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return value;
  throw new TypeError(`Unsupported SQLite bind value: ${typeof value}`);
}

function camelToSnake(key: string): string {
  if (key === '_id' || key === 'id') return 'id';
  return key.replace(/([A-Z])/g, '_$1').toLowerCase();
}

function uniqueValueForJsonExtract(value: unknown): InValue {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'string') return value;
  throw new TypeError(`Unsupported unique data value: ${Array.isArray(value) ? 'array' : typeof value}`);
}

// SQL prefilter only: json_extract may over-admit (missing keys read as NULL,
// true reads as 1), so callers must still run jsonContains on every row.
function dataFilterPrefilter(filter: unknown): { conditions: string[]; params: InValue[] } {
  const conditions: string[] = [];
  const params: InValue[] = [];
  if (!isRecord(filter)) return { conditions, params };

  for (const [key, value] of Object.entries(filter)) {
    if (!/^[A-Za-z0-9_]+$/.test(key)) continue;
    // Non-finite numbers and out-of-int64 bigints cannot be bound; huge integers can
    // round differently in SQLite than in JS. Leave those to the JS check.
    if (
      typeof value === 'number' &&
      (!Number.isFinite(value) || (Number.isInteger(value) && Math.abs(value) > Number.MAX_SAFE_INTEGER))
    ) {
      continue;
    }
    if (typeof value === 'bigint' && (value < -(2n ** 63n) || value > 2n ** 63n - 1n)) continue;

    let mapped: InValue;
    try {
      mapped = uniqueValueForJsonExtract(value);
    } catch {
      continue; // Nested objects/arrays: the JS containment check handles them.
    }

    if (value === null || value === undefined) {
      conditions.push('json_extract(data, ?) IS NULL');
      params.push(`$.${key}`);
    } else {
      conditions.push('json_extract(data, ?) = ?');
      params.push(`$.${key}`, mapped);
    }
  }

  return { conditions, params };
}

async function exec(executor: SQLiteExecutor, sql: string, args: InValue[] = []): Promise<ResultSet> {
  return executor.execute({ sql, args });
}

export class SQLiteJobRepository implements JobRepository {
  private readonly client: Client;
  private readonly tableName: string;
  private readonly table: string;
  private readonly ensureSchema: boolean;
  private readonly sort: SQLiteSort;
  private readonly maxQueryLimit: number;
  private readonly redactSecrets: boolean;

  constructor(config: SQLiteJobRepositoryConfig) {
    this.client = config.client;
    this.tableName = config.tableName ?? 'agenda_jobs';
    this.table = assertTableName(this.tableName);
    this.ensureSchema = config.ensureSchema ?? true;
    this.sort = config.sort ?? { nextRunAt: 'asc', priority: 'desc' };
    const configuredLimit = config.maxQueryLimit ?? DEFAULT_MAX_QUERY_LIMIT;
    this.maxQueryLimit = Number.isFinite(configuredLimit)
      ? Math.max(1, Math.trunc(configuredLimit))
      : DEFAULT_MAX_QUERY_LIMIT;
    this.redactSecrets = config.redactSecrets ?? true;
  }

  private failReasonForStorage(failReason: string | undefined): string | null {
    return this.redactSecrets ? (sanitizeText(failReason) ?? null) : (failReason ?? null);
  }

  async connect(): Promise<void> {
    log('connecting');
    if (this.client.protocol === 'file') {
      await exec(this.client, 'PRAGMA busy_timeout = 5000');
      await exec(this.client, 'PRAGMA journal_mode=WAL');
    }

    if (this.ensureSchema) {
      const schemaSQL = [getCreateTableSQL(this.tableName), ...getCreateIndexesSQL(this.tableName)]
        .map((sql) => sql.trim().replace(/;$/, ''))
        .join(';\n');
      await this.client.executeMultiple(`${schemaSQL};`);
      await this.applyMigrations();
      await this.client.executeMultiple(getUpdateTimestampTriggerSQL(this.tableName));
    }
  }

  // Probe the stored CREATE TABLE once and skip migrations whose column is
  // already present: on an up-to-date table every ALTER otherwise fails with
  // "duplicate column", costing round-trips on remote databases. If the probe
  // row is missing or unparseable, fall back to attempting every migration;
  // the duplicate-column catch also covers races between concurrent connects.
  private async applyMigrations(): Promise<void> {
    const existingSql: string | null = await (async () => {
      try {
        const result = await exec(this.client, `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`, [
          this.tableName,
        ]);
        const sql = result.rows[0]?.sql;
        return typeof sql === 'string' ? sql : null;
      } catch {
        return null;
      }
    })();

    for (const sql of getMigrationSQL(this.tableName)) {
      if (existingSql !== null) {
        const match = /ADD COLUMN\s+(?:"([^"]+)"|\[([^\]]+)\]|`([^`]+)`|([A-Za-z_][A-Za-z0-9_]*))/i.exec(sql);
        const column = match?.[1] ?? match?.[2] ?? match?.[3] ?? match?.[4];
        if (column !== undefined) {
          const pattern = new RegExp(`\\b${column.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
          if (pattern.test(existingSql)) continue;
        }
      }
      try {
        await exec(this.client, sql);
      } catch (error) {
        if (!(error instanceof Error) || !error.message.toLowerCase().includes('duplicate column')) {
          throw error;
        }
      }
    }
  }

  async disconnect(): Promise<void> {
    // Client lifetime is owned by SQLiteBackend, not repository.
  }

  rowToJob<DATA = unknown>(row: SQLiteJobRow): JobParameters<DATA> {
    const repeatInterval = row.repeat_interval ?? undefined;

    return {
      _id: toJobId(row.id) as JobId,
      name: row.name,
      priority: num(row.priority) ?? 0,
      nextRunAt: toDate(num(row.next_run_at)) ?? null,
      type: row.type === 'single' ? 'single' : 'normal',
      lockedAt: toDate(num(row.locked_at)),
      lastFinishedAt: toDate(num(row.last_finished_at)),
      failedAt: toDate(num(row.failed_at)),
      failCount: num(row.fail_count) ?? undefined,
      failReason: row.fail_reason ?? undefined,
      repeatTimezone: row.repeat_timezone ?? undefined,
      lastRunAt: toDate(num(row.last_run_at)),
      repeatInterval,
      data: parseJson(row.data, `data of job ${row.id}`) as DATA,
      repeatAt: row.repeat_at ?? undefined,
      disabled: bool(row.disabled),
      progress: num(row.progress) ?? undefined,
      fork: bool(row.fork),
      lastModifiedBy: row.last_modified_by ?? undefined,
      debounceStartedAt: toDate(num(row.debounce_started_at)),
      startDate: toDate(num(row.start_date)),
      endDate: toDate(num(row.end_date)),
      skipDays:
        row.skip_days === null
          ? undefined
          : ((parseJson(row.skip_days, `skip_days of job ${row.id}`) as number[] | null) ?? undefined),
    };
  }

  async getJobById(id: string): Promise<JobParameters | null> {
    const result = await exec(this.client, `SELECT * FROM ${this.table} WHERE id = ?`, [id]);
    if (result.rows.length === 0) return null;
    return this.rowToJob(result.rows[0] as unknown as SQLiteJobRow);
  }

  private addInCondition(
    conditions: string[],
    params: InValue[],
    column: string,
    value: string | undefined,
    values: string[] | undefined
  ): void {
    // Singular and plural filters intersect: both present means both must match,
    // so an empty plural array matches nothing even beside a singular filter.
    if (value !== undefined) {
      conditions.push(`${column} = ?`);
      params.push(value);
    }
    if (values !== undefined) {
      if (values.length === 0) {
        conditions.push('1 = 0');
      } else {
        conditions.push(`${column} IN (${values.map(() => '?').join(',')})`);
        params.push(...values);
      }
    }
  }

  private withState<DATA>(job: JobParameters<DATA>, now: Date): JobWithState<DATA> {
    const state = job.disabled ? 'paused' : computeJobState(job, now);
    return { ...job, _id: job._id as JobId, state };
  }

  async queryJobs(options: JobsQueryOptions = {}): Promise<JobsResult> {
    const { name, names, state, id, ids, search, data, includeDisabled = true, sort } = options;

    const skip = Number.isFinite(options.skip) ? Math.max(0, Math.trunc(options.skip!)) : 0;
    const limit = Number.isFinite(options.limit)
      ? Math.min(Math.max(0, Math.trunc(options.limit!)), this.maxQueryLimit)
      : this.maxQueryLimit;

    const conditions: string[] = [];
    const params: InValue[] = [];

    this.addInCondition(conditions, params, 'name', name, names);
    this.addInCondition(conditions, params, 'id', id, ids);

    if (search) {
      conditions.push('instr(lower(name), lower(?)) > 0');
      params.push(search);
    }

    if (!includeDisabled) {
      conditions.push('disabled = 0');
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const orderBy = `${this.toOrderByClause(sort)}, id ASC`;

    if (data === undefined) {
      const now = new Date();
      const stateParams: InValue[] = state === undefined ? [] : [now.getTime()];
      const stateValue: InValue[] = state === undefined ? [] : [state];
      const fromSql =
        state === undefined
          ? `${this.table} ${where}`
          : `(SELECT *, ${this.stateCaseSql()} AS _state FROM ${this.table} ${where}) WHERE _state = ?`;
      if (limit === 0) {
        const count = await exec(this.client, `SELECT COUNT(*) AS total FROM ${fromSql}`, [
          ...stateParams,
          ...params,
          ...stateValue,
        ]);
        return { jobs: [], total: num(count.rows[0]?.total) ?? 0 };
      }
      const page = await exec(
        this.client,
        `SELECT *, COUNT(*) OVER () AS total FROM ${fromSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
        [...stateParams, ...params, ...stateValue, limit, skip]
      );
      let total = num(page.rows[0]?.total) ?? 0;
      if (page.rows.length === 0) {
        // COUNT(*) OVER () only exists on returned rows; a page past the end has none.
        const count = await exec(this.client, `SELECT COUNT(*) AS total FROM ${fromSql}`, [
          ...stateParams,
          ...params,
          ...stateValue,
        ]);
        total = num(count.rows[0]?.total) ?? 0;
      }
      return {
        jobs: page.rows.map((row) => this.withState(this.rowToJob(row as unknown as SQLiteJobRow), now)),
        total,
      };
    }

    const now = new Date();
    const compare = this.createJobComparator(sort);
    const prefilter = dataFilterPrefilter(data);
    const scanConditions = [...conditions, ...prefilter.conditions];
    const scanWhere = scanConditions.length > 0 ? `WHERE ${scanConditions.join(' AND ')}` : '';
    const scanBaseParams = [...params, ...prefilter.params];
    // shortcut: buffers up to skip + limit whole rows, so a deep skip costs memory proportional
    // to skip; keep only sort keys and re-read the final page by id if that becomes a problem.
    const capacity = limit === 0 ? 0 : skip + limit;
    const best: JobParameters[] = [];
    let total = 0;
    let lastId: string | undefined;

    for (;;) {
      const keysetWhere = lastId === undefined ? scanWhere : `${scanWhere ? `${scanWhere} AND` : 'WHERE'} id > ?`;
      const scanParams = lastId === undefined ? scanBaseParams : [...scanBaseParams, lastId];
      const scanSql =
        state === undefined
          ? `SELECT * FROM ${this.table} ${keysetWhere} ORDER BY id ASC LIMIT ?`
          : `SELECT * FROM (SELECT *, ${this.stateCaseSql()} AS _state FROM ${this.table} ${keysetWhere}) WHERE _state = ? ORDER BY id ASC LIMIT ?`;
      const result = await exec(
        this.client,
        scanSql,
        state === undefined ? [...scanParams, QUERY_PAGE_SIZE] : [now.getTime(), ...scanParams, state, QUERY_PAGE_SIZE]
      );

      if (result.rows.length === 0) break;

      for (const row of result.rows) {
        const job = this.rowToJob(row as unknown as SQLiteJobRow);
        if (!jsonContains(job.data, data)) continue;
        total++;

        if (capacity === 0) continue;
        let low = 0;
        let high = best.length;
        while (low < high) {
          const mid = (low + high) >>> 1;
          if (compare(job, best[mid]) < 0) high = mid;
          else low = mid + 1;
        }
        if (low < capacity) {
          best.splice(low, 0, job);
          if (best.length > capacity) best.pop();
        }
      }

      lastId = String(result.rows[result.rows.length - 1].id);
      if (result.rows.length < QUERY_PAGE_SIZE) break;
    }

    return { jobs: best.slice(skip, skip + limit).map((job) => this.withState(job, now)), total };
  }

  private createJobComparator(sort?: JobsSort): (a: JobParameters, b: JobParameters) => number {
    const fields: Array<{ value: (job: JobParameters) => unknown; direction: SortDirection; nullsLast: boolean }> = [];
    const push = (
      value: (job: JobParameters) => unknown,
      direction: SortDirection | undefined,
      nullsLast = true
    ): void => {
      if (direction === undefined) return;
      fields.push({ value, direction, nullsLast });
    };

    push((job) => job.nextRunAt, sort?.nextRunAt);
    push((job) => job.lastRunAt, sort?.lastRunAt);
    push((job) => job.lastFinishedAt, sort?.lastFinishedAt);
    push((job) => job.priority, sort?.priority, false);
    push((job) => job.name, sort?.name, false);
    if (sort?.data !== undefined) push((job) => dataSortValue(job.data), sort.data);

    if (fields.length === 0) {
      push((job) => job.nextRunAt, this.sort.nextRunAt ?? 'asc');
      push((job) => job.priority, this.sort.priority ?? 'desc', false);
    }

    return (a, b) => {
      for (const field of fields) {
        const result = compareSortValues(field.value(a), field.value(b), field.direction, field.nullsLast);
        if (result !== 0) return result;
      }
      return compareSortValues(String(a._id), String(b._id), 'asc', false);
    };
  }

  private toOrderByClause(sort?: JobsSort): string {
    const parts: string[] = [];
    const push = (column: string, direction: SortDirection | undefined, nullsLast = true) => {
      if (direction === undefined) return;
      parts.push(`${column} ${direction === 'asc' ? 'ASC' : 'DESC'}${nullsLast ? ' NULLS LAST' : ''}`);
    };

    push('next_run_at', sort?.nextRunAt);
    push('last_run_at', sort?.lastRunAt);
    push('last_finished_at', sort?.lastFinishedAt);
    push('priority', sort?.priority, false);
    push('name', sort?.name, false);
    if (sort?.data !== undefined)
      parts.push(`json_extract(data, '$') ${sort.data === 'asc' ? 'ASC' : 'DESC'} NULLS LAST`);

    if (parts.length === 0) return this.defaultOrderBy();

    return parts.join(', ');
  }

  private defaultOrderBy(): string {
    const nextRunAt = this.sort.nextRunAt === 'desc' ? 'DESC' : 'ASC';
    const priority = this.sort.priority === 'asc' ? 'ASC' : 'DESC';
    return `next_run_at ${nextRunAt} NULLS LAST, priority ${priority}`;
  }

  // Mirrors Agenda's computeJobState plus the disabled -> 'paused' override in
  // withState(). Exactly one '?' placeholder (now): after the 'scheduled'
  // branch, any remaining non-null next_run_at is <= now, hence 'queued'.
  private stateCaseSql(): string {
    return `CASE WHEN disabled = 1 THEN 'paused'
      WHEN locked_at IS NOT NULL THEN 'running'
      WHEN failed_at IS NOT NULL AND (last_finished_at IS NULL OR failed_at >= last_finished_at) THEN 'failed'
      WHEN repeat_interval IS NOT NULL AND repeat_interval <> '' THEN 'repeating'
      WHEN next_run_at IS NOT NULL AND next_run_at > ? THEN 'scheduled'
      WHEN next_run_at IS NOT NULL THEN 'queued'
      ELSE 'completed' END`;
  }

  async getJobsOverview(): Promise<JobsOverview[]> {
    const result = await exec(
      this.client,
      `SELECT name,
        COUNT(*) AS total,
        SUM(CASE WHEN _state = 'paused' THEN 1 ELSE 0 END) AS paused,
        SUM(CASE WHEN _state = 'running' THEN 1 ELSE 0 END) AS running,
        SUM(CASE WHEN _state = 'scheduled' THEN 1 ELSE 0 END) AS scheduled,
        SUM(CASE WHEN _state = 'queued' THEN 1 ELSE 0 END) AS queued,
        SUM(CASE WHEN _state = 'completed' THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN _state = 'failed' THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN _state = 'repeating' THEN 1 ELSE 0 END) AS repeating
       FROM (SELECT name, ${this.stateCaseSql()} AS _state FROM ${this.table})
       GROUP BY name ORDER BY name ASC`,
      [Date.now()]
    );

    return result.rows.map((row) => ({
      name: String(row.name),
      total: num(row.total) ?? 0,
      running: num(row.running) ?? 0,
      scheduled: num(row.scheduled) ?? 0,
      queued: num(row.queued) ?? 0,
      completed: num(row.completed) ?? 0,
      failed: num(row.failed) ?? 0,
      repeating: num(row.repeating) ?? 0,
      paused: num(row.paused) ?? 0,
    }));
  }

  async getDistinctJobNames(): Promise<string[]> {
    const result = await exec(this.client, `SELECT DISTINCT name FROM ${this.table} ORDER BY name`);
    return result.rows.map((row) => String(row.name));
  }

  async getQueueSize(): Promise<number> {
    const result = await exec(
      this.client,
      `SELECT COUNT(*) as count FROM ${this.table} WHERE next_run_at IS NOT NULL AND next_run_at < ?`,
      [Date.now()]
    );
    return num(result.rows[0]?.count) ?? 0;
  }

  async removeJobs(options: RemoveJobsOptions): Promise<number> {
    return this.applyRemoval(options, 'DELETE');
  }

  async disableJobs(options: RemoveJobsOptions): Promise<number> {
    return this.applyRemoval(options, 'DISABLE');
  }

  async enableJobs(options: RemoveJobsOptions): Promise<number> {
    return this.applyRemoval(options, 'ENABLE');
  }

  async purgeAllJobs(): Promise<number> {
    const result = await exec(this.client, `DELETE FROM ${this.table}`);
    return result.rowsAffected;
  }

  private async applyRemoval(options: RemoveJobsOptions, mode: 'DELETE' | 'DISABLE' | 'ENABLE'): Promise<number> {
    const { conditions, params, hasCriteria } = this.buildRemoveWhere(options);
    if (!hasCriteria) return 0;

    const sqlUpdate =
      mode === 'DELETE' ? 'DELETE' : `UPDATE ${this.table} SET disabled = ${mode === 'DISABLE' ? 1 : 0}`;
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    if (options.data === undefined) {
      const sql = mode === 'DELETE' ? `DELETE FROM ${this.table} ${where}` : `${sqlUpdate} ${where}`;
      const result = await exec(this.client, sql, params);
      return result.rowsAffected;
    }

    let affected = 0;
    let lastId: string | null = null;

    for (;;) {
      const scanConditions = [...conditions];
      const scanParams = [...params];
      if (lastId !== null) {
        scanConditions.push('id > ?');
        scanParams.push(lastId);
      }

      const scanWhere = scanConditions.length > 0 ? `WHERE ${scanConditions.join(' AND ')}` : '';
      const rows = await exec(this.client, `SELECT id, data FROM ${this.table} ${scanWhere} ORDER BY id ASC LIMIT ?`, [
        ...scanParams,
        QUERY_PAGE_SIZE,
      ]);

      if (rows.rows.length === 0) break;
      lastId = String(rows.rows[rows.rows.length - 1].id);

      const ids = rows.rows
        .filter((row) => jsonContains(parseJson(row.data === null ? null : String(row.data)), options.data))
        .map((row) => String(row.id));

      for (const part of chunk(ids, 500)) {
        const placeholders = part.map(() => '?').join(',');
        const sql =
          mode === 'DELETE'
            ? `DELETE FROM ${this.table} WHERE id IN (${placeholders})`
            : `${sqlUpdate} WHERE id IN (${placeholders})`;
        const result = await exec(this.client, sql, part);
        affected += result.rowsAffected;
      }

      if (rows.rows.length < QUERY_PAGE_SIZE) break;
    }

    return affected;
  }

  private buildRemoveWhere(options: RemoveJobsOptions): {
    conditions: string[];
    params: InValue[];
    hasCriteria: boolean;
  } {
    const conditions: string[] = [];
    const params: InValue[] = [];
    let hasCriteria = false;

    // Every present filter must match (AND). An empty ids/names array matches
    // nothing; it must not be skipped because another filter is present.
    if (options.id !== undefined) {
      conditions.push('id = ?');
      params.push(options.id.toString());
      hasCriteria = true;
    }
    if (options.ids !== undefined) {
      if (options.ids.length === 0) {
        conditions.push('1 = 0');
      } else {
        conditions.push(`id IN (${options.ids.map(() => '?').join(',')})`);
        params.push(...options.ids.map((id) => id.toString()));
      }
      hasCriteria = true;
    }

    if (options.name !== undefined) {
      conditions.push('name = ?');
      params.push(options.name);
      hasCriteria = true;
    }
    if (options.names !== undefined) {
      if (options.names.length === 0) {
        conditions.push('1 = 0');
      } else {
        conditions.push(`name IN (${options.names.map(() => '?').join(',')})`);
        params.push(...options.names);
      }
      hasCriteria = true;
    }
    if (options.notNames && options.notNames.length > 0) {
      conditions.push(`name NOT IN (${options.notNames.map(() => '?').join(',')})`);
      params.push(...options.notNames);
      hasCriteria = true;
    }

    // Empty-object data matches every row (vacuous containment), so alone it
    // is no criteria at all: the guard above must not let it purge/disable all.
    // With other criteria it still applies as a filter in the scan below.
    if (options.data !== undefined && !(isRecord(options.data) && Object.keys(options.data).length === 0)) {
      hasCriteria = true;
    }

    return { conditions, params, hasCriteria };
  }

  async saveJobState(job: JobParameters, options: JobRepositoryOptions | undefined): Promise<void> {
    if (!job._id) throw new Error('Cannot save job state without job ID');

    const result = await exec(
      this.client,
      `UPDATE ${this.table}
       SET locked_at = ?,
           next_run_at = ?,
           last_run_at = ?,
           progress = ?,
           fail_reason = ?,
           fail_count = ?,
           failed_at = ?,
           last_finished_at = ?,
           last_modified_by = ?,
           updated_at = ?
       WHERE id = ? AND name = ?`,
      [
        toMs(job.lockedAt),
        toMs(job.nextRunAt),
        toMs(job.lastRunAt),
        job.progress ?? null,
        this.failReasonForStorage(job.failReason),
        job.failCount ?? null,
        toMs(job.failedAt),
        toMs(job.lastFinishedAt),
        options?.lastModifiedBy ?? null,
        Date.now(),
        job._id.toString(),
        job.name,
      ]
    );

    if (result.rowsAffected !== 1) {
      throw new Error(`job ${job._id} (name: ${job.name}) no longer exists in the database and cannot be updated`);
    }
  }

  async unlockJob(job: JobParameters): Promise<void> {
    if (!job._id) return;
    await exec(this.client, `UPDATE ${this.table} SET locked_at = NULL, updated_at = ? WHERE id = ?`, [
      Date.now(),
      job._id.toString(),
    ]);
  }

  async unlockJobs(jobIds: (JobId | string)[]): Promise<void> {
    if (jobIds.length === 0) return;
    const ids = jobIds.map((id) => id.toString());
    for (const part of chunk(ids, 500)) {
      await exec(
        this.client,
        `UPDATE ${this.table} SET locked_at = NULL, updated_at = ? WHERE id IN (${part.map(() => '?').join(',')})`,
        [Date.now(), ...part]
      );
    }
  }

  private async releaseClaim(id: string): Promise<void> {
    try {
      await exec(this.client, `UPDATE ${this.table} SET locked_at = NULL, updated_at = ? WHERE id = ?`, [
        Date.now(),
        id,
      ]);
    } catch {
      // A failed cleanup must not mask the conversion error that caused it.
    }
  }

  async lockJob(job: JobParameters, options: JobRepositoryOptions | undefined): Promise<JobParameters | undefined> {
    if (!job._id) return undefined;

    const orderBy = this.defaultOrderBy();
    const nextRunAt = toMs(job.nextRunAt);
    const result = await exec(
      this.client,
      `UPDATE ${this.table}
       SET locked_at = ?, last_modified_by = ?, updated_at = ?
       WHERE id = (
         SELECT id FROM ${this.table}
         WHERE id = ? AND name = ? AND locked_at IS NULL AND next_run_at IS ? AND disabled = 0
         ORDER BY ${orderBy}
         LIMIT 1
       )
         AND name = ?
         AND locked_at IS NULL
         AND next_run_at IS ?
         AND disabled = 0
       RETURNING *`,
      [
        Date.now(),
        options?.lastModifiedBy ?? null,
        Date.now(),
        job._id.toString(),
        job.name,
        nextRunAt,
        job.name,
        nextRunAt,
      ]
    );

    if (result.rows.length === 0) return undefined;
    try {
      return this.rowToJob(result.rows[0] as unknown as SQLiteJobRow);
    } catch (error) {
      await this.releaseClaim(String(result.rows[0].id));
      throw error;
    }
  }

  async getNextJobToRun(
    jobName: string,
    nextScanAt: Date,
    lockDeadline: Date,
    now: Date | undefined,
    options: JobRepositoryOptions | undefined
  ): Promise<JobParameters | undefined> {
    const lockTime = (now ?? new Date()).getTime();
    const nextScanMs = nextScanAt.getTime();
    const lockDeadlineMs = lockDeadline.getTime();
    const orderBy = this.defaultOrderBy();
    const runnable = '(locked_at IS NULL AND next_run_at IS NOT NULL AND next_run_at <= ?) OR locked_at <= ?';

    const result = await exec(
      this.client,
      `UPDATE ${this.table}
       SET locked_at = ?, last_modified_by = ?, updated_at = ?
       WHERE id = (
         SELECT id FROM ${this.table}
         WHERE name = ? AND disabled = 0 AND (${runnable})
         ORDER BY ${orderBy}
         LIMIT 1
       )
         AND name = ?
         AND disabled = 0
         AND (${runnable})
       RETURNING *`,
      [
        lockTime,
        options?.lastModifiedBy ?? null,
        lockTime,
        jobName,
        nextScanMs,
        lockDeadlineMs,
        jobName,
        nextScanMs,
        lockDeadlineMs,
      ]
    );

    if (result.rows.length === 0) return undefined;
    try {
      return this.rowToJob(result.rows[0] as unknown as SQLiteJobRow);
    } catch (error) {
      await this.releaseClaim(String(result.rows[0].id));
      throw error;
    }
  }

  async saveJob<DATA = unknown>(
    job: JobParameters<DATA>,
    options: JobRepositoryOptions | undefined
  ): Promise<JobParameters<DATA>> {
    const { _id, unique, uniqueOpts, ...props } = job;
    const lastModifiedBy = options?.lastModifiedBy ?? null;

    if (_id) {
      const row = await this.updateJobById(this.client, _id.toString(), props, lastModifiedBy);
      if (row) return this.rowToJob<DATA>(row);
      return job;
    }

    if (props.type === 'single') {
      const row = await this.saveSingle(this.client, props, lastModifiedBy);
      return this.rowToJob<DATA>(row);
    }

    if (unique) {
      return this.saveWithUnique(props, unique, uniqueOpts, lastModifiedBy);
    }

    const row = await this.insertJob(this.client, props, lastModifiedBy);
    return this.rowToJob<DATA>(row);
  }

  // Bind value for one save column. next_run_at/debounce_started_at may be
  // computed per path (debounce), so they come from the context, not props.
  private jobUpdateValue<DATA>(
    column: string,
    props: Omit<JobParameters<DATA>, '_id' | 'unique' | 'uniqueOpts'>,
    ctx: JobSaveColumnContext
  ): InValue {
    switch (column) {
      case 'name':
        return props.name;
      case 'priority':
        return props.priority;
      case 'next_run_at':
        return ctx.nextRunAt;
      case 'type':
        return props.type;
      case 'repeat_timezone':
        return props.repeatTimezone ?? null;
      case 'repeat_interval':
        return props.repeatInterval ?? null;
      case 'data':
        return JSON.stringify(props.data ?? null);
      case 'repeat_at':
        return props.repeatAt ?? null;
      case 'disabled':
        return props.disabled === undefined ? null : props.disabled ? 1 : 0;
      case 'fork':
        return props.fork === undefined ? null : props.fork ? 1 : 0;
      case 'fail_reason':
        return this.failReasonForStorage(props.failReason);
      case 'fail_count':
        return props.failCount ?? null;
      case 'failed_at':
        return toMs(props.failedAt);
      case 'locked_at':
        return toMs(props.lockedAt);
      case 'last_run_at':
        return toMs(props.lastRunAt);
      case 'last_finished_at':
        return toMs(props.lastFinishedAt);
      case 'progress':
        return props.progress ?? null;
      case 'debounce_started_at':
        return ctx.debounceStartedAt;
      case 'last_modified_by':
        return ctx.lastModifiedBy;
      case 'start_date':
        return toMs(props.startDate);
      case 'end_date':
        return toMs(props.endDate);
      case 'skip_days':
        return props.skipDays ? JSON.stringify(props.skipDays) : null;
      case 'updated_at':
        return ctx.now;
      default:
        throw new Error(`Unknown job save column: ${column}`);
    }
  }

  private buildParamUpdateSet<DATA>(
    path: 'byId' | 'unique',
    order: readonly string[],
    props: Omit<JobParameters<DATA>, '_id' | 'unique' | 'uniqueOpts'>,
    ctx: JobSaveColumnContext
  ): { setSql: string; params: InValue[] } {
    const fragments: string[] = [];
    const params: InValue[] = [];
    for (const column of order) {
      const mode = JOB_SAVE_COLUMNS[column]?.[path];
      if (mode === undefined) throw new Error(`No ${path} mode for job save column: ${column}`);
      fragments.push(mode === 'set' ? `${column} = ?` : `${column} = COALESCE(?,${column})`);
      params.push(this.jobUpdateValue(column, props, ctx));
    }
    return { setSql: fragments.join(', '), params };
  }

  private buildExcludedUpdateSet<DATA>(
    props: Omit<JobParameters<DATA>, '_id' | 'unique' | 'uniqueOpts'>,
    ctx: JobSaveColumnContext,
    nextRunAtSql: string
  ): { setSql: string; extraParams: InValue[] } {
    const fragments: string[] = [];
    const extraParams: InValue[] = [];
    for (const column of JOB_UPDATE_SINGLE_ORDER) {
      const mode = JOB_SAVE_COLUMNS[column]?.single;
      if (mode === undefined) throw new Error(`No single mode for job save column: ${column}`);
      if (mode === 'nextRunAt') {
        fragments.push(`${column} = ${nextRunAtSql}`);
      } else if (mode === 'excluded') {
        fragments.push(`${column} = excluded.${column}`);
      } else if (mode === 'coalesceExcluded') {
        fragments.push(`${column} = COALESCE(excluded.${column},${this.table}.${column})`);
      } else {
        fragments.push(`${column} = COALESCE(?, ${this.table}.${column})`);
        extraParams.push(this.jobUpdateValue(column, props, ctx));
      }
    }
    return { setSql: fragments.join(', '), extraParams };
  }

  private async updateJobById<DATA>(
    executor: SQLiteExecutor,
    id: string,
    props: Omit<JobParameters<DATA>, '_id' | 'unique' | 'uniqueOpts'>,
    lastModifiedBy: string | null
  ): Promise<SQLiteJobRow | undefined> {
    const { setSql, params } = this.buildParamUpdateSet('byId', JOB_UPDATE_BY_ID_ORDER, props, {
      nextRunAt: toMs(props.nextRunAt),
      debounceStartedAt: toMs(props.debounceStartedAt),
      lastModifiedBy,
      now: Date.now(),
    });
    const result = await exec(executor, `UPDATE ${this.table} SET ${setSql} WHERE id = ? RETURNING *`, [...params, id]);
    return result.rows[0] as unknown as SQLiteJobRow | undefined;
  }

  // Values in JOB_INSERT_COLUMNS order, shared by every insert path.
  private jobInsertValues<DATA>(
    props: Omit<JobParameters<DATA>, '_id' | 'unique' | 'uniqueOpts'>,
    id: string,
    now: number,
    nextRunAt: number | null,
    debounceStartedAt: number | null,
    lastModifiedBy: string | null
  ): InValue[] {
    return [
      id,
      props.name,
      props.priority,
      nextRunAt,
      props.type,
      props.repeatTimezone ?? null,
      props.repeatInterval ?? null,
      JSON.stringify(props.data ?? null),
      props.repeatAt ?? null,
      props.disabled ? 1 : 0,
      props.fork ? 1 : 0,
      lastModifiedBy,
      toMs(props.startDate),
      toMs(props.endDate),
      props.skipDays ? JSON.stringify(props.skipDays) : null,
      this.failReasonForStorage(props.failReason),
      props.failCount ?? null,
      toMs(props.failedAt),
      toMs(props.lockedAt),
      toMs(props.lastRunAt),
      toMs(props.lastFinishedAt),
      props.progress ?? null,
      debounceStartedAt,
      now,
      now,
    ];
  }

  private async saveSingle<DATA>(
    executor: SQLiteExecutor,
    props: Omit<JobParameters<DATA>, '_id' | 'unique' | 'uniqueOpts'>,
    lastModifiedBy: string | null
  ): Promise<SQLiteJobRow> {
    const now = Date.now();
    const shouldProtectNextRunAt =
      props.nextRunAt !== null && props.nextRunAt !== undefined && toMs(props.nextRunAt)! <= now;
    const nextRunAtSQL = shouldProtectNextRunAt
      ? `COALESCE(${this.table}.next_run_at, excluded.next_run_at)`
      : 'excluded.next_run_at';

    const values = this.jobInsertValues(
      props,
      randomUUID(),
      now,
      toMs(props.nextRunAt),
      toMs(props.debounceStartedAt),
      lastModifiedBy
    );
    const { setSql, extraParams } = this.buildExcludedUpdateSet(
      props,
      {
        nextRunAt: toMs(props.nextRunAt),
        debounceStartedAt: toMs(props.debounceStartedAt),
        lastModifiedBy,
        now,
      },
      nextRunAtSQL
    );
    const result = await exec(
      executor,
      `INSERT INTO ${this.table} (${JOB_INSERT_COLUMNS}) VALUES (${values.map(() => '?').join(', ')})
       ON CONFLICT(name) WHERE type = 'single'
       DO UPDATE SET ${setSql}
       RETURNING *`,
      [...values, ...extraParams]
    );

    return result.rows[0] as unknown as SQLiteJobRow;
  }

  private async insertJob<DATA>(
    executor: SQLiteExecutor,
    props: Omit<JobParameters<DATA>, '_id' | 'unique' | 'uniqueOpts'>,
    lastModifiedBy: string | null
  ): Promise<SQLiteJobRow> {
    const now = Date.now();
    const values = this.jobInsertValues(
      props,
      randomUUID(),
      now,
      toMs(props.nextRunAt),
      toMs(props.debounceStartedAt),
      lastModifiedBy
    );
    const result = await exec(
      executor,
      `INSERT INTO ${this.table} (${JOB_INSERT_COLUMNS}) VALUES (${values.map(() => '?').join(', ')}) RETURNING *`,
      values
    );

    return result.rows[0] as unknown as SQLiteJobRow;
  }

  private async saveWithUnique<DATA>(
    props: Omit<JobParameters<DATA>, '_id' | 'unique' | 'uniqueOpts'>,
    unique: Record<string, unknown>,
    uniqueOpts: UniqueOpts | undefined,
    lastModifiedBy: string | null
  ): Promise<JobParameters<DATA>> {
    const tx = await this.client.transaction('write');
    try {
      const existing = await this.findUnique(tx, props.name, unique);
      if (existing) {
        if (uniqueOpts?.insertOnly && !uniqueOpts.debounce) {
          await tx.commit();
          return this.rowToJob<DATA>(existing);
        }

        const updated = await this.updateUnique(tx, existing, props, uniqueOpts?.debounce, lastModifiedBy);
        await tx.commit();
        return this.rowToJob<DATA>(updated);
      }

      const row = await this.insertUnique(tx, props, uniqueOpts?.debounce, lastModifiedBy);
      await tx.commit();
      return this.rowToJob<DATA>(row);
    } catch (error) {
      try {
        await tx.rollback();
      } catch {
        // rollback failed; preserve original error
      }
      throw error;
    } finally {
      tx.close();
    }
  }

  private async findUnique(
    executor: SQLiteExecutor,
    name: string,
    unique: Record<string, unknown>
  ): Promise<SQLiteJobRow | undefined> {
    const { conditions, params } = this.buildUniqueWhere(name, unique);
    const result = await exec(
      executor,
      `SELECT * FROM ${this.table} WHERE ${conditions.join(' AND ')} LIMIT 1`,
      params
    );
    return result.rows[0] as unknown as SQLiteJobRow | undefined;
  }

  private buildUniqueWhere(name: string, unique: Record<string, unknown>): { conditions: string[]; params: InValue[] } {
    const conditions = ['name = ?'];
    const params: InValue[] = [name];

    for (const [key, value] of Object.entries(unique)) {
      if (key.startsWith('data.')) {
        const dataPath = key.substring(5);
        if (value === null || value === undefined) {
          conditions.push('json_extract(data, ?) IS NULL');
          params.push(`$.${dataPath}`);
        } else {
          conditions.push('json_extract(data, ?) = ?');
          params.push(`$.${dataPath}`);
          params.push(uniqueValueForJsonExtract(value));
        }
      } else {
        const columnName = camelToSnake(key);
        if (!UNIQUE_QUERYABLE_COLUMNS.has(columnName)) {
          throw new Error(`Invalid unique constraint field: "${key}"`);
        }
        if (value === null || value === undefined) {
          conditions.push(`${columnName} IS NULL`);
        } else {
          conditions.push(`${columnName} = ?`);
          params.push(toBindable(value));
        }
      }
    }

    return { conditions, params };
  }

  private async updateUnique<DATA>(
    executor: SQLiteExecutor,
    existing: SQLiteJobRow,
    props: Omit<JobParameters<DATA>, '_id' | 'unique' | 'uniqueOpts'>,
    debounce: DebounceOptions | undefined,
    lastModifiedBy: string | null
  ): Promise<SQLiteJobRow> {
    const now = new Date();
    let nextRunAt = toMs(props.nextRunAt);
    let debounceStartedAt: number | null = null;

    if (debounce) {
      const existingDebounceStartedAt = num(existing.debounce_started_at) ?? now.getTime();
      const timeSinceStart = now.getTime() - existingDebounceStartedAt;

      if (debounce.strategy === 'leading') {
        if (timeSinceStart >= debounce.delay) {
          nextRunAt = now.getTime();
          debounceStartedAt = now.getTime();
        } else {
          nextRunAt = num(existing.next_run_at);
          debounceStartedAt = existingDebounceStartedAt;
        }
      } else {
        if (debounce.maxWait && timeSinceStart >= debounce.maxWait) {
          nextRunAt = now.getTime();
          debounceStartedAt = null;
        } else {
          nextRunAt = now.getTime() + debounce.delay;
          if (debounce.maxWait) {
            const deadline = existingDebounceStartedAt + debounce.maxWait;
            if (nextRunAt > deadline) nextRunAt = deadline;
          }
          debounceStartedAt = existingDebounceStartedAt;
        }
      }
    }

    const { setSql, params } = this.buildParamUpdateSet('unique', JOB_UPDATE_UNIQUE_ORDER, props, {
      nextRunAt,
      debounceStartedAt,
      lastModifiedBy,
      now: Date.now(),
    });
    const result = await exec(executor, `UPDATE ${this.table} SET ${setSql} WHERE id = ? RETURNING *`, [
      ...params,
      existing.id,
    ]);

    return result.rows[0] as unknown as SQLiteJobRow;
  }

  private async insertUnique<DATA>(
    executor: SQLiteExecutor,
    props: Omit<JobParameters<DATA>, '_id' | 'unique' | 'uniqueOpts'>,
    debounce: DebounceOptions | undefined,
    lastModifiedBy: string | null
  ): Promise<SQLiteJobRow> {
    const now = Date.now();
    let nextRunAt = toMs(props.nextRunAt);
    let debounceStartedAt: number | null = null;

    if (debounce) {
      debounceStartedAt = now;
      if (debounce.strategy === 'leading') {
        // keep original nextRunAt
      } else {
        nextRunAt = now + (debounce.maxWait ? Math.min(debounce.delay, debounce.maxWait) : debounce.delay);
      }
    }

    const values = this.jobInsertValues(props, randomUUID(), now, nextRunAt, debounceStartedAt, lastModifiedBy);
    const result = await exec(
      executor,
      `INSERT INTO ${this.table} (${JOB_INSERT_COLUMNS}) VALUES (${values.map(() => '?').join(', ')}) RETURNING *`,
      values
    );

    return result.rows[0] as unknown as SQLiteJobRow;
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

export type { JobParameters, JobRepositoryOptions, JobRepository, RemoveJobsOptions };
