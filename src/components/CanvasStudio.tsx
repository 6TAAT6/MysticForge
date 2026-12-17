import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Coins,
  ExternalLink,
  Loader2,
  RefreshCw,
  SlidersHorizontal,
  Workflow,
} from 'lucide-react';
import type { ProjectRecord, UserProfile } from '../../shared/types';
import { BRAND_LOGO_DATA_URL } from '../assets/brandLogo';
import { clearRestorePosition, useAppVersion } from '../stores/version';

export interface EmergencyDraftSaveOutcome {
  hasDirty: boolean;
  saved: boolean;
  label: string;
  backupText: string;
}

export type CanvasStudioView =
  | 'canvas'
  | 'storyboard'
  | 'video'
  | 'agent'
  | 'assets'
  | 'api-settings'
  | 'comfyui-settings';

export interface CanvasStudioProps {
  user: UserProfile;
  project?: ProjectRecord;
  initialView?: CanvasStudioView;
  onBack: () => void;
  onOpenCredits: () => void;
  onUnauthorized: () => void;
  onToast: (message: string) => void;
}

const PRIMARY_TABS: readonly { id: CanvasStudioView; label: string }[] = [
  { id: 'canvas', label: '画布' },
  { id: 'storyboard', label: '分镜' },
  { id: 'video', label: '视频' },
  { id: 'agent', label: 'Agent工作流' },
  { id: 'assets', label: '资产' },
];

const VIEW_TO_PATH: Record<CanvasStudioView, string> = {
  canvas: '/canvas-app/static/canvas.html',
  storyboard: '/canvas-app/static/smart-canvas.html',
  video: '/canvas-app/static/video-stylize.html',
  agent: '/canvas-app/static/gpt-chat.html',
  assets: '/canvas-app/static/asset-manager.html',
  'api-settings': '/canvas-app/static/api-settings.html',
  'comfyui-settings': '/canvas-app/static/comfyui-settings.html',
};

function buildCanvasIframeUrl(view: CanvasStudioView, project?: ProjectRecord): string {
  const base = VIEW_TO_PATH[view];
  const params = new URLSearchParams();
  params.set('embed', 'mysticforge');
  if (project) {
    params.set('mf_project', project.id);
    if (project.name) params.set('mf_title', project.name);
    if (project.description) params.set('mf_prompt', project.description.slice(0, 1500));
  }
  return `${base}?${params.toString()}`;
}

