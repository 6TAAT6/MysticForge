import { API_BASE } from '../api/server'
import { advanceAuthSessionEpoch, getAuthSessionEpoch, hasAuthSession, type User, useAuth } from './store'

const KEEP_ALIVE_INTERVAL_MS = 10 * 60 * 1000

export type AuthRefreshResult = 'refreshed' | 'account_changed' | 'unauthorized' | 'failed'

type SessionResponse = {
  authenticated?: boolean
  user?: User
}

// 按「会话代次 + 预期账号」隔离在途刷新，杜绝旧账号迟到响应覆盖新账号或触发跨号重放
const refreshInFlightByKey = new Map<string, Promise<AuthRefreshResult>>()
let keepAliveStarted = false
let lastKeepAliveAttemptAt = 0

function isValidUser(value: unknown): value is User {
  if (!value || typeof value !== 'object') return false
  const user = value as Partial<User>
  return (
    (typeof user.sub === 'string' || typeof user.sub === 'number')
    && typeof user.login === 'string'
  )
}

export function clearTapCanvasClientStorage(): void {
  const prefixes = ['tap_user', 'tap_token', 'tapcanvas_', 'tapcanvas:', 'tapcanvas-', 'tapcanvas.']
  for (const store of [typeof localStorage !== 'undefined' ? localStorage : null, typeof sessionStorage !== 'undefined' ? sessionStorage : null]) {
    if (!store) continue
    try {
      const toRemove: string[] = []
      for (let i = 0; i < store.length; i += 1) {
        const k = store.key(i)
        if (k && prefixes.some((p) => k.startsWith(p))) toRemove.push(k)
      }
      for (const k of toRemove) store.removeItem(k)
    } catch {
      // 忽略存储受限环境
    }
  }
}

export function invalidatePendingSessionRefreshes(): number {
  refreshInFlightByKey.clear()
  return advanceAuthSessionEpoch()
}

async function performSessionRefresh(
  rawFetch: typeof window.fetch,
  expectedUserSub: string | number | null,
  expectedEpoch: number,
): Promise<AuthRefreshResult> {
  try {
    const response = await rawFetch(`${API_BASE}/auth/session`, {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
    })
    // 若等待期间发生账号切换、登出或重新水合，立即废弃本次旧代次响应，绝不覆盖新身份或清空新会话
    if (expectedEpoch !== getAuthSessionEpoch()) return 'account_changed'
    if (response.status === 401 || response.status === 403) return 'unauthorized'
    if (!response.ok) return 'failed'
    const body = (await response.json().catch(() => null)) as SessionResponse | null
    if (expectedEpoch !== getAuthSessionEpoch()) return 'account_changed'
    if (!body || !isValidUser(body.user)) return 'unauthorized'
    const currentSub = useAuth.getState().user?.sub ?? null
    const switchedFromExpected = expectedUserSub !== null && String(expectedUserSub) !== String(body.user.sub)
    const switchedFromCurrent = currentSub !== null && String(currentSub) !== String(body.user.sub)
    if (switchedFromExpected || switchedFromCurrent) {
      // 检测到同浏览器已切换账号：推进代次、清空上一账号缓存并更新为新身份，绝不重放旧写请求
      clearTapCanvasClientStorage()
      useAuth.getState().setAuth(body.user)
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('tapcanvas:account-changed', { detail: { user: body.user } }))
      }
      return 'account_changed'
    }
    useAuth.getState().setAuth(body.user)
    return 'refreshed'
  } catch {
    if (expectedEpoch !== getAuthSessionEpoch()) return 'account_changed'
    return 'failed'
  }
}

export function requestSessionRefresh(
  rawFetch: typeof window.fetch,
  expectedUserSub?: string | number | null,
  expectedEpoch?: number,
): Promise<AuthRefreshResult> {
  const epoch = expectedEpoch !== undefined ? expectedEpoch : getAuthSessionEpoch()
  const priorSub = expectedUserSub !== undefined ? expectedUserSub : (useAuth.getState().user?.sub ?? null)
  if (epoch !== getAuthSessionEpoch()) {
    return Promise.resolve('account_changed')
  }
  const key = `${epoch}:${priorSub !== null ? String(priorSub) : ''}`
  const existing = refreshInFlightByKey.get(key)
  if (existing) return existing
  const promise = performSessionRefresh(rawFetch, priorSub, epoch).finally(() => {
    if (refreshInFlightByKey.get(key) === promise) {
      refreshInFlightByKey.delete(key)
    }
  })
  refreshInFlightByKey.set(key, promise)
  return promise
}

function requestKeepAlive(rawFetch: typeof window.fetch): void {
  if (!hasAuthSession()) return
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
  const now = Date.now()
  if (now - lastKeepAliveAttemptAt < KEEP_ALIVE_INTERVAL_MS) return
  lastKeepAliveAttemptAt = now
  const epoch = getAuthSessionEpoch()
  const currentSub = useAuth.getState().user?.sub ?? null
  void requestSessionRefresh(rawFetch, currentSub, epoch).then((result) => {
    if (epoch !== getAuthSessionEpoch()) return
    if (result === 'unauthorized') {
      clearTapCanvasClientStorage()
      useAuth.getState().clear()
      try {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({ type: 'mystic:unauthorized' }, window.location.origin)
        }
      } catch {
        // 忽略跨源 postMessage 异常
      }
    }
  })
}

export function startAuthSessionKeepAlive(rawFetch: typeof window.fetch): void {
  if (keepAliveStarted || typeof window === 'undefined') return
  keepAliveStarted = true
  window.setInterval(() => requestKeepAlive(rawFetch), KEEP_ALIVE_INTERVAL_MS)
  window.addEventListener('focus', () => requestKeepAlive(rawFetch))
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') requestKeepAlive(rawFetch)
    })
  }
}
