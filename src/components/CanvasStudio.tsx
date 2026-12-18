import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { Loader2 } from 'lucide-react';
import type { ProjectRecord, UserProfile } from '../../shared/types';
import { clearRestorePosition, useAppVersion } from '../stores/version';

export interface EmergencyDraftSaveOutcome {
  hasDirty: boolean;
  saved: boolean;
  label: string;
  backupText: string;
}

export type CanvasStudioView =
  | 'canvas'
  | 'video'
  | 'assets'
  | 'comfyui-settings';

export type CanvasFlushResult =
  | { ok: true }
  | { ok: false; reason: 'streaming' | 'save_failed'; message: string };

export interface CanvasStudioProps {
  user: UserProfile;
  project?: ProjectRecord;
  view: CanvasStudioView;
  active: boolean;
  reloadSignal?: number;
  modelsVersion?: number;
  pendingFlowRefreshByProject?: Record<string, number>;
  onConsumeProjectFlowRefresh?: (projectId: string) => void;
  flushRef?: MutableRefObject<(() => Promise<CanvasFlushResult>) | null>;
  onBack: () => void;
  onSwitchView?: (view: CanvasStudioView) => void;
  onProjectChanged?: (projectId: string, projectName?: string) => void;
  onProjectSwitchRejected?: (fallbackProjectId: string, message?: string) => void;
  onCreditsUpdated?: (credits: number) => void;
  registerEmergencyDraftSaver?: (saver: (() => EmergencyDraftSaveOutcome) | null) => void;
  onUnauthorized: () => void;
  onToast: (message: string) => void;
}

const VIEW_TO_PATH: Record<CanvasStudioView, string> = {
  canvas: '/tap-canvas/',
  video: '/canvas-app/static/video-stylize.html',
  assets: '/canvas-app/static/asset-manager.html',
  'comfyui-settings': '/canvas-app/static/comfyui-settings.html',
};

const VIEW_LOADING_LABEL: Record<CanvasStudioView, string> = {
  canvas: '正在载入玄机无限画布…',
  video: '正在载入一键成片工作台…',
  assets: '正在载入画布素材库…',
  'comfyui-settings': '正在载入 ComfyUI 设置…',
};

interface ViewBusySnapshot {
  busy: boolean;
  activeTasks: number;
  pendingUploads: number;
  unsaved: boolean;
}

function buildCanvasIframeUrl(view: CanvasStudioView, initialProjectId?: string, reloadNonce = 0): string {
  const base = VIEW_TO_PATH[view];
  const params = new URLSearchParams();
  params.set('embed', 'mysticforge');
  if (initialProjectId && view === 'canvas') {
    params.set('projectId', initialProjectId);
  }
  if (reloadNonce > 0) params.set('_r', String(reloadNonce));
  return `${base}?${params.toString()}`;
}

/**
 * 玄机万构一体化无边框内嵌工作区容器：
 * - 按登录账号保持单一保活实例，切换具体项目、其他顶栏工具时绝不销毁重挂载；
 * - 按子窗口精确隔离忙碌状态（生成任务 + 文件上传 + 保存中），拒绝跨窗口串态；
 * - 更新、退出、重载前强制等待画布明确回执 { ok: true }，任何失败/超时/异常一律拦截防止丢稿。
 */
