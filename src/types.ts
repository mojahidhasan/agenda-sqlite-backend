import type { Client, Config, Transaction } from '@libsql/client';
import type { NotificationChannel, NotificationChannelConfig, SortDirection } from 'agenda';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface SQLiteSort {
  nextRunAt?: SortDirection;
  priority?: SortDirection;
}

export interface SQLiteJobRepositoryConfig {
  client: Client;
  tableName?: string;
  ensureSchema?: boolean;
  sort?: SQLiteSort;
  maxQueryLimit?: number;
}

export interface SQLiteBackendConfig extends Omit<Config, 'url' | 'authToken'> {
  url?: string;
  authToken?: string;
  client?: Client;
  tableName?: string;
  logTableName?: string;
  notificationTableName?: string;
  ensureSchema?: boolean;
  sort?: SQLiteSort;
  maxQueryLimit?: number;
  redactSecrets?: boolean;
  disableNotifications?: boolean;
  notificationChannel?: NotificationChannel;
  notificationPollIntervalMs?: number;
  notificationRetentionMs?: number;
  notificationCleanupIntervalMs?: number;
  notificationPollBatchSize?: number;
  notificationSource?: string;
  logRetentionMs?: number;
}

export interface SQLiteNotificationChannelConfig extends NotificationChannelConfig {
  client?: Client;
  tableName?: string;
  ensureSchema?: boolean;
  pollIntervalMs?: number;
  pollBatchSize?: number;
  retentionMs?: number;
  cleanupIntervalMs?: number;
  redactSecrets?: boolean;
  source?: string;
}

export interface SQLiteJobLoggerConfig {
  client?: Client;
  tableName?: string;
  ensureSchema?: boolean;
  redactSecrets?: boolean;
  retentionMs?: number;
  cleanupIntervalMs?: number;
}

export interface SQLiteJobRow {
  id: string;
  name: string;
  priority: number;
  next_run_at: number | null;
  type: 'normal' | 'single';
  locked_at: number | null;
  last_finished_at: number | null;
  failed_at: number | null;
  fail_count: number | null;
  fail_reason: string | null;
  repeat_timezone: string | null;
  last_run_at: number | null;
  repeat_interval: string | number | null;
  data: string;
  repeat_at: string | null;
  disabled: number;
  progress: number | null;
  fork: number;
  last_modified_by: string | null;
  debounce_started_at: number | null;
  start_date: number | null;
  end_date: number | null;
  skip_days: string | null;
  created_at: number;
  updated_at: number;
}

export interface SQLiteNotificationRow {
  id: number;
  channel: string;
  kind: 'job' | 'state';
  payload: string;
  created_at: number;
}

export interface SQLiteLogRow {
  id: string;
  timestamp: number;
  level: string;
  event: string;
  job_id: string | null;
  job_name: string;
  message: string;
  duration: number | null;
  error: string | null;
  fail_count: number | null;
  retry_delay: number | null;
  retry_attempt: number | null;
  agenda_name: string | null;
  meta: string | null;
}

export type SQLiteExecutor = Pick<Client, 'execute'> | Pick<Transaction, 'execute'>;
