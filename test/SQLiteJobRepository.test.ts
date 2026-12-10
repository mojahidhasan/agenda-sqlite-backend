import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@libsql/client';
import type { JobParameters, JobsSort } from 'agenda';
import { SQLiteJobRepository } from '../src/SQLiteJobRepository.js';
import { getUpdateTimestampTriggerSQL } from '../src/schema.js';
import { mockSQLite } from '../src/testing.js';
import type { IMockSQLite } from '../src/testing.js';

function makeJob(overrides: Partial<JobParameters> = {}): JobParameters {
  return {
    name: 'test-job',
    priority: 0,
    nextRunAt: new Date('2026-01-01T00:00:00.000Z'),
    type: 'normal',
    data: { hello: 'world' },
    ...overrides,
  };
}

describe('SQLiteJobRepository', () => {
  let sqlite: IMockSQLite;
  let repository: SQLiteJobRepository;

  beforeEach(async () => {
    sqlite = await mockSQLite();
    repository = new SQLiteJobRepository({ client: sqlite.client, tableName: 'agenda_jobs', ensureSchema: true });
    await repository.connect();
  });

  afterEach(async () => {
    await sqlite.disconnect();
  });

  it('saves and reads every persisted job field', async () => {
    const job = makeJob({
      name: 'full',
      priority: 5,
      nextRunAt: new Date('2026-02-02T00:00:00.000Z'),
      lockedAt: new Date('2026-02-01T00:00:00.000Z'),
      lastFinishedAt: new Date('2026-01-31T00:00:00.000Z'),
      failedAt: new Date('2026-01-30T00:00:00.000Z'),
      failCount: 2,
      failReason: 'boom',
      repeatTimezone: 'UTC',
      lastRunAt: new Date('2026-01-29T00:00:00.000Z'),
      repeatInterval: '5 minutes',
      data: { userId: 1, nested: { ok: true }, list: [1, 2] },
      repeatAt: 'every 5 minutes',
      disabled: true,
      progress: 42,
      fork: true,
      lastModifiedBy: 'tester',
      debounceStartedAt: new Date('2026-01-28T00:00:00.000Z'),
      startDate: new Date('2026-01-01T00:00:00.000Z'),
      endDate: new Date('2026-12-31T00:00:00.000Z'),
      skipDays: [0, 6],
      unique: { 'data.userId': 1 },
      uniqueOpts: { insertOnly: true },
    });

    const saved = await repository.saveJob(job, { lastModifiedBy: 'tester' });
    expect(saved._id).toBeDefined();

    const loaded = await repository.getJobById(saved._id!.toString());
    expect(loaded).not.toBeNull();
    expect(loaded!.name).toBe('full');
    expect(loaded!.priority).toBe(5);
    expect(loaded!.data).toEqual(job.data);
    expect(loaded!.disabled).toBe(true);
    expect(loaded!.progress).toBe(42);
    expect(loaded!.fork).toBe(true);
    expect(loaded!.repeatInterval).toBe('5 minutes');
    expect(loaded!.repeatAt).toBe('every 5 minutes');
    expect(loaded!.repeatTimezone).toBe('UTC');
    expect(loaded!.failCount).toBe(2);
    expect(loaded!.failReason).toBe('boom');
    expect(loaded!.skipDays).toEqual([0, 6]);
    expect(loaded!.lastModifiedBy).toBe('tester');
    expect(loaded!.unique).toBeUndefined();
    expect(loaded!.uniqueOpts).toBeUndefined();
  });

  it('queryJobs filters, sorts, paginates, and computes paused state', async () => {
    await repository.saveJob(
      makeJob({ name: 'a', nextRunAt: new Date('2026-01-01T00:00:00.000Z'), data: { kind: 'x', n: 1 } }),
      undefined
    );
    await repository.saveJob(
      makeJob({
        name: 'b',
        nextRunAt: new Date('2026-01-02T00:00:00.000Z'),
        disabled: true,
        data: { kind: 'x', n: 2 },
      }),
      undefined
    );
    await repository.saveJob(
      makeJob({ name: 'c', nextRunAt: new Date('2026-01-03T00:00:00.000Z'), data: { kind: 'y' } }),
      undefined
    );

    const result = await repository.queryJobs({
      data: { kind: 'x' },
      includeDisabled: true,
      sort: { nextRunAt: 'asc' },
      skip: 1,
      limit: 1,
    });
    expect(result.total).toBe(2);
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0].name).toBe('b');

    const paused = await repository.queryJobs({ state: 'paused' });
    expect(paused.jobs.map((job) => job.name)).toEqual(['b']);

    const noDisabled = await repository.queryJobs({ includeDisabled: false });
    expect(noDisabled.jobs.map((job) => job.name).sort()).toEqual(['a', 'c']);
  });

  it('caps query limits and scans across internal pages', async () => {
    for (let index = 0; index < 501; index++) {
      await repository.saveJob(makeJob({ name: `page-${index}`, nextRunAt: new Date(Date.now() + index) }), undefined);
    }

    const capped = new SQLiteJobRepository({ client: sqlite.client, tableName: 'agenda_jobs', maxQueryLimit: 2 });
    const result = await capped.queryJobs({ limit: 10000, data: { hello: 'world' }, sort: { nextRunAt: 'asc' } });
    expect(result.total).toBe(501);
    expect(result.jobs).toHaveLength(2);
  });

  it('returns no jobs for non-positive limits but keeps the total', async () => {
    await repository.saveJob(makeJob({ name: 'lim' }), undefined);
    expect(await repository.queryJobs({ name: 'lim', limit: 0 })).toEqual({ jobs: [], total: 1 });
    expect(await repository.queryJobs({ name: 'lim', limit: -5 })).toEqual({ jobs: [], total: 1 });

    await repository.saveJob(makeJob({ name: 'lim', data: { tag: 'x' } }), undefined);
    await repository.saveJob(makeJob({ name: 'lim', data: { tag: 'x' } }), undefined);
    expect(await repository.queryJobs({ name: 'lim', data: { tag: 'x' }, limit: 0 })).toEqual({ jobs: [], total: 2 });
  });

  it('scans data filters once without offset re-reads', async () => {
    for (let index = 0; index < 1200; index++) {
      await repository.saveJob(
        makeJob({ name: `scan-${index}`, nextRunAt: new Date(index), data: { tag: 'x' } }),
        undefined
      );
    }
    let pageRows = 0;
    let keysetPages = 0;
    const base = sqlite.client;
    const wrapped = {
      protocol: base.protocol,
      execute: async (statement: { sql: string; args?: never[] } | string) => {
        const sql = typeof statement === 'string' ? statement : statement.sql;
        const result = await base.execute(statement as never);
        if (sql.includes('agenda_jobs') && sql.includes('LIMIT ?') && !sql.includes('COUNT(')) {
          if (sql.includes('id > ?')) keysetPages++;
          // OFFSET pages re-walk every earlier row, so count rows visited, not just returned.
          const args = typeof statement === 'string' ? [] : (statement.args ?? []);
          const offset = sql.includes('OFFSET') ? Number(args[args.length - 1]) : 0;
          pageRows += offset + result.rows.length;
        }
        return result;
      },
    } as unknown as Client;
    const repo = new SQLiteJobRepository({ client: wrapped, ensureSchema: false });
    const result = await repo.queryJobs({ data: { tag: 'x' }, search: 'scan-', limit: 5, sort: { nextRunAt: 'desc' } });
    expect(result.total).toBe(1200);
    expect(result.jobs.map((job) => job.name)).toEqual([
      'scan-1199',
      'scan-1198',
      'scan-1197',
      'scan-1196',
      'scan-1195',
    ]);
    expect(keysetPages).toBe(2); // 1200 rows: pages of 500, 500, 200; the last two use `where AND id > ?`
    expect(pageRows).toBe(1200); // every row visited exactly once
  });

  it('prefilters simple scalar data filters in SQL and still verifies containment in JS', async () => {
    const seeds: Array<{ name: string; data: unknown }> = [
      { name: 'match', data: { x: 1, flag: true } },
      { name: 'two', data: { x: 2, flag: true } },
      { name: 'missing', data: { y: 1 } },
      { name: 'null-x', data: { x: null, flag: false } },
      { name: 'string-x', data: { x: '1', flag: 1 } },
      { name: 'bool-x', data: { x: true, flag: 1 } },
      { name: 'nested-match', data: { nested: { value: 1 } } },
      { name: 'dotted', data: { 'x.y': 1 } },
    ];
    for (const [index, seed] of seeds.entries()) {
      await repository.saveJob(
        makeJob({ name: seed.name, data: seed.data, nextRunAt: new Date(1000 * (index + 1)) }),
        undefined
      );
    }

    const statements: string[] = [];
    const base = sqlite.client;
    const wrapped = {
      protocol: base.protocol,
      execute: async (statement: string | { sql: string }) => {
        statements.push(typeof statement === 'string' ? statement : statement.sql);
        return base.execute(statement as never);
      },
    } as unknown as Client;
    const repo = new SQLiteJobRepository({ client: wrapped, tableName: 'agenda_jobs', ensureSchema: false });
    const scanSql = () => statements.join('\n');

    statements.length = 0;
    const byX = await repo.queryJobs({ data: { x: 1 }, sort: { nextRunAt: 'asc' } });
    expect(byX.total).toBe(1);
    expect(byX.jobs.map((job) => job.name)).toEqual(['match']);
    expect(scanSql()).toContain('json_extract(data');

    statements.length = 0;
    const nullX = await repo.queryJobs({ data: { x: null }, sort: { nextRunAt: 'asc' } });
    // The IS NULL prefilter also admits the missing-x row; the JS check rejects it.
    expect(nullX.jobs.map((job) => job.name)).toEqual(['null-x']);
    expect(scanSql()).toContain('json_extract(data');

    const byFlag = await repo.queryJobs({ data: { flag: true }, sort: { nextRunAt: 'asc' } });
    // Boolean true maps to 1 in SQL, admitting numeric flag rows; JS rejects them.
    expect(byFlag.jobs.map((job) => job.name)).toEqual(['match', 'two']);

    statements.length = 0;
    const nested = await repo.queryJobs({ data: { nested: { value: 1 } } });
    expect(nested.jobs.map((job) => job.name)).toEqual(['nested-match']);
    expect(scanSql()).not.toContain('json_extract(data');

    statements.length = 0;
    const dotted = await repo.queryJobs({ data: { 'x.y': 1 } });
    expect(dotted.jobs.map((job) => job.name)).toEqual(['dotted']);
    expect(scanSql()).not.toContain('json_extract(data');
  });

  it('prefilters data filters inside the state scan', async () => {
    await repository.saveJob(
      makeJob({ name: 'queued-match', nextRunAt: new Date(Date.now() - 1000), data: { x: 1 } }),
      undefined
    );
    await repository.saveJob(
      makeJob({ name: 'queued-other', nextRunAt: new Date(Date.now() - 1000), data: { x: 2 } }),
      undefined
    );
    await repository.saveJob(
      makeJob({ name: 'scheduled-match', nextRunAt: new Date(Date.now() + 60_000), data: { x: 1 } }),
      undefined
    );

    const statements: string[] = [];
    const base = sqlite.client;
    const wrapped = {
      protocol: base.protocol,
      execute: async (statement: string | { sql: string }) => {
        statements.push(typeof statement === 'string' ? statement : statement.sql);
        return base.execute(statement as never);
      },
    } as unknown as Client;
    const repo = new SQLiteJobRepository({ client: wrapped, tableName: 'agenda_jobs', ensureSchema: false });

    const result = await repo.queryJobs({ state: 'queued', data: { x: 1 } });
    expect(result.total).toBe(1);
    expect(result.jobs.map((job) => job.name)).toEqual(['queued-match']);
    expect(statements.join('\n')).toContain('json_extract(data');
  });

  it('keeps data-filtered order identical to the SQL path for every sort', async () => {
    const seeds = [
      { id: 'id-0', name: 'delta', nextRunAt: 2, lastRunAt: 1, lastFinishedAt: 3, priority: 1, data: { k: 2 } },
      { id: 'id-1', name: 'alpha', nextRunAt: 1, lastRunAt: null, lastFinishedAt: 1, priority: 1, data: { k: 1 } },
      { id: 'id-2', name: 'echo', nextRunAt: 2, lastRunAt: 2, lastFinishedAt: null, priority: 0, data: { k: 4 } },
      { id: 'id-3', name: 'bravo', nextRunAt: 1, lastRunAt: 2, lastFinishedAt: 2, priority: 2, data: { k: 3 } },
      { id: 'id-4', name: 'charlie', nextRunAt: null, lastRunAt: null, lastFinishedAt: 2, priority: 2, data: { k: 6 } },
      { id: 'id-5', name: 'foxtrot', nextRunAt: 3, lastRunAt: 1, lastFinishedAt: null, priority: 0, data: { k: 5 } },
      { id: 'id-6', name: 'golf', nextRunAt: null, lastRunAt: 3, lastFinishedAt: 1, priority: 1, data: { k: 8 } },
      { id: 'id-7', name: 'hotel', nextRunAt: 3, lastRunAt: null, lastFinishedAt: null, priority: 0, data: { k: 7 } },
      { id: 'id-8', name: '！', nextRunAt: 4, lastRunAt: 1, lastFinishedAt: 1, priority: 0, data: { k: 9 } },
      { id: 'id-9', name: '😀', nextRunAt: 4, lastRunAt: 1, lastFinishedAt: 1, priority: 0, data: { k: 10 } },
      { id: 'id-10', name: 'num-b', nextRunAt: 5, lastRunAt: 1, lastFinishedAt: 1, priority: 0, data: 2 },
      { id: 'id-11', name: 'num-a', nextRunAt: 5, lastRunAt: 1, lastFinishedAt: 1, priority: 0, data: 2 },
      { id: 'id-12', name: 'str-b', nextRunAt: 5, lastRunAt: 1, lastFinishedAt: 1, priority: 0, data: 'two' },
      { id: 'id-13', name: 'str-a', nextRunAt: 5, lastRunAt: 1, lastFinishedAt: 1, priority: 0, data: 'two' },
      { id: 'id-14', name: 'bool-b', nextRunAt: 5, lastRunAt: 1, lastFinishedAt: 1, priority: 0, data: true },
      { id: 'id-15', name: 'bool-a', nextRunAt: 5, lastRunAt: 1, lastFinishedAt: 1, priority: 0, data: true },
      { id: 'id-16', name: 'null-b', nextRunAt: 5, lastRunAt: 1, lastFinishedAt: 1, priority: 0, data: null },
      { id: 'id-17', name: 'null-a', nextRunAt: 5, lastRunAt: 1, lastFinishedAt: 1, priority: 0, data: null },
    ];
    for (const seed of seeds) {
      await sqlite.client.execute({
        sql: `INSERT INTO agenda_jobs (id,name,priority,next_run_at,type,data,disabled,fork,last_run_at,last_finished_at,created_at,updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        args: [
          seed.id,
          seed.name,
          seed.priority,
          seed.nextRunAt,
          'normal',
          JSON.stringify(seed.data),
          0,
          0,
          seed.lastRunAt,
          seed.lastFinishedAt,
          1,
          1,
        ],
      });
    }

    const sorts: Array<{ label: string; sort?: JobsSort }> = [
      { label: 'default' },
      { label: 'empty sort', sort: {} },
      { label: 'nextRunAt asc', sort: { nextRunAt: 'asc' } },
      { label: 'nextRunAt desc', sort: { nextRunAt: 'desc' } },
      { label: 'lastRunAt asc', sort: { lastRunAt: 'asc' } },
      { label: 'lastFinishedAt desc', sort: { lastFinishedAt: 'desc' } },
      { label: 'priority asc', sort: { priority: 'asc' } },
      { label: 'name desc', sort: { name: 'desc' } },
      { label: 'data asc', sort: { data: 'asc' } },
      { label: 'combined', sort: { nextRunAt: 'asc', priority: 'asc', name: 'desc' } },
    ];

    const repositories = [
      repository,
      new SQLiteJobRepository({ client: sqlite.client, tableName: 'agenda_jobs', ensureSchema: false, sort: {} }),
      new SQLiteJobRepository({
        client: sqlite.client,
        tableName: 'agenda_jobs',
        ensureSchema: false,
        sort: { nextRunAt: 'desc' },
      }),
    ];

    const groups: Array<{ label: string; filter: unknown; names: string[] }> = [
      {
        label: 'object data',
        filter: {},
        names: seeds.filter((seed) => seed.data !== null && typeof seed.data === 'object').map((seed) => seed.name),
      },
      { label: 'number data', filter: 2, names: ['num-a', 'num-b'] },
      { label: 'string data', filter: 'two', names: ['str-a', 'str-b'] },
      { label: 'boolean data', filter: true, names: ['bool-a', 'bool-b'] },
      { label: 'null data', filter: null, names: ['null-a', 'null-b'] },
    ];

    for (const repo of repositories) {
      for (const { label, sort } of sorts) {
        for (const group of groups) {
          const options = { names: group.names, sort, skip: 1, limit: 3 };
          const plain = await repo.queryJobs(options);
          const filtered = await repo.queryJobs({ data: group.filter, ...options });
          expect(filtered.total, `${label} ${group.label}`).toBe(plain.total);
          expect(
            filtered.jobs.map((job) => job.name),
            `${label} ${group.label}`
          ).toEqual(plain.jobs.map((job) => job.name));
        }
      }
    }
  });

  it('skips local-only pragmas for remote clients', async () => {
    const remoteClient = {
      protocol: 'http',
      execute: () => {
        throw new Error('remote client must not receive local pragmas');
      },
    } as unknown as Client;
    const remote = new SQLiteJobRepository({ client: remoteClient, ensureSchema: false });

    await expect(remote.connect()).resolves.toBeUndefined();
  });

  it('batches schema creation and skips migrations already present on reconnect', async () => {
    const fresh = await mockSQLite();
    try {
      const statements: string[] = [];
      const batches: string[] = [];
      const base = fresh.client;
      const wrapped = {
        protocol: base.protocol,
        execute: async (statement: string | { sql: string }) => {
          statements.push(typeof statement === 'string' ? statement : statement.sql);
          return base.execute(statement as never);
        },
        executeMultiple: async (sql: string) => {
          batches.push(sql);
          return base.executeMultiple(sql);
        },
      } as unknown as Client;
      const repo = new SQLiteJobRepository({ client: wrapped, tableName: 'agenda_jobs', ensureSchema: true });

      await repo.connect();
      statements.length = 0;
      batches.length = 0;

      await new SQLiteJobRepository({ client: wrapped, tableName: 'agenda_jobs', ensureSchema: true }).connect();

      expect(statements.some((sql) => sql.includes('ALTER TABLE'))).toBe(false);
      expect(statements.some((sql) => sql.includes('CREATE INDEX'))).toBe(false);
      expect(statements.some((sql) => sql.includes('sqlite_master'))).toBe(true);
      expect(statements.length).toBeLessThanOrEqual(4);
      expect(batches).toHaveLength(2);
      expect(batches.join('\n')).toContain('CREATE INDEX');
    } finally {
      await fresh.disconnect();
    }
  });

  it('adds start_date, end_date, and skip_days to a pre-existing old table', async () => {
    const fresh = await mockSQLite();
    try {
      await fresh.client.execute(`
CREATE TABLE "agenda_jobs" (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  next_run_at INTEGER,
  type TEXT NOT NULL DEFAULT 'normal' CHECK (type IN ('normal','single')),
  locked_at INTEGER,
  last_finished_at INTEGER,
  failed_at INTEGER,
  fail_count INTEGER,
  fail_reason TEXT,
  repeat_timezone TEXT,
  last_run_at INTEGER,
  repeat_interval TEXT,
  data TEXT NOT NULL DEFAULT '{}',
  repeat_at TEXT,
  disabled INTEGER NOT NULL DEFAULT 0,
  progress REAL,
  fork INTEGER NOT NULL DEFAULT 0,
  last_modified_by TEXT,
  debounce_started_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);`);

      const repo = new SQLiteJobRepository({ client: fresh.client, tableName: 'agenda_jobs', ensureSchema: true });
      await repo.connect();

      const startDate = new Date('2026-03-01T00:00:00.000Z');
      const endDate = new Date('2026-04-01T00:00:00.000Z');
      const saved = await repo.saveJob(makeJob({ name: 'legacy', startDate, endDate, skipDays: [1, 3] }), undefined);
      const loaded = await repo.getJobById(saved._id!.toString());
      expect(loaded?.startDate).toEqual(startDate);
      expect(loaded?.endDate).toEqual(endDate);
      expect(loaded?.skipDays).toEqual([1, 3]);
    } finally {
      await fresh.disconnect();
    }
  });

  it('chunks large ids and names filters', async () => {
    const ids = Array.from({ length: 1000 }, (_, index) => `missing-${index}`);
    const names = Array.from({ length: 1000 }, (_, index) => `missing-name-${index}`);

    expect((await repository.queryJobs({ ids })).total).toBe(0);
    expect((await repository.queryJobs({ names })).total).toBe(0);
    expect(await repository.removeJobs({ ids })).toBe(0);
  });

  it('getQueueSize excludes jobs due at the current instant', async () => {
    const due = 1_700_000_000_000;
    await sqlite.client.execute({
      sql: `INSERT INTO agenda_jobs (id,name,priority,next_run_at,type,data,disabled,fork,created_at,updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?)`,
      args: ['due-now', 'due-now', 0, due, 'normal', '{}', 0, 0, due, due],
    });

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(due);
    try {
      expect(await repository.getQueueSize()).toBe(0);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('treats empty string name and id as no matches', async () => {
    await repository.saveJob(makeJob({ name: 'a' }), undefined);

    expect((await repository.queryJobs({ name: '' })).total).toBe(0);
    expect((await repository.queryJobs({ id: '' })).total).toBe(0);
  });

  it('keeps page and total from the same read', async () => {
    await repository.saveJob(makeJob({ name: 'paged' }), undefined);
    const base = sqlite.client;
    let calls = 0;
    const wrapped = {
      protocol: base.protocol,
      execute: async (statement: Parameters<Client['execute']>[0]) => {
        const result = await base.execute(statement);
        if (calls++ === 0) {
          await base.execute({
            sql: `INSERT INTO agenda_jobs (id,name,priority,next_run_at,type,data,disabled,fork,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
            args: ['extra', 'paged', 0, Date.now(), 'normal', '{}', 0, 0, Date.now(), Date.now()],
          });
        }
        return result;
      },
    } as unknown as Client;
    const repo = new SQLiteJobRepository({ client: wrapped, tableName: 'agenda_jobs', ensureSchema: false });

    const result = await repo.queryJobs({ name: 'paged' });

    expect(result.jobs).toHaveLength(1);
    expect(result.total).toBe(1);
  });

  it('treats empty ids and names arrays as no matches', async () => {
    await repository.saveJob(makeJob({ name: 'a' }), undefined);
    await repository.saveJob(makeJob({ name: 'b' }), undefined);

    expect((await repository.queryJobs({ ids: [] })).jobs).toEqual([]);
    expect((await repository.queryJobs({ names: [] })).jobs).toEqual([]);
  });

  it('treats empty ids and names arrays as no matches even with singular filters', async () => {
    const a = await repository.saveJob(makeJob({ name: 'a' }), undefined);

    expect((await repository.queryJobs({ name: 'a', names: [] })).total).toBe(0);
    expect((await repository.queryJobs({ id: a._id!.toString(), ids: [] })).total).toBe(0);
    expect(await repository.removeJobs({ ids: [], name: 'a' })).toBe(0);
    expect(await repository.disableJobs({ names: [], name: 'a' })).toBe(0);
    expect((await repository.getJobById(a._id!.toString()))!.disabled).toBe(false);
  });

  it('does not count empty-object data as removal criteria', async () => {
    const a = await repository.saveJob(makeJob({ name: 'a', data: { userId: 1 } }), undefined);

    expect(await repository.removeJobs({ data: {} })).toBe(0);
    expect(await repository.disableJobs({ data: {} })).toBe(0);
    expect((await repository.getJobById(a._id!.toString()))!.disabled).toBe(false);
    expect(await repository.removeJobs({ name: 'a', data: {} })).toBe(1);
  });

  it('getJobsOverview, getDistinctJobNames, getQueueSize', async () => {
    await repository.saveJob(makeJob({ name: 'a', nextRunAt: new Date(Date.now() - 1000) }), undefined);
    await repository.saveJob(makeJob({ name: 'a', nextRunAt: new Date(Date.now() + 10000) }), undefined);
    await repository.saveJob(makeJob({ name: 'b', nextRunAt: null }), undefined);

    expect(await repository.getDistinctJobNames()).toEqual(['a', 'b']);
    expect(await repository.getQueueSize()).toBe(1);
    const overview = await repository.getJobsOverview();
    expect(overview.find((item) => item.name === 'a')!.total).toBe(2);
    expect(overview.find((item) => item.name === 'b')!.completed).toBe(1);
  });

  it('getJobsOverview counts every state', async () => {
    const past = new Date(Date.now() - 60_000);
    const earlier = new Date(Date.now() - 120_000);
    await repository.saveJob(makeJob({ name: 'ov', lockedAt: past }), undefined);
    await repository.saveJob(makeJob({ name: 'ov', failedAt: past, lastFinishedAt: earlier }), undefined);
    await repository.saveJob(makeJob({ name: 'ov', repeatInterval: '5 minutes' }), undefined);
    await repository.saveJob(makeJob({ name: 'ov', nextRunAt: new Date(Date.now() + 60_000) }), undefined);
    await repository.saveJob(makeJob({ name: 'ov', nextRunAt: past }), undefined);
    await repository.saveJob(makeJob({ name: 'ov', nextRunAt: null, lastFinishedAt: past }), undefined);
    await repository.saveJob(makeJob({ name: 'ov', disabled: true }), undefined);

    const overview = await repository.getJobsOverview();
    expect(overview.find((item) => item.name === 'ov')).toEqual({
      name: 'ov',
      total: 7,
      running: 1,
      scheduled: 1,
      queued: 1,
      completed: 1,
      failed: 1,
      repeating: 1,
      paused: 1,
    });
  });

  it('saveJobState, unlockJob, unlockJobs', async () => {
    const saved = await repository.saveJob(makeJob({ nextRunAt: new Date(Date.now() - 1000) }), undefined);
    await repository.lockJob(saved, { lastModifiedBy: 'worker' });

    await repository.saveJobState(
      {
        ...saved,
        lockedAt: undefined,
        nextRunAt: null,
        lastRunAt: new Date(),
        progress: 100,
        lastFinishedAt: new Date(),
        lastModifiedBy: 'worker',
      },
      { lastModifiedBy: 'worker' }
    );

    expect((await repository.getJobById(saved._id!.toString()))!.nextRunAt).toBeNull();

    const again = await repository.saveJob(makeJob({ nextRunAt: new Date(Date.now() - 1000) }), undefined);
    await repository.lockJob(again, undefined);
    await repository.unlockJob(again);
    await repository.lockJob(again, undefined);
    await repository.unlockJobs([again._id!]);
    expect((await repository.getJobById(again._id!.toString()))!.lockedAt).toBeUndefined();
  });

  it('unlocks a job with null nextRunAt', async () => {
    const saved = await repository.saveJob(
      makeJob({ name: 'unlock-null', nextRunAt: null, lockedAt: new Date() }),
      undefined
    );
    await repository.unlockJob(saved);
    expect((await repository.getJobById(saved._id!.toString()))!.lockedAt).toBeUndefined();
  });

  it('saveJobState throws when row is missing', async () => {
    await expect(
      repository.saveJobState(
        makeJob({ _id: '00000000-0000-0000-0000-000000000000' as never, name: 'missing' }),
        undefined
      )
    ).rejects.toThrow('cannot be updated');
  });

  it('names the vanished job without hedging', async () => {
    await expect(
      repository.saveJobState(
        makeJob({ _id: '00000000-0000-0000-0000-000000000000' as never, name: 'missing' }),
        undefined
      )
    ).rejects.toThrow(/no longer exists/);
  });

  it('redacts secrets in failReason saved via saveJobState by default', async () => {
    const saved = await repository.saveJob(makeJob({ name: 'fail-redact-state' }), undefined);
    await repository.saveJobState(
      {
        ...saved,
        failReason: 'connect failed postgres://user:hunter2@db/x password=swordfish',
      },
      undefined
    );

    const loaded = await repository.getJobById(saved._id!.toString());
    expect(loaded!.failReason).toContain('[REDACTED]');
    expect(loaded!.failReason).not.toContain('hunter2');
    expect(loaded!.failReason).not.toContain('swordfish');
  });

  it('redacts secrets in failReason saved via insert by default', async () => {
    const saved = await repository.saveJob(
      makeJob({
        name: 'fail-redact-insert',
        failReason: 'connect failed postgres://user:hunter2@db/x password=swordfish',
      }),
      undefined
    );

    const loaded = await repository.getJobById(saved._id!.toString());
    expect(loaded!.failReason).toContain('[REDACTED]');
    expect(loaded!.failReason).not.toContain('hunter2');
    expect(loaded!.failReason).not.toContain('swordfish');
  });

  it('stores failReason verbatim when redactSecrets is false', async () => {
    const plain = new SQLiteJobRepository({
      client: sqlite.client,
      tableName: 'agenda_jobs',
      ensureSchema: true,
      redactSecrets: false,
    });
    await plain.connect();

    const secret = 'connect failed postgres://user:hunter2@db/x password=swordfish';
    const saved = await plain.saveJob(makeJob({ name: 'fail-plain', failReason: secret }), undefined);
    expect((await plain.getJobById(saved._id!.toString()))!.failReason).toBe(secret);

    await plain.saveJobState({ ...saved, failReason: secret }, undefined);
    expect((await plain.getJobById(saved._id!.toString()))!.failReason).toBe(secret);
  });

  it('saveJob update persists processor-managed fields', async () => {
    const saved = await repository.saveJob(makeJob(), undefined);
    const lockedAt = new Date('2026-03-01T00:00:00.000Z');
    const lastRunAt = new Date('2026-03-02T00:00:00.000Z');
    const lastFinishedAt = new Date('2026-03-03T00:00:00.000Z');
    const debounceStartedAt = new Date('2026-03-04T00:00:00.000Z');

    const updated = await repository.saveJob(
      { ...saved, lockedAt, lastRunAt, lastFinishedAt, progress: 55, debounceStartedAt },
      undefined
    );

    expect(updated.lockedAt!.toISOString()).toBe(lockedAt.toISOString());
    expect(updated.lastRunAt!.toISOString()).toBe(lastRunAt.toISOString());
    expect(updated.lastFinishedAt!.toISOString()).toBe(lastFinishedAt.toISOString());
    expect(updated.progress).toBe(55);
    expect(updated.debounceStartedAt!.toISOString()).toBe(debounceStartedAt.toISOString());

    const loaded = await repository.getJobById(saved._id!.toString());
    expect(loaded!.progress).toBe(55);
    expect(loaded!.lockedAt!.toISOString()).toBe(lockedAt.toISOString());
  });

  it('unique save update persists processor-managed fields', async () => {
    const unique = { 'data.userId': 7 };
    const startDate = new Date('2026-01-10T00:00:00.000Z');
    const endDate = new Date('2026-02-10T00:00:00.000Z');
    const first = await repository.saveJob(
      makeJob({ data: { userId: 7 }, unique, startDate, endDate, skipDays: [0, 6] }),
      undefined
    );
    const lockedAt = new Date('2026-03-05T00:00:00.000Z');
    const lastRunAt = new Date('2026-03-06T00:00:00.000Z');

    const updated = await repository.saveJob(
      makeJob({ data: { userId: 7 }, unique, lockedAt, lastRunAt, progress: 33 }),
      undefined
    );

    expect(updated._id!.toString()).toBe(first._id!.toString());
    expect(updated.lockedAt!.toISOString()).toBe(lockedAt.toISOString());
    expect(updated.lastRunAt!.toISOString()).toBe(lastRunAt.toISOString());
    expect(updated.progress).toBe(33);
    expect(updated.startDate!.toISOString()).toBe(startDate.toISOString());
    expect(updated.endDate!.toISOString()).toBe(endDate.toISOString());
    expect(updated.skipDays).toEqual([0, 6]);
  });

  it('saveJob with a removed _id returns the original job and does not insert a duplicate', async () => {
    const saved = await repository.saveJob(makeJob(), undefined);
    await repository.removeJobs({ id: saved._id! });

    const result = await repository.saveJob(saved, undefined);
    expect(result._id!.toString()).toBe(saved._id!.toString());
    expect((await repository.queryJobs({ name: 'test-job' })).total).toBe(0);
  });

  it('removeJobs, disableJobs, enableJobs, purgeAllJobs', async () => {
    const a = await repository.saveJob(makeJob({ name: 'a', data: { userId: 1 } }), undefined);
    const b = await repository.saveJob(makeJob({ name: 'b', data: { userId: 2 } }), undefined);

    expect(await repository.removeJobs({})).toBe(0);
    expect(await repository.disableJobs({ data: { userId: 1 } })).toBe(1);
    expect((await repository.getJobById(a._id!.toString()))!.disabled).toBe(true);
    expect(await repository.enableJobs({ id: a._id! })).toBe(1);
    expect(await repository.removeJobs({ names: ['a', 'b'] })).toBe(2);
    expect(await repository.getJobById(b._id!.toString())).toBeNull();
    expect(await repository.purgeAllJobs()).toBe(0);
  });

  it('round-trips null, scalar, array, and nested data and matches containment', async () => {
    await repository.saveJob(makeJob({ name: 'null-data', data: null }), undefined);
    await repository.saveJob(makeJob({ name: 'scalar-data', data: 42 }), undefined);
    await repository.saveJob(makeJob({ name: 'array-data', data: [1, 2, 3] }), undefined);
    await repository.saveJob(makeJob({ name: 'object-data', data: { nested: { value: 1 } } }), undefined);

    expect((await repository.queryJobs({ data: null })).jobs.map((job) => job.name)).toEqual(['null-data']);
    expect((await repository.queryJobs({ data: 42 })).jobs.map((job) => job.name)).toEqual(['scalar-data']);
    expect((await repository.queryJobs({ data: [2] })).jobs.map((job) => job.name)).toEqual(['array-data']);
    expect((await repository.queryJobs({ data: { nested: { value: 1 } } })).jobs.map((job) => job.name)).toEqual([
      'object-data',
    ]);

    expect(await repository.removeJobs({ data: null })).toBe(1);
    expect(await repository.removeJobs({ data: [2] })).toBe(1);
    expect(await repository.removeJobs({ data: 42 })).toBe(1);
    expect(await repository.removeJobs({ data: { nested: { value: 1 } } })).toBe(1);
  });

  it('atomic lockJob allows one winner', async () => {
    const saved = await repository.saveJob(makeJob({ nextRunAt: new Date(Date.now() - 1000) }), undefined);
    const [first, second] = await Promise.all([
      repository.lockJob(saved, { lastModifiedBy: 'one' }),
      repository.lockJob(saved, { lastModifiedBy: 'two' }),
    ]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
  });

  it('getNextJobToRun allows exactly one winner under concurrency', async () => {
    await repository.saveJob(makeJob({ name: 'race', nextRunAt: new Date(Date.now() - 1000) }), undefined);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => repository.getNextJobToRun('race', new Date(), new Date(0), undefined, undefined))
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('getNextJobToRun recovers stale locks and ignores disabled/unknown names', async () => {
    const due = await repository.saveJob(makeJob({ name: 'job', nextRunAt: new Date(Date.now() - 1000) }), undefined);
    const disabled = await repository.saveJob(
      makeJob({ name: 'job', nextRunAt: new Date(Date.now() - 1000), disabled: true }),
      undefined
    );

    expect(await repository.getNextJobToRun('unknown', new Date(), new Date(0), undefined, undefined)).toBeUndefined();

    const locked = await repository.getNextJobToRun('job', new Date(), new Date(0), undefined, {
      lastModifiedBy: 'worker',
    });
    expect(locked!.name).toBe('job');
    expect(locked!.lockedAt).toBeInstanceOf(Date);
    expect(locked!.lastModifiedBy).toBe('worker');

    expect(await repository.getNextJobToRun('job', new Date(), new Date(0), undefined, undefined)).toBeUndefined();

    const stale = await repository.getNextJobToRun(
      'job',
      new Date(),
      new Date(Date.now() + 10000),
      undefined,
      undefined
    );
    expect(stale!.name).toBe('job');
    expect(stale!._id!.toString()).not.toBe(disabled._id!.toString());
    expect(due.name).toBe('job');
  });

  it('getNextJobToRun reclaims expired locks without nextRunAt', async () => {
    const staleLock = new Date(Date.now() - 60000);
    const oneTime = await repository.saveJob(
      makeJob({ name: 'one-time', nextRunAt: null, lockedAt: staleLock }),
      undefined
    );
    const futureWithStaleLock = await repository.saveJob(
      makeJob({ name: 'future-stale', nextRunAt: new Date(Date.now() + 120000), lockedAt: staleLock }),
      undefined
    );
    const lockDeadline = new Date(Date.now() - 1000);

    const reclaimedOneTime = await repository.getNextJobToRun(
      'one-time',
      new Date(),
      lockDeadline,
      undefined,
      undefined
    );
    const reclaimedFuture = await repository.getNextJobToRun(
      'future-stale',
      new Date(),
      lockDeadline,
      undefined,
      undefined
    );

    expect(reclaimedOneTime!._id!.toString()).toBe(oneTime._id!.toString());
    expect(reclaimedFuture!._id!.toString()).toBe(futureWithStaleLock._id!.toString());
    expect(reclaimedOneTime!.lockedAt!.getTime()).toBeGreaterThan(staleLock.getTime());
  });

  it('getNextJobToRun does not lock future jobs without an expired lock', async () => {
    const future = new Date(Date.now() + 60000);
    await repository.saveJob(makeJob({ name: 'future', nextRunAt: future }), undefined);

    expect(await repository.getNextJobToRun('future', new Date(), new Date(), undefined, undefined)).toBeUndefined();
  });

  it('releases the lock when a claimed row has corrupt JSON', async () => {
    const saved = await repository.saveJob(
      makeJob({ name: 'corrupt-claim', nextRunAt: new Date(Date.now() - 1000) }),
      undefined
    );
    await sqlite.client.execute({
      sql: 'UPDATE agenda_jobs SET data = ? WHERE id = ?',
      args: ['{broken', saved._id!.toString()],
    });
    await expect(
      repository.getNextJobToRun('corrupt-claim', new Date(), new Date(0), undefined, undefined)
    ).rejects.toThrow(/invalid stored JSON/i);
    const row = await sqlite.client.execute({
      sql: 'SELECT locked_at FROM agenda_jobs WHERE id = ?',
      args: [saved._id!.toString()],
    });
    expect(row.rows[0].locked_at).toBeNull();
  });

  it('releases the lock when lockJob claims a row with corrupt JSON', async () => {
    const saved = await repository.saveJob(
      makeJob({ name: 'corrupt-lock', nextRunAt: new Date(Date.now() - 1000) }),
      undefined
    );
    await sqlite.client.execute({
      sql: 'UPDATE agenda_jobs SET data = ? WHERE id = ?',
      args: ['{broken', saved._id!.toString()],
    });
    await expect(repository.lockJob(saved, undefined)).rejects.toThrow(/invalid stored JSON/i);
    const row = await sqlite.client.execute({
      sql: 'SELECT locked_at FROM agenda_jobs WHERE id = ?',
      args: [saved._id!.toString()],
    });
    expect(row.rows[0].locked_at).toBeNull();
  });

  it('keeps the conversion error when the lock cleanup fails', async () => {
    const base = sqlite.client;
    const wrapped = {
      protocol: base.protocol,
      execute: async (statement: { sql: string } | string) => {
        const sql = typeof statement === 'string' ? statement : statement.sql;
        if (sql.includes('SET locked_at = NULL')) throw new Error('cleanup failed');
        return base.execute(statement as never);
      },
    } as unknown as Client;
    const repo = new SQLiteJobRepository({ client: wrapped, tableName: 'agenda_jobs', ensureSchema: false });

    const next = await repository.saveJob(
      makeJob({ name: 'mask-next', nextRunAt: new Date(Date.now() - 1000) }),
      undefined
    );
    const lock = await repository.saveJob(
      makeJob({ name: 'mask-lock', nextRunAt: new Date(Date.now() - 1000) }),
      undefined
    );
    for (const saved of [next, lock]) {
      await sqlite.client.execute({
        sql: 'UPDATE agenda_jobs SET data = ? WHERE id = ?',
        args: ['{broken', saved._id!.toString()],
      });
    }

    await expect(repo.getNextJobToRun('mask-next', new Date(), new Date(0), undefined, undefined)).rejects.toThrow(
      /invalid stored JSON/i
    );
    await expect(repo.lockJob(lock, undefined)).rejects.toThrow(/invalid stored JSON/i);
  });

  it('type single upserts by name', async () => {
    const first = await repository.saveJob(makeJob({ type: 'single', name: 'single', data: { n: 1 } }), undefined);
    const second = await repository.saveJob(makeJob({ type: 'single', name: 'single', data: { n: 2 } }), undefined);
    expect(second._id!.toString()).toBe(first._id!.toString());
    expect(second.data).toEqual({ n: 2 });
    expect((await repository.queryJobs({ name: 'single' })).total).toBe(1);
  });

  it('keeps disabled state when a single job is re-saved', async () => {
    const saved = await repository.saveJob(makeJob({ name: 'paused-single', type: 'single' }), undefined);
    await repository.disableJobs({ id: saved._id });

    await repository.saveJob(makeJob({ name: 'paused-single', type: 'single' }), undefined);

    expect((await repository.getJobById(saved._id!.toString()))!.disabled).toBe(true);
  });

  it('keeps disabled state when a unique job is re-saved', async () => {
    const unique = { name: 'paused-unique' };
    const saved = await repository.saveJob(makeJob({ name: 'paused-unique', unique }), undefined);
    await repository.disableJobs({ id: saved._id });

    await repository.saveJob(makeJob({ name: 'paused-unique', unique }), undefined);

    expect((await repository.getJobById(saved._id!.toString()))!.disabled).toBe(true);
  });

  it('keeps fork state when a unique job is re-saved', async () => {
    const unique = { name: 'fork-unique' };
    const saved = await repository.saveJob(makeJob({ name: 'fork-unique', unique, fork: true }), undefined);
    await repository.saveJob(makeJob({ name: 'fork-unique', unique }), undefined);
    expect((await repository.getJobById(saved._id!.toString()))!.fork).toBe(true);
    await repository.saveJob(makeJob({ name: 'fork-unique', unique, fork: false }), undefined);
    expect((await repository.getJobById(saved._id!.toString()))!.fork).toBe(false);
  });

  it('keeps fork state when a single job is re-saved', async () => {
    const saved = await repository.saveJob(makeJob({ name: 'fork-single', type: 'single', fork: true }), undefined);
    await repository.saveJob(makeJob({ name: 'fork-single', type: 'single' }), undefined);
    expect((await repository.getJobById(saved._id!.toString()))!.fork).toBe(true);
  });

  it('keeps optional dates and skip days when a single job is re-saved', async () => {
    const startDate = new Date('2026-01-01');
    const endDate = new Date('2026-02-01');
    const saved = await repository.saveJob(
      makeJob({ name: 'dates-single', type: 'single', startDate, endDate, skipDays: [0, 6] }),
      undefined
    );
    const updated = await repository.saveJob(makeJob({ name: 'dates-single', type: 'single' }), undefined);
    expect(updated._id!.toString()).toBe(saved._id!.toString());
    expect(updated.startDate!.toISOString()).toBe(startDate.toISOString());
    expect(updated.endDate!.toISOString()).toBe(endDate.toISOString());
    expect(updated.skipDays).toEqual([0, 6]);
  });

  it('keeps optional dates and skip days on a partial update', async () => {
    const saved = await repository.saveJob(
      makeJob({
        name: 'partial',
        startDate: new Date('2026-01-01'),
        endDate: new Date('2026-02-01'),
        skipDays: [0, 6],
      }),
      undefined
    );
    const updated = await repository.saveJob(
      { _id: saved._id, name: 'partial', priority: 1, nextRunAt: null, type: 'normal', data: {} },
      undefined
    );
    expect(updated.startDate!.toISOString()).toBe(new Date('2026-01-01').toISOString());
    expect(updated.endDate!.toISOString()).toBe(new Date('2026-02-01').toISOString());
    expect(updated.skipDays).toEqual([0, 6]);
  });

  it('stores updated_at with millisecond resolution', async () => {
    const saved = await repository.saveJob(makeJob({ name: 'timestamp' }), undefined);
    const read = async (): Promise<number> => {
      const row = await sqlite.client.execute({
        sql: 'SELECT updated_at FROM agenda_jobs WHERE id = ?',
        args: [saved._id!.toString()],
      });
      return Number(row.rows[0].updated_at);
    };
    const future = Date.now() + 5000;
    await sqlite.client.execute('DROP TRIGGER IF EXISTS agenda_jobs_updated_at_trigger');
    await sqlite.client.execute({
      sql: 'UPDATE agenda_jobs SET updated_at = ? WHERE id = ?',
      args: [future, saved._id!.toString()],
    });
    await sqlite.client.executeMultiple(getUpdateTimestampTriggerSQL('agenda_jobs'));

    await repository.saveJob({ ...saved, priority: 9 }, undefined);

    const after = await read();
    expect(after).toBeGreaterThanOrEqual(future);
  });

  it('unique + insertOnly does not update existing', async () => {
    const unique = { 'data.userId': 1 };
    const first = await repository.saveJob(makeJob({ data: { userId: 1 }, unique, priority: 1 }), undefined);
    const second = await repository.saveJob(
      makeJob({ data: { userId: 1 }, unique, priority: 9, uniqueOpts: { insertOnly: true } }),
      undefined
    );
    expect(second._id!.toString()).toBe(first._id!.toString());
    expect(second.priority).toBe(1);
    expect((await repository.queryJobs({ data: { userId: 1 } })).total).toBe(1);
  });

  it('unique + trailing debounce reschedules', async () => {
    const unique = { name: 'debounced' };
    const start = Date.now();
    const first = await repository.saveJob(
      makeJob({
        name: 'debounced',
        unique,
        nextRunAt: new Date(start + 100000),
        uniqueOpts: { debounce: { delay: 1000 } },
      }),
      undefined
    );
    expect(first.nextRunAt!.getTime()).toBeGreaterThanOrEqual(start + 1000);

    const second = await repository.saveJob(
      makeJob({
        name: 'debounced',
        unique,
        nextRunAt: new Date(start + 100000),
        uniqueOpts: { debounce: { delay: 1000, maxWait: 5000 } },
      }),
      undefined
    );
    expect(second._id!.toString()).toBe(first._id!.toString());
    expect(second.nextRunAt!.getTime()).toBeLessThanOrEqual(start + 10000);
  });

  it('unique + leading debounce keeps original nextRunAt inside window', async () => {
    const unique = { name: 'leading' };
    const original = new Date(Date.now() + 60000);
    await repository.saveJob(
      makeJob({
        name: 'leading',
        unique,
        nextRunAt: original,
        uniqueOpts: { debounce: { delay: 60000, strategy: 'leading' } },
      }),
      undefined
    );
    const second = await repository.saveJob(
      makeJob({
        name: 'leading',
        unique,
        nextRunAt: new Date(Date.now() + 120000),
        uniqueOpts: { debounce: { delay: 60000, strategy: 'leading' } },
      }),
      undefined
    );
    expect(second.nextRunAt!.getTime()).toBe(original.getTime());
  });

  it('unique rejects invalid columns', async () => {
    await expect(
      repository.saveJob(makeJob({ unique: { 'name;DROP TABLE agenda_jobs': 'x' } }), undefined)
    ).rejects.toThrow('Invalid unique constraint field');
  });

  it('unique on a null column updates instead of duplicating', async () => {
    const unique = { lockedAt: null };
    const first = await repository.saveJob(makeJob({ name: 'u-null', unique }), undefined);
    const second = await repository.saveJob(makeJob({ name: 'u-null', unique }), undefined);
    expect(second._id!.toString()).toBe(first._id!.toString());
    expect((await repository.queryJobs({ name: 'u-null' })).total).toBe(1);
  });

  it('matches a Date unique data value against stored ISO text', async () => {
    const at = new Date('2026-01-01T00:00:00.000Z');
    const unique = { 'data.at': at };
    const first = await repository.saveJob(makeJob({ name: 'u-date', data: { at }, unique }), undefined);
    const second = await repository.saveJob(makeJob({ name: 'u-date', data: { at }, unique }), undefined);
    expect(second._id!.toString()).toBe(first._id!.toString());
  });

  it('rejects object unique data values instead of duplicating', async () => {
    await expect(
      repository.saveJob(makeJob({ name: 'u-obj', data: { f: { a: 1 } }, unique: { 'data.f': { a: 1 } } }), undefined)
    ).rejects.toThrow(/Unsupported unique data value/);
  });

  it('lockJob locks a job with null nextRunAt', async () => {
    const saved = await repository.saveJob(makeJob({ name: 'lock-null', nextRunAt: null }), undefined);
    const locked = await repository.lockJob(saved, undefined);
    expect(locked).toBeDefined();
    expect(locked!.lockedAt).toBeInstanceOf(Date);
  });

  it('reports real total when skip is past the end', async () => {
    await repository.saveJob(makeJob({ name: 'paged' }), undefined);
    const result = await repository.queryJobs({ name: 'paged', skip: 100, limit: 10 });
    expect(result.jobs).toEqual([]);
    expect(result.total).toBe(1);
  });

  it('filters by every state in SQL with correct past-end total', async () => {
    await repository.saveJob(makeJob({ name: 's1', nextRunAt: new Date(Date.now() + 60_000) }), undefined);
    await repository.saveJob(makeJob({ name: 'q1', nextRunAt: new Date(Date.now() - 60_000) }), undefined);

    const scheduled = await repository.queryJobs({ state: 'scheduled' });
    expect(scheduled.jobs.map((j) => j.name)).toEqual(['s1']);

    const pastEnd = await repository.queryJobs({ state: 'scheduled', skip: 100, limit: 10 });
    expect(pastEnd.jobs).toEqual([]);
    expect(pastEnd.total).toBe(1);

    const combined = await repository.queryJobs({ state: 'queued', data: { hello: 'world' } });
    expect(combined.total).toBe(1);
    expect(combined.jobs.map((j) => j.name)).toEqual(['q1']);
  });

  it('does not treat an empty repeat interval as repeating', async () => {
    await repository.saveJob(makeJob({ name: 'empty-repeat', repeatInterval: '' }), undefined);

    const repeating = await repository.queryJobs({ state: 'repeating' });
    expect(repeating.jobs.map((job) => job.name)).not.toContain('empty-repeat');
    expect((await repository.getJobsOverview()).find((item) => item.name === 'empty-repeat')!.repeating).toBe(0);
  });

  it('throws on corrupt stored job data', async () => {
    const saved = await repository.saveJob(makeJob({ name: 'corrupt' }), undefined);
    await sqlite.client.execute({
      sql: 'UPDATE agenda_jobs SET data = ? WHERE id = ?',
      args: ['{broken', saved._id!.toString()],
    });
    await expect(repository.getJobById(saved._id!.toString())).rejects.toThrow(/invalid stored JSON/i);
  });

  it('pin updateJobById: outright columns overwrite, COALESCE columns preserve when omitted', async () => {
    const seed = {
      failedAt: new Date('2026-01-11T00:00:00.000Z'),
      lockedAt: new Date('2026-01-12T00:00:00.000Z'),
      lastRunAt: new Date('2026-01-13T00:00:00.000Z'),
      lastFinishedAt: new Date('2026-01-14T00:00:00.000Z'),
      debounceStartedAt: new Date('2026-01-15T00:00:00.000Z'),
      startDate: new Date('2026-01-16T00:00:00.000Z'),
      endDate: new Date('2026-12-16T00:00:00.000Z'),
    };
    const saved = await repository.saveJob(
      makeJob({
        name: 'pin-byid',
        priority: 11,
        nextRunAt: new Date('2027-02-01T00:00:00.000Z'),
        repeatTimezone: 'Europe/Paris',
        repeatInterval: '10 minutes',
        data: { v: 1 },
        repeatAt: 'every 10 minutes',
        disabled: true,
        fork: true,
        failReason: 'initial boom',
        failCount: 3,
        progress: 44,
        skipDays: [1, 3],
        ...seed,
      }),
      { lastModifiedBy: 'creator-a' }
    );

    const updated = await repository.saveJob(
      {
        _id: saved._id,
        name: 'pin-byid-renamed',
        priority: 22,
        nextRunAt: new Date('2027-03-01T00:00:00.000Z'),
        type: 'normal',
        data: { v: 2 },
      },
      { lastModifiedBy: 'editor-a' }
    );

    // Outright columns take the new (or null) values.
    expect(updated.name).toBe('pin-byid-renamed');
    expect(updated.priority).toBe(22);
    expect(updated.nextRunAt!.toISOString()).toBe('2027-03-01T00:00:00.000Z');
    expect(updated.type).toBe('normal');
    expect(updated.data).toEqual({ v: 2 });
    expect(updated.repeatTimezone).toBeUndefined();
    expect(updated.repeatInterval).toBeUndefined();
    expect(updated.repeatAt).toBeUndefined();
    expect(updated.lastModifiedBy).toBe('editor-a');
    // COALESCE columns keep the seeded values when omitted.
    expect(updated.disabled).toBe(true);
    expect(updated.fork).toBe(true);
    expect(updated.failReason).toBe('initial boom');
    expect(updated.failCount).toBe(3);
    expect(updated.failedAt!.toISOString()).toBe(seed.failedAt.toISOString());
    expect(updated.lockedAt!.toISOString()).toBe(seed.lockedAt.toISOString());
    expect(updated.lastRunAt!.toISOString()).toBe(seed.lastRunAt.toISOString());
    expect(updated.lastFinishedAt!.toISOString()).toBe(seed.lastFinishedAt.toISOString());
    expect(updated.progress).toBe(44);
    expect(updated.debounceStartedAt!.toISOString()).toBe(seed.debounceStartedAt.toISOString());
    expect(updated.startDate!.toISOString()).toBe(seed.startDate.toISOString());
    expect(updated.endDate!.toISOString()).toBe(seed.endDate.toISOString());
    expect(updated.skipDays).toEqual([1, 3]);

    const overwritten = await repository.saveJob(
      {
        _id: saved._id,
        name: 'pin-byid-renamed',
        priority: 22,
        nextRunAt: new Date('2027-03-01T00:00:00.000Z'),
        type: 'normal',
        data: { v: 2 },
        disabled: false,
        fork: false,
        failReason: 'connect failed postgres://user:hunter2@db/x password=swordfish',
        failCount: 0,
        failedAt: new Date('2026-04-11T00:00:00.000Z'),
        lockedAt: new Date('2026-04-12T00:00:00.000Z'),
        lastRunAt: new Date('2026-04-13T00:00:00.000Z'),
        lastFinishedAt: new Date('2026-04-14T00:00:00.000Z'),
        progress: 0,
        debounceStartedAt: new Date('2026-04-15T00:00:00.000Z'),
        startDate: new Date('2026-04-16T00:00:00.000Z'),
        endDate: new Date('2026-12-17T00:00:00.000Z'),
        skipDays: [2, 4],
      },
      undefined
    );
    expect(overwritten.disabled).toBe(false);
    expect(overwritten.fork).toBe(false);
    expect(overwritten.failReason).toContain('[REDACTED]');
    expect(overwritten.failReason).not.toContain('hunter2');
    expect(overwritten.failReason).not.toContain('swordfish');
    expect(overwritten.failCount).toBe(0);
    expect(overwritten.failedAt!.toISOString()).toBe('2026-04-11T00:00:00.000Z');
    expect(overwritten.lockedAt!.toISOString()).toBe('2026-04-12T00:00:00.000Z');
    expect(overwritten.lastRunAt!.toISOString()).toBe('2026-04-13T00:00:00.000Z');
    expect(overwritten.lastFinishedAt!.toISOString()).toBe('2026-04-14T00:00:00.000Z');
    expect(overwritten.progress).toBe(0);
    expect(overwritten.debounceStartedAt!.toISOString()).toBe('2026-04-15T00:00:00.000Z');
    expect(overwritten.startDate!.toISOString()).toBe('2026-04-16T00:00:00.000Z');
    expect(overwritten.endDate!.toISOString()).toBe('2026-12-17T00:00:00.000Z');
    expect(overwritten.skipDays).toEqual([2, 4]);
  });

  it('pin saveSingle: excluded columns overwrite, COALESCE columns preserve when omitted', async () => {
    const seed = {
      failedAt: new Date('2026-01-11T00:00:00.000Z'),
      lockedAt: new Date('2026-01-12T00:00:00.000Z'),
      lastRunAt: new Date('2026-01-13T00:00:00.000Z'),
      lastFinishedAt: new Date('2026-01-14T00:00:00.000Z'),
      debounceStartedAt: new Date('2026-01-15T00:00:00.000Z'),
      startDate: new Date('2026-01-16T00:00:00.000Z'),
      endDate: new Date('2026-12-16T00:00:00.000Z'),
    };
    const saved = await repository.saveJob(
      makeJob({
        name: 'pin-single',
        type: 'single',
        priority: 11,
        nextRunAt: new Date('2027-02-01T00:00:00.000Z'),
        repeatTimezone: 'Europe/Paris',
        repeatInterval: '10 minutes',
        data: { v: 1 },
        repeatAt: 'every 10 minutes',
        disabled: true,
        fork: true,
        failReason: 'initial boom',
        failCount: 3,
        progress: 44,
        skipDays: [1, 3],
        ...seed,
      }),
      { lastModifiedBy: 'creator-b' }
    );

    const updated = await repository.saveJob(
      makeJob({
        name: 'pin-single',
        type: 'single',
        priority: 22,
        nextRunAt: new Date('2027-03-01T00:00:00.000Z'),
        data: { v: 2 },
      }),
      { lastModifiedBy: 'editor-b' }
    );

    expect(updated._id!.toString()).toBe(saved._id!.toString());
    expect(updated.priority).toBe(22);
    expect(updated.nextRunAt!.toISOString()).toBe('2027-03-01T00:00:00.000Z');
    expect(updated.data).toEqual({ v: 2 });
    expect(updated.repeatTimezone).toBeUndefined();
    expect(updated.repeatInterval).toBeUndefined();
    expect(updated.repeatAt).toBeUndefined();
    expect(updated.lastModifiedBy).toBe('editor-b');
    expect(updated.type).toBe('single');
    expect(updated.name).toBe('pin-single');
    // COALESCE(excluded.x, existing.x) and the disabled/fork extra binds preserve omitted values.
    expect(updated.disabled).toBe(true);
    expect(updated.fork).toBe(true);
    expect(updated.failReason).toBe('initial boom');
    expect(updated.failCount).toBe(3);
    expect(updated.failedAt!.toISOString()).toBe(seed.failedAt.toISOString());
    expect(updated.lockedAt!.toISOString()).toBe(seed.lockedAt.toISOString());
    expect(updated.lastRunAt!.toISOString()).toBe(seed.lastRunAt.toISOString());
    expect(updated.lastFinishedAt!.toISOString()).toBe(seed.lastFinishedAt.toISOString());
    expect(updated.progress).toBe(44);
    expect(updated.debounceStartedAt!.toISOString()).toBe(seed.debounceStartedAt.toISOString());
    expect(updated.startDate!.toISOString()).toBe(seed.startDate.toISOString());
    expect(updated.endDate!.toISOString()).toBe(seed.endDate.toISOString());
    expect(updated.skipDays).toEqual([1, 3]);

    const overwritten = await repository.saveJob(
      makeJob({
        name: 'pin-single',
        type: 'single',
        priority: 22,
        nextRunAt: new Date('2027-03-01T00:00:00.000Z'),
        data: { v: 2 },
        disabled: false,
        fork: false,
        failReason: 'connect failed postgres://user:hunter2@db/x password=swordfish',
        failCount: 0,
        failedAt: new Date('2026-04-11T00:00:00.000Z'),
        lockedAt: new Date('2026-04-12T00:00:00.000Z'),
        lastRunAt: new Date('2026-04-13T00:00:00.000Z'),
        lastFinishedAt: new Date('2026-04-14T00:00:00.000Z'),
        progress: 0,
        debounceStartedAt: new Date('2026-04-15T00:00:00.000Z'),
        startDate: new Date('2026-04-16T00:00:00.000Z'),
        endDate: new Date('2026-12-17T00:00:00.000Z'),
        skipDays: [2, 4],
      }),
      undefined
    );
    expect(overwritten.disabled).toBe(false);
    expect(overwritten.fork).toBe(false);
    expect(overwritten.failReason).toContain('[REDACTED]');
    expect(overwritten.failReason).not.toContain('hunter2');
    expect(overwritten.failReason).not.toContain('swordfish');
    expect(overwritten.failCount).toBe(0);
    expect(overwritten.failedAt!.toISOString()).toBe('2026-04-11T00:00:00.000Z');
    expect(overwritten.lockedAt!.toISOString()).toBe('2026-04-12T00:00:00.000Z');
    expect(overwritten.lastRunAt!.toISOString()).toBe('2026-04-13T00:00:00.000Z');
    expect(overwritten.lastFinishedAt!.toISOString()).toBe('2026-04-14T00:00:00.000Z');
    expect(overwritten.progress).toBe(0);
    expect(overwritten.debounceStartedAt!.toISOString()).toBe('2026-04-15T00:00:00.000Z');
    expect(overwritten.startDate!.toISOString()).toBe('2026-04-16T00:00:00.000Z');
    expect(overwritten.endDate!.toISOString()).toBe('2026-12-17T00:00:00.000Z');
    expect(overwritten.skipDays).toEqual([2, 4]);

    // A due incoming nextRunAt must not replace the existing one.
    const due = await repository.saveJob(
      makeJob({ name: 'pin-single-due', type: 'single', priority: 1, nextRunAt: new Date('2026-01-01T00:00:00.000Z') }),
      undefined
    );
    const dueUpdated = await repository.saveJob(
      makeJob({
        name: 'pin-single-due',
        type: 'single',
        priority: 2,
        nextRunAt: new Date('2026-02-01T00:00:00.000Z'),
        data: { v: 9 },
      }),
      undefined
    );
    expect(dueUpdated._id!.toString()).toBe(due._id!.toString());
    expect(dueUpdated.nextRunAt!.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(dueUpdated.priority).toBe(2);
    expect(dueUpdated.data).toEqual({ v: 9 });
  });

  it('pin updateUnique: outright columns overwrite, COALESCE preserve, debounce_started_at is outright computed', async () => {
    const unique = { name: 'pin-unique' };
    const seed = {
      failedAt: new Date('2026-01-11T00:00:00.000Z'),
      lockedAt: new Date('2026-01-12T00:00:00.000Z'),
      lastRunAt: new Date('2026-01-13T00:00:00.000Z'),
      lastFinishedAt: new Date('2026-01-14T00:00:00.000Z'),
      startDate: new Date('2026-01-16T00:00:00.000Z'),
      endDate: new Date('2026-12-16T00:00:00.000Z'),
    };
    const saved = await repository.saveJob(
      makeJob({
        name: 'pin-unique',
        unique,
        uniqueOpts: { debounce: { delay: 60000 } },
        priority: 11,
        nextRunAt: new Date('2027-02-01T00:00:00.000Z'),
        repeatTimezone: 'Europe/Paris',
        repeatInterval: '10 minutes',
        data: { v: 1 },
        repeatAt: 'every 10 minutes',
        disabled: true,
        fork: true,
        failReason: 'initial boom',
        failCount: 3,
        progress: 44,
        skipDays: [1, 3],
        ...seed,
      }),
      { lastModifiedBy: 'creator-c' }
    );
    expect(saved.debounceStartedAt).toBeInstanceOf(Date);

    const updated = await repository.saveJob(
      makeJob({
        name: 'pin-unique',
        unique,
        priority: 22,
        nextRunAt: new Date('2027-03-01T00:00:00.000Z'),
        data: { v: 2 },
      }),
      { lastModifiedBy: 'editor-c' }
    );

    expect(updated._id!.toString()).toBe(saved._id!.toString());
    expect(updated.priority).toBe(22);
    expect(updated.nextRunAt!.toISOString()).toBe('2027-03-01T00:00:00.000Z');
    expect(updated.type).toBe('normal');
    expect(updated.data).toEqual({ v: 2 });
    expect(updated.repeatTimezone).toBeUndefined();
    expect(updated.repeatInterval).toBeUndefined();
    expect(updated.repeatAt).toBeUndefined();
    expect(updated.lastModifiedBy).toBe('editor-c');
    // Distinct from the other paths: debounce_started_at is outright the computed
    // value, which is null without debounce options, so the seeded value is cleared.
    expect(updated.debounceStartedAt).toBeUndefined();
    expect(updated.disabled).toBe(true);
    expect(updated.fork).toBe(true);
    expect(updated.failReason).toBe('initial boom');
    expect(updated.failCount).toBe(3);
    expect(updated.failedAt!.toISOString()).toBe(seed.failedAt.toISOString());
    expect(updated.lockedAt!.toISOString()).toBe(seed.lockedAt.toISOString());
    expect(updated.lastRunAt!.toISOString()).toBe(seed.lastRunAt.toISOString());
    expect(updated.lastFinishedAt!.toISOString()).toBe(seed.lastFinishedAt.toISOString());
    expect(updated.progress).toBe(44);
    expect(updated.startDate!.toISOString()).toBe(seed.startDate.toISOString());
    expect(updated.endDate!.toISOString()).toBe(seed.endDate.toISOString());
    expect(updated.skipDays).toEqual([1, 3]);

    const overwritten = await repository.saveJob(
      makeJob({
        name: 'pin-unique',
        unique,
        priority: 22,
        nextRunAt: new Date('2027-03-01T00:00:00.000Z'),
        data: { v: 2 },
        disabled: false,
        fork: false,
        failReason: 'connect failed postgres://user:hunter2@db/x password=swordfish',
        failCount: 0,
        failedAt: new Date('2026-04-11T00:00:00.000Z'),
        lockedAt: new Date('2026-04-12T00:00:00.000Z'),
        lastRunAt: new Date('2026-04-13T00:00:00.000Z'),
        lastFinishedAt: new Date('2026-04-14T00:00:00.000Z'),
        progress: 0,
        debounceStartedAt: new Date('2026-04-15T00:00:00.000Z'),
        startDate: new Date('2026-04-16T00:00:00.000Z'),
        endDate: new Date('2026-12-17T00:00:00.000Z'),
        skipDays: [2, 4],
      }),
      undefined
    );
    expect(overwritten.disabled).toBe(false);
    expect(overwritten.fork).toBe(false);
    expect(overwritten.failReason).toContain('[REDACTED]');
    expect(overwritten.failReason).not.toContain('hunter2');
    expect(overwritten.failReason).not.toContain('swordfish');
    expect(overwritten.failCount).toBe(0);
    expect(overwritten.failedAt!.toISOString()).toBe('2026-04-11T00:00:00.000Z');
    expect(overwritten.lockedAt!.toISOString()).toBe('2026-04-12T00:00:00.000Z');
    expect(overwritten.lastRunAt!.toISOString()).toBe('2026-04-13T00:00:00.000Z');
    expect(overwritten.lastFinishedAt!.toISOString()).toBe('2026-04-14T00:00:00.000Z');
    expect(overwritten.progress).toBe(0);
    // Props debounceStartedAt is ignored here too: computed value (null) wins outright.
    expect(overwritten.debounceStartedAt).toBeUndefined();
    expect(overwritten.startDate!.toISOString()).toBe('2026-04-16T00:00:00.000Z');
    expect(overwritten.endDate!.toISOString()).toBe('2026-12-17T00:00:00.000Z');
    expect(overwritten.skipDays).toEqual([2, 4]);

    const before = Date.now();
    const debounced = await repository.saveJob(
      makeJob({
        name: 'pin-unique',
        unique,
        uniqueOpts: { debounce: { delay: 1000 } },
        priority: 22,
        nextRunAt: new Date('2027-03-01T00:00:00.000Z'),
        data: { v: 2 },
      }),
      undefined
    );
    const after = Date.now();
    expect(debounced._id!.toString()).toBe(saved._id!.toString());
    expect(debounced.debounceStartedAt).toBeInstanceOf(Date);
    expect(debounced.debounceStartedAt!.getTime()).toBeGreaterThanOrEqual(before - 10);
    expect(debounced.debounceStartedAt!.getTime()).toBeLessThanOrEqual(after + 10);
    expect(debounced.nextRunAt!.getTime()).toBeGreaterThanOrEqual(before + 900);
    expect(debounced.nextRunAt!.getTime()).toBeLessThanOrEqual(after + 1100);
    expect(debounced.progress).toBe(0);
    expect(debounced.failCount).toBe(0);
  });
});
