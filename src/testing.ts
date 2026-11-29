import { createClient } from '@libsql/client';
import type { Client } from '@libsql/client';

export interface IMockSQLite {
  client: Client;
  url: string;
  disconnect(): Promise<void>;
}

export async function mockSQLite(): Promise<IMockSQLite> {
  const url = ':memory:';
  const client = createClient({ url });

  return {
    client,
    url,
    async disconnect() {
      client.close();
    },
  };
}
