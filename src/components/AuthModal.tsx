import React, { useEffect, useRef, useState } from 'react';
import { Check, Info, Loader2, Lock, Smartphone, X } from 'lucide-react';
import { WELCOME_CREDITS, type UserProfile } from '../../shared/types';
import { AUTH_SLIDES } from '../config';
import { BRAND_LOGO_DATA_URL } from '../assets/brandLogo';
import { api, ApiError } from '../lib/api';

export interface AuthModalProps {
  smsEnabled?: boolean;
  onClose: () => void;
  onSuccess: (
    user: UserProfile,
    welcomeCredits?: number,
    meta?: { beeftvEnabled?: boolean; beeftvBasePath?: string },
  ) => void;
}

type AuthMode = 'password-login' | 'password-register' | 'sms';

export function AuthModal({ smsEnabled = false, onClose, onSuccess }: AuthModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<AuthMode>(smsEnabled ? 'sms' : 'password-login');
  const [slideIndex, setSlideIndex] = useState(0);
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [nickname, setNickname] = useState('');
  const [agreed, setAgreed] = useState(true);
  const [cooldown, setCooldown] = useState(0);
  const [demoCodeHint, setDemoCodeHint] = useState('');
  const [sendingCode, setSendingCode] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [legalDoc, setLegalDoc] = useState<'terms' | 'privacy' | null>(null);

  useEffect(() => {
    const el = dialogRef.current;
    el?.showModal();
    return () => el?.close();
  }, []);

  useEffect(() => {
    const timer = setInterval(() => {
      setSlideIndex((prev) => (prev + 1) % AUTH_SLIDES.length);
    }, 4500);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setInterval(() => {
      setCooldown((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldown]);

  const cleanPhone = phone.replace(/\D/g, '').slice(0, 11);
  const phoneValid = /^1[3-9]\d{9}$/.test(cleanPhone);

  const handleSendCode = async () => {
    if (!smsEnabled) {
      setError('短信服务尚未接入，请切换「密码登录」或「密码注册」');
      return;
    }
    if (!phoneValid || cooldown > 0 || sendingCode) {
      if (!phoneValid) setError('请输入正确的 11 位中国大陆手机号');
      return;
    }
    setSendingCode(true);
    setError('');
    try {
      const res = await api.sendSmsCode(cleanPhone);
      setCooldown(res.cooldownSeconds || 60);
      if (res.demoMode && res.demoCode) {
        setDemoCodeHint(`测试演示模式：本次验证码为 ${res.demoCode}（5 分钟内有效）`);
        setCode(res.demoCode);
      } else {
        setDemoCodeHint('验证码已发送，请查收短信');
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '验证码发送失败，请稍后重试');
    } finally {
      setSendingCode(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (!phoneValid) {
      setError('请输入正确的 11 位手机号');
      return;
    }
    if ((mode === 'sms' || mode === 'password-register') && !agreed) {
      setError('请先勾选同意用户协议与隐私政策');
      return;
    }
    setSubmitting(true);
    try {
      if (mode === 'sms') {
        if (!smsEnabled) {
          setError('短信服务尚未接入，请切换「密码登录」或「密码注册」');
          setSubmitting(false);
          return;
        }
        if (!/^\d{6}$/.test(code.trim())) {
          setError('请输入 6 位数字验证码');
          setSubmitting(false);
          return;
        }
        const res = await api.loginWithSms({
          phone: cleanPhone,
          code: code.trim(),
          agreedTerms: agreed,
        });
        onSuccess(res.user, res.welcomeCredits, {
          beeftvEnabled: res.beeftvEnabled,
          beeftvBasePath: res.beeftvBasePath,
        });
      } else if (mode === 'password-login') {
        if (password.length < 6) {
          setError('请输入至少 6 位密码');
          setSubmitting(false);
          return;
        }
        const res = await api.loginWithPassword({ phone: cleanPhone, password });
        onSuccess(res.user, 0, {
          beeftvEnabled: res.beeftvEnabled,
          beeftvBasePath: res.beeftvBasePath,
        });
      } else {
        if (password.length < 6) {
          setError('请设置至少 6 位登录密码');
          setSubmitting(false);
          return;
        }
        const res = await api.registerWithPassword({
          phone: cleanPhone,
          password,
          nickname: nickname.trim() || undefined,
          agreedTerms: agreed,
        });
        onSuccess(res.user, res.welcomeCredits, {
          beeftvEnabled: res.beeftvEnabled,
          beeftvBasePath: res.beeftvBasePath,
        });
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '操作失败，请稍后重试');
    } finally {
      setSubmitting(false);
    }
  };

  const activeSlide = AUTH_SLIDES[slideIndex];

  return (
    <dialog
      ref={dialogRef}
      className="auth-dialog"
      aria-labelledby="auth-modal-heading"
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
      <div className="auth-shell">
        <div className="auth-visual">
          {AUTH_SLIDES.map((s, idx) => (
            <img
              key={s.title}
              src={s.image}
              alt=""
              className={`auth-visual-img ${idx === slideIndex ? 'active' : ''}`}
              aria-hidden="true"
            />
          ))}
          <div className="auth-visual-scrim" />
          <div className="auth-visual-copy">
            <span className="auth-visual-kicker">MYSTICFORGE STUDIO</span>
            <h2>{activeSlide.title}</h2>
            <p>{activeSlide.subtitle}</p>
            <div className="auth-slide-bars" role="tablist" aria-label="产品亮点轮播">
              {AUTH_SLIDES.map((s, idx) => (
                <button
                  key={s.title}
                  type="button"
                  role="tab"
                  aria-selected={idx === slideIndex}
                  aria-label={`查看第 ${idx + 1} 项介绍`}
                  className={idx === slideIndex ? 'active' : ''}
                  onClick={() => setSlideIndex(idx)}
                />
              ))}
            </div>
          </div>
        </div>

        <div className="auth-form-pane">
          <button
            type="button"
            className="auth-close"
            onClick={onClose}
            aria-label="关闭登录弹窗"
          >
            <X size={20} />
          </button>

          <div className="auth-brand-head">
            <img src={BRAND_LOGO_DATA_URL} alt="" width={44} height={44} decoding="sync" />
            <h1 id="auth-modal-heading">欢迎来到玄机万构</h1>
            <p className="auth-welcome-chip">新用户首次注册即赠 {WELCOME_CREDITS} 创作积分</p>
          </div>

          <div className="auth-mode-tabs" role="tablist" aria-label="登录方式">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'password-login'}
              className={mode === 'password-login' ? 'selected' : ''}
              onClick={() => {
                setMode('password-login');
                setError('');
              }}
            >
              <Lock size={13} />
              <span>密码登录</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'password-register'}
              className={mode === 'password-register' ? 'selected' : ''}
              onClick={() => {
                setMode('password-register');
                setError('');
              }}
            >
              <span>密码注册</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'sms'}
              className={mode === 'sms' ? 'selected' : ''}
              onClick={() => {
                setMode('sms');
                setError('');
              }}
            >
              <Smartphone size={13} />
              <span>验证码登录</span>
            </button>
          </div>

          <form className="auth-form" onSubmit={handleSubmit}>
            <label className="auth-input-row">
              <span className="phone-prefix">+86</span>
              <input
                type="tel"
                inputMode="numeric"
                autoComplete="tel-national"
                aria-label="手机号"
                placeholder="请输入 11 位手机号"
                maxLength={11}
                value={cleanPhone}
                onChange={(e) => {
                  setPhone(e.target.value.replace(/\D/g, '').slice(0, 11));
                  setError('');
                }}
                required
              />
            </label>

            {mode === 'sms' ? (
              <>
                {!smsEnabled ? (
                  <div className="auth-info-pill" role="status">
                    <Info size={15} />
                    <span>当前环境尚未接入真实短信服务，请使用「密码登录」或「密码注册」。</span>
                  </div>
                ) : (
                  <>
                    <div className="auth-input-row code-row">
                      <input
                        type="text"
                        inputMode="numeric"
                        aria-label="短信验证码"
                        placeholder="请输入 6 位验证码"
                        maxLength={6}
                        value={code}
                        onChange={(e) => {
                          setCode(e.target.value.replace(/\D/g, '').slice(0, 6));
                          setError('');
                        }}
                        required
                      />
                      <button
                        type="button"
                        className="code-send-btn"
                        disabled={sendingCode || cooldown > 0}
                        onClick={() => void handleSendCode()}
                      >
                        {sendingCode
                          ? '发送中…'
                          : cooldown > 0
                            ? `重新获取 ${cooldown}s`
                            : '获取验证码'}
                      </button>
                    </div>
                    {demoCodeHint && (
                      <div className="auth-verify-pill">
                        <span className="verify-check">
                          <Check size={13} />
                        </span>
                        <span>{demoCodeHint}</span>
                      </div>
                    )}
                  </>
                )}
              </>
            ) : (
              <>
                {mode === 'password-register' && (
                  <label className="auth-input-row">
                    <input
                      type="text"
                      maxLength={24}
                      aria-label="昵称"
                      placeholder="昵称（可选，默认以手机号尾号生成）"
                      value={nickname}
                      onChange={(e) => setNickname(e.target.value)}
                    />
                  </label>
                )}
                <label className="auth-input-row">
                  <input
                    type="password"
                    aria-label="登录密码"
                    autoComplete={mode === 'password-login' ? 'current-password' : 'new-password'}
                    placeholder={mode === 'password-login' ? '请输入登录密码' : '请设置登录密码（至少 6 位）'}
                    minLength={6}
                    maxLength={64}
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      setError('');
                    }}
                    required
                  />
                </label>
              </>
            )}

            {error && (
              <p className="auth-error" role="alert">
                {error}
              </p>
            )}

            <button
              type="submit"
              className="auth-submit"
              disabled={submitting || (mode === 'sms' && !smsEnabled)}
            >
              {submitting ? (
                <>
                  <Loader2 size={16} className="spin" />
                  <span>正在验证…</span>
                </>
              ) : mode === 'password-login' ? (
                '立即登录'
              ) : mode === 'password-register' ? (
                '注册并领取 100 积分'
              ) : (
                '登录/注册'
              )}
            </button>

            <label className="auth-terms">
              <input
                type="checkbox"
                checked={agreed}
                onChange={(e) => setAgreed(e.target.checked)}
              />
              <span>
                登录或注册即表示您同意我们的{' '}
                <button type="button" onClick={() => setLegalDoc('terms')}>
                  用户协议
                </button>{' '}
                和{' '}
                <button type="button" onClick={() => setLegalDoc('privacy')}>
                  隐私政策
                </button>
              </span>
            </label>
          </form>

          {legalDoc && (
            <div className="auth-legal-sheet" role="region" aria-label={legalDoc === 'terms' ? '用户协议' : '隐私政策'}>
              <div className="auth-legal-head">
                <strong>{legalDoc === 'terms' ? '玄机万构用户协议' : '玄机万构隐私政策'}</strong>
                <button type="button" onClick={() => setLegalDoc(null)} aria-label="关闭说明">
                  <X size={15} />
                </button>
              </div>
              <p>
                {legalDoc === 'terms'
                  ? '玄机万构提供 AI 影视与多模态内容创作工作台服务。用户应对提交与生成的内容承担合规责任；平台积分仅用于本工作台内的创作能力消耗，所有增减均以系统不可变账本流水为准。'
                  : '我们仅收集完成账号登录、项目保存与积分记账所需的手机号、昵称及创作数据。密码经单向加盐哈希存储，会话采用 HttpOnly 安全 Cookie 保护，不会向第三方出售用户资料。'}
              </p>
            </div>
          )}
        </div>
      </div>
    </dialog>
  );
}
