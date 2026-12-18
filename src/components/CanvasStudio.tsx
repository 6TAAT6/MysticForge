import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { Loader2 } from 'lucide-react';
import type { ProjectRecord, UserProfile } from '../../shared/types';
import { clearRestorePosition, useAppVersion } from '../stores/version';
import {
  buildBeeftvCanvasUrl,
  decideBeeftvSyncAction,
  resolveBeeftvReloadTarget,
  resolveCanvasEngine,
  type CanvasEngineKind,
} from '../lib/canvas-engine';

export { buildBeeftvCanvasUrl, resolveCanvasEngine, type CanvasEngineKind };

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

type FrameSlot = 'beeftv-canvas' | 'tap-canvas' | 'video' | 'assets' | 'comfyui-settings';

export type CanvasFlushResult =
  | { ok: true }
  | { ok: false; reason: 'streaming' | 'save_failed'; message: string };

export interface CanvasStudioProps {
  user: UserProfile;
  project?: ProjectRecord;
  view: CanvasStudioView;
  active: boolean;
  beeftvEnabled?: boolean;
  beeftvBasePath?: string;
  reloadSignal?: number;
  modelsVersion?: number;
  pendingFlowRefreshByProject?: Record<string, number>;
  onConsumeProjectFlowRefresh?: (projectId: string, version?: number) => void;
  flushRef?: MutableRefObject<(() => Promise<CanvasFlushResult>) | null>;
  onBack: () => void;
  onSwitchView?: (view: CanvasStudioView) => void;
  onProjectChanged?: (projectId: string, projectName?: string) => void;
  onProjectSwitchRejected?: (fallbackProjectId: string, message?: string) => void;
  onBeeftvContextChanged?: (canvasId?: string) => void;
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

const SLOT_LOADING_LABEL: Record<FrameSlot, string> = {
  'beeftv-canvas': '正在载入 BeefTV 无限画布…',
  'tap-canvas': '正在载入玄机无限画布…',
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

interface BeeftvNavState {
  src: string;
  docNonce: number;
  targetCanvasId?: string;
}

interface BeeftvConfirmedContext {
  docNonce: number;
  ready: boolean;
  route: string;
  canvasId?: string;
}

function buildTapOrLegacyIframeUrl(
  slot: Exclude<FrameSlot, 'beeftv-canvas'>,
  initialProjectId?: string,
  reloadNonce = 0,
): string {
  const viewKey: CanvasStudioView = slot === 'tap-canvas' ? 'canvas' : slot;
  const base = VIEW_TO_PATH[viewKey];
  const params = new URLSearchParams();
  params.set('embed', 'mysticforge');
  if (initialProjectId && slot === 'tap-canvas') {
    params.set('projectId', initialProjectId);
  }
  if (reloadNonce > 0) params.set('_r', String(reloadNonce));
  return `${base}?${params.toString()}`;
}

/**
 * 玄机万构一体化无边框内嵌工作区容器：
 * - 按登录账号保持多槽位保活实例（BeefTV 画布 / 内置画布 / 一键成片 / 素材库 / 设置独立隔离），切换项目和顶栏工具绝不互相覆盖；
 * - 所有挂载视图（含后台隐藏的一键成片与素材上传）均受任务/上传保护，更新、退出、重载前逐一校验；
 * - BeefTV 导航与热同步严格区分外层请求目标、子层确认上下文和待同步版本，仅在匹配确认后消费待刷新信号。
 */
export default function CanvasStudio({
  user,
  project,
  view,
  active,
  beeftvEnabled = false,
  beeftvBasePath = '',
  reloadSignal = 0,
  modelsVersion = 0,
  pendingFlowRefreshByProject,
  onConsumeProjectFlowRefresh,
  flushRef,
  onBack,
  onSwitchView,
  onProjectChanged,
  onProjectSwitchRejected,
  onBeeftvContextChanged,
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
  const canvasEngine = resolveCanvasEngine({ beeftvEnabled, beeftvBasePath, project });
  const activeSlot: FrameSlot =
    safeView === 'canvas' ? (canvasEngine === 'beeftv' ? 'beeftv-canvas' : 'tap-canvas') : safeView;
  const cleanBeeftvBase = beeftvBasePath.trim().replace(/\/+$/, '');

  const initialTapProjectIdRef = useRef<string | undefined>(canvasEngine === 'tapcanvas' ? project?.id : undefined);
  const lastDispatchedTapProjectIdRef = useRef<string | undefined>(
    canvasEngine === 'tapcanvas' ? project?.id : undefined,
  );
  const pendingOpenRequestIdRef = useRef<string | null>(null);

  const [mountedSlots, setMountedSlots] = useState<FrameSlot[]>(() => (active ? [activeSlot] : []));
  const [visualReadySlots, setVisualReadySlots] = useState<Partial<Record<FrameSlot, boolean>>>({});
  const [tapContextReady, setTapContextReady] = useState(false);
  const [slotNonces, setSlotNonces] = useState<Partial<Record<Exclude<FrameSlot, 'beeftv-canvas'>, number>>>({});
  const [beeftvNav, setBeeftvNav] = useState<BeeftvNavState>(() => ({
    src: cleanBeeftvBase ? buildBeeftvCanvasUrl(cleanBeeftvBase, project?.beeftvCanvasId, 0) : '',
    docNonce: 0,
    targetCanvasId: project?.beeftvCanvasId,
  }));
  const [loadSlow, setLoadSlow] = useState(false);

  const iframeRefs = useRef<Partial<Record<FrameSlot, HTMLIFrameElement | null>>>({});
  const prevReloadSignalRef = useRef(reloadSignal);
  const prevModelsVersionRef = useRef(modelsVersion);
  const tapLoadedOnceRef = useRef(false);
  const refreshInFlightRef = useRef(false);
  const unmountedRef = useRef(false);
  const busyBySlotRef = useRef<Partial<Record<FrameSlot, ViewBusySnapshot>>>({});
  const pendingSaveResolversRef = useRef<
    Map<string, { source: Window; resolve: (outcome: { ok: boolean; busy?: boolean; message?: string }) => void }>
  >(new Map());

  const beeftvNavRef = useRef(beeftvNav);
  beeftvNavRef.current = beeftvNav;
  const beeftvConfirmedRef = useRef<BeeftvConfirmedContext>({
    docNonce: -1,
    ready: false,
    route: '',
    canvasId: undefined,
  });
  const beeftvWorkspaceHydratedNonceRef = useRef<number>(-1);
  const beeftvCanvasHydratedKeyRef = useRef<string>('');
  const beeftvSyncedVerByProjectRef = useRef<Record<string, number>>({});
  const lastOuterBeeftvReqRef = useRef<{
    active: boolean;
    projectId?: string;
    beeftvCanvasId?: string;
    pendingVer: number;
  }>({ active: false, pendingVer: 0 });
  const projectRef = useRef(project);
  projectRef.current = project;
  const pendingFlowRefreshRef = useRef(pendingFlowRefreshByProject);
  pendingFlowRefreshRef.current = pendingFlowRefreshByProject;
  const cleanBeeftvBaseRef = useRef(cleanBeeftvBase);
  cleanBeeftvBaseRef.current = cleanBeeftvBase;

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

  // 失去 BeefTV 授权或路径被清空时立即卸载 BeefTV 槽位并重置上下文
  useEffect(() => {
    if (beeftvEnabled && cleanBeeftvBase) return;
    setMountedSlots((prev) => prev.filter((slot) => slot !== 'beeftv-canvas'));
    setVisualReadySlots((prev) => {
      if (!prev['beeftv-canvas']) return prev;
      const next = { ...prev };
      delete next['beeftv-canvas'];
      return next;
    });
    beeftvConfirmedRef.current = { docNonce: -1, ready: false, route: '', canvasId: undefined };
    beeftvWorkspaceHydratedNonceRef.current = -1;
    beeftvCanvasHydratedKeyRef.current = '';
    lastOuterBeeftvReqRef.current = { active: false, pendingVer: 0 };
    onBeeftvContextChanged?.(undefined);
  }, [beeftvEnabled, cleanBeeftvBase, onBeeftvContextChanged]);

  // 首次按需挂载目标槽位，并为首载设定初始目标地址
  useEffect(() => {
    if (!active) return;
    if (activeSlot === 'tap-canvas' && !mountedSlots.includes('tap-canvas')) {
      initialTapProjectIdRef.current = project?.id;
      lastDispatchedTapProjectIdRef.current = project?.id;
    }
    if (activeSlot === 'beeftv-canvas' && cleanBeeftvBase && !mountedSlots.includes('beeftv-canvas')) {
      const nextSrc = buildBeeftvCanvasUrl(cleanBeeftvBase, project?.beeftvCanvasId, 0);
      setBeeftvNav({ src: nextSrc, docNonce: 0, targetCanvasId: project?.beeftvCanvasId });
      beeftvConfirmedRef.current = { docNonce: -1, ready: false, route: '', canvasId: undefined };
      beeftvWorkspaceHydratedNonceRef.current = -1;
      beeftvCanvasHydratedKeyRef.current = '';
      lastOuterBeeftvReqRef.current = {
        active: true,
        projectId: project?.id,
        beeftvCanvasId: project?.beeftvCanvasId,
        pendingVer: project?.id ? (pendingFlowRefreshByProject?.[project.id] ?? 0) : 0,
      };
    }
    setMountedSlots((prev) => (prev.includes(activeSlot) ? prev : [...prev, activeSlot]));
  }, [active, activeSlot, cleanBeeftvBase, mountedSlots, pendingFlowRefreshByProject, project?.beeftvCanvasId, project?.id]);

  useEffect(() => {
    clearRestorePosition();
  }, []);

  // 内置 TapCanvas 槽位平滑切项目
  useEffect(() => {
    if (activeSlot !== 'tap-canvas') return;
    const nextId = project?.id;
    if (!nextId || nextId === lastDispatchedTapProjectIdRef.current) return;
    if (pendingFlowRefreshByProject?.[nextId]) return;
    const frame = iframeRefs.current['tap-canvas'];
    if (!frame?.contentWindow || !tapContextReady) return;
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
  }, [activeSlot, pendingFlowRefreshByProject, project?.id, tapContextReady]);

  // 注册 401 同步应急保稿器：内置 TapCanvas 挂载时在登录失效卸载前按账号隔离暂存脏稿
  useEffect(() => {
    if (!registerEmergencyDraftSaver || !active || activeSlot !== 'tap-canvas') return;
    const saver = (): EmergencyDraftSaveOutcome => {
      try {
        const win = iframeRefs.current['tap-canvas']?.contentWindow as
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
  }, [active, activeSlot, registerEmergencyDraftSaver, user.id]);

  // 管理员修改模型渠道或定价后通知已挂载的内置画布清空目录缓存
  useEffect(() => {
    if (modelsVersion === prevModelsVersionRef.current) return;
    prevModelsVersionRef.current = modelsVersion;
    const frame = iframeRefs.current['tap-canvas'];
    if (!frame?.contentWindow) return;
    try {
      frame.contentWindow.postMessage({ type: 'mystic:models-updated' }, window.location.origin);
    } catch {
      // 忽略
    }
  }, [modelsVersion]);

  const currentVisualReady = Boolean(visualReadySlots[activeSlot]);
  const currentReloadKey =
    activeSlot === 'beeftv-canvas' ? beeftvNav.docNonce : (slotNonces[activeSlot] ?? 0);

  useEffect(() => {
    if (!active || currentVisualReady) {
      setLoadSlow(false);
      return;
    }
    setLoadSlow(false);
    const slowTimer = window.setTimeout(() => setLoadSlow(true), 6000);
    // 仅用于避免加载遮罩长期遮挡界面，绝不代表子应用上下文/监听已就绪
    const revealTimer = window.setTimeout(() => {
      setVisualReadySlots((prev) => (prev[activeSlot] ? prev : { ...prev, [activeSlot]: true }));
    }, 2200);
    return () => {
      window.clearTimeout(slowTimer);
      window.clearTimeout(revealTimer);
    };
  }, [active, activeSlot, currentReloadKey, currentVisualReady]);

  // 严格检查所有已挂载槽位（包含后台隐藏的视频/素材/设置/内置画布）的在途任务与上传
  const inspectBusySnapshot = useCallback((): { busy: boolean; message: string } => {
    for (const [slot, snap] of Object.entries(busyBySlotRef.current) as [FrameSlot, ViewBusySnapshot | undefined][]) {
      if (!snap || !iframeRefs.current[slot]) continue;
      if (snap.activeTasks > 0) {
        return {
          busy: true,
          message: `工作区中还有 ${snap.activeTasks} 个正在生成的任务，请等当前任务完成后再继续。`,
        };
      }
      if (snap.pendingUploads > 0) {
        return {
          busy: true,
          message: `工作区中还有 ${snap.pendingUploads} 个素材正在上传，请等上传完成后再继续。`,
        };
      }
      if (snap.busy) {
        return {
          busy: true,
          message: '工作区正在执行生成、上传或保存操作，请稍候完成后再继续。',
        };
      }
    }
    return { busy: false, message: '' };
  }, []);

  // 严格刷盘握手：先保护所有挂载视图的生成任务与上传，再对已挂载的内置画布执行保存回执握手
  const flushCanvasSave = useCallback(async (): Promise<CanvasFlushResult> => {
    if (unmountedRef.current) {
      return { ok: false, reason: 'save_failed', message: '画布已关闭，无法确认保存结果。' };
    }
    const preCheck = inspectBusySnapshot();
    if (preCheck.busy) {
      return { ok: false, reason: 'streaming', message: preCheck.message };
    }
    const tapFrame = iframeRefs.current['tap-canvas'];
    const tapWin = tapFrame?.contentWindow;
    if (!tapWin) {
      return { ok: true };
    }
    const requestId = `flush-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const outcome = await new Promise<{ ok: boolean; busy?: boolean; message?: string }>((resolve) => {
      const timer = window.setTimeout(() => {
        pendingSaveResolversRef.current.delete(requestId);
        resolve({ ok: false, message: '等待画布保存回执超时，已暂停切换以防丢稿，请重试保存。' });
      }, 5000);
      pendingSaveResolversRef.current.set(requestId, {
        source: tapWin,
        resolve: (result) => {
          window.clearTimeout(timer);
          pendingSaveResolversRef.current.delete(requestId);
          resolve(result);
        },
      });
      try {
        tapWin.postMessage({ type: 'mystic:flush-save', requestId }, window.location.origin);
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

  useEffect(() => {
    if (tapContextReady) {
      tapLoadedOnceRef.current = true;
    }
  }, [tapContextReady]);

  const navigateBeeftvTo = useCallback(
    (canvasId: string | undefined, forceReload = false) => {
      if (!cleanBeeftvBase) return;
      setBeeftvNav((prev) => {
        const nextNonce = prev.docNonce + 1;
        const nextSrc = buildBeeftvCanvasUrl(cleanBeeftvBase, canvasId, forceReload ? nextNonce : nextNonce);
        return { src: nextSrc, docNonce: nextNonce, targetCanvasId: canvasId };
      });
      beeftvConfirmedRef.current = { docNonce: -1, ready: false, route: '', canvasId: undefined };
      beeftvWorkspaceHydratedNonceRef.current = -1;
      beeftvCanvasHydratedKeyRef.current = '';
      setVisualReadySlots((prev) => ({ ...prev, 'beeftv-canvas': false }));
    },
    [cleanBeeftvBase],
  );

  // 单一 BeefTV 导航与热同步协调器：只在显式打开/切换外层目标、收到新待刷新版本或手动刷新时执行，绝不在父层重渲染时把子层内部切走的新画布拉回
  useEffect(() => {
    if (!active || activeSlot !== 'beeftv-canvas' || !cleanBeeftvBase) {
      lastOuterBeeftvReqRef.current = { ...lastOuterBeeftvReqRef.current, active: false };
      return;
    }
    if (!mountedSlots.includes('beeftv-canvas')) return;

    const hasManualReload = reloadSignal !== prevReloadSignalRef.current;
    if (hasManualReload) {
      prevReloadSignalRef.current = reloadSignal;
      const confirmed = beeftvConfirmedRef.current;
      const reloadTargetId = resolveBeeftvReloadTarget({
        confirmedReady: confirmed.ready,
        confirmedDocNonce: confirmed.docNonce,
        navDocNonce: beeftvNavRef.current.docNonce,
        confirmedCanvasId: confirmed.canvasId,
        navTargetCanvasId: beeftvNavRef.current.targetCanvasId,
        fallbackProjectCanvasId: project?.beeftvCanvasId,
      });
      navigateBeeftvTo(reloadTargetId, true);
      return;
    }

    const targetCanvasId = project?.beeftvCanvasId;
    const projectId = project?.id;
    const pendingVer = projectId ? (pendingFlowRefreshByProject?.[projectId] ?? 0) : 0;
    const prevReq = lastOuterBeeftvReqRef.current;
    const outerTargetChanged =
      !prevReq.active || prevReq.projectId !== projectId || prevReq.beeftvCanvasId !== targetCanvasId;
    const lastSyncedVer = projectId ? (beeftvSyncedVerByProjectRef.current[projectId] ?? 0) : 0;
    const hasNewPendingRefresh = Boolean(projectId && pendingVer > prevReq.pendingVer && pendingVer > lastSyncedVer);

    lastOuterBeeftvReqRef.current = {
      active: true,
      projectId,
      beeftvCanvasId: targetCanvasId,
      pendingVer,
    };

    if (!targetCanvasId || !projectId) return;
    if (!outerTargetChanged && !hasNewPendingRefresh) return;

    const frame = iframeRefs.current['beeftv-canvas'];
    const confirmed = beeftvConfirmedRef.current;
    const currentNav = beeftvNavRef.current;

    let actualPath = '';
    try {
      actualPath = frame?.contentWindow?.location?.pathname ?? '';
    } catch {
      actualPath = '';
    }

    const decision = decideBeeftvSyncAction({
      cleanBasePath: cleanBeeftvBase,
      targetCanvasId,
      navDocNonce: currentNav.docNonce,
      navTargetCanvasId: currentNav.targetCanvasId,
      confirmedReady: confirmed.ready,
      confirmedDocNonce: confirmed.docNonce,
      confirmedRoute: confirmed.route,
      confirmedCanvasId: confirmed.canvasId,
      actualPathname: actualPath,
      pendingVersion: pendingVer,
      lastSyncedVersion: lastSyncedVer,
    });

    if (decision.kind === 'post_sync' && frame?.contentWindow) {
      try {
        frame.contentWindow.postMessage(
          { type: 'beeftv:workspace-sync', activity: { kind: 'canvas-updated', canvasId: decision.canvasId } },
          window.location.origin,
        );
        beeftvSyncedVerByProjectRef.current[projectId] = decision.version;
        onConsumeProjectFlowRefresh?.(projectId, decision.version);
      } catch {
        // postMessage 失败时保留待刷新信号，待下次重连/重载补偿
      }
      return;
    }

    if (decision.kind === 'navigate') {
      navigateBeeftvTo(decision.canvasId, true);
    }
  }, [
    active,
    activeSlot,
    cleanBeeftvBase,
    mountedSlots,
    navigateBeeftvTo,
    onConsumeProjectFlowRefresh,
    pendingFlowRefreshByProject,
    project?.beeftvCanvasId,
    project?.id,
    reloadSignal,
  ]);

  // 内置 TapCanvas 与其他传统子视图的刷新/待同步重载控制
  useEffect(() => {
    if (!active || activeSlot === 'beeftv-canvas') return;
    const targetProjectId = project?.id;
    const hasSignalChange = reloadSignal !== prevReloadSignalRef.current;
    const hasProjectFlowRefresh = Boolean(
      activeSlot === 'tap-canvas' && targetProjectId && pendingFlowRefreshByProject?.[targetProjectId],
    );

    if (
      activeSlot === 'tap-canvas' &&
      !tapLoadedOnceRef.current &&
      initialTapProjectIdRef.current === targetProjectId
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
        if (activeSlot === 'tap-canvas' && tapContextReady) {
          const flushed = await flushCanvasSave();
          if (!flushed.ok) {
            onToast(flushed.message || '画布存在未保存修改，已暂缓刷新分镜');
            if (
              targetProjectId &&
              lastDispatchedTapProjectIdRef.current &&
              lastDispatchedTapProjectIdRef.current !== targetProjectId
            ) {
              onProjectSwitchRejected?.(lastDispatchedTapProjectIdRef.current, flushed.message);
            }
            return;
          }
        }
        if (unmountedRef.current) return;
        if (hasSignalChange) {
          prevReloadSignalRef.current = reloadSignal;
        }
        if (activeSlot === 'tap-canvas') {
          initialTapProjectIdRef.current = targetProjectId;
          lastDispatchedTapProjectIdRef.current = targetProjectId;
          pendingOpenRequestIdRef.current = null;
          setTapContextReady(false);
          if (hasProjectFlowRefresh && targetProjectId) {
            onConsumeProjectFlowRefresh?.(targetProjectId);
          }
        }
        setVisualReadySlots((prev) => ({ ...prev, [activeSlot]: false }));
        setSlotNonces((prev) => ({ ...prev, [activeSlot]: (prev[activeSlot] ?? 0) + 1 }));
      } finally {
        refreshInFlightRef.current = false;
      }
    })();
  }, [
    active,
    activeSlot,
    flushCanvasSave,
    onConsumeProjectFlowRefresh,
    onProjectSwitchRejected,
    onToast,
    pendingFlowRefreshByProject,
    project?.id,
    reloadSignal,
    tapContextReady,
  ]);

  const reloadActiveView = async () => {
    const preCheck = inspectBusySnapshot();
    if (preCheck.busy) {
      onToast(preCheck.message || '工作区存在进行中的任务，已取消重新加载');
      return;
    }
    if (activeSlot === 'beeftv-canvas') {
      const confirmed = beeftvConfirmedRef.current;
      const reloadTargetId = resolveBeeftvReloadTarget({
        confirmedReady: confirmed.ready,
        confirmedDocNonce: confirmed.docNonce,
        navDocNonce: beeftvNavRef.current.docNonce,
        confirmedCanvasId: confirmed.canvasId,
        navTargetCanvasId: beeftvNavRef.current.targetCanvasId,
        fallbackProjectCanvasId: project?.beeftvCanvasId,
      });
      navigateBeeftvTo(reloadTargetId, true);
      return;
    }
    if (activeSlot === 'tap-canvas') {
      const flushed = await flushCanvasSave();
      if (!flushed.ok) {
        onToast(flushed.message || '画布未保存完成，已取消重新加载');
        return;
      }
      setTapContextReady(false);
    }
    setVisualReadySlots((prev) => ({ ...prev, [activeSlot]: false }));
    setSlotNonces((prev) => ({ ...prev, [activeSlot]: (prev[activeSlot] ?? 0) + 1 }));
  };

  // 严格校验同源且匹配具体已挂载子 iframe 实例，杜绝其他同源标签页串改状态
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const matchedEntry = (Object.entries(iframeRefs.current) as [FrameSlot, HTMLIFrameElement | null][]).find(
        ([, el]) => el && el.contentWindow === event.source,
      );
      if (!matchedEntry) return;
      const [sourceSlot] = matchedEntry;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== 'object' || typeof data.type !== 'string') return;

      if (data.type === 'beeftv:context' && sourceSlot === 'beeftv-canvas' && beeftvEnabled) {
        setVisualReadySlots((prev) => (prev['beeftv-canvas'] ? prev : { ...prev, 'beeftv-canvas': true }));
        const ctx = data.context as { route?: unknown; canvasId?: unknown } | undefined;
        const routeStr = typeof ctx?.route === 'string' ? ctx.route : '';
        const canvasId =
          typeof ctx?.canvasId === 'string' && ctx.canvasId.trim() ? ctx.canvasId.trim() : undefined;
        const currentDocNonce = beeftvNavRef.current.docNonce;
        const frameWin = iframeRefs.current['beeftv-canvas']?.contentWindow;
        let actualPath = '';
        try {
          actualPath = frameWin?.location?.pathname ?? '';
        } catch {
          actualPath = '';
        }
        const cleanBase = cleanBeeftvBaseRef.current;
        const expectedCanvasPath = canvasId && cleanBase ? buildBeeftvCanvasUrl(cleanBase, canvasId, 0) : '';
        // 核对真实 pathname，拦截切到列表页后迟到的旧画布上下文消息（B11）
        const pathMatchesCanvas = Boolean(canvasId && routeStr.startsWith('/canvas/') && (!actualPath || actualPath === expectedCanvasPath));
        const effectiveCanvasId = pathMatchesCanvas ? canvasId : undefined;

        beeftvConfirmedRef.current = {
          docNonce: currentDocNonce,
          ready: true,
          route: routeStr,
          canvasId: effectiveCanvasId,
        };
        onBeeftvContextChanged?.(effectiveCanvasId);

        if (!frameWin) return;
        const currentProj = projectRef.current;
        const pendingMap = pendingFlowRefreshRef.current;
        const pendingVer = currentProj?.id ? (pendingMap?.[currentProj.id] ?? 0) : 0;
        const lastSyncedVer = currentProj?.id ? (beeftvSyncedVerByProjectRef.current[currentProj.id] ?? 0) : 0;

        // 遵循原版双阶段首载时序：先由 user-layout 上报空 ID 触发 workspace-updated，待画布选区上下文上报真实 canvasId 后再触发 canvas-updated（B11）
        if (!effectiveCanvasId) {
          if (beeftvWorkspaceHydratedNonceRef.current !== currentDocNonce) {
            try {
              frameWin.postMessage(
                { type: 'beeftv:workspace-sync', activity: { kind: 'workspace-updated' } },
                window.location.origin,
              );
              beeftvWorkspaceHydratedNonceRef.current = currentDocNonce;
            } catch {
              // 忽略
            }
          }
          return;
        }

        const canvasHydrateKey = `${currentDocNonce}:${effectiveCanvasId}`;
        const needsCanvasHydration = beeftvCanvasHydratedKeyRef.current !== canvasHydrateKey;
        const matchesPendingProject = Boolean(
          currentProj?.id &&
            currentProj.beeftvCanvasId === effectiveCanvasId &&
            pendingVer > lastSyncedVer,
        );
        if (needsCanvasHydration || matchesPendingProject) {
          try {
            frameWin.postMessage(
              {
                type: 'beeftv:workspace-sync',
                activity: { kind: 'canvas-updated', canvasId: effectiveCanvasId },
              },
              window.location.origin,
            );
            beeftvWorkspaceHydratedNonceRef.current = currentDocNonce;
            beeftvCanvasHydratedKeyRef.current = canvasHydrateKey;
            if (matchesPendingProject && currentProj?.id) {
              beeftvSyncedVerByProjectRef.current[currentProj.id] = pendingVer;
              onConsumeProjectFlowRefresh?.(currentProj.id, pendingVer);
            }
          } catch {
            // 发送失败时不消耗待同步标记，留待后续重试
          }
        }
        return;
      }

      if (data.type === 'mystic:ready') {
        setVisualReadySlots((prev) => (prev[sourceSlot] ? prev : { ...prev, [sourceSlot]: true }));
        if (sourceSlot === 'tap-canvas') {
          setTapContextReady(true);
          if (typeof data.projectId === 'string' && data.projectId.trim()) {
            lastDispatchedTapProjectIdRef.current = data.projectId.trim();
          }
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
      if (data.type === 'mystic:open-project-result' && sourceSlot === 'tap-canvas') {
        const requestId = typeof data.requestId === 'string' ? data.requestId : '';
        if (pendingOpenRequestIdRef.current && requestId && requestId !== pendingOpenRequestIdRef.current) {
          return;
        }
        pendingOpenRequestIdRef.current = null;
        const confirmedId = typeof data.projectId === 'string' ? data.projectId.trim() : '';
        if (data.ok === true) {
          if (confirmedId) lastDispatchedTapProjectIdRef.current = confirmedId;
        } else {
          lastDispatchedTapProjectIdRef.current = confirmedId || undefined;
          onProjectSwitchRejected?.(
            confirmedId,
            typeof data.message === 'string' ? data.message : undefined,
          );
        }
        return;
      }
      if (data.type === 'mystic:project-changed' && sourceSlot === 'tap-canvas') {
        const projectId = typeof data.projectId === 'string' ? data.projectId.trim() : '';
        const projectName = typeof data.projectName === 'string' ? data.projectName.trim() : undefined;
        if (projectId) {
          lastDispatchedTapProjectIdRef.current = projectId;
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
        busyBySlotRef.current[sourceSlot] = {
          busy: Boolean(data.busy),
          activeTasks: typeof data.activeTasks === 'number' && data.activeTasks > 0 ? data.activeTasks : 0,
          pendingUploads: typeof data.pendingUploads === 'number' && data.pendingUploads > 0 ? data.pendingUploads : 0,
          unsaved: Boolean(data.unsaved),
        };
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [
    beeftvEnabled,
    normalizeView,
    onBack,
    onBeeftvContextChanged,
    onConsumeProjectFlowRefresh,
    onCreditsUpdated,
    onProjectChanged,
    onProjectSwitchRejected,
    onSwitchView,
    onToast,
    onUnauthorized,
  ]);

  return (
    <div
      className="canvas-shell is-embedded"
      style={{ display: active ? 'flex' : 'none' }}
      aria-hidden={!active}
    >
      <div className="canvas-shell-frame-wrap">
        {active && !currentVisualReady && (
          <div className="canvas-shell-loading" role="status">
            <Loader2 size={22} className="spin" />
            <span>{SLOT_LOADING_LABEL[activeSlot]}</span>
            {loadSlow && (
              <button type="button" className="secondary" onClick={() => void reloadActiveView()}>
                重新加载当前视图
              </button>
            )}
          </div>
        )}
        {mountedSlots.map((slot) => {
          const isCurrent = active && slot === activeSlot;
          const isVisualReady = Boolean(visualReadySlots[slot]);
          if (slot === 'beeftv-canvas') {
            if (!beeftvEnabled || !beeftvNav.src) return null;
            return (
              <iframe
                key={`${user.id}:beeftv-canvas:${beeftvNav.docNonce}`}
                ref={(el) => {
                  iframeRefs.current['beeftv-canvas'] = el;
                }}
                className={`canvas-shell-iframe ${isVisualReady ? '' : 'is-loading'}`}
                style={{ display: isCurrent ? 'block' : 'none' }}
                src={beeftvNav.src}
                title="玄机万构 · BeefTV 无限画布"
                allow="clipboard-read; clipboard-write; fullscreen"
                onLoad={() =>
                  setVisualReadySlots((prev) => (prev['beeftv-canvas'] ? prev : { ...prev, 'beeftv-canvas': true }))
                }
              />
            );
          }
          const nonce = slotNonces[slot] ?? 0;
          const src = buildTapOrLegacyIframeUrl(
            slot,
            slot === 'tap-canvas' ? initialTapProjectIdRef.current : undefined,
            nonce,
          );
          return (
            <iframe
              key={`${user.id}:${slot}:${nonce}`}
              ref={(el) => {
                iframeRefs.current[slot] = el;
              }}
              className={`canvas-shell-iframe ${isVisualReady ? '' : 'is-loading'}`}
              style={{ display: isCurrent ? 'block' : 'none' }}
              src={src}
              title={`玄机万构 · ${slot}`}
              allow="clipboard-read; clipboard-write; fullscreen"
              onLoad={() => setVisualReadySlots((prev) => (prev[slot] ? prev : { ...prev, [slot]: true }))}
            />
          );
        })}
      </div>
    </div>
  );
}
