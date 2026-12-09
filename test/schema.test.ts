import { describe, expect, it } from 'vitest';
import {
  getCreateIndexesSQL,
  getCreateLogsIndexesSQL,
  getCreateLogsTableSQL,
  getCreateNotificationIndexesSQL,
  getCreateNotificationTableSQL,
  getCreateTableSQL,
  getDropTableSQL,
  getMigrationSQL,
  getUpdateTimestampTriggerSQL,
} from '../src/schema.js';

describe('schema', () => {
  it('creates agenda_jobs with required columns', () => {
    const sql = getCreateTableSQL('agenda_jobs');

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "agenda_jobs"');
    expect(sql).toContain('id TEXT PRIMARY KEY');
    expect(sql).toContain('name TEXT NOT NULL');
    expect(sql).toContain('priority INTEGER NOT NULL DEFAULT 0');
    expect(sql).toContain('next_run_at INTEGER');
    expect(sql).toContain("type TEXT NOT NULL DEFAULT 'normal' CHECK (type IN ('normal','single'))");
    expect(sql).toContain('locked_at INTEGER');
    expect(sql).toContain('last_finished_at INTEGER');
    expect(sql).toContain('failed_at INTEGER');
    expect(sql).toContain('fail_count INTEGER');
    expect(sql).toContain('fail_reason TEXT');
    expect(sql).toContain('repeat_timezone TEXT');
    expect(sql).toContain('last_run_at INTEGER');
    expect(sql).toContain('repeat_interval TEXT');
    expect(sql).toContain("data TEXT NOT NULL DEFAULT '{}'");
    expect(sql).toContain('repeat_at TEXT');
    expect(sql).toContain('disabled INTEGER NOT NULL DEFAULT 0');
    expect(sql).toContain('progress REAL');
    expect(sql).toContain('fork INTEGER NOT NULL DEFAULT 0');
    expect(sql).toContain('last_modified_by TEXT');
    expect(sql).toContain('debounce_started_at INTEGER');
    expect(sql).toContain('start_date INTEGER');
    expect(sql).toContain('end_date INTEGER');
    expect(sql).toContain('skip_days TEXT');
    expect(sql).toContain('created_at INTEGER NOT NULL');
    expect(sql).toContain('updated_at INTEGER NOT NULL');
  });

  it('creates indexes, migrations, trigger, notifications, logs', () => {
    expect(getCreateIndexesSQL('agenda_jobs').some((sql) => sql.includes("WHERE type = 'single'"))).toBe(true);
    expect(getCreateIndexesSQL('agenda_jobs').some((sql) => sql.includes('find_and_lock_idx'))).toBe(true);
    expect(getCreateIndexesSQL('agenda_jobs').some((sql) => sql.includes('_name_idx'))).toBe(true);
    expect(getMigrationSQL('agenda_jobs').every((sql) => sql.includes('ADD COLUMN'))).toBe(true);
    expect(getUpdateTimestampTriggerSQL('agenda_jobs')).toContain('updated_at');
    expect(getDropTableSQL('agenda_jobs')).toContain('DROP TABLE IF EXISTS "agenda_jobs"');

    expect(getCreateNotificationTableSQL('agenda_notifications')).toContain('kind TEXT NOT NULL');
    expect(getCreateNotificationTableSQL('agenda_notifications')).toContain('channel TEXT NOT NULL');
    expect(getCreateNotificationTableSQL('agenda_notifications')).toContain('payload TEXT NOT NULL');
    expect(getCreateNotificationIndexesSQL('agenda_notifications').some((sql) => sql.includes('created_at'))).toBe(
      true
    );

    expect(getCreateLogsTableSQL('agenda_logs')).toContain('CREATE TABLE IF NOT EXISTS "agenda_logs"');
    expect(getCreateLogsTableSQL('agenda_logs')).toContain('meta TEXT');
    expect(getCreateLogsIndexesSQL('agenda_logs').length).toBeGreaterThan(0);
  });

  it('does not recurse when recursive_triggers is on', async () => {
    const { mockSQLite } = await import('../src/testing.js');
    const sqlite = await mockSQLite();
    try {
      const client = sqlite.client;
      await client.execute(getCreateTableSQL('recursive_jobs'));
      await client.executeMultiple(getUpdateTimestampTriggerSQL('recursive_jobs'));
      await client.execute('PRAGMA recursive_triggers = ON');
      const pragma = await client.execute('PRAGMA recursive_triggers');
      expect(Number(pragma.rows[0]?.recursive_triggers)).toBe(1);
      await client.execute({
        sql: 'INSERT INTO recursive_jobs (id,name,priority,type,data,disabled,fork,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
        args: ['r1', 'n', 0, 'normal', '{}', 0, 0, 1, 1],
      });
      await expect(client.execute("UPDATE recursive_jobs SET priority = 1 WHERE id = 'r1'")).resolves.toBeDefined();
      const row = await client.execute("SELECT updated_at FROM recursive_jobs WHERE id = 'r1'");
      expect(Number(row.rows[0]?.updated_at)).toBeGreaterThan(1);
    } finally {
      await sqlite.disconnect();
    }
  });

  it('rejects unsafe table names', () => {
    expect(() => getCreateTableSQL('agenda_jobs; DROP TABLE agenda_jobs')).toThrow();
  });

  it('explains the table name rule for an empty name', () => {
    expect(() => getCreateTableSQL('')).toThrow(/letters, digits and underscore/);
  });
});