export default function CanvasStudio({
  user,
  project,
  view,
  active,
  reloadSignal = 0,
  modelsVersion = 0,
  pendingFlowRefreshByProject,
  onConsumeProjectFlowRefresh,
  flushRef,
  onBack,
  onSwitchView,
  onProjectChanged,
  onProjectSwitchRejected,
  onCreditsUpdated,
  registerEmergencyDraftSaver,
  onUnauthorized,
  onToast,
}: CanvasStudioProps) {
  const { registerBeforeUpdateHook } = useAppVersion();
  const isAdmin = user.role === 'admin';
  const normalizeView = useCallback(
    (v: CanvasStudioView): CanvasStudioView => (!isAdmin && v === 'comfyui-settings' ? 'canvas' : v),
    [isAdmin],
  );

  const safeView = normalizeView(view);
  const initialCanvasProjectIdRef = useRef<string | undefined>(project?.id);
  const lastDispatchedProjectIdRef = useRef<string | undefined>(project?.id);
  const pendingOpenRequestIdRef = useRef<string | null>(null);
  const [mountedViews, setMountedViews] = useState<CanvasStudioView[]>(() => (active ? [safeView] : []));
  const [readyViews, setReadyViews] = useState<Partial<Record<CanvasStudioView, boolean>>>({});
  const [reloadNonces, setReloadNonces] = useState<Partial<Record<CanvasStudioView, number>>>({});
  const [loadSlow, setLoadSlow] = useState(false);

  const iframeRefs = useRef<Partial<Record<CanvasStudioView, HTMLIFrameElement | null>>>({});
  const prevReloadSignalRef = useRef(reloadSignal);
  const prevModelsVersionRef = useRef(modelsVersion);
  const canvasLoadedOnceRef = useRef(false);
  const refreshInFlightRef = useRef(false);
  const unmountedRef = useRef(false);
  const busyByViewRef = useRef<Partial<Record<CanvasStudioView, ViewBusySnapshot>>>({});
  const pendingSaveResolversRef = useRef<
    Map<string, { source: Window; resolve: (outcome: { ok: boolean; busy?: boolean; message?: string }) => void }>
  >(new Map());

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      for (const entry of pendingSaveResolversRef.current.values()) {
        entry.resolve({ ok: false, message: '画布已卸载，无法确认保存成功' });
      }
      pendingSaveResolversRef.current.clear();
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    setMountedViews((prev) => (prev.includes(safeView) ? prev : [...prev, safeView]));
  }, [active, safeView]);

  useEffect(() => {
    clearRestorePosition();
  }, []);

  // 主工作台切到指定项目画布时通过同源消息通知保活画布平滑切项，待子层确认成功后再落定目标 ID；失败可回退并重试
  useEffect(() => {
    const nextId = project?.id;
    if (!nextId || nextId === lastDispatchedProjectIdRef.current) return;
    if (pendingFlowRefreshByProject?.[nextId]) return;
    const frame = iframeRefs.current.canvas;
    if (!frame?.contentWindow || !readyViews.canvas) return;
    const requestId = `open-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    pendingOpenRequestIdRef.current = requestId;
    try {
      frame.contentWindow.postMessage(
        { type: 'mystic:open-project', requestId, projectId: nextId },
        window.location.origin,
      );
    } catch {
      pendingOpenRequestIdRef.current = null;
    }
  }, [pendingFlowRefreshByProject, project?.id, readyViews.canvas]);

  // 注册 401 同步应急保稿器：登录失效卸载画布前同步把脏稿按当前账号隔离暂存到 sessionStorage
  useEffect(() => {
    if (!registerEmergencyDraftSaver || !active || safeView !== 'canvas') return;
    const saver = (): EmergencyDraftSaveOutcome => {
      try {
        const win = iframeRefs.current.canvas?.contentWindow as
          | (Window & { __MYSTIC_SAVE_EMERGENCY_DRAFT__?: (uid?: string) => EmergencyDraftSaveOutcome })
          | null
          | undefined;
        if (win && typeof win.__MYSTIC_SAVE_EMERGENCY_DRAFT__ === 'function') {
          return win.__MYSTIC_SAVE_EMERGENCY_DRAFT__(user.id);
        }
      } catch {
        // 忽略跨窗口读取异常
      }
      return { hasDirty: false, saved: true, label: '画布', backupText: '' };
    };
    registerEmergencyDraftSaver(saver);
    return () => {
      registerEmergencyDraftSaver(null);
    };
  }, [active, registerEmergencyDraftSaver, safeView, user.id]);

  // 管理员修改模型渠道或定价后立即通知保活画布清空 5 分钟目录缓存并重载
  useEffect(() => {
    if (modelsVersion === prevModelsVersionRef.current) return;
    prevModelsVersionRef.current = modelsVersion;
    const frame = iframeRefs.current.canvas;
    if (!frame?.contentWindow) return;
    try {
      frame.contentWindow.postMessage({ type: 'mystic:models-updated' }, window.location.origin);
    } catch {
      // 忽略
    }
  }, [modelsVersion]);

  const currentReady = Boolean(readyViews[safeView]);
  const currentNonce = reloadNonces[safeView] ?? 0;

  useEffect(() => {
    if (!active || currentReady) {
      setLoadSlow(false);
      return;
    }
    setLoadSlow(false);
    const slowTimer = window.setTimeout(() => setLoadSlow(true), 6000);
    const revealTimer = window.setTimeout(() => {
      setReadyViews((prev) => (prev[safeView] ? prev : { ...prev, [safeView]: true }));
    }, 2200);
    return () => {
      window.clearTimeout(slowTimer);
      window.clearTimeout(revealTimer);
    };
  }, [active, currentNonce, currentReady, safeView]);

  const inspectBusySnapshot = useCallback((): { busy: boolean; message: string } => {
    for (const [v, snap] of Object.entries(busyByViewRef.current) as [CanvasStudioView, ViewBusySnapshot | undefined][]) {
      if (!snap || !iframeRefs.current[v]) continue;
      if (snap.activeTasks > 0) {
        return {
          busy: true,
          message: `画布中还有 ${snap.activeTasks} 个正在生成的任务，请等当前任务完成后再继续。`,
        };
      }
      if (snap.pendingUploads > 0) {
        return {
          busy: true,
          message: `画布中还有 ${snap.pendingUploads} 个素材正在上传，请等上传完成后再继续。`,
        };
      }
      if (snap.busy) {
        return {
          busy: true,
          message: '画布正在执行生成、上传或保存操作，请稍候完成后再继续。',
        };
      }
    }
    return { busy: false, message: '' };
  }, []);

  // 严格刷盘握手：只有目标画布明确回执 ok=true 且无在途任务时才放行；任何失败/超时/异常一律拒绝放行
  const flushCanvasSave = useCallback(async (): Promise<CanvasFlushResult> => {
    if (unmountedRef.current) {
      return { ok: false, reason: 'save_failed', message: '画布已关闭，无法确认保存结果。' };
    }
    const preCheck = inspectBusySnapshot();
    if (preCheck.busy) {
      return { ok: false, reason: 'streaming', message: preCheck.message };
    }
    const canvasFrame = iframeRefs.current.canvas;
    const canvasWin = canvasFrame?.contentWindow;
    if (!canvasWin) {
      return { ok: true };
    }
    const requestId = `flush-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const outcome = await new Promise<{ ok: boolean; busy?: boolean; message?: string }>((resolve) => {
      const timer = window.setTimeout(() => {
        pendingSaveResolversRef.current.delete(requestId);
        resolve({ ok: false, message: '等待画布保存回执超时，已暂停切换以防丢稿，请重试保存。' });
      }, 5000);
      pendingSaveResolversRef.current.set(requestId, {
        source: canvasWin,
        resolve: (result) => {
          window.clearTimeout(timer);
          pendingSaveResolversRef.current.delete(requestId);
          resolve(result);
        },
      });
      try {
        canvasWin.postMessage({ type: 'mystic:flush-save', requestId }, window.location.origin);
      } catch {
        window.clearTimeout(timer);
        pendingSaveResolversRef.current.delete(requestId);
        resolve({ ok: false, message: '无法通知画布执行保存，已暂停切换以防丢稿。' });
      }
    });
    if (unmountedRef.current) {
      return { ok: false, reason: 'save_failed', message: '画布已卸载，无法确认保存成功。' };
    }
    if (outcome.busy) {
      return { ok: false, reason: 'streaming', message: outcome.message || '画布中仍有进行中的任务，请等待完成。' };
    }
    if (!outcome.ok) {
      return { ok: false, reason: 'save_failed', message: outcome.message || '画布保存失败，已暂停操作以防丢稿，请重试。' };
    }
    const postCheck = inspectBusySnapshot();
    if (postCheck.busy) {
      return { ok: false, reason: 'streaming', message: postCheck.message };
    }
    return { ok: true };
  }, [inspectBusySnapshot]);

  useEffect(() => {
    if (!flushRef) return;
    flushRef.current = flushCanvasSave;
    return () => {
      if (flushRef.current === flushCanvasSave) flushRef.current = null;
    };
  }, [flushCanvasSave, flushRef]);

  useEffect(() => {
    return registerBeforeUpdateHook(async () => flushCanvasSave());
  }, [flushCanvasSave, registerBeforeUpdateHook]);

  // 保活画布按项目待刷新版本精确重载：隐藏期间绝不提前消耗信号，重新激活时先刷盘保护脏稿再拉取最新节点（B13）
  useEffect(() => {
    if (readyViews.canvas) {
      canvasLoadedOnceRef.current = true;
    }
  }, [readyViews.canvas]);

  useEffect(() => {
    if (!active) return;
    const targetProjectId = project?.id;
    const hasSignalChange = reloadSignal !== prevReloadSignalRef.current;
    const hasProjectFlowRefresh = Boolean(
      safeView === 'canvas' && targetProjectId && pendingFlowRefreshByProject?.[targetProjectId],
    );

    if (
      safeView === 'canvas' &&
      !canvasLoadedOnceRef.current &&
      initialCanvasProjectIdRef.current === targetProjectId
    ) {
      if (hasSignalChange) prevReloadSignalRef.current = reloadSignal;
      if (hasProjectFlowRefresh && targetProjectId) {
        onConsumeProjectFlowRefresh?.(targetProjectId);
      }
      return;
    }

    if (!hasSignalChange && !hasProjectFlowRefresh) return;
    if (refreshInFlightRef.current) return;

    refreshInFlightRef.current = true;
    void (async () => {
      try {
        if (safeView === 'canvas' && readyViews.canvas) {
          const flushed = await flushCanvasSave();
          if (!flushed.ok) {
            onToast(flushed.message || '画布存在未保存修改，已暂缓刷新分镜');
            if (
              targetProjectId &&
              lastDispatchedProjectIdRef.current &&
              lastDispatchedProjectIdRef.current !== targetProjectId
            ) {
              onProjectSwitchRejected?.(lastDispatchedProjectIdRef.current, flushed.message);
            }
            return;
          }
        }
        if (unmountedRef.current) return;
        if (hasSignalChange) {
          prevReloadSignalRef.current = reloadSignal;
        }
        if (safeView === 'canvas') {
          initialCanvasProjectIdRef.current = targetProjectId;
          lastDispatchedProjectIdRef.current = targetProjectId;
          pendingOpenRequestIdRef.current = null;
          if (hasProjectFlowRefresh && targetProjectId) {
            onConsumeProjectFlowRefresh?.(targetProjectId);
          }
        }
        setReadyViews((prev) => ({ ...prev, [safeView]: false }));
        setReloadNonces((prev) => ({ ...prev, [safeView]: (prev[safeView] ?? 0) + 1 }));
      } finally {
        refreshInFlightRef.current = false;
      }
    })();
  }, [
    active,
    flushCanvasSave,
    onConsumeProjectFlowRefresh,
    onProjectSwitchRejected,
    onToast,
    pendingFlowRefreshByProject,
    project?.id,
    readyViews.canvas,
    reloadSignal,
    safeView,
  ]);

  const reloadActiveView = async () => {
    if (safeView === 'canvas') {
      const flushed = await flushCanvasSave();
      if (!flushed.ok) {
        onToast(flushed.message || '画布未保存完成，已取消重新加载');
        return;
      }
    }
    setReadyViews((prev) => ({ ...prev, [safeView]: false }));
    setReloadNonces((prev) => ({ ...prev, [safeView]: (prev[safeView] ?? 0) + 1 }));
  };

  // 严格校验同源且匹配具体已挂载子 iframe 实例，杜绝其他同源标签页串改状态
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const matchedEntry = (Object.entries(iframeRefs.current) as [CanvasStudioView, HTMLIFrameElement | null][]).find(
        ([, el]) => el && el.contentWindow === event.source,
      );
      if (!matchedEntry) return;
      const [sourceView] = matchedEntry;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== 'object' || typeof data.type !== 'string') return;

      if (data.type === 'mystic:ready') {
        setReadyViews((prev) => (prev[sourceView] ? prev : { ...prev, [sourceView]: true }));
        if (sourceView === 'canvas' && typeof data.projectId === 'string' && data.projectId.trim()) {
          lastDispatchedProjectIdRef.current = data.projectId.trim();
        }
        return;
      }
      if (data.type === 'mystic:save-done') {
        const requestId = typeof data.requestId === 'string' ? data.requestId : '';
        const pending = requestId ? pendingSaveResolversRef.current.get(requestId) : undefined;
        if (pending && pending.source === event.source) {
          pending.resolve({
            ok: data.ok === true,
            busy: data.busy === true,
            message: typeof data.message === 'string' ? data.message : undefined,
          });
        }
        return;
      }
      if (data.type === 'mystic:open-project-result' && sourceView === 'canvas') {
        const requestId = typeof data.requestId === 'string' ? data.requestId : '';
        if (pendingOpenRequestIdRef.current && requestId && requestId !== pendingOpenRequestIdRef.current) {
          return;
        }
        pendingOpenRequestIdRef.current = null;
        const confirmedId = typeof data.projectId === 'string' ? data.projectId.trim() : '';
        if (data.ok === true) {
          if (confirmedId) lastDispatchedProjectIdRef.current = confirmedId;
        } else {
          lastDispatchedProjectIdRef.current = confirmedId || undefined;
          onProjectSwitchRejected?.(
            confirmedId,
            typeof data.message === 'string' ? data.message : undefined,
          );
        }
        return;
      }
      if (data.type === 'mystic:project-changed' && sourceView === 'canvas') {
        const projectId = typeof data.projectId === 'string' ? data.projectId.trim() : '';
        const projectName = typeof data.projectName === 'string' ? data.projectName.trim() : undefined;
        if (projectId) {
          lastDispatchedProjectIdRef.current = projectId;
          onProjectChanged?.(projectId, projectName);
        }
        return;
      }
      if (data.type === 'mystic:credits-updated' && typeof data.credits === 'number' && Number.isFinite(data.credits)) {
        onCreditsUpdated?.(Math.max(0, Math.floor(data.credits)));
        return;
      }
      if (data.type === 'mystic:back') {
        onBack();
        return;
      }
      if (data.type === 'mystic:unauthorized') {
        onUnauthorized();
        return;
      }
      if (data.type === 'mystic:toast' && typeof data.message === 'string' && data.message.trim()) {
        onToast(data.message.trim());
        return;
      }
      if (data.type === 'mystic:switch-view' && typeof data.view === 'string') {
        const target = data.view as CanvasStudioView;
        if (target in VIEW_TO_PATH) onSwitchView?.(normalizeView(target));
        return;
      }
      if (data.type === 'mystic:busy') {
        busyByViewRef.current[sourceView] = {
          busy: Boolean(data.busy),
          activeTasks: typeof data.activeTasks === 'number' && data.activeTasks > 0 ? data.activeTasks : 0,
          pendingUploads: typeof data.pendingUploads === 'number' && data.pendingUploads > 0 ? data.pendingUploads : 0,
          unsaved: Boolean(data.unsaved),
        };
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [normalizeView, onBack, onCreditsUpdated, onProjectChanged, onProjectSwitchRejected, onSwitchView, onToast, onUnauthorized]);

  return (
    <div
      className="canvas-shell is-embedded"
      style={{ display: active ? 'flex' : 'none' }}
      aria-hidden={!active}
    >
      <div className="canvas-shell-frame-wrap">
        {active && !currentReady && (
          <div className="canvas-shell-loading" role="status">
            <Loader2 size={22} className="spin" />
            <span>{VIEW_LOADING_LABEL[safeView]}</span>
            {loadSlow && (
              <button type="button" className="secondary" onClick={() => void reloadActiveView()}>
                重新加载当前视图
              </button>
            )}
          </div>
        )}
        {mountedViews.map((v) => {
          const nonce = reloadNonces[v] ?? 0;
          const isCurrent = active && v === safeView;
          const isReady = Boolean(readyViews[v]);
          const src = buildCanvasIframeUrl(v, v === 'canvas' ? initialCanvasProjectIdRef.current : undefined, nonce);
          return (
            <iframe
              key={`${user.id}:${v}:${nonce}`}
              ref={(el) => {
                iframeRefs.current[v] = el;
              }}
              className={`canvas-shell-iframe ${isReady ? '' : 'is-loading'}`}
              style={{ display: isCurrent ? 'block' : 'none' }}
              src={src}
              title={`玄机万构 · ${v}`}
              allow="clipboard-read; clipboard-write"
              onLoad={() => setReadyViews((prev) => (prev[v] ? prev : { ...prev, [v]: true }))}
            />
          );
        })}
      </div>
    </div>
  );
}
