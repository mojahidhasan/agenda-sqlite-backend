import { describe, expect, it } from 'vitest';
import { mockSQLite } from '../src/testing.js';

describe('testing', () => {
  it('creates an isolated sqlite database', async () => {
    const sqlite = await mockSQLite();
    expect(sqlite.url).toBe(':memory:');
    await sqlite.client.execute('CREATE TABLE test (id TEXT PRIMARY KEY NOT NULL)');
    await sqlite.client.execute("INSERT INTO test (id) VALUES ('1')");
    const result = await sqlite.client.execute('SELECT * FROM test');
    expect(result.rows).toEqual([{ id: '1' }]);
    await sqlite.disconnect();
    expect(sqlite.client.closed).toBe(true);
  });
});
