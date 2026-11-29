import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { InValue } from '@libsql/client';
import { SQLiteJobRepository } from '../src/SQLiteJobRepository.js';
import { mockSQLite } from '../src/testing.js';
import type { IMockSQLite } from '../src/testing.js';

// Keep these SQL strings aligned with SQLiteJobRepository; they pin the indexes that matter.
describe('SQLiteJobRepository query plans', () => {
  let sqlite: IMockSQLite;

  beforeEach(async () => {
    sqlite = await mockSQLite();
    const repository = new SQLiteJobRepository({ client: sqlite.client, ensureSchema: true });
    await repository.connect();
  });

  afterEach(async () => {
    await sqlite.disconnect();
  });

  async function plan(sql: string, args: InValue[]): Promise<string> {
    const result = await sqlite.client.execute({ sql: `EXPLAIN QUERY PLAN ${sql}`, args });
    return result.rows.map((row) => String(row.detail)).join(' | ');
  }

  it('uses the find-and-lock index for the atomic claim query', async () => {
    const detail = await plan(
      `SELECT id FROM "agenda_jobs" WHERE name = ? AND disabled = 0
        AND ((locked_at IS NULL AND next_run_at IS NOT NULL AND next_run_at <= ?) OR locked_at <= ?)
        ORDER BY next_run_at ASC NULLS LAST, priority DESC LIMIT 1`,
      ['demo', Date.now(), Date.now()]
    );

    expect(detail).toContain('USING INDEX agenda_jobs_find_and_lock_idx');
  });

  it('uses a covering index for queue size', async () => {
    const detail = await plan(
      `SELECT COUNT(*) as count FROM "agenda_jobs" WHERE next_run_at IS NOT NULL AND next_run_at < ?`,
      [Date.now()]
    );

    expect(detail).toContain('USING COVERING INDEX agenda_jobs_next_run_at_idx');
  });
});