export default function CanvasStudio({
  user,
  project,
  initialView = 'canvas',
  onBack,
  onOpenCredits,
  onUnauthorized,
  onToast,
}: CanvasStudioProps) {
  const { registerBeforeUpdateHook } = useAppVersion();
  const isAdmin = user.role === 'admin';
  const normalizeView = (v: CanvasStudioView): CanvasStudioView =>
    !isAdmin && (v === 'api-settings' || v === 'comfyui-settings') ? 'canvas' : v;

  const [view, setView] = useState<CanvasStudioView>(() => normalizeView(initialView));
  const [reloadNonce, setReloadNonce] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadSlow, setLoadSlow] = useState(false);

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const busyStateRef = useRef<{ activeTasks: number; unsaved: boolean }>({
    activeTasks: 0,
    unsaved: false,
  });

  useEffect(() => {
    setView(normalizeView(initialView));
  }, [initialView, isAdmin]);

  useEffect(() => {
    clearRestorePosition();
  }, []);

  const iframeSrc = useMemo(() => {
    const url = buildCanvasIframeUrl(view, project);
    return reloadNonce > 0 ? `${url}&_r=${reloadNonce}` : url;
  }, [project, reloadNonce, view]);

  useEffect(() => {
    setLoading(true);
    setLoadSlow(false);
    const slowTimer = window.setTimeout(() => setLoadSlow(true), 6000);
    // 若子页内部分字体或外链延迟触发 window.load，兜底 2.5 秒后渐显避免长时间遮挡已渲染界面
    const revealTimer = window.setTimeout(() => setLoading(false), 2500);
    return () => {
      window.clearTimeout(slowTimer);
      window.clearTimeout(revealTimer);
    };
  }, [iframeSrc]);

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
          iframeRef.current?.contentWindow?.postMessage(
            { type: 'mystic:flush-save' },
            window.location.origin,
          );
        } catch {
          // 忽略跨窗口消息异常
        }
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
      return { ok: true };
    });
  }, [registerBeforeUpdateHook]);

  // 严格校验同源 postMessage，承接画布内返回、401 登录态失效、提示与忙碌状态同步
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== 'object' || typeof data.type !== 'string') return;
      if (data.type === 'mystic:ready') {
        setLoading(false);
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
        if (target in VIEW_TO_PATH) setView(normalizeView(target));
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
  }, [onBack, onToast, onUnauthorized]);

  return (
    <div className="canvas-shell">
      <header className="canvas-shell-bar">
        <div className="canvas-shell-left">
          <button
            type="button"
            className="canvas-shell-home-btn"
            onClick={onBack}
            title="返回玄机万构工作台"
            aria-label="返回玄机万构工作台"
          >
            <img src={BRAND_LOGO_DATA_URL} width={24} height={24} alt="" aria-hidden="true" decoding="sync" />
            <ArrowLeft size={14} className="canvas-shell-back-arrow" />
          </button>
          <div className="canvas-shell-crumb">
            <strong>{project?.name || '玄机万构'}</strong>
            <span className="canvas-shell-sep">/</span>
            <span className="canvas-shell-sub">
              {PRIMARY_TABS.find((t) => t.id === view)?.label ||
                (view === 'api-settings' ? '模型接口设置' : 'ComfyUI 设置')}
            </span>
          </div>
        </div>

        <nav className="canvas-shell-tabs" role="tablist" aria-label="创作工作台模式切换">
          {PRIMARY_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={view === tab.id}
              className={view === tab.id ? 'active' : ''}
              onClick={() => setView(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </nav>

        <div className="canvas-shell-right">
          {isAdmin && (
            <>
              <button
                type="button"
                className={`canvas-shell-icon-btn ${view === 'api-settings' ? 'active' : ''}`}
                onClick={() => setView(view === 'api-settings' ? 'canvas' : 'api-settings')}
                title="模型与 API 接口设置（管理员）"
                aria-label="模型与 API 接口设置"
              >
                <SlidersHorizontal size={14} />
              </button>
              <button
                type="button"
                className={`canvas-shell-icon-btn ${view === 'comfyui-settings' ? 'active' : ''}`}
                onClick={() => setView(view === 'comfyui-settings' ? 'canvas' : 'comfyui-settings')}
                title="ComfyUI 节点设置（管理员）"
                aria-label="ComfyUI 节点设置"
              >
                <Workflow size={14} />
              </button>
            </>
          )}
          <button
            type="button"
            className="canvas-shell-credits"
            onClick={onOpenCredits}
            title="打开积分中心"
          >
            <Coins size={13} />
            <span>{user.credits.toLocaleString('zh-CN')}</span>
          </button>
          <button
            type="button"
            className="canvas-shell-icon-btn"
            onClick={() => setReloadNonce((n) => n + 1)}
            title="重新加载当前工作区"
            aria-label="重新加载当前工作区"
          >
            <RefreshCw size={14} />
          </button>
          <a
            className="canvas-shell-icon-btn"
            href={iframeSrc.replace(/([?&])embed=mysticforge(&|$)/, '$1').replace(/[?&]$/, '')}
            target="_blank"
            rel="noopener noreferrer"
            title="在新标签页全屏打开"
            aria-label="在新标签页全屏打开"
          >
            <ExternalLink size={14} />
          </a>
        </div>
      </header>

      <div className="canvas-shell-frame-wrap">
        {loading && (
          <div className="canvas-shell-loading" role="status">
            <Loader2 size={22} className="spin" />
            <span>正在载入玄机无限画布引擎…</span>
            {loadSlow && (
              <button
                type="button"
                className="secondary"
                onClick={() => setReloadNonce((n) => n + 1)}
              >
                重新连接画布
              </button>
            )}
          </div>
        )}
        <iframe
          ref={iframeRef}
          key={`${user.id}:${view}:${project?.id || 'main'}:${reloadNonce}`}
          className={`canvas-shell-iframe ${loading ? 'is-loading' : ''}`}
          src={iframeSrc}
          title="玄机万构 · 无限创作空间"
          allow="clipboard-read; clipboard-write"
          onLoad={() => setLoading(false)}
        />
      </div>
    </div>
  );
}
