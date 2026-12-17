import { createHash, randomBytes, randomInt, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { WELCOME_CREDITS } from '../shared/types.ts';
import { applyCreditChange } from './credits.ts';
import { AppError, getUser, profileQuery, runInTransaction, toProfile } from './db.ts';

const sessionSeconds = 30 * 24 * 60 * 60;
const cooldownSeconds = 60;
const maxSmsFailures = 5;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const salt = () => randomBytes(16).toString('hex');
const derive = (value: string, hexSalt: string) => scryptSync(value, Buffer.from(hexSalt, 'hex'), 64);

// 记录隔离演示模式下最近验证码的失败尝试次数（达上限立即作废该验证码）
const smsFailCounts = new Map<string, number>();

export function isSmsDemoModeEnabled(): boolean {
  return process.env.MYSTIC_SMS_DEMO_MODE === '1';
}

export function requirePhone(value: unknown): string {
  if (typeof value !== 'string' || !/^1[3-9]\d{9}$/.test(value)) {
    throw new AppError(400, '请输入有效的 11 位手机号');
  }
  return value;
}

function requirePassword(value: unknown): string {
  if (typeof value !== 'string' || Array.from(value).length < 6 || Array.from(value).length > 64) {
    throw new AppError(400, '密码长度应为 6 至 64 位');
  }
  return value;
}

function requireAgreement(value: unknown) {
  if (value !== true) throw new AppError(400, '请先阅读并同意用户协议');
}

export function checkOrigin(req: IncomingMessage) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method ?? '')) return;
  const origin = req.headers.origin;
  if (origin === undefined) return;
  const protocol = process.env.MYSTIC_COOKIE_SECURE === '1' ? 'https:' : 'http:';
  const allowed = process.env.MYSTIC_ALLOWED_ORIGINS?.split(',').map(item => item.trim()).filter(Boolean) ?? [];
  try {
    const url = new URL(origin);
    const host = req.headers.host;
    if (url.origin === origin && ['http:', 'https:'].includes(url.protocol) &&
        (allowed.includes(origin) || (host && new URL(`${protocol}//${host}`).origin === origin))) return;
  } catch {
    // 无效来源与跨站请求统一拒绝。
  }
  throw new AppError(403, '请求来源不受信任');
}

function sessionHash(req: IncomingMessage) {
  const token = /(?:^|;\s*)mf_session=([0-9a-f]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
  return token ? hash(token) : null;
}

function sessionCookie(token: string) {
  const secure = process.env.MYSTIC_COOKIE_SECURE === '1' ? '; Secure' : '';
  return `mf_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${token ? sessionSeconds : 0}${secure}`;
}

export function getSessionUser(db: DatabaseSync, req: IncomingMessage) {
  const digest = sessionHash(req);
  if (!digest) return null;
  const row = db.prepare(`${profileQuery} JOIN sessions s ON s.user_id = u.id
    WHERE s.token_hash = ? AND s.expires_at > ?`).get(digest, Date.now());
  return row ? toProfile(row) : null;
}

function startSession(db: DatabaseSync, userId: string) {
  const token = randomBytes(32).toString('hex');
  const now = Date.now();
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run(hash(token), userId, now + sessionSeconds * 1000, now);
  return { cookie: sessionCookie(token), user: getUser(db, userId) };
}

// 由注册或短信登录的写事务调用，空表判断和首次赠送一起提交。
function createUser(db: DatabaseSync, phone: string, nickname?: string, password?: { hash: string; salt: string }) {
  const userId = randomUUID();
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO users (id, phone, nickname, role, password_hash, password_salt, created_at)
    VALUES (?, ?, ?, CASE WHEN EXISTS(SELECT 1 FROM users) THEN 'member' ELSE 'admin' END, ?, ?, ?)`)
    .run(userId, phone, nickname?.trim() || `用户${phone.slice(-4)}`, password?.hash ?? null, password?.salt ?? null, now);
  db.prepare('INSERT INTO credit_accounts (user_id, updated_at) VALUES (?, ?)').run(userId, now);
  applyCreditChange(db, {
    userId, delta: WELCOME_CREDITS, bizType: 'welcome', idempotencyKey: `welcome:${userId}`, note: '新用户注册奖励',
  });
  return userId;
}

function ensureSmsAvailable() {
  if (!isSmsDemoModeEnabled()) {
    throw new AppError(503, '短信服务尚未接入，请切换使用「密码登录」或「密码注册」');
  }
}

function issueSms(db: DatabaseSync, phone: string) {
  ensureSmsAvailable();
  // 密码/演示隔离保护：演示短信模式不得绕过已有密码账号（包括管理员）
  const existing = db.prepare('SELECT password_hash FROM users WHERE phone = ?').get(phone);
  if (existing?.password_hash) {
    throw new AppError(400, '该手机号已设置登录密码，请使用「密码登录」');
  }
  const code = String(randomInt(1_000_000)).padStart(6, '0');
  const codeSalt = salt();
  const codeHash = derive(code, codeSalt).toString('hex');
  return runInTransaction(db, () => {
    const now = Date.now();
    const latest = db.prepare('SELECT created_at FROM sms_codes WHERE phone = ? ORDER BY created_at DESC LIMIT 1').get(phone);
    if (latest && now - Number(latest.created_at) < cooldownSeconds * 1000) {
      throw new AppError(429, '验证码发送过于频繁，请稍后再试', {
        cooldownSeconds: Math.ceil((Number(latest.created_at) + cooldownSeconds * 1000 - now) / 1000),
      });
    }
    db.prepare(`INSERT INTO sms_codes (id, phone, code_hash, salt, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(randomUUID(), phone, codeHash, codeSalt, now + 300_000, now);
    return { ok: true, cooldownSeconds, demoMode: true, demoCode: code };
  });
}

