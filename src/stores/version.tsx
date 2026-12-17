import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  DEFAULT_APP_VERSION,
  formatDisplayVersion,
  isVersionCompatible,
  normalizeVersion,
  type AppVersionInfo,
} from '../../shared/types';
import { subscribeServerBuildId } from '../lib/api';
import {
  DISMISSED_BUILD_KEY,
  isNewServerBuild,
  isSameVersionInfo,
  RESTORE_POSITION_KEY,
} from '../lib/version-helpers';

export type BeforeUpdateResult =
  | { ok: true }
  | {
      ok: false;
      reason: 'streaming' | 'save_failed' | 'conflict' | 'hard_blocked';
      message: string;
    };

export type BeforeUpdateHook = (options: {
  allowWhileStreaming: boolean;
  allowLocalFallback: boolean;
}) => Promise<BeforeUpdateResult>;

export interface CheckUpdateResult {
  checked: boolean;
  hasUpdate: boolean;
  mustUpdate: boolean;
  latest: AppVersionInfo | null;
}

export interface RestorePositionPayload {
  hash: string;
  windowX: number;
  windowY: number;
  containerSelector: string | null;
  containerLeft: number;
  containerTop: number;
  savedAt: number;
}

export interface VersionContextValue {
  currentVersion: string;
  displayVersion: string;
  currentBuildId: string;
  latestInfo: AppVersionInfo | null;
  hasUpdate: boolean;
  mustUpdate: boolean;
  bannerVisible: boolean;
  updating: boolean;
  preloadFailedMessage: string | null;
  updateNotice: {
    kind: 'streaming' | 'save_failed' | 'conflict' | 'hard_blocked';
    message: string;
  } | null;
  checkNow: () => Promise<CheckUpdateResult>;
  dismissBanner: () => void;
  reopenBanner: () => void;
  clearUpdateNotice: () => void;
  clearPreloadFailedMessage: () => void;
  applyUpdate: (options?: {
    allowWhileStreaming?: boolean;
    allowLocalFallback?: boolean;
  }) => Promise<void>;
  registerBeforeUpdateHook: (hook: BeforeUpdateHook) => () => void;
}

const VersionContext = createContext<VersionContextValue | null>(null);
const VersionCheckingContext = createContext<boolean>(false);

const CHUNK_LOAD_FAILED_EVENT = 'mysticforge:chunk-load-failed';
const POLL_INTERVAL_MS = 2 * 60 * 1000;
const MIN_CHECK_GAP_MS = 10 * 1000;

const CLIENT_VERSION = normalizeVersion(
  typeof __MYSTIC_APP_VERSION__ === 'string' ? __MYSTIC_APP_VERSION__ : DEFAULT_APP_VERSION,
  DEFAULT_APP_VERSION,
);
export const CLIENT_DISPLAY_VERSION = formatDisplayVersion(CLIENT_VERSION);
const CLIENT_BUILD_ID =
  typeof __MYSTIC_BUILD_ID__ === 'string' && __MYSTIC_BUILD_ID__.trim()
    ? __MYSTIC_BUILD_ID__.trim()
    : 'dev';

export function lazyWithRetry<T extends React.ComponentType<any>>(
  importer: () => Promise<{ default: T }>,
): React.LazyExoticComponent<T> {
  return React.lazy(async () => {
    try {
      return await importer();
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 300));
      try {
        return await importer();
      } catch (retryErr) {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent(CHUNK_LOAD_FAILED_EVENT));
        }
        throw retryErr;
      }
    }
  });
}

function readDismissedBuildId(): string | null {
  try {
    return localStorage.getItem(DISMISSED_BUILD_KEY);
  } catch {
    return null;
  }
}

function saveDismissedBuildId(buildId: string | null): void {
  try {
    if (buildId) localStorage.setItem(DISMISSED_BUILD_KEY, buildId);
    else localStorage.removeItem(DISMISSED_BUILD_KEY);
  } catch {
    // 忽略浏览器存储受限
  }
}

export function saveRestorePosition(): void {
  try {
    const stage = document.querySelector<HTMLElement>('.canvas-stage');
    const payload: RestorePositionPayload = {
      hash: window.location.hash || '#/',
      windowX: Math.max(0, Math.round(window.scrollX || 0)),
      windowY: Math.max(0, Math.round(window.scrollY || 0)),
      containerSelector: stage ? '.canvas-stage' : null,
      containerLeft: stage ? Math.max(0, Math.round(stage.scrollLeft || 0)) : 0,
      containerTop: stage ? Math.max(0, Math.round(stage.scrollTop || 0)) : 0,
      savedAt: Date.now(),
    };
    sessionStorage.setItem(RESTORE_POSITION_KEY, JSON.stringify(payload));
  } catch {
    // 忽略会话存储受限
  }
}

