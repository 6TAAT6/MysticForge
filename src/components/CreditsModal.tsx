import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  CalendarCheck2,
  Coins,
  Loader2,
  ShieldCheck,
  Sparkles,
  TrendingDown,
  TrendingUp,
  Users,
  X,
} from 'lucide-react';
import type { AdminUserSummary, CreditsOverview, UserProfile } from '../../shared/types';
import { api, ApiError } from '../lib/api';
import { creditBizLabel, formatFullTime, parseStrictCreditDelta } from '../model';

export interface CreditsModalProps {
  user: UserProfile;
  onClose: () => void;
  onCreditsUpdated: (newBalance: number) => void;
  onToast: (message: string) => void;
}

type CreditsTab = 'ledger' | 'rules' | 'admin';

function makeIdempotencyKey(): string {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `adj-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function CreditsModal({
  user,
  onClose,
  onCreditsUpdated,
  onToast,
}: CreditsModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<CreditsTab>('ledger');
  const [overview, setOverview] = useState<CreditsOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [checkingIn, setCheckingIn] = useState(false);

  const [adminUsers, setAdminUsers] = useState<AdminUserSummary[]>([]);
  const [targetPhone, setTargetPhone] = useState(user.phone);
  const [adjustDelta, setAdjustDelta] = useState('100');
  const [adjustNote, setAdjustNote] = useState('团队创作积分补给');
  const [adjusting, setAdjusting] = useState(false);
  const [adminError, setAdminError] = useState('');

  // 稳定回调引用，避免父组件重渲染触发重复拉取循环
  const onCreditsUpdatedRef = useRef(onCreditsUpdated);
  onCreditsUpdatedRef.current = onCreditsUpdated;
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);

  // 为当前表单确认动作绑定唯一幂等键：网络失败重试时复用同一键，防止重复入账/扣款
  const pendingAdjustKeyRef = useRef<{ signature: string; key: string } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    const el = dialogRef.current;
    el?.showModal();
    return () => {
      mountedRef.current = false;
      el?.close();
    };
  }, []);

  const loadCredits = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError('');
    try {
      const data = await api.getCredits();
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setOverview(data);
      onCreditsUpdatedRef.current(data.balance);
      if (user.role === 'admin') {
        const list = await api.getAdminUsers();
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        setAdminUsers(list.users);
      }
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setError(err instanceof ApiError ? err.message : '积分数据加载失败');
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [user.id, user.role]);

  useEffect(() => {
    void loadCredits();
  }, [loadCredits]);

  const handleCheckin = async () => {
    if (checkingIn || overview?.checkedInToday) return;
    setCheckingIn(true);
    try {
      const res = await api.checkinCredits();
      if (!mountedRef.current) return;
      onCreditsUpdatedRef.current(res.balance);
      if (res.alreadyCheckedIn) {
        onToast('今天已经领过签到积分了');
      } else {
        onToast(`签到成功，已到账 +${res.awarded} 积分`);
      }
      await loadCredits();
    } catch (err) {
      if (mountedRef.current) {
        onToast(err instanceof ApiError ? err.message : '签到失败，请稍后重试');
      }
    } finally {
      if (mountedRef.current) setCheckingIn(false);
    }
  };

  const handleAdminAdjust = async (e: React.FormEvent) => {
    e.preventDefault();
    setAdminError('');
    const parsedDelta = parseStrictCreditDelta(adjustDelta);
    if (parsedDelta === null) {
      setAdminError('请输入非零纯整数积分（不支持小数或科学计数法，单笔上限 1000 万）');
      return;
    }
    const cleanTarget = targetPhone.trim();
    if (!/^1[3-9]\d{9}$/.test(cleanTarget)) {
      setAdminError('请输入正确的 11 位目标手机号');
      return;
    }
    const cleanNote = adjustNote.trim();
    if (!cleanNote) {
      setAdminError('请填写积分调整备注');
      return;
    }

    const signature = `${cleanTarget}|${parsedDelta}|${cleanNote}`;
    if (!pendingAdjustKeyRef.current || pendingAdjustKeyRef.current.signature !== signature) {
      pendingAdjustKeyRef.current = { signature, key: makeIdempotencyKey() };
    }
    const idempotencyKey = pendingAdjustKeyRef.current.key;

    setAdjusting(true);
    try {
      const res = await api.adminAdjustCredits({
        targetPhone: cleanTarget,
        delta: parsedDelta,
        note: cleanNote,
        idempotencyKey,
      });
      if (!mountedRef.current) return;
      // 已明确确认完成，清空本次幂等键，下一次新操作将生成新键
      pendingAdjustKeyRef.current = null;
      onToast(
        `已为 ${res.targetUser.nickname}（${res.targetUser.maskedPhone}）${parsedDelta > 0 ? `+${parsedDelta}` : parsedDelta} 积分`,
      );
      await loadCredits();
    } catch (err) {
      if (!mountedRef.current) return;
      // 4xx 明确业务拒收时清除键，网络错误/5xx 保留同键供安全重试
      if (err instanceof ApiError && err.status >= 400 && err.status < 500) {
        pendingAdjustKeyRef.current = null;
      }
      setAdminError(err instanceof ApiError ? err.message : '积分调整请求未确认，可直接重试（已自动防重复入账）');
    } finally {
      if (mountedRef.current) setAdjusting(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="dialog credits-dialog"
      aria-labelledby="credits-modal-heading"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          const r = e.currentTarget.getBoundingClientRect();
          if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
            onClose();
          }
        }
      }}
    >
      <div className="dialog-head">
        <h2 id="credits-modal-heading" className="credits-title">
          <Sparkles size={18} />
          <span>积分中心</span>
        </h2>
        <button type="button" className="icon-button" onClick={onClose} aria-label="关闭积分中心">
          <X size={20} />
        </button>
      </div>

      {loading && !overview ? (
        <div className="credits-loading">
          <Loader2 size={22} className="spin" />
          <span>正在核对最新积分账本…</span>
        </div>
      ) : error ? (
        <div className="credits-loading">
          <p className="form-error">{error}</p>
          <button type="button" className="secondary" onClick={() => void loadCredits()}>
            重新加载
          </button>
        </div>
      ) : overview ? (
        <>
          <div className="credits-hero">
            <div className="credits-balance-block">
              <span className="credits-label">当前可用积分</span>
              <div className="credits-big-num">
                <span className="credit-star">✦</span>
                <strong>{overview.balance.toLocaleString('zh-CN')}</strong>
              </div>
              <div className="credits-stats-row">
                <span>
                  <TrendingUp size={13} /> 累计获得 {overview.totalEarned}
                </span>
                <span>
                  <TrendingDown size={13} /> 累计消耗 {overview.totalSpent}
                </span>
              </div>
            </div>

            <div className="credits-checkin-card">
              <div>
                <strong>每日创作签到</strong>
                <small>每天领取 +{overview.dailyCheckinReward} 创作积分</small>
              </div>
              <button
                type="button"
                className={overview.checkedInToday ? 'secondary' : 'primary'}
                disabled={overview.checkedInToday || checkingIn}
                onClick={() => void handleCheckin()}
              >
                {checkingIn ? (
                  <Loader2 size={14} className="spin" />
                ) : (
                  <CalendarCheck2 size={15} />
                )}
                <span>{overview.checkedInToday ? '今日已签到' : `领取 +${overview.dailyCheckinReward}`}</span>
              </button>
            </div>
          </div>

          <div className="credits-tabs" role="tablist" aria-label="积分中心视图">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'ledger'}
              className={tab === 'ledger' ? 'selected' : ''}
              onClick={() => setTab('ledger')}
            >
              <Coins size={14} />
              <span>积分明细（{overview.ledger.length}）</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'rules'}
              className={tab === 'rules' ? 'selected' : ''}
              onClick={() => setTab('rules')}
            >
              <span>消耗标准与说明</span>
            </button>
            {user.role === 'admin' && (
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'admin'}
                className={tab === 'admin' ? 'selected' : ''}
                onClick={() => setTab('admin')}
              >
                <ShieldCheck size={14} />
                <span>管理员发放</span>
              </button>
            )}
          </div>

          {tab === 'ledger' && (
            <div className="ledger-list">
              {overview.ledger.length === 0 ? (
                <p className="ledger-empty">还没有积分变动记录，先点右上角签到领一笔体验积分吧。</p>
              ) : (
                overview.ledger.map((item) => (
                  <div key={item.id} className="ledger-row">
                    <div className="ledger-main">
                      <strong>{creditBizLabel(item.bizType)}</strong>
                      <small>{item.note}</small>
                    </div>
                    <div className="ledger-meta">
                      <span className={item.delta >= 0 ? 'delta-pos' : 'delta-neg'}>
                        {item.delta >= 0 ? `+${item.delta}` : item.delta}
                      </span>
                      <small>
                        余额 {item.balanceAfter} · {formatFullTime(item.createdAt)}
                      </small>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {tab === 'rules' && (
            <div className="rules-list">
              {overview.rules.map((rule) => (
                <div key={rule.id} className="rule-row">
                  <div>
                    <strong>{rule.name}</strong>
                    <small>{rule.description}</small>
                  </div>
                  <span className="rule-cost">
                    ✦ {rule.cost} / {rule.unit}
                  </span>
                </div>
              ))}
              <p className="rules-footnote">
                剧本智能体按所选任务档位固定预扣（5 或 15 积分），智能画布按所选模型配置的单次积分预扣；任务未完成或中途中断会自动退回积分，扣费与退回记录均可在「积分明细」中核对。
              </p>
            </div>
          )}

          {tab === 'admin' && user.role === 'admin' && (
            <div className="admin-credits-pane">
              <form className="admin-adjust-form" onSubmit={handleAdminAdjust}>
                <div className="admin-form-grid">
                  <label className="field-label">
                    目标手机号
                    <input
                      type="tel"
                      value={targetPhone}
                      maxLength={11}
                      onChange={(e) => {
                        setTargetPhone(e.target.value.replace(/\D/g, '').slice(0, 11));
                      }}
                      required
                    />
                  </label>
                  <label className="field-label">
                    变动积分（正数发放 / 负数扣减）
                    <input
                      type="text"
                      inputMode="numeric"
                      value={adjustDelta}
                      onChange={(e) => {
                        setAdjustDelta(e.target.value);
                      }}
                      required
                    />
                  </label>
                </div>
                <label className="field-label">
                  审计备注
                  <input
                    type="text"
                    maxLength={80}
                    value={adjustNote}
                    onChange={(e) => {
                      setAdjustNote(e.target.value);
                    }}
                    required
                  />
                </label>
                {adminError && (
                  <p className="form-error" role="alert">
                    {adminError}
                  </p>
                )}
                <div className="admin-adjust-actions">
                  <button type="submit" className="primary" disabled={adjusting}>
                    {adjusting ? <Loader2 size={14} className="spin" /> : null}
                    <span>确认调账</span>
                  </button>
                </div>
              </form>

              <div className="admin-users-box">
                <h4>
                  <Users size={14} /> 已注册成员（{adminUsers.length}）
                </h4>
                <div className="admin-users-list">
                  {adminUsers.map((member) => (
                    <button
                      key={member.id}
                      type="button"
                      className="admin-user-row"
                      onClick={() => {
                        setTargetPhone(member.phone);
                      }}
                    >
                      <span>
                        <strong>{member.nickname}</strong>
                        <small>
                          {member.maskedPhone} · {member.role === 'admin' ? '管理员' : '成员'}
                        </small>
                      </span>
                      <span className="admin-user-balance">✦ {member.credits}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
        </>
      ) : null}
    </dialog>
  );
}