function smsLogin(db: DatabaseSync, phone: string, code: unknown) {
  ensureSmsAvailable();
  const invalid = new AppError(400, '验证码无效或已过期，请重新获取');
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) throw invalid;
  const row = db.prepare('SELECT * FROM sms_codes WHERE phone = ? ORDER BY created_at DESC LIMIT 1').get(phone);
  if (!row || row.consumed_at !== null || Number(row.expires_at) <= Date.now()) throw invalid;
  const rowId = String(row.id);
  const matched = timingSafeEqual(derive(code, String(row.salt)), Buffer.from(String(row.code_hash), 'hex'));
  if (!matched) {
    const nextFails = (smsFailCounts.get(rowId) ?? 0) + 1;
    if (nextFails >= maxSmsFailures) {
      smsFailCounts.delete(rowId);
      db.prepare('UPDATE sms_codes SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL').run(Date.now(), rowId);
    } else {
      smsFailCounts.set(rowId, nextFails);
    }
    throw invalid;
  }
  return runInTransaction(db, () => {
    const now = Date.now();
    const result = db.prepare(`UPDATE sms_codes SET consumed_at = ?
      WHERE id = ? AND consumed_at IS NULL AND expires_at > ?
        AND id = (SELECT id FROM sms_codes WHERE phone = ? ORDER BY created_at DESC LIMIT 1)`)
      .run(now, row.id, now, phone);
    if (result.changes !== 1) throw invalid;
    smsFailCounts.delete(rowId);
    const existing = db.prepare('SELECT id, password_hash FROM users WHERE phone = ?').get(phone);
    if (existing?.password_hash) {
      throw new AppError(403, '该账号已启用密码保护，请使用「密码登录」');
    }
    const userId = existing ? String(existing.id) : createUser(db, phone);
    const { cookie, user } = startSession(db, userId);
    return { cookie, body: { user, isNewUser: !existing, welcomeCredits: existing ? 0 : WELCOME_CREDITS } };
  });
}

export function handleAuth(db: DatabaseSync, req: IncomingMessage, route: string, body: Record<string, unknown>) {
  switch (route) {
    case 'GET /api/auth/me':
      return { body: { user: getSessionUser(db, req), smsEnabled: isSmsDemoModeEnabled() } };
    case 'POST /api/auth/register': {
      requireAgreement(body.agreedTerms);
      const phone = requirePhone(body.phone);
      const password = requirePassword(body.password);
      if (body.nickname !== undefined && typeof body.nickname !== 'string') throw new AppError(400, '昵称须为文字');
      const nickname = body.nickname;
      const passwordSalt = salt();
      const passwordHash = derive(password, passwordSalt).toString('hex');
      return runInTransaction(db, () => {
        if (db.prepare('SELECT 1 FROM users WHERE phone = ?').get(phone)) throw new AppError(409, '该手机号已注册，请直接登录');
        const id = createUser(db, phone, nickname, { hash: passwordHash, salt: passwordSalt });
        const { cookie, user } = startSession(db, id);
        return { status: 201, cookie, body: { user, welcomeCredits: WELCOME_CREDITS } };
      });
    }
    case 'POST /api/auth/login': {
      const phone = requirePhone(body.phone);
      const password = requirePassword(body.password);
      const row = db.prepare('SELECT id, password_hash, password_salt FROM users WHERE phone = ?').get(phone);
      const derived = derive(password, String(row?.password_salt ?? salt()));
      if (!row?.password_hash || !timingSafeEqual(derived, Buffer.from(String(row.password_hash), 'hex'))) {
        throw new AppError(401, '手机号或密码错误');
      }
      const { cookie, user } = startSession(db, String(row.id));
      return { cookie, body: { user } };
    }
    case 'POST /api/auth/sms-code':
      return { body: issueSms(db, requirePhone(body.phone)) };
    case 'POST /api/auth/login-sms':
      requireAgreement(body.agreedTerms);
      return smsLogin(db, requirePhone(body.phone), body.code);
    case 'POST /api/auth/logout':
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sessionHash(req));
      return { cookie: sessionCookie(''), body: { ok: true } };
    default:
      throw new AppError(404, '接口不存在');
  }
}