export function peekRestorePosition(): RestorePositionPayload | null {
  try {
    const raw = sessionStorage.getItem(RESTORE_POSITION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<RestorePositionPayload>;
    if (typeof parsed.savedAt !== 'number' || Date.now() - parsed.savedAt > 5 * 60 * 1000) {
      sessionStorage.removeItem(RESTORE_POSITION_KEY);
      return null;
    }
    return {
      hash: typeof parsed.hash === 'string' && parsed.hash.startsWith('#') ? parsed.hash : '#/',
      windowX: typeof parsed.windowX === 'number' && Number.isFinite(parsed.windowX) ? parsed.windowX : 0,
      windowY: typeof parsed.windowY === 'number' && Number.isFinite(parsed.windowY) ? parsed.windowY : 0,
      containerSelector: typeof parsed.containerSelector === 'string' ? parsed.containerSelector : null,
      containerLeft: typeof parsed.containerLeft === 'number' && Number.isFinite(parsed.containerLeft) ? parsed.containerLeft : 0,
      containerTop: typeof parsed.containerTop === 'number' && Number.isFinite(parsed.containerTop) ? parsed.containerTop : 0,
      savedAt: parsed.savedAt,
    };
  } catch {
    return null;
  }
}

export function clearRestorePosition(): void {
  try {
    sessionStorage.removeItem(RESTORE_POSITION_KEY);
  } catch {
    // 忽略
  }
}

export function VersionProvider({ children }: { children: React.ReactNode }) {
  const [latestInfo, setLatestInfo] = useState<AppVersionInfo | null>(null);
  const [dismissedBuildId, setDismissedBuildId] = useState<string | null>(() =>
    readDismissedBuildId(),
  );
  const [checking, setChecking] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [preloadFailedMessage, setPreloadFailedMessage] = useState<string | null>(null);
  const [updateNotice, setUpdateNotice] = useState<{
    kind: 'streaming' | 'save_failed' | 'conflict' | 'hard_blocked';
    message: string;
  } | null>(null);

  const hooksRef = useRef<Set<BeforeUpdateHook>>(new Set());
  const latestInfoRef = useRef<AppVersionInfo | null>(null);
  latestInfoRef.current = latestInfo;
  const lastCheckAtRef = useRef<number>(0);
  const inflightCheckRef = useRef<Promise<CheckUpdateResult> | null>(null);

  const computeFlags = useCallback((info: AppVersionInfo | null) => {
    if (!info) return { hasUpdate: false, mustUpdate: false };
    const compatible = isVersionCompatible(CLIENT_VERSION, info.minCompatibleVersion);
    const mustUpdate = !compatible;
    const hasUpdate = mustUpdate || isNewServerBuild(CLIENT_BUILD_ID, info);
    return { hasUpdate, mustUpdate };
  }, []);

  const checkNow = useCallback(
    async (force = true): Promise<CheckUpdateResult> => {
      const now = Date.now();
      const prevLatest = latestInfoRef.current;
      if (!force && now - lastCheckAtRef.current < MIN_CHECK_GAP_MS && prevLatest) {
        return { checked: false, ...computeFlags(prevLatest), latest: prevLatest };
      }
      if (inflightCheckRef.current) {
        return inflightCheckRef.current;
      }

      const task = (async (): Promise<CheckUpdateResult> => {
        setChecking(true);
        lastCheckAtRef.current = Date.now();
        try {
          const resp = await fetch('/api/version', {
            method: 'GET',
            cache: 'no-store',
            credentials: 'same-origin',
            headers: { 'Cache-Control': 'no-cache' },
          });
          if (!resp.ok) {
            return { checked: false, ...computeFlags(latestInfoRef.current), latest: latestInfoRef.current };
          }
          const data = (await resp.json()) as Partial<AppVersionInfo>;
          if (typeof data.version !== 'string' || typeof data.buildId !== 'string') {
            return { checked: false, ...computeFlags(latestInfoRef.current), latest: latestInfoRef.current };
          }
          const normalized: AppVersionInfo = {
            appName: typeof data.appName === 'string' && data.appName.trim() ? data.appName.trim() : '玄机万构',
            version: normalizeVersion(data.version, DEFAULT_APP_VERSION),
            displayVersion:
              typeof data.displayVersion === 'string' && data.displayVersion.trim()
                ? data.displayVersion.trim()
                : formatDisplayVersion(data.version),
            buildId: data.buildId.trim(),
            builtAt: typeof data.builtAt === 'string' ? data.builtAt : '',
            minCompatibleVersion: normalizeVersion(data.minCompatibleVersion, DEFAULT_APP_VERSION),
            releaseNotes: typeof data.releaseNotes === 'string' ? data.releaseNotes.trim() : '',
          };
          latestInfoRef.current = normalized;
          setLatestInfo((prev) => (isSameVersionInfo(prev, normalized) ? prev : normalized));
          return { checked: true, ...computeFlags(normalized), latest: normalized };
        } catch {
          return { checked: false, ...computeFlags(latestInfoRef.current), latest: latestInfoRef.current };
        } finally {
          setChecking(false);
          inflightCheckRef.current = null;
        }
      })();

      inflightCheckRef.current = task;
      return task;
    },
    [computeFlags],
  );

  useEffect(() => {
    void checkNow(true);

    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void checkNow(false);
      }
    }, POLL_INTERVAL_MS);

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void checkNow(false);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    const unsubscribeHeader = subscribeServerBuildId((serverBuildId) => {
      if (
        serverBuildId &&
        serverBuildId !== 'dev' &&
        CLIENT_BUILD_ID !== 'dev' &&
        serverBuildId !== CLIENT_BUILD_ID &&
        latestInfoRef.current?.buildId !== serverBuildId
      ) {
        void checkNow(true);
      }
    });

    const onPreloadError = () => {
      void checkNow(true);
    };
    window.addEventListener('vite:preloadError', onPreloadError);

    const onChunkFailed = () => {
      setPreloadFailedMessage(
        '部分页面模块加载失败（系统可能刚发布了新版），你可随时手动刷新加载最新版本。',
      );
      void checkNow(true);
    };
    window.addEventListener(CHUNK_LOAD_FAILED_EVENT, onChunkFailed);

    const onStorage = (event: StorageEvent) => {
      if (event.key === DISMISSED_BUILD_KEY) {
        setDismissedBuildId(event.newValue);
      }
    };
    window.addEventListener('storage', onStorage);

    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      unsubscribeHeader();
      window.removeEventListener('vite:preloadError', onPreloadError);
      window.removeEventListener(CHUNK_LOAD_FAILED_EVENT, onChunkFailed);
      window.removeEventListener('storage', onStorage);
    };
  }, [checkNow]);

  const { hasUpdate, mustUpdate } = useMemo(
    () => computeFlags(latestInfo),
    [computeFlags, latestInfo],
  );

  // 遵循自主选择更新基线：所有版本提醒（含兼容下限提高）均允许点「稍后」并在多标签页同步收起，右上角头像菜单保留红点入口
  const bannerVisible = useMemo(() => {
    if (!hasUpdate || !latestInfo) return false;
    return dismissedBuildId !== latestInfo.buildId;
  }, [hasUpdate, latestInfo, dismissedBuildId]);

  const dismissBanner = useCallback(() => {
    if (!latestInfo) return;
    saveDismissedBuildId(latestInfo.buildId);
    setDismissedBuildId(latestInfo.buildId);
    setUpdateNotice(null);
  }, [latestInfo]);

  const reopenBanner = useCallback(() => {
    saveDismissedBuildId(null);
    setDismissedBuildId(null);
  }, []);

  const clearUpdateNotice = useCallback(() => setUpdateNotice(null), []);
  const clearPreloadFailedMessage = useCallback(() => setPreloadFailedMessage(null), []);
  const checkNowManual = useCallback(() => checkNow(true), [checkNow]);

  const registerBeforeUpdateHook = useCallback((hook: BeforeUpdateHook) => {
    hooksRef.current.add(hook);
    return () => {
      hooksRef.current.delete(hook);
    };
  }, []);

  const applyUpdate = useCallback(
    async (options?: { allowWhileStreaming?: boolean; allowLocalFallback?: boolean }) => {
      if (updating) return;
      setUpdating(true);
      setUpdateNotice(null);
      const allowWhileStreaming = Boolean(options?.allowWhileStreaming);
      const allowLocalFallback = Boolean(options?.allowLocalFallback);
      try {
        for (const hook of Array.from(hooksRef.current)) {
          const result = await hook({ allowWhileStreaming, allowLocalFallback });
          if (!result.ok) {
            setUpdateNotice({ kind: result.reason, message: result.message });
            setUpdating(false);
            return;
          }
        }
        saveRestorePosition();
        window.location.reload();
      } catch {
        setUpdateNotice({
          kind: 'hard_blocked',
          message: '更新前保存检查发生异常，已留在当前页防止丢稿，请先确认内容已保存后重试。',
        });
        setUpdating(false);
      }
    },
    [updating],
  );

  const value = useMemo<VersionContextValue>(
    () => ({
      currentVersion: CLIENT_VERSION,
      displayVersion: CLIENT_DISPLAY_VERSION,
      currentBuildId: CLIENT_BUILD_ID,
      latestInfo,
      hasUpdate,
      mustUpdate,
      bannerVisible,
      updating,
      preloadFailedMessage,
      updateNotice,
      checkNow: checkNowManual,
      dismissBanner,
      reopenBanner,
      clearUpdateNotice,
      clearPreloadFailedMessage,
      applyUpdate,
      registerBeforeUpdateHook,
    }),
    [
      latestInfo,
      hasUpdate,
      mustUpdate,
      bannerVisible,
      updating,
      preloadFailedMessage,
      updateNotice,
      checkNowManual,
      dismissBanner,
      reopenBanner,
      clearUpdateNotice,
      clearPreloadFailedMessage,
      applyUpdate,
      registerBeforeUpdateHook,
    ],
  );

  return (
    <VersionContext.Provider value={value}>
      <VersionCheckingContext.Provider value={checking}>
        {children}
      </VersionCheckingContext.Provider>
    </VersionContext.Provider>
  );
}

export function useAppVersion(): VersionContextValue {
  const ctx = useContext(VersionContext);
  if (!ctx) throw new Error('useAppVersion 必须在 VersionProvider 内使用');
  return ctx;
}

export function useVersionChecking(): boolean {
  return useContext(VersionCheckingContext);
}
