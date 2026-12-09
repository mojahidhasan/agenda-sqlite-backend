import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Client, InValue } from '@libsql/client';
import { SQLiteJobRepository } from '../src/SQLiteJobRepository.js';
import { mockSQLite } from '../src/testing.js';
import type { IMockSQLite } from '../src/testing.js';

// Plans are checked against SQL captured from real repository calls, so a
// drift between the repository's SQL and the indexes fails here.
describe('SQLiteJobRepository query plans', () => {
  let sqlite: IMockSQLite;
  let captured: Array<{ sql: string; args: InValue[] }>;
  let repository: SQLiteJobRepository;

  beforeEach(async () => {
    sqlite = await mockSQLite();
    const schemaRepo = new SQLiteJobRepository({ client: sqlite.client, ensureSchema: true });
    await schemaRepo.connect();

    captured = [];
    const base = sqlite.client;
    const wrapped = {
      protocol: base.protocol,
      execute: async (statement: { sql: string; args?: InValue[] } | string) => {
        if (typeof statement !== 'string') {
          captured.push({ sql: statement.sql, args: statement.args ?? [] });
        }
        return base.execute(statement as never);
      },
    } as unknown as Client;
    repository = new SQLiteJobRepository({ client: wrapped, ensureSchema: false });
  });

  afterEach(async () => {
    await sqlite.disconnect();
  });

  async function planFor(sqlPrefix: string): Promise<string> {
    const call = captured.find((entry) => entry.sql.trim().toUpperCase().startsWith(sqlPrefix));
    expect(call, `a ${sqlPrefix} statement was captured`).toBeDefined();
    const result = await sqlite.client.execute({
      sql: `EXPLAIN QUERY PLAN ${call!.sql}`,
      args: call!.args,
    });
    return result.rows.map((row) => String(row.detail)).join(' | ');
  }

  it('uses the find-and-lock index for the atomic claim query', async () => {
    await repository.getNextJobToRun('demo', new Date(), new Date(), undefined, undefined);
    expect(await planFor('UPDATE')).toContain('USING INDEX agenda_jobs_find_and_lock_idx');
  });

  it('uses a covering index for queue size', async () => {
    await repository.getQueueSize();
    expect(await planFor('SELECT')).toContain('USING COVERING INDEX agenda_jobs_next_run_at_idx');
  });

  it('uses the name index for name lookups and distinct names', async () => {
    await repository.queryJobs({ name: 'demo' });
    expect(await planFor('SELECT')).toContain('USING INDEX agenda_jobs_name_idx');
    captured.length = 0;
    await repository.getDistinctJobNames();
    // SQLite plans DISTINCT name as a covering scan of the name index.
    expect(await planFor('SELECT')).toMatch(/USING (?:COVERING )?INDEX agenda_jobs_name_idx/);
  });
});
