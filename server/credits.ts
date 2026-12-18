import type { DatabaseSync } from 'node:sqlite';
import {
  DAILY_CHECKIN_REWARD, type AdminUserSummary, type CreditBizType,
  type CreditLedgerItem, type CreditRuleItem, type CreditsOverview,
} from '../shared/types.ts';
import { AppError, getUser, profileQuery, runInTransaction, toProfile } from './db.ts';

export const MAX_CREDIT_DELTA = 10_000_000;
export const MAX_CREDIT_BALANCE = 1_000_000_000;

const rules: CreditRuleItem[] = [
  { id: 'script', name: '剧本共创与单集翻译', cost: 5, unit: '次', description: '日常共创对话、局部改写润色、文本拉片或单集翻译（按任务档位固定计费）' },
  { id: 'script_heavy', name: '视频拉片 / 评分 / 策划 / 批量写集', cost: 15, unit: '次', description: '原片视频切镜转写拉片、五维深度评分、爆款共创策划、原著拆解、多集翻译或每批写 3 集' },
  { id: 'storyboard', name: '分镜设计', cost: 10, unit: '次', description: '在画布生成一组视觉分镜（实际消耗以所选平台模型配置为准）' },
  { id: 'image', name: '图片生成', cost: 10, unit: '张', description: '在画布生成一张参考图或分镜图（实际消耗以所选平台模型配置为准）' },
  { id: 'video', name: '视频生成', cost: 50, unit: '段', description: '在画布生成一段视频片段（实际消耗以所选平台模型配置为准）' },
  { id: 'audio', name: '音频生成', cost: 5, unit: '段', description: '生成一段配音或音效' },
];

export class InsufficientCreditsError extends AppError {
  constructor() {
    super(409, '积分不足，请核对可用余额');
    this.name = 'InsufficientCreditsError';
  }
}

interface CreditChange {
  userId: string;
  delta: number;
  bizType: CreditBizType;
  idempotencyKey: string;
  note: string;
  refId?: string | null;
}

const ledgerFields = `id, delta, balance_after AS balanceAfter, biz_type AS bizType,
  note, ref_id AS refId, created_at AS createdAt`;

function balanceOf(db: DatabaseSync, userId: string): number {
  const row = db.prepare('SELECT balance FROM credit_accounts WHERE user_id = ?').get(userId);
  if (!row) throw new AppError(404, '积分账户不存在');
  return Number(row.balance);
}

