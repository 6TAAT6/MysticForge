import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { maskPhone, type UserProfile } from '../shared/types.ts';

export interface DatabaseOptions {
  dataDir?: string;
  dbPath?: string;
}

export class AppError extends Error {
  readonly status: number;
  readonly details?: object;

  constructor(status: number, message: string, details?: object) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function openDatabase({
  dataDir = process.env.MYSTIC_DATA_DIR || 'data',
  dbPath = path.join(dataDir, 'mysticforge.db'),
}: DatabaseOptions = {}): DatabaseSync {
  if (dbPath !== ':memory:') mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    if (dbPath !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
    db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, phone TEXT NOT NULL UNIQUE, nickname TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('admin','member')),
        password_hash TEXT, password_salt TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
      CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
      CREATE TABLE IF NOT EXISTS sms_codes (
        id TEXT PRIMARY KEY, phone TEXT NOT NULL, code_hash TEXT NOT NULL, salt TEXT NOT NULL,
        expires_at INTEGER NOT NULL, consumed_at INTEGER, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sms_phone_time ON sms_codes(phone, created_at DESC);
      CREATE TABLE IF NOT EXISTS credit_accounts (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        balance INTEGER NOT NULL DEFAULT 0 CHECK(balance >= 0), updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS credit_ledger (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        delta INTEGER NOT NULL, balance_after INTEGER NOT NULL CHECK(balance_after >= 0),
        biz_type TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, ref_id TEXT,
        note TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ledger_user_time ON credit_ledger(user_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('canvas','studio','audio')),
        style TEXT NOT NULL, description TEXT NOT NULL, canvas_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL, deleted_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS projects_user_time ON projects(user_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS assets (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL, category TEXT NOT NULL CHECK(category IN ('人设','场景','道具','站位','音频')),
        description TEXT NOT NULL, preview TEXT, updated_at INTEGER NOT NULL, deleted_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS assets_user_time ON assets(user_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS canvas_flows (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL, name TEXT NOT NULL, owner_type TEXT NOT NULL DEFAULT 'project',
        owner_id TEXT NOT NULL, data_json TEXT NOT NULL, canvas_revision INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS canvas_flows_user_scope ON canvas_flows(user_id, owner_type, owner_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS canvas_flow_versions (
        id TEXT PRIMARY KEY, flow_id TEXT NOT NULL REFERENCES canvas_flows(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL, name TEXT NOT NULL, data_json TEXT NOT NULL,
        canvas_revision INTEGER NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS canvas_flow_versions_flow ON canvas_flow_versions(flow_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS canvas_media (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        project_id TEXT, name TEXT NOT NULL, mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL,
        storage_key TEXT NOT NULL, meta_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS canvas_media_user ON canvas_media(user_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS ai_providers (
        id TEXT PRIMARY KEY, name TEXT NOT NULL,
        protocol TEXT NOT NULL CHECK(protocol IN ('openai','comfyui','volcengine','gemini','anthropic','modelscope','runninghub')),
        base_url TEXT NOT NULL, api_key TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ai_models (
        id INTEGER PRIMARY KEY AUTOINCREMENT, provider_id TEXT NOT NULL REFERENCES ai_providers(id) ON DELETE CASCADE,
        model_name TEXT NOT NULL, request_model_key TEXT NOT NULL, display_label TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('text','image','video')),
        credit_cost INTEGER NOT NULL DEFAULT 0 CHECK(credit_cost >= 0),
        enabled INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS ai_models_key_kind ON ai_models(request_model_key, kind);
      CREATE TABLE IF NOT EXISTS canvas_tasks (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        project_id TEXT, client_task_key TEXT, kind TEXT NOT NULL, model_key TEXT NOT NULL, prompt TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK(status IN ('queued','running','succeeded','failed')),
        credit_cost INTEGER NOT NULL DEFAULT 0, result_json TEXT, error_message TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS canvas_tasks_user ON canvas_tasks(user_id, updated_at DESC);
    `);
    // 兼容已存在旧版 canvas_tasks 表的平滑升级：事务内按需补列后再建唯一索引，重复启动幂等
    runInTransaction(db, () => {
      const cols = db.prepare('PRAGMA table_info(canvas_tasks)').all() as Array<{ name?: string }>;
      if (!cols.some(col => col.name === 'client_task_key')) {
        db.exec('ALTER TABLE canvas_tasks ADD COLUMN client_task_key TEXT');
      }
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS canvas_tasks_user_client_key ON canvas_tasks(user_id, client_task_key) WHERE client_task_key IS NOT NULL');
    });
    // 兼容已存在旧版 ai_providers 仅允许 openai 的 CHECK 约束：无损重建表扩展多渠道协议，重复启动幂等
    const providerTableDef = db
      .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='ai_providers'")
      .get() as { sql?: string } | undefined;
    if (providerTableDef?.sql && !providerTableDef.sql.includes("'comfyui'")) {
      db.exec('PRAGMA foreign_keys = OFF');
      try {
        runInTransaction(db, () => {
          db.exec(`
            CREATE TABLE ai_providers_migrated (
              id TEXT PRIMARY KEY, name TEXT NOT NULL,
              protocol TEXT NOT NULL CHECK(protocol IN ('openai','comfyui','volcengine','gemini','anthropic','modelscope','runninghub')),
              base_url TEXT NOT NULL, api_key TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1,
              updated_at TEXT NOT NULL
            );
            INSERT INTO ai_providers_migrated(id, name, protocol, base_url, api_key, enabled, updated_at)
            SELECT id, name, protocol, base_url, api_key, enabled, updated_at FROM ai_providers;
            DROP TABLE ai_providers;
            ALTER TABLE ai_providers_migrated RENAME TO ai_providers;
          `);
        });
      } finally {
        db.exec('PRAGMA foreign_keys = ON');
      }
      const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
      if (fkViolations.length > 0) {
        throw new Error('数据库 ai_providers 迁移后存在外键完整性异常');
      }
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// 注册、验证码消费和积分入账共用外层写事务，内层失败只回退到自己的保存点。
export function runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
  const nested = db.isTransaction;
  db.exec(nested ? 'SAVEPOINT mf_change' : 'BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec(nested ? 'RELEASE mf_change' : 'COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) {
      db.exec(nested ? 'ROLLBACK TO mf_change; RELEASE mf_change' : 'ROLLBACK');
    }
    throw error;
  }
}

export const profileQuery = `
  SELECT u.id, u.phone, u.nickname, u.role, u.created_at AS createdAt, a.balance AS credits
  FROM users u JOIN credit_accounts a ON a.user_id = u.id`;

export function toProfile(row: Record<string, unknown>): UserProfile {
  const user = row as unknown as Omit<UserProfile, 'maskedPhone'>;
  return { ...user, maskedPhone: maskPhone(user.phone) };
}

export function getUser(db: DatabaseSync, userId: string): UserProfile {
  const row = db.prepare(`${profileQuery} WHERE u.id = ?`).get(userId);
  if (!row) throw new AppError(404, '用户不存在');
  return toProfile(row);
}
