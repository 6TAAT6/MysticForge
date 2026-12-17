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
    `);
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
