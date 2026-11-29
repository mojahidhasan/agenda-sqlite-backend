export { SQLiteBackend } from './SQLiteBackend.js';
export { SQLiteJobRepository } from './SQLiteJobRepository.js';
export { SQLiteJobLogger } from './SQLiteJobLogger.js';
export { SQLiteNotificationChannel } from './SQLiteNotificationChannel.js';

export type {
  SQLiteBackendConfig,
  SQLiteJobRepositoryConfig,
  SQLiteNotificationChannelConfig,
  SQLiteJobLoggerConfig,
  SQLiteJobRow,
  SQLiteNotificationRow,
  SQLiteLogRow,
  SQLiteSort,
  SQLiteExecutor,
  JsonValue,
} from './types.js';

export {
  assertTableName,
  getCreateTableSQL,
  getCreateIndexesSQL,
  getDropTableSQL,
  getMigrationSQL,
  getUpdateTimestampTriggerSQL,
  getCreateNotificationTableSQL,
  getCreateNotificationIndexesSQL,
  getCreateLogsTableSQL,
  getCreateLogsIndexesSQL,
} from './schema.js';

export { createClient } from '@libsql/client';
export type { Client, Config, Value, InValue, InStatement, InArgs, ResultSet, Transaction, Row } from '@libsql/client';
