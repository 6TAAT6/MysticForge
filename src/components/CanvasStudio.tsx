import { useCallback, useEffect, useRef, useState } from 'react';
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
  | 'api-settings'
  | 'comfyui-settings';

export interface CanvasStudioProps {
  user: UserProfile;
  project?: ProjectRecord;
  view: CanvasStudioView;
  active: boolean;
  reloadSignal?: number;
  onBack: () => void;
  onSwitchView?: (view: CanvasStudioView) => void;
  onUnauthorized: () => void;
  onToast: (message: string) => void;
}

const VIEW_TO_PATH: Record<CanvasStudioView, string> = {
  canvas: '/canvas-app/static/canvas.html',
  video: '/canvas-app/static/video-stylize.html',
  assets: '/canvas-app/static/asset-manager.html',
  'api-settings': '/canvas-app/static/api-settings.html',
  'comfyui-settings': '/canvas-app/static/comfyui-settings.html',
};

const VIEW_LOADING_LABEL: Record<CanvasStudioView, string> = {
  canvas: '正在载入玄机无限画布…',
  video: '正在载入一键成片工作台…',
  assets: '正在载入画布素材库…',
  'api-settings': '正在载入模型接口设置…',
  'comfyui-settings': '正在载入 ComfyUI 设置…',
};

function buildCanvasIframeUrl(view: CanvasStudioView, project?: ProjectRecord, reloadNonce = 0): string {
  const base = VIEW_TO_PATH[view];
  const params = new URLSearchParams();
  params.set('embed', 'mysticforge');
  if (project && view === 'canvas') {
    params.set('mf_project', project.id);
    if (project.name) params.set('mf_title', project.name);
    if (project.description) params.set('mf_prompt', project.description.slice(0, 1500));
  }
  if (reloadNonce > 0) params.set('_r', String(reloadNonce));
  return `${base}?${params.toString()}`;
}

/**
 * 玄机万构一体化无边框内嵌工作区容器：
 * 与全站唯一顶部导航栏无缝融合，不再渲染重复顶栏或多余子标签；
 * 采用懒挂载保活池，在「剧本智能体 / 画布 / 一键成片 / 我的资产」间切换时原地保留画布状态，切回瞬间响应。
 */
export default function CanvasStudio({
  user,
  project,
  view,
  active,
  reloadSignal = 0,
  onBack,
  onSwitchView,
  onUnauthorized,
  onToast,
}: CanvasStudioProps) {
  const { registerBeforeUpdateHook } = useAppVersion();
  const isAdmin = user.role === 'admin';
  const normalizeView = useCallback(
    (v: CanvasStudioView): CanvasStudioView =>
      !isAdmin && (v === 'api-settings' || v === 'comfyui-settings') ? 'canvas' : v,
    [isAdmin],
  );

  const safeView = normalizeView(view);
  const [mountedViews, setMountedViews] = useState<CanvasStudioView[]>(() => (active ? [safeView] : []));
  const [readyViews, setReadyViews] = useState<Partial<Record<CanvasStudioView, boolean>>>({});
  const [reloadNonces, setReloadNonces] = useState<Partial<Record<CanvasStudioView, number>>>({});
  const [loadSlow, setLoadSlow] = useState(false);

  const iframeRefs = useRef<Partial<Record<CanvasStudioView, HTMLIFrameElement | null>>>({});
  const prevReloadSignalRef = useRef(reloadSignal);
  const busyStateRef = useRef<{ activeTasks: number; unsaved: boolean }>({
    activeTasks: 0,
    unsaved: false,
  });

  useEffect(() => {
    if (!active) return;
    setMountedViews((prev) => (prev.includes(safeView) ? prev : [...prev, safeView]));
  }, [active, safeView]);

  useEffect(() => {
    clearRestorePosition();
  }, []);

  useEffect(() => {
    if (reloadSignal !== prevReloadSignalRef.current) {
      prevReloadSignalRef.current = reloadSignal;
      if (active) {
        setReadyViews((prev) => ({ ...prev, [safeView]: false }));
        setReloadNonces((prev) => ({ ...prev, [safeView]: (prev[safeView] ?? 0) + 1 }));
      }
    }
  }, [active, reloadSignal, safeView]);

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
    }, 1800);
    return () => {
      window.clearTimeout(slowTimer);
      window.clearTimeout(revealTimer);
    };
  }, [active, currentNonce, currentReady, safeView]);

  const reloadActiveView = () => {
    setReadyViews((prev) => ({ ...prev, [safeView]: false }));
    setReloadNonces((prev) => ({ ...prev, [safeView]: (prev[safeView] ?? 0) + 1 }));
  };

  // 热更新保护钩子：画布存在进行中的生图/生视频任务时温和拦截刷新，避免中断创作
  useEffect(() => {
    return registerBeforeUpdateHook(async () => {
      if (busyStateRef.current.activeTasks > 0) {
        return {
          ok: false,
          reason: 'streaming',
          message: `画布中还有 ${busyStateRef.current.activeTasks} 个正在生成的任务，请等当前任务完成后再点更新。`,
        };
      }
      if (busyStateRef.current.unsaved) {
        try {
          Object.values(iframeRefs.current).forEach((frame) => {
            frame?.contentWindow?.postMessage({ type: 'mystic:flush-save' }, window.location.origin);
          });
        } catch {
          // 忽略跨窗口消息异常
        }
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
      return { ok: true };
    });
  }, [registerBeforeUpdateHook]);

  // 严格校验同源 postMessage，承接画布内返回、401 登录态失效、首屏就绪与忙碌状态同步
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== 'object' || typeof data.type !== 'string') return;
      if (data.type === 'mystic:ready') {
        const matched = (Object.entries(iframeRefs.current) as [CanvasStudioView, HTMLIFrameElement | null][]).find(
          ([, el]) => el && el.contentWindow === event.source,
        );
        const targetView = matched ? matched[0] : safeView;
        setReadyViews((prev) => (prev[targetView] ? prev : { ...prev, [targetView]: true }));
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
        busyStateRef.current = {
          activeTasks: typeof data.activeTasks === 'number' && data.activeTasks > 0 ? data.activeTasks : 0,
          unsaved: Boolean(data.unsaved),
        };
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [normalizeView, onBack, onSwitchView, onToast, onUnauthorized, safeView]);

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
              <button type="button" className="secondary" onClick={reloadActiveView}>
                重新加载当前视图
              </button>
            )}
          </div>
        )}
        {mountedViews.map((v) => {
          const nonce = reloadNonces[v] ?? 0;
          const isCurrent = active && v === safeView;
          const isReady = Boolean(readyViews[v]);
          const src = buildCanvasIframeUrl(v, project, nonce);
          return (
            <iframe
              key={`${user.id}:${v}:${project?.id || 'main'}:${nonce}`}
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