export function applyCreditChange(db: DatabaseSync, change: CreditChange) {
  const { userId, delta, bizType, idempotencyKey, note, refId = null } = change;
  if (!Number.isSafeInteger(delta) || delta === 0 || Math.abs(delta) > MAX_CREDIT_DELTA || !idempotencyKey.trim()) {
    throw new AppError(400, `积分变动须为绝对值不超过 ${MAX_CREDIT_DELTA} 的非零整数，且必须提供幂等键`);
  }
  return runInTransaction(db, () => {
    const previous = db.prepare(`SELECT user_id, ${ledgerFields} FROM credit_ledger
      WHERE idempotency_key = ?`).get(idempotencyKey);
    if (previous) {
      const { user_id, ...fields } = previous;
      if (user_id !== userId || fields.delta !== delta || fields.bizType !== bizType) {
        throw new AppError(409, '该幂等键已用于其他积分操作');
      }
      const entry = fields as unknown as CreditLedgerItem;
      return { entry, balance: balanceOf(db, userId), balanceAfter: entry.balanceAfter, applied: false };
    }

    const createdAt = new Date().toISOString();
    const result = delta < 0
      ? db.prepare(`UPDATE credit_accounts SET balance = balance + ?, updated_at = ?
          WHERE user_id = ? AND balance >= ?`).run(delta, createdAt, userId, -delta)
      : db.prepare(`UPDATE credit_accounts SET balance = balance + ?, updated_at = ?
          WHERE user_id = ? AND balance <= ?`).run(delta, createdAt, userId, MAX_CREDIT_BALANCE - delta);
    if (result.changes !== 1) {
      if (delta < 0) throw new InsufficientCreditsError();
      balanceOf(db, userId);
      throw new AppError(400, '积分余额超出单账户上限');
    }
    const balanceAfter = balanceOf(db, userId);
    const id = crypto.randomUUID();
    db.prepare(`INSERT INTO credit_ledger
      (id, user_id, delta, balance_after, biz_type, idempotency_key, ref_id, note, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, userId, delta, balanceAfter, bizType, idempotencyKey, refId, note, createdAt);
    const entry: CreditLedgerItem = { id, delta, balanceAfter, bizType, note, refId, createdAt };
    return { entry, balance: balanceAfter, balanceAfter, applied: true };
  });
}

const shanghaiDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });

function checkinKey(userId: string) {
  return `checkin:${userId}:${shanghaiDate.format(Date.now())}`;
}

export function performDailyCheckin(db: DatabaseSync, userId: string) {
  const { applied, balance, entry } = applyCreditChange(db, {
    userId, delta: DAILY_CHECKIN_REWARD, bizType: 'daily_checkin',
    idempotencyKey: checkinKey(userId), note: '每日签到',
  });
  return {
    awarded: applied ? DAILY_CHECKIN_REWARD : 0, balance, alreadyCheckedIn: !applied,
    ...(applied ? { entry } : {}),
  };
}

export function getCreditsOverview(db: DatabaseSync, userId: string): CreditsOverview {
  const rows = db.prepare(`
    WITH totals AS (
      SELECT COALESCE(SUM(MAX(delta, 0)), 0) AS totalEarned,
        COALESCE(SUM(MAX(-delta, 0)), 0) AS totalSpent,
        MAX(idempotency_key = ?) AS checkedInToday FROM credit_ledger WHERE user_id = ?
    ), recent AS (
      SELECT rowid AS seq, ${ledgerFields} FROM credit_ledger
        WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 50
    )
    SELECT balance, totals.*, recent.* FROM credit_accounts CROSS JOIN totals
      LEFT JOIN recent ON true WHERE user_id = ? ORDER BY createdAt DESC, seq DESC
  `).all(checkinKey(userId), userId, userId, userId);
  const first = rows[0];
  if (!first) throw new AppError(404, '积分账户不存在');
  return {
    balance: Number(first.balance), totalEarned: Number(first.totalEarned), totalSpent: Number(first.totalSpent),
    checkedInToday: Boolean(first.checkedInToday), dailyCheckinReward: DAILY_CHECKIN_REWARD, rules,
    ledger: rows.filter(row => row.id).map(({ id, delta, balanceAfter, bizType, note, refId, createdAt }) =>
      ({ id, delta, balanceAfter, bizType, note, refId, createdAt }) as CreditLedgerItem),
  };
}

export function listAdminUsers(db: DatabaseSync): AdminUserSummary[] {
  return db.prepare(`${profileQuery} ORDER BY u.created_at DESC, u.rowid DESC`).all().map(toProfile);
}

/** 仅主管理员可调用：查询指定员工最近的积分收支与模型消耗流水 */
export function getAdminUserLedger(db: DatabaseSync, targetUserId: string) {
  const user = getUser(db, targetUserId);
  const rows = db.prepare(`
    SELECT ${ledgerFields} FROM credit_ledger
    WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 50
  `).all(targetUserId) as unknown as CreditLedgerItem[];
  return { user, ledger: rows };
}

interface Adjustment {
  targetPhone: string;
  delta: number;
  note: string;
  idempotencyKey: string;
}

export function adminAdjustCredits(db: DatabaseSync, {
  targetPhone, delta, note, idempotencyKey,
}: Adjustment) {
  if (typeof note !== 'string' || !note.trim() || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
    throw new AppError(400, '调账必须提供非空备注与幂等键');
  }
  return runInTransaction(db, () => {
    const user = db.prepare('SELECT id FROM users WHERE phone = ?').get(targetPhone);
    if (!user) throw new AppError(404, '目标手机号尚未注册');
    const userId = String(user.id);
    const { entry } = applyCreditChange(db, {
      userId, delta, bizType: delta > 0 ? 'admin_grant' : 'admin_deduct',
      note: note.trim(), idempotencyKey: `admin:${idempotencyKey.trim()}`,
    });
    return { targetUser: getUser(db, userId), entry };
  });
}
