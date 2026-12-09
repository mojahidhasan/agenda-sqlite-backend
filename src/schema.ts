const TABLE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function assertTableName(tableName: string): string {
  if (!TABLE_NAME_RE.test(tableName)) {
    throw new Error(`Invalid SQL table name "${tableName}" (letters, digits and underscore only)`);
  }
  return `"${tableName}"`;
}

export function getCreateTableSQL(tableName = 'agenda_jobs'): string {
  const table = assertTableName(tableName);
  return `
CREATE TABLE IF NOT EXISTS ${table} (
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
  start_date INTEGER,
  end_date INTEGER,
  skip_days TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);`;
}

export function getCreateIndexesSQL(tableName = 'agenda_jobs'): string[] {
  const table = assertTableName(tableName);
  return [
    `CREATE INDEX IF NOT EXISTS "${tableName}_name_idx" ON ${table}(name)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "${tableName}_single_job_idx" ON ${table}(name) WHERE type = 'single'`,
    `CREATE INDEX IF NOT EXISTS "${tableName}_find_and_lock_idx" ON ${table}(name,next_run_at,priority DESC,locked_at,disabled) WHERE disabled = 0`,
    `CREATE INDEX IF NOT EXISTS "${tableName}_locked_at_idx" ON ${table}(locked_at) WHERE locked_at IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS "${tableName}_next_run_at_idx" ON ${table}(next_run_at) WHERE next_run_at IS NOT NULL`,
  ];
}

export function getMigrationSQL(tableName = 'agenda_jobs'): string[] {
  const table = assertTableName(tableName);
  return [
    `ALTER TABLE ${table} ADD COLUMN start_date INTEGER`,
    `ALTER TABLE ${table} ADD COLUMN end_date INTEGER`,
    `ALTER TABLE ${table} ADD COLUMN skip_days TEXT`,
  ];
}

export function getDropTableSQL(tableName = 'agenda_jobs'): string {
  return `DROP TABLE IF EXISTS ${assertTableName(tableName)};`;
}

export function getUpdateTimestampTriggerSQL(tableName = 'agenda_jobs'): string {
  const table = assertTableName(tableName);
  return `
DROP TRIGGER IF EXISTS "${tableName}_updated_at_trigger";
CREATE TRIGGER "${tableName}_updated_at_trigger" AFTER UPDATE ON ${table}
BEGIN
  UPDATE ${table} SET updated_at = MAX(OLD.updated_at, CAST(strftime('%s','now') AS INTEGER) * 1000 + CAST(substr(strftime('%f','now'), 4, 3) AS INTEGER)) WHERE id = OLD.id AND updated_at < MAX(OLD.updated_at, CAST(strftime('%s','now') AS INTEGER) * 1000 + CAST(substr(strftime('%f','now'), 4, 3) AS INTEGER));
END;`;
}

export function getCreateNotificationTableSQL(tableName = 'agenda_notifications'): string {
  const table = assertTableName(tableName);
  return `
CREATE TABLE IF NOT EXISTS ${table} (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('job','state')),
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);`;
}

export function getCreateNotificationIndexesSQL(tableName = 'agenda_notifications'): string[] {
  const table = assertTableName(tableName);
  return [
    `CREATE INDEX IF NOT EXISTS "${tableName}_channel_id_idx" ON ${table}(channel,id)`,
    `CREATE INDEX IF NOT EXISTS "${tableName}_channel_created_at_idx" ON ${table}(channel,created_at)`,
  ];
}

export function getCreateLogsTableSQL(tableName = 'agenda_logs'): string {
  const table = assertTableName(tableName);
  return `
CREATE TABLE IF NOT EXISTS ${table} (
  id TEXT PRIMARY KEY,
  timestamp INTEGER NOT NULL,
  level TEXT NOT NULL,
  event TEXT NOT NULL,
  job_id TEXT,
  job_name TEXT NOT NULL,
  message TEXT NOT NULL,
  duration INTEGER,
  error TEXT,
  fail_count INTEGER,
  retry_delay INTEGER,
  retry_attempt INTEGER,
  agenda_name TEXT,
  meta TEXT
);`;
}

export function getCreateLogsIndexesSQL(tableName = 'agenda_logs'): string[] {
  const table = assertTableName(tableName);
  return [
    `CREATE INDEX IF NOT EXISTS "${tableName}_timestamp_idx" ON ${table}(timestamp DESC)`,
    `CREATE INDEX IF NOT EXISTS "${tableName}_job_id_idx" ON ${table}(job_id,timestamp DESC)`,
    `CREATE INDEX IF NOT EXISTS "${tableName}_job_name_idx" ON ${table}(job_name,timestamp DESC)`,
  ];
}
