import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agenda } from 'agenda';
import { SQLiteBackend } from '../src/SQLiteBackend.js';
import { mockSQLite } from '../src/testing.js';
import type { IMockSQLite } from '../src/testing.js';

describe('Agenda integration', () => {
  let sqlite: IMockSQLite;

  beforeEach(async () => {
    sqlite = await mockSQLite();
  });

  afterEach(async () => {
    await sqlite.disconnect();
  });

  it('processes a job end to end through Agenda', async () => {
    const backend = new SQLiteBackend({
      client: sqlite.client,
      notificationTableName: 'agenda_notifications_integration',
      disableNotifications: false,
    });
    const marker = randomUUID();
    const jobName = `integration-${marker}`;
    const agenda = new Agenda({ backend, name: 'integration-worker' });
    let received: string | undefined;

    agenda.define(jobName, async (job) => {
      received = job.attrs.data.marker as string;
    });

    try {
      await agenda.start();
      await agenda.now(jobName, { marker });

      const deadline = Date.now() + 10_000;
      while (received !== marker && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      expect(received).toBe(marker);
    } finally {
      await agenda.stop();
    }
  }, 15_000);

  it('processes a job with notifications off by default', async () => {
    const backend = new SQLiteBackend({
      client: sqlite.client,
      notificationTableName: 'agenda_notifications_default',
    });
    const marker = randomUUID();
    const jobName = `default-${marker}`;
    const agenda = new Agenda({ backend, name: 'default-worker', processEvery: 500 });
    let received: string | undefined;

    agenda.define(jobName, async (job) => {
      received = job.attrs.data.marker as string;
    });

    try {
      expect(backend.notificationChannel).toBeUndefined();
      await agenda.start();
      await agenda.now(jobName, { marker });

      const deadline = Date.now() + 10_000;
      while (received !== marker && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      expect(received).toBe(marker);
    } finally {
      await agenda.stop();
    }
  }, 15_000);
});
