import debug from 'debug';
import { createClient } from '@libsql/client';
import type { Client, Config } from '@libsql/client';
import type { AgendaBackend, NotificationChannel } from 'agenda';
import { SQLiteJobRepository } from './SQLiteJobRepository.js';
import { SQLiteJobLogger } from './SQLiteJobLogger.js';
import { SQLiteNotificationChannel } from './SQLiteNotificationChannel.js';
import type { SQLiteBackendConfig } from './types.js';

const log = debug('agenda:sqlite:backend');

function assertSecureAuthUrl(url: string, authToken: string | undefined, field: string): void {
  if (authToken === undefined) return;
  if (!/^(libsql|https|wss):/i.test(url)) {
    const scheme = url.match(/^[A-Za-z][A-Za-z0-9+.-]*:/)?.[0] ?? '(none)';
    throw new Error(`authToken requires a secure libsql:, https:, or wss: URL for ${field} (got ${scheme})`);
  }
}

export class SQLiteBackend implements AgendaBackend {
  readonly name = 'SQLite';
  readonly repository: SQLiteJobRepository;
  readonly notificationChannel?: NotificationChannel;
  readonly logger: SQLiteJobLogger;
  readonly ownsConnection: boolean;

  private readonly client: Client;
  private readonly ownsNotificationChannel: boolean;

  constructor(config: SQLiteBackendConfig = {}) {
    const {
      client,
      url,
      authToken,
      tableName,
      logTableName,
      notificationTableName,
      ensureSchema,
      sort,
      disableNotifications,
      notificationChannel,
      notificationPollIntervalMs,
      notificationRetentionMs,
      notificationCleanupIntervalMs,
      notificationPollBatchSize,
      notificationSource,
      logRetentionMs,
      maxQueryLimit,
      redactSecrets,
      ...libsqlConfig
    } = config;

    const table = tableName ?? 'agenda_jobs';
    const schema = ensureSchema ?? true;

    if (client) {
      if (url !== undefined || authToken !== undefined) {
        throw new Error('Pass either client or url/authToken, not both');
      }
      const libsqlKeys = Object.keys(libsqlConfig).filter(
        (key) => (libsqlConfig as Record<string, unknown>)[key] !== undefined
      );
      if (libsqlKeys.length > 0) {
        throw new Error(`Pass either client or libsql config options (${libsqlKeys.join(', ')}), not both`);
      }
      this.client = client;
      this.ownsConnection = false;
    } else {
      const urlValue = url ?? ':memory:';
      assertSecureAuthUrl(urlValue, authToken, 'url');
      const syncUrl = (libsqlConfig as Config).syncUrl;
      if (syncUrl) assertSecureAuthUrl(syncUrl, authToken, 'syncUrl');
      const libConfig: Config = { ...libsqlConfig, url: urlValue };
      if (authToken !== undefined) libConfig.authToken = authToken;
      this.client = createClient(libConfig);
      this.ownsConnection = true;
    }

    this.repository = new SQLiteJobRepository({
      client: this.client,
      tableName: table,
      ensureSchema: schema,
      sort,
      maxQueryLimit,
      redactSecrets,
    });

    const sqliteLogger = new SQLiteJobLogger({
      client: this.client,
      tableName: logTableName ?? 'agenda_logs',
      ensureSchema: schema,
      redactSecrets,
      retentionMs: logRetentionMs,
    });
    this.logger = sqliteLogger;

    this.ownsNotificationChannel = !notificationChannel && disableNotifications === false;
    if (notificationChannel) {
      this.notificationChannel = notificationChannel;
    } else if (disableNotifications === false) {
      const channel = new SQLiteNotificationChannel({
        client: this.client,
        tableName: notificationTableName ?? 'agenda_notifications',
        ensureSchema: schema,
        channelName: 'agenda_jobs',
        pollIntervalMs: notificationPollIntervalMs ?? 250,
        pollBatchSize: notificationPollBatchSize,
        retentionMs: notificationRetentionMs,
        cleanupIntervalMs: notificationCleanupIntervalMs,
        redactSecrets,
        source: notificationSource,
      });
      this.notificationChannel = channel;
    }

    log('SQLiteBackend created', { tableName: table, ownsConnection: this.ownsConnection });
  }

  async connect(): Promise<void> {
    await this.repository.connect();
    await this.logger.setClient(this.client);
    if (this.ownsNotificationChannel && this.notificationChannel instanceof SQLiteNotificationChannel) {
      this.notificationChannel.setClient(this.client);
    }
  }

  async disconnect(): Promise<void> {
    if (this.ownsNotificationChannel && this.notificationChannel instanceof SQLiteNotificationChannel) {
      await this.notificationChannel.disconnect();
    }
    if (this.ownsConnection && !this.client.closed) {
      this.client.close();
    }
  }
}
