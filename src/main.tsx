import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowDownUp,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  BookOpen,
  BookOpenCheck,
  Bot,
  Box,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  Clapperboard,
  Clock3,
  Coins,
  ExternalLink,
  FileCheck2,
  FileText,
  FolderOpen,
  ImagePlus,
  Languages,
  Layers3,
  LayoutGrid,
  Loader2,
  LogOut,
  Mic,
  Mountain,
  Music2,
  Pencil,
  Plus,
  RefreshCcw,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  UserRound,
  Video,
  X,
} from 'lucide-react';
import type { ReactNode } from 'react';
import {
  APP_NAME,
  ASSET_CATEGORIES,
  type AssetCategory,
  type AssetRecord,
  type CanvasDocument,
  type ProjectKind,
  type ProjectRecord,
  type UserProfile,
} from '../shared/types';
import {
  AGENT_TOOLS,
  GALLERY_CATEGORIES,
  GALLERY_WORKS,
  HERO_SPOTLIGHT_SLIDES,
  PROJECT_STYLES,
  QUICK_PROMPTS,
  SCRIPT_AGENT_TOOLS,
  SHOWCASE_CARDS,
  type AgentToolIconKey,
  type AgentToolItem,
  type GalleryWorkItem,
  type QuickPromptItem,
  type ShowcaseCard,
} from './config';
import {
  advanceApiAuthEpoch,
  api,
  ApiError,
  getApiAuthEpoch,
  subscribeUnauthorized,
} from './lib/api';
import {
  filterActiveAssets,
  formatDateText,
  matchesSearch,
  projectKindLabel,
} from './model';
import { AdminModelSettingsModal } from './components/AdminModelSettingsModal';
import { AuthModal } from './components/AuthModal';
import { BRAND_LOGO_DATA_URL } from './assets/brandLogo';
import { clearCanvasBrowserState } from './lib/canvas-session';
import type { CanvasFlushResult, CanvasStudioView, EmergencyDraftSaveOutcome } from './components/CanvasStudio';
import { CreditsModal } from './components/CreditsModal';
import { RouteErrorBoundary } from './components/RouteErrorBoundary';
import { ScriptStudioWorkspace, type ScriptInitialLaunch } from './components/ScriptStudioWorkspace';
import { UpdateNoticeBar } from './components/UpdateNoticeBar';
import {
  MAIN_AGENT_CATALOG,
  resolveScriptTaskCreditCost,
  type MainAgentId,
  type ScriptTaskType,
  type SkillOverlayId,
  type TranslationConfig,
} from '../shared/script-types';
import {
  parseSubtitleCues,
  preprocessVideoForTeardown,
  type VideoPreprocessResult,
} from './utils/videoTeardown';
import {
  clearRestorePosition,
  lazyWithRetry,
  peekRestorePosition,
  useAppVersion,
  useVersionChecking,
  VersionProvider,
} from './stores/version';
import './styles.css';

const CanvasStudio = lazyWithRetry(() => import('./components/CanvasStudio'));
const AUTH_SYNC_KEY = 'mysticforge_auth_sync';

function broadcastAuthChange(userId: string | null): void {
  try {
    localStorage.setItem(AUTH_SYNC_KEY, JSON.stringify({ userId, at: Date.now() }));
  } catch {
    // 忽略存储受限
  }
}

function BrandLogo({ size = 30 }: { size?: number }) {
  return (
    <img
      aria-hidden="true"
      className="brand-logo-img"
      src={BRAND_LOGO_DATA_URL}
      width={size}
      height={size}
      decoding="sync"
      alt=""
    />
  );
}

function Badge({ children = 'New', tone = 'cyan' }: { children?: ReactNode; tone?: 'cyan' | 'warm' }) {
  return <span className={`badge ${tone === 'warm' ? 'badge-warm' : ''}`}>{children}</span>;
}

function kindIcon(kind: ProjectKind, size: number) {
  if (kind === 'canvas') return <LayoutGrid size={size} strokeWidth={1.75} />;
  if (kind === 'audio') return <Mic size={size} strokeWidth={1.75} />;
  return <Clapperboard size={size} strokeWidth={1.75} />;
}

function agentToolIcon(icon: AgentToolIconKey, size = 19) {
  switch (icon) {
    case 'video':
      return <Video size={size} strokeWidth={1.85} />;
    case 'storyboard':
      return <ImagePlus size={size} strokeWidth={1.85} />;
    case 'breakdown':
      return <BookOpenCheck size={size} strokeWidth={1.85} />;
    case 'agent':
      return <Bot size={size} strokeWidth={1.85} />;
    case 'score':
      return <FileCheck2 size={size} strokeWidth={1.85} />;
    case 'adapt':
      return <RefreshCcw size={size} strokeWidth={1.85} />;
    case 'translate':
      return <Languages size={size} strokeWidth={1.85} />;
    case 'qc':
      return <ShieldCheck size={size} strokeWidth={1.85} />;
  }
}

function buildToolSeededCanvas(tool: AgentToolItem, briefText: string, style: string): CanvasDocument {
  const now = Date.now();
  const inputNodeId = `tool-in-${now.toString(36)}`;
  const outputNodeId = `tool-out-${(now + 1).toString(36)}`;
  return {
    viewport: { x: 0, y: 0, zoom: 1 },
    nodes: [
      {
        id: inputNodeId,
        type: 'idea',
        title: `${tool.title} · 输入设定`,
        content: briefText || tool.starterTemplate,
        x: 72,
        y: 72,
      },
      {
        id: outputNodeId,
        type: tool.icon === 'storyboard' || tool.icon === 'video' ? 'visual' : 'script',
        title: `${tool.canvasSeedTitle}（${style}）`,
        content: `${tool.description}。已按「${style}」风格预置任务槽位，可继续补充画面镜头、角色主体或配音节点。`,
        x: 410,
        y: 120,
      },
    ],
  };
}

function buildSeededCanvas(promptText: string, style: string): CanvasDocument {
  const firstId = `idea-${Date.now().toString(36)}`;
  const secondId = `visual-${(Date.now() + 1).toString(36)}`;
  return {
    viewport: { x: 0, y: 0, zoom: 1 },
    nodes: [
      {
        id: firstId,
        type: 'idea',
        title: '核心创意起点',
        content: promptText,
        x: 72,
        y: 72,
      },
      {
        id: secondId,
        type: 'visual',
        title: `首幕视觉分镜（${style}）`,
        content: '延续核心创意光影基调，建议以远景氛围空镜切入主角近景眼神，留出后续多镜拆解与配音轨道扩展位。',
        x: 410,
        y: 120,
      },
    ],
  };
}

function deriveProjectTitle(promptText: string, kind: ProjectKind): string {
  const head = promptText
    .replace(/^\/\s*/, '')
    .split(/[，。！？、；\n]/)
    .map((s) => s.trim())
    .find(Boolean);
  if (head) return head.slice(0, 18);
  if (kind === 'canvas') return '未命名智能画布';
  if (kind === 'audio') return '未命名配音项目';
  return '未命名短剧项目';
}

function Dialog({
  title,
  children,
  onClose,
  wide = false,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const headingId = useRef(`dlg-${Math.random().toString(36).slice(2, 8)}`).current;
  useEffect(() => {
    const current = ref.current;
    current?.showModal();
    return () => current?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className={`dialog ${wide ? 'wide' : ''}`}
      aria-labelledby={headingId}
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
        <h2 id={headingId}>{title}</h2>
        <button type="button" className="icon-button" onClick={onClose} aria-label="关闭弹窗">
          <X size={20} />
        </button>
      </div>
      {children}
    </dialog>
  );
}

const HERO_SCRIPT_TOOL: AgentToolItem = {
  id: 'script-full-create',
  title: '写一部新剧',
  description: '从一句话开始，定人物、写分集剧本，再拆成分镜',
  tag: 'Agent',
  icon: 'agent',
  kind: 'studio',
  style: '真人',
  placeholder: '写下你的故事想法、人物关系或前三集反转构思（也可留空直接建空白项目）…',
  starterTemplate: '',
  canvasSeedTitle: '全流程剧本共创',
  priceHint: '共创 ✦ 5 ｜ 连写 3 集 ✦ 15',
  actionVerb: '写大纲',
  defaultMainAgent: 'gm3-1',
  defaultTaskType: 'chat',
};

function fileBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return window.btoa(binary);
}

type Modal =
  | { type: 'auth' }
  | { type: 'credits' }
  | { type: 'model-settings' }
  | { type: 'new'; kind?: ProjectKind }
  | { type: 'agent-tool'; tool: AgentToolItem }
  | { type: 'rename'; project: ProjectRecord }
  | { type: 'asset'; asset?: AssetRecord }
  | { type: 'help' }
  | { type: 'history' }
  | { type: 'delete'; target: 'project' | 'asset'; id: string; name: string; expectedUpdatedAt: number }
  | null;

type WorkspaceStatus = 'idle' | 'loading' | 'ready' | 'error';

interface NotesEmergencyDraft {
  userId: string;
  projectId: string;
  baseUpdatedAt: number;
  description: string;
  savedAt: number;
}

function notesDraftKey(userId: string, projectId: string): string {
  return `mysticforge_notes_draft:${userId}:${projectId}`;
}

function readNotesDraft(userId: string, projectId: string): NotesEmergencyDraft | null {
  try {
    const raw = sessionStorage.getItem(notesDraftKey(userId, projectId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<NotesEmergencyDraft>;
    if (
      parsed.userId === userId &&
      parsed.projectId === projectId &&
      typeof parsed.baseUpdatedAt === 'number' &&
      typeof parsed.description === 'string'
    ) {
      return parsed as NotesEmergencyDraft;
    }
  } catch {
    // 忽略损坏草稿
  }
  return null;
}

function writeVerifiedNotesDraft(draft: NotesEmergencyDraft): boolean {
  const key = notesDraftKey(draft.userId, draft.projectId);
  const serialized = JSON.stringify(draft);
  try {
    sessionStorage.setItem(key, serialized);
    return sessionStorage.getItem(key) === serialized;
  } catch {
    return false;
  }
}

function clearNotesDraft(userId: string, projectId: string): void {
  try {
    sessionStorage.removeItem(notesDraftKey(userId, projectId));
  } catch {
    // 忽略
  }
}

export function AppShell() {
  const {
    displayVersion,
    hasUpdate,
    latestInfo,
    checkNow,
    reopenBanner,
    registerBeforeUpdateHook,
  } = useAppVersion();
  const checkingVersion = useVersionChecking();

  const [route, setRoute] = useState(() => location.hash.slice(1) || '/');
  const [user, setUser] = useState<UserProfile | null>(null);
  const [smsEnabled, setSmsEnabled] = useState(false);
  const [authLoaded, setAuthLoaded] = useState(false);
  const [workspaceStatus, setWorkspaceStatus] = useState<WorkspaceStatus>('idle');
  const [workspaceError, setWorkspaceError] = useState('');
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [assets, setAssets] = useState<AssetRecord[]>([]);
  const [modal, setModal] = useState<Modal>(null);
  const [toast, setToast] = useState('');
  const [saveError, setSaveError] = useState('');
  const [profileOpen, setProfileOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('全部');
  const [assetSubTab, setAssetSubTab] = useState<'items' | 'canvas-library' | 'trash'>('items');
  const [canvasWorkspaceMounted, setCanvasWorkspaceMounted] = useState(false);
  const [canvasReloadSignal, setCanvasReloadSignal] = useState(0);
  const [pendingCanvasRefreshByProject, setPendingCanvasRefreshByProject] = useState<Record<string, number>>({});
  const [modelsVersion, setModelsVersion] = useState(0);
  const canvasFlushRef = useRef<(() => Promise<CanvasFlushResult>) | null>(null);
  const [sortNewest, setSortNewest] = useState(true);
  const [versionTip, setVersionTip] = useState('');
  const [composerMode, setComposerMode] = useState<'create' | 'canvas'>('create');
  const [composerKind, setComposerKind] = useState<ProjectKind>('studio');
  const [composerStyle, setComposerStyle] = useState<(typeof PROJECT_STYLES)[number]>('真人');
  const [composerText, setComposerText] = useState('');
  const [composerPulse, setComposerPulse] = useState(false);
  const [creatingFromComposer, setCreatingFromComposer] = useState(false);
  const [spotlightIdx, setSpotlightIdx] = useState(0);
  const [galleryCategory, setGalleryCategory] = useState<(typeof GALLERY_CATEGORIES)[number]>('精选大片');
  const composerInputRef = useRef<HTMLTextAreaElement>(null);
  const composerPulseTimerRef = useRef<number | null>(null);
  const [pendingScriptLaunch, setPendingScriptLaunch] = useState<{
    projectId: string;
    launch: ScriptInitialLaunch;
  } | null>(null);

  // 当 401 发生且本地应急存储写入失败时，在 AppShell 层持久保留待恢复内容并硬拦截刷新（不随编辑器卸载丢失）
  const [blockedRecoveryDraft, setBlockedRecoveryDraft] = useState<{
    label: string;
    backupText: string;
    userId: string;
  } | null>(null);
  const blockedRecoveryDraftRef = useRef(blockedRecoveryDraft);
  blockedRecoveryDraftRef.current = blockedRecoveryDraft;

  const currentUserIdRef = useRef<string | null>(null);
  currentUserIdRef.current = user?.id ?? null;

  const activeExitGuardRef = useRef<(() => Promise<boolean>) | null>(null);
  const extraExitGuardsRef = useRef<Set<() => Promise<boolean>>>(new Set());
  const emergencyDraftSaverRef = useRef<(() => EmergencyDraftSaveOutcome) | null>(null);
  const extraEmergencySaversRef = useRef<Set<() => EmergencyDraftSaveOutcome>>(new Set());
  const displayedRouteRef = useRef(route);
  const routeChangeVersionRef = useRef(0);
  const pendingActionRef = useRef<((freshProjects: ProjectRecord[], status: WorkspaceStatus) => void) | null>(null);
  const initialRouteRestoreConsumedRef = useRef(false);

  const registerEmergencyDraftSaver = useCallback(
    (saver: (() => EmergencyDraftSaveOutcome) | null) => {
      emergencyDraftSaverRef.current = saver;
    },
    [],
  );

  const addEmergencyDraftSaver = useCallback((saver: () => EmergencyDraftSaveOutcome) => {
    extraEmergencySaversRef.current.add(saver);
    return () => {
      extraEmergencySaversRef.current.delete(saver);
    };
  }, []);

  const runAllEmergencyDraftSavers = useCallback((): EmergencyDraftSaveOutcome | undefined => {
    const outcomes: EmergencyDraftSaveOutcome[] = [];
    if (emergencyDraftSaverRef.current) outcomes.push(emergencyDraftSaverRef.current());
    for (const fn of extraEmergencySaversRef.current) {
      outcomes.push(fn());
    }
    const dirtyOutcomes = outcomes.filter((o) => o.hasDirty);
    if (!dirtyOutcomes.length) return undefined;
    const allSaved = dirtyOutcomes.every((o) => o.saved);
    return {
      hasDirty: true,
      saved: allSaved,
      label: dirtyOutcomes.map((o) => o.label).join('、'),
      backupText: dirtyOutcomes
        .filter((o) => !o.saved && o.backupText)
        .map((o) => `【${o.label}】\n${o.backupText}`)
        .join('\n\n'),
    };
  }, []);

  // AppShell 层持久化防丢稿钩子：即使编辑器因 401 卸载，若存在未落盘的孤本草稿仍强拦截更新刷新
  useEffect(() => {
    return registerBeforeUpdateHook(async () => {
      if (blockedRecoveryDraftRef.current) {
        return {
          ok: false,
          reason: 'hard_blocked',
          message: `登录已失效且${blockedRecoveryDraftRef.current.label}未能写入本地草稿，已阻止刷新以防丢稿，请先复制备份内容。`,
        };
      }
      return { ok: true };
    });
  }, [registerBeforeUpdateHook]);

  const clearPrivateClientState = useCallback((options?: { preserveDraftForUserId?: string }) => {
    setUser(null);
    setProjects([]);
    setAssets([]);
    setWorkspaceStatus('idle');
    setWorkspaceError('');
    setProfileOpen(false);
    setCanvasWorkspaceMounted(false);
    setPendingCanvasRefreshByProject({});
    pendingActionRef.current = null;
    clearRestorePosition();
    clearCanvasBrowserState(options);
    setModal((prev) => (prev && (prev.type === 'auth' || prev.type === 'help') ? prev : null));
  }, []);

  const loadWorkspaceData = useCallback(async (epoch: number): Promise<ProjectRecord[] | null> => {
    if (epoch !== getApiAuthEpoch()) return null;
    setWorkspaceStatus('loading');
    setWorkspaceError('');
    try {
      const [projRes, assetRes] = await Promise.all([api.listProjects(), api.listAssets()]);
      if (epoch !== getApiAuthEpoch()) return null;
      setProjects(projRes.projects);
      setAssets(assetRes.assets);
      setWorkspaceStatus('ready');
      setWorkspaceError('');
      return projRes.projects;
    } catch (err) {
      if (epoch !== getApiAuthEpoch()) return null;
      setProjects([]);
      setAssets([]);
      setWorkspaceStatus('error');
      setWorkspaceError(err instanceof ApiError ? err.message : '加载云端工作区失败，请稍后重试');
      return null;
    }
  }, []);

  const syncSessionFromServer = useCallback(async () => {
    const epoch = advanceApiAuthEpoch();
    try {
      const res = await api.getMe();
      if (epoch !== getApiAuthEpoch()) return;
      setSmsEnabled(Boolean(res.smsEnabled));
      if (res.user) {
        const switchedAccount =
          currentUserIdRef.current !== null && currentUserIdRef.current !== res.user.id;
        if (switchedAccount) {
          // 换号前立即隔离清空上一账号的所有项目、资产、私有弹窗与路由恢复标记
          setProjects([]);
          setAssets([]);
          setWorkspaceStatus('loading');
          setWorkspaceError('');
          setProfileOpen(false);
          setCanvasWorkspaceMounted(false);
          setPendingCanvasRefreshByProject({});
          pendingActionRef.current = null;
          clearRestorePosition();
          clearCanvasBrowserState({ preserveDraftForUserId: res.user.id });
          setModal((prev) => (prev && prev.type === 'help' ? prev : null));
        } else {
          // 同账号重新登录时只保留本账号的 401 应急草稿，清除任何非本账号残留
          clearCanvasBrowserState({ preserveDraftForUserId: res.user.id });
        }
        setUser(res.user);
        setAuthLoaded(true);
        await loadWorkspaceData(epoch);
      } else {
        clearPrivateClientState();
        setAuthLoaded(true);
      }
    } catch {
      if (epoch === getApiAuthEpoch()) setAuthLoaded(true);
    }
  }, [clearPrivateClientState, loadWorkspaceData]);

  useEffect(() => {
    void syncSessionFromServer();
  }, [syncSessionFromServer]);

  // 401 会话失效与跨标签页登录/退出同步：先同步保稿再清理私有界面，且绝不挂起 authLoaded
  useEffect(() => {
    const unsubscribe401 = subscribeUnauthorized((reqEpoch) => {
      if (reqEpoch !== getApiAuthEpoch()) return;
      const ownerId = currentUserIdRef.current;
      const saveOutcome = runAllEmergencyDraftSavers();
      advanceApiAuthEpoch();
      clearPrivateClientState(ownerId ? { preserveDraftForUserId: ownerId } : undefined);
      setAuthLoaded(true);
      if (saveOutcome?.hasDirty) {
        if (saveOutcome.saved) {
          setToast(`登录已失效，${saveOutcome.label}未保存修改已安全暂存本地，重新登录原账号即可恢复`);
        } else if (ownerId) {
          setBlockedRecoveryDraft({
            label: saveOutcome.label,
            backupText: saveOutcome.backupText,
            userId: ownerId,
          });
          setToast(`登录已失效且无法写入本地草稿，已在页面保留${saveOutcome.label}的备份文本并阻止刷新`);
        }
      } else {
        setToast('当前登录状态已失效，请重新登录');
      }
    });
    const onStorage = (event: StorageEvent) => {
      if (event.key === AUTH_SYNC_KEY) {
        void syncSessionFromServer();
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      unsubscribe401();
      window.removeEventListener('storage', onStorage);
    };
  }, [clearPrivateClientState, syncSessionFromServer]);

  // 热更新刷新后仅在启动时一次性恢复路由，待数据就绪恢复滚动；用户主动导航或目标不存在时立刻消费清理
  useEffect(() => {
    if (!authLoaded) return;
    const restore = peekRestorePosition();
    if (!restore) {
      initialRouteRestoreConsumedRef.current = true;
      return;
    }
    if (!initialRouteRestoreConsumedRef.current) {
      initialRouteRestoreConsumedRef.current = true;
      if (restore.hash && restore.hash !== location.hash) {
        location.hash = restore.hash;
        return;
      }
    } else if (restore.hash !== location.hash) {
      // 用户已主动切往其他页面，丢弃旧位置记录，绝不把用户拉回失效页面
      clearRestorePosition();
      return;
    }

    if (restore.containerSelector === '.canvas-stage') {
      if (!user) {
        clearRestorePosition();
        return;
      }
      if (workspaceStatus === 'error') {
        clearRestorePosition();
        return;
      }
      if (workspaceStatus === 'ready') {
        const m = /^#\/canvas\/([^/]+)$/.exec(restore.hash);
        const exists = m ? projects.some((p) => p.id === m[1] && p.deletedAt === null) : false;
        if (!exists) clearRestorePosition();
      }
      // 存在目标画布时由 CanvasStudio 挂载后恢复双轴滚动并清除记录
      return;
    }

    if (user && workspaceStatus === 'loading' && (route === '/projects' || route === '/assets' || route === '/trash' || route.startsWith('/projects/'))) {
      return;
    }
    clearRestorePosition();
    requestAnimationFrame(() => {
      window.scrollTo(restore.windowX, restore.windowY);
    });
  }, [authLoaded, projects, route, user, workspaceStatus]);

  // 路由切换与浏览器前进/后退守卫：离开编辑页或画布前先保护未保存内容
  useEffect(() => {
    const onHash = async () => {
      const next = location.hash.slice(1) || '/';
      const version = ++routeChangeVersionRef.current;
      if (next === displayedRouteRef.current) return;
      const canLeavePrimary = !activeExitGuardRef.current || (await activeExitGuardRef.current());
      let canLeaveExtras = canLeavePrimary;
      if (canLeaveExtras) {
        for (const guard of extraExitGuardsRef.current) {
          if (!(await guard())) {
            canLeaveExtras = false;
            break;
          }
        }
      }
      const canLeave = canLeavePrimary && canLeaveExtras;
      if (version !== routeChangeVersionRef.current) return;
      if (!canLeave) {
        history.replaceState(null, '', `${location.pathname}${location.search}#${displayedRouteRef.current}`);
        return;
      }
      const restore = peekRestorePosition();
      if (restore && restore.hash !== `#${next}`) {
        clearRestorePosition();
      }
      displayedRouteRef.current = next;
      setRoute(next);
      setSearch('');
      setProfileOpen(false);
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    if (!profileOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest?.('.profile-wrap')) setProfileOpen(false);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setProfileOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onEsc);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onEsc);
    };
  }, [profileOpen]);

  useEffect(() => {
    setSaveError('');
  }, [modal]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(''), 3600);
    return () => clearTimeout(timer);
  }, [toast]);

  const registerExitGuard = useCallback((guard: (() => Promise<boolean>) | null) => {
    activeExitGuardRef.current = guard;
  }, []);

  const addExitGuard = useCallback((guard: () => Promise<boolean>) => {
    extraExitGuardsRef.current.add(guard);
    return () => {
      extraExitGuardsRef.current.delete(guard);
    };
  }, []);

  const navigate = useCallback((next: string) => {
    const restore = peekRestorePosition();
    if (restore && restore.hash !== `#${next}`) {
      clearRestorePosition();
    }
    if (displayedRouteRef.current === next) {
      setSearch('');
      return;
    }
    location.hash = next;
  }, []);

  // 外部直访 /canvas-app/* 未登录被网关导向 /?login=1 时自动弹出玄机万构登录框
  useEffect(() => {
    if (!authLoaded) return;
    const params = new URLSearchParams(location.search);
    if (params.get('login') === '1') {
      params.delete('login');
      const nextSearch = params.toString();
      history.replaceState(null, '', `${location.pathname}${nextSearch ? `?${nextSearch}` : ''}${location.hash}`);
      if (!user) {
        pendingActionRef.current = () => navigate('/canvas');
        setModal({ type: 'auth' });
      }
    }
  }, [authLoaded, navigate, user]);

  const requireAuth = (action: (freshProjects: ProjectRecord[], status: WorkspaceStatus) => void) => {
    if (user) {
      action(projects, workspaceStatus);
      return;
    }
    pendingActionRef.current = action;
    setModal({ type: 'auth' });
  };

  const handleCloseAuthModal = () => {
    pendingActionRef.current = null;
    setModal(null);
  };

  const handleAuthSuccess = async (loggedInUser: UserProfile, welcomeCredits = 0) => {
    const epoch = advanceApiAuthEpoch();
    setProjects([]);
    setAssets([]);
    setWorkspaceStatus('loading');
    setWorkspaceError('');
    setUser(loggedInUser);
    setAuthLoaded(true);
    setModal(null);
    broadcastAuthChange(loggedInUser.id);
    setToast(
      welcomeCredits > 0
        ? `欢迎加入${APP_NAME}，已赠您 ${welcomeCredits} 创作积分`
        : `欢迎回来，${loggedInUser.nickname}`,
    );
    const loaded = await loadWorkspaceData(epoch);
    if (epoch !== getApiAuthEpoch()) return;
    const pending = pendingActionRef.current;
    pendingActionRef.current = null;
    if (pending) {
      pending(loaded ?? [], loaded ? 'ready' : 'error');
    }
  };

  const handleLogout = async () => {
    if (loggingOut) return;
    if (activeExitGuardRef.current) {
      const canLeave = await activeExitGuardRef.current();
      if (!canLeave) return;
    }
    for (const guard of extraExitGuardsRef.current) {
      if (!(await guard())) return;
    }
    if (canvasFlushRef.current) {
      const flushed = await canvasFlushRef.current();
      if (!flushed.ok) {
        setToast(flushed.message || '画布未保存完成，已取消退出以防丢稿');
        return;
      }
    }
    const reqEpoch = getApiAuthEpoch();
    setLoggingOut(true);
    try {
      await api.logout();
      if (reqEpoch !== getApiAuthEpoch()) return;
      advanceApiAuthEpoch();
      clearPrivateClientState();
      broadcastAuthChange(null);
      setToast('已退出当前账号');
      if (
        route === '/canvas' ||
        route === '/video' ||
        route.startsWith('/canvas/') ||
        route.startsWith('/canvas-settings/') ||
        route.startsWith('/projects/')
      ) {
        navigate('/');
      }
    } catch (err) {
      if (reqEpoch !== getApiAuthEpoch()) return;
      setToast(
        err instanceof ApiError
          ? `退出登录失败：${err.message}，请重试`
          : '退出登录失败，服务端会话可能仍然有效，请重试',
      );
    } finally {
      setLoggingOut(false);
    }
  };

  const handleCreditsUpdated = useCallback((newBalance: number) => {
    setUser((prev) => (prev && prev.credits !== newBalance ? { ...prev, credits: newBalance } : prev));
  }, []);

  const handleManualVersionCheck = async () => {
    if (hasUpdate) {
      reopenBanner();
      setProfileOpen(false);
      return;
    }
    const res = await checkNow();
    if (res.hasUpdate) {
      reopenBanner();
      setProfileOpen(false);
    } else if (res.checked) {
      setVersionTip('已是最新');
      setToast(`当前已是最新版本（${displayVersion}）`);
      setTimeout(() => setVersionTip(''), 3000);
    } else {
      setToast('暂时未能连上版本服务，请稍后再试');
    }
  };

  const handleEnterCanvasQuick = () => {
    requireAuth(() => {
      navigate('/canvas');
    });
  };

  const handleShowcaseClick = (card: ShowcaseCard) => {
    if (card.action === 'canvas') {
      handleEnterCanvasQuick();
      return;
    }
    if (card.action === 'assets') {
      navigate('/assets');
      return;
    }
    requireAuth(() => setModal({ type: 'new', kind: card.action === 'audio' ? 'audio' : 'studio' }));
  };

  useEffect(() => {
    if (route !== '/') return;
    const timer = window.setInterval(() => {
      setSpotlightIdx((prev) => (prev + 1) % HERO_SPOTLIGHT_SLIDES.length);
    }, 5600);
    return () => window.clearInterval(timer);
  }, [route]);

  useEffect(() => {
    return () => {
      if (composerPulseTimerRef.current !== null) {
        window.clearTimeout(composerPulseTimerRef.current);
      }
    };
  }, []);

  const switchComposerMode = (next: 'create' | 'canvas') => {
    setComposerMode(next);
    if (next === 'canvas') {
      setComposerKind('canvas');
    } else if (composerKind === 'canvas') {
      setComposerKind('studio');
    }
  };

  const cycleComposerKind = () => {
    const order: ProjectKind[] = ['studio', 'audio', 'canvas'];
    const next = order[(order.indexOf(composerKind) + 1) % order.length];
    setComposerKind(next);
    setComposerMode(next === 'canvas' ? 'canvas' : 'create');
  };

  const cycleComposerStyle = () => {
    const idx = PROJECT_STYLES.indexOf(composerStyle);
    setComposerStyle(PROJECT_STYLES[(idx + 1) % PROJECT_STYLES.length]);
  };

  const applyTemplateToComposer = (item: Pick<QuickPromptItem | GalleryWorkItem, 'prompt' | 'kind' | 'style'>, toastTitle?: string) => {
    setComposerText(item.prompt);
    setComposerKind(item.kind);
    setComposerMode(item.kind === 'canvas' ? 'canvas' : 'create');
    setComposerStyle(item.style);
    setComposerPulse(true);
    if (composerPulseTimerRef.current !== null) {
      window.clearTimeout(composerPulseTimerRef.current);
    }
    composerPulseTimerRef.current = window.setTimeout(() => setComposerPulse(false), 900);
    if (toastTitle) {
      setToast(`已载入「${toastTitle}」同款创作思路，点击右侧发送即可直接建项`);
    }
    requestAnimationFrame(() => {
      composerInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      composerInputRef.current?.focus();
    });
  };

  const handleComposerLaunch = () => {
    if (creatingFromComposer) return;
    const text = composerText.trim();
    const targetKind: ProjectKind = composerMode === 'canvas' ? 'canvas' : composerKind;
    if (!text) {
      if (targetKind === 'canvas') {
        handleEnterCanvasQuick();
      } else {
        requireAuth(() => setModal({ type: 'new', kind: targetKind }));
      }
      return;
    }
    requireAuth(async () => {
      const reqEpoch = getApiAuthEpoch();
      setCreatingFromComposer(true);
      try {
        const name = deriveProjectTitle(text, targetKind);
        const res = await api.createProject({
          name,
          kind: targetKind,
          style: composerStyle,
          description: text,
          canvasData: targetKind === 'canvas' ? buildSeededCanvas(text, composerStyle) : undefined,
        });
        if (reqEpoch !== getApiAuthEpoch()) return;
        setProjects((prev) => [res.project, ...prev]);
        setComposerText('');
        setToast(targetKind === 'canvas' ? '已按你的创意生成智能画布' : '已按你的创意创建新项目');
        navigate(targetKind === 'canvas' ? `/canvas/${res.project.id}` : `/projects/${res.project.id}`);
      } catch (err) {
        if (reqEpoch !== getApiAuthEpoch()) return;
        setToast(err instanceof ApiError ? err.message : '创建项目失败，请稍后重试');
      } finally {
        if (reqEpoch === getApiAuthEpoch()) {
          setCreatingFromComposer(false);
        }
      }
    });
  };

  const createNewProject = async (name: string, kind: ProjectKind, style: string) => {
    const reqEpoch = getApiAuthEpoch();
    try {
      const res = await api.createProject({ name: name.trim() || '未命名项目', kind, style });
      if (reqEpoch !== getApiAuthEpoch()) return;
      setProjects((prev) => [res.project, ...prev]);
      setModal(null);
      setToast('项目已创建');
      navigate(kind === 'canvas' ? `/canvas/${res.project.id}` : `/projects/${res.project.id}`);
    } catch (err) {
      if (reqEpoch !== getApiAuthEpoch()) return;
      setSaveError(err instanceof ApiError ? err.message : '创建项目失败');
    }
  };

  const quickCreateScriptWithAgent = async (agentId: MainAgentId, label: string) => {
    const reqEpoch = getApiAuthEpoch();
    try {
      const res = await api.createProject({
        name: `${label} · 新剧本`,
        kind: 'studio',
        style: '真人',
        description: '',
      });
      if (reqEpoch !== getApiAuthEpoch()) return;
      setProjects((prev) => [res.project, ...prev]);
      const agentMeta = MAIN_AGENT_CATALOG.find((a) => a.id === agentId);
      setPendingScriptLaunch({
        projectId: res.project.id,
        launch: {
          launchKey: `quick-${res.project.id}-${Date.now()}`,
          mainAgent: agentId,
          taskType: agentMeta?.defaultTaskType ?? 'chat',
          skillOverlays: [],
          prompt: '',
        },
      });
      setToast(`已创建空白剧本项目（未扣积分）`);
      navigate(`/projects/${res.project.id}`);
    } catch (err) {
      if (reqEpoch !== getApiAuthEpoch()) return;
      setToast(err instanceof ApiError ? err.message : '创建剧本项目失败');
    }
  };

  const launchAgentToolProject = async (
    tool: AgentToolItem,
    rawName: string,
    style: string,
    rawBrief: string,
    extra?: {
      files?: File[];
      preprocessedVideoMap?: Map<File, VideoPreprocessResult>;
      taskTypeOverride?: ScriptTaskType;
      translationConfig?: TranslationConfig;
      signal?: AbortSignal;
      onStageProgress?: (msg: string) => void;
    },
  ) => {
    const reqEpoch = getApiAuthEpoch();
    const isCancelled = () => Boolean(extra?.signal?.aborted) || reqEpoch !== getApiAuthEpoch();
    const trimmedBrief = rawBrief.trim();
    const projectName = rawName.trim() || `${tool.title} · 新项目`;
    const files = extra?.files ?? [];

    if (tool.kind === 'canvas') {
      const description = trimmedBrief ? `【${tool.title}】\n${trimmedBrief}` : tool.starterTemplate;
      try {
        const res = await api.createProject({
          name: projectName,
          kind: tool.kind,
          style,
          description,
          canvasData: buildToolSeededCanvas(tool, trimmedBrief, style),
        });
        if (isCancelled()) return;
        setProjects((prev) => [res.project, ...prev]);
        setModal(null);
        setToast(`已创建「${projectName}」并进入智能画布`);
        navigate(`/canvas/${res.project.id}`);
      } catch (err) {
        if (isCancelled()) return;
        setSaveError(err instanceof ApiError ? err.message : '启动工具失败，请稍后重试');
      }
      return;
    }

    let createdProject: ProjectRecord | null = null;
    try {
      extra?.onStageProgress?.('正在创建剧本项目…');
      const res = await api.createProject({
        name: projectName,
        kind: 'studio',
        style,
        description: '',
      });
      if (isCancelled()) return;
      createdProject = res.project;
      setProjects((prev) => [res.project, ...prev]);

      const mainAgent: MainAgentId = tool.defaultMainAgent ?? 'gm3-1';
      const skillOverlays: SkillOverlayId[] = tool.defaultSkillOverlays ? [...tool.defaultSkillOverlays] : [];
      let taskType: ScriptTaskType = extra?.taskTypeOverride ?? tool.defaultTaskType ?? 'chat';
      const materialIds: string[] = [];
      let videoPayload: ScriptInitialLaunch['videoPayload'] | undefined;
      let autoVideoPrompt = '';

      for (const file of files) {
        if (isCancelled()) return;
        const lower = file.name.toLowerCase();
        const isVideo =
          file.type.startsWith('video/') || lower.endsWith('.mp4') || lower.endsWith('.mov') || lower.endsWith('.webm');
        if (isVideo) {
          taskType = 'video_teardown';
          const pre =
            extra?.preprocessedVideoMap?.get(file) ??
            (await preprocessVideoForTeardown(
              file,
              (p) => {
                if (!isCancelled()) extra?.onStageProgress?.(p.message);
              },
              extra?.signal,
            ));
          if (isCancelled()) return;
          const matRes = await api.uploadScriptMaterial(res.project.id, {
            name: file.name,
            mimeType: file.type || 'video/mp4',
            kind: 'video',
            meta: {
              durationSec: pre.durationSec,
              width: pre.width,
              height: pre.height,
              shotCount: pre.shots.length,
              coverage: pre.coverage,
            },
          });
          if (isCancelled()) return;
          materialIds.push(matRes.material.id);
          videoPayload = {
            shots: pre.shots,
            wavBase64: pre.wavBase64,
            durationSec: pre.durationSec,
            coverage: pre.coverage,
          };
          autoVideoPrompt = `已上传参考视频《${file.name}》（分析区间 0–${pre.coverage.analyzedDurationSec}s / 全长 ${pre.coverage.totalDurationSec}s），请结合关键帧与音轨拆解前 3 秒黄金钩子、情绪变化与付费点。`;
        } else if (lower.endsWith('.docx')) {
          extra?.onStageProgress?.(`正在上传《${file.name}》…`);
          const buf = await file.arrayBuffer();
          if (isCancelled()) return;
          const matRes = await api.uploadScriptMaterial(res.project.id, {
            name: file.name,
            mimeType: file.type || 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            kind: 'document',
            docxBase64: fileBufferToBase64(buf),
          });
          if (isCancelled()) return;
          materialIds.push(matRes.material.id);
        } else {
          extra?.onStageProgress?.(`正在上传《${file.name}》…`);
          const rawText = await file.text();
          if (isCancelled()) return;
          const isSub = lower.endsWith('.srt') || lower.endsWith('.vtt');
          const cues = isSub ? parseSubtitleCues(rawText) : [];
          const textContent = cues.length
            ? cues.map((c) => `[${c.startSec}s - ${c.endSec}s] ${c.text}`).join('\n')
            : rawText;
          const matRes = await api.uploadScriptMaterial(res.project.id, {
            name: file.name,
            mimeType: file.type || 'text/plain',
            kind: isSub ? 'subtitle' : 'document',
            textContent,
          });
          if (isCancelled()) return;
          materialIds.push(matRes.material.id);
        }
      }

      // 将用户在专项弹窗中直接粘贴的剧本/小说原文落为原稿素材，与创作者指令隔离，杜绝把剧本台词误提为硬要求（B09）
      const isSpecialistInput =
        ['script-breakdown', 'script-scoring', 'novel-to-script', 'script-translate', 'drama-qc'].includes(tool.id) &&
        files.length === 0 &&
        trimmedBrief.length > 0;
      const looksLikePastedManuscript =
        trimmedBrief.length > 220 ||
        /^△/mu.test(trimmedBrief) ||
        /^[^\s：:，。]{1,12}[：:]/mu.test(trimmedBrief) ||
        /^第\s*[0-9零一二三四五六七八九十百]+\s*[集章]/mu.test(trimmedBrief);

      let userInstruction = trimmedBrief;
      if (isSpecialistInput || (files.length === 0 && looksLikePastedManuscript)) {
        extra?.onStageProgress?.('正在保存粘贴的原稿内容…');
        const pastedMat = await api.uploadScriptMaterial(res.project.id, {
          name: `${projectName} · 粘贴原稿.txt`,
          mimeType: 'text/plain',
          kind: 'document',
          textContent: trimmedBrief,
        });
        if (isCancelled()) return;
        materialIds.push(pastedMat.material.id);
        userInstruction = '';
      }

      const defaultSpecialistPrompt =
        tool.id === 'drama-qc'
          ? '请对已提供的剧本或字幕文稿逐场排查平台内容合规风险原句，并给出保留戏剧冲突的替换改法。'
          : mainAgent === 'scoring'
            ? '请对已提供的剧本按五个维度进行深度评分，并引用具体原句给出修改建议。'
            : mainAgent === 'novel-1-2'
              ? '请先按章节拆解这部原著小说事实摘要，并规划全书短剧改编大纲供我确认。'
              : mainAgent === 'translate'
                ? `请先提取全剧统一术语表，再将对白按${extra?.translationConfig?.targetMarket || '当地'}习惯翻译为地道${extra?.translationConfig?.dialogueLanguage || '英语'}并双语对照展示。`
                : mainAgent === 'teardown'
                  ? '请拆解这份剧本/字幕的开场前 3 秒钩子、情绪变化曲线、集尾付费点与可复用反转骨架。'
                  : '请先梳理核心卖点与人物设定，给出首版故事大纲供我确认。';

      const finalPrompt =
        userInstruction ||
        autoVideoPrompt ||
        (materialIds.length > 0 ? defaultSpecialistPrompt : '');
      const isAutoPrompt = !userInstruction && Boolean(finalPrompt);

      if (isCancelled()) return;

      setPendingScriptLaunch({
        projectId: res.project.id,
        launch: {
          launchKey: `launch-${res.project.id}-${Date.now()}`,
          mainAgent,
          taskType,
          skillOverlays,
          prompt: finalPrompt,
          isAutoPrompt,
          materialIds,
          translationConfig: extra?.translationConfig,
          videoPayload,
        },
      });
      setModal(null);
      navigate(`/projects/${res.project.id}`);
    } catch (err) {
      if (isCancelled()) return;
      if (createdProject) {
        setModal(null);
        setToast(`项目已创建，素材未能带入（${err instanceof Error ? err.message : '请重试'}），可在工作台内重新上传`);
        navigate(`/projects/${createdProject.id}`);
        return;
      }
      setSaveError(err instanceof ApiError ? err.message : err instanceof Error ? err.message : '启动失败，请重试');
    }
  };

  const updateProjectRecord = useCallback((updated: ProjectRecord) => {
    setProjects((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
  }, []);

  const refreshWorkspaceSafely = useCallback(async () => {
    const epoch = getApiAuthEpoch();
    await loadWorkspaceData(epoch);
  }, [loadWorkspaceData]);

  const trashProject = async (project: ProjectRecord) => {
    const reqEpoch = getApiAuthEpoch();
    try {
      const res = await api.trashProject(project.id, project.updatedAt);
      if (reqEpoch !== getApiAuthEpoch()) return;
      updateProjectRecord(res.project);
      setToast('已移至回收站，可随时恢复');
      if (route === `/projects/${project.id}` || route === `/canvas/${project.id}`) {
        navigate('/projects');
      }
    } catch (err) {
      if (reqEpoch !== getApiAuthEpoch()) return;
      if (err instanceof ApiError && err.status === 409) {
        await refreshWorkspaceSafely();
        setToast('该项目已在其他页面变更，已刷新最新状态');
      } else {
        setToast(err instanceof ApiError ? err.message : '删除失败');
      }
    }
  };

  const activeProjects = user
    ? projects.filter((p) => p.deletedAt === null).sort((a, b) => b.updatedAt - a.updatedAt)
    : [];
  const activeAssets = user ? assets.filter((a) => a.deletedAt === null) : [];
  const scriptProjects = activeProjects.filter((p) => p.kind === 'studio');
  const listedScriptProjects = scriptProjects.filter((p) => matchesSearch(p.name, search));
  const listedAssets = user ? filterActiveAssets(assets, category, search, sortNewest) : [];
  const trashedProjects = user ? projects.filter((p) => p.deletedAt !== null && matchesSearch(p.name, search)) : [];
  const trashedAssets = user ? assets.filter((a) => a.deletedAt !== null && matchesSearch(a.name, search)) : [];

  const isScriptRoute = route === '/script' || route === '/projects';
  const isVideoRoute = route === '/video';
  const isAssetsRoute = route === '/assets';
  const isTrashRoute = route === '/trash';
  const selectedProject =
    user && workspaceStatus === 'ready'
      ? projects.find((p) => route === `/projects/${p.id}` && p.deletedAt === null)
      : undefined;
  const canvasProjectMatch = /^\/canvas\/([^/]+)$/.exec(route);
  const canvasSettingsMatch = /^\/canvas-settings\/(api|comfyui)$/.exec(route);
  const isCanvasRoute = route === '/canvas' || Boolean(canvasProjectMatch) || Boolean(canvasSettingsMatch);
  const canvasProject =
    user && workspaceStatus === 'ready' && canvasProjectMatch
      ? projects.find((p) => p.id === canvasProjectMatch[1] && p.deletedAt === null)
      : undefined;
  const isCanvasAssetsActive = isAssetsRoute && assetSubTab === 'canvas-library';
  const wantsEmbeddedStudio = isCanvasRoute || isVideoRoute || isCanvasAssetsActive;
  const activeEmbeddedView: CanvasStudioView =
    canvasSettingsMatch?.[1] === 'comfyui'
      ? 'comfyui-settings'
      : isVideoRoute
        ? 'video'
        : isCanvasAssetsActive
          ? 'assets'
          : 'canvas';
  const canRenderEmbeddedStudio = Boolean(
    user &&
      wantsEmbeddedStudio &&
      !(canvasProjectMatch && (workspaceStatus !== 'ready' || !canvasProject)) &&
      !(canvasSettingsMatch && user.role !== 'admin'),
  );

  // 兼容旧 /canvas-settings/api 深链：管理员直接打开原生「模型接口设置」弹窗，不再加载旧外部页
  useEffect(() => {
    if (canvasSettingsMatch?.[1] === 'api' && user) {
      if (user.role === 'admin') {
        setModal({ type: 'model-settings' });
      }
      navigate('/canvas');
    }
  }, [canvasSettingsMatch, navigate, user]);

  useEffect(() => {
    if (canRenderEmbeddedStudio) {
      setCanvasWorkspaceMounted(true);
    }
  }, [canRenderEmbeddedStudio]);

  const activeTopTool: 'script' | 'canvas' | 'video' | 'assets' | null =
    isScriptRoute || Boolean(selectedProject) || route.startsWith('/projects/')
      ? 'script'
      : route === '/canvas' || Boolean(canvasProjectMatch)
        ? 'canvas'
        : isVideoRoute
          ? 'video'
          : isAssetsRoute || isTrashRoute
            ? 'assets'
            : null;

  const activeEmbeddedExternalHref =
    activeEmbeddedView === 'video'
      ? '/canvas-app/static/video-stylize.html'
      : activeEmbeddedView === 'assets'
        ? '/canvas-app/static/asset-manager.html'
        : activeEmbeddedView === 'comfyui-settings'
          ? '/canvas-app/static/comfyui-settings.html'
          : `/tap-canvas/?embed=mysticforge${canvasProject ? `&projectId=${encodeURIComponent(canvasProject.id)}` : ''}`;

  const recoveryBanner = blockedRecoveryDraft ? (
    <div className="recovery-banner" role="alert">
      <div className="recovery-banner-head">
        <strong>登录已失效，且浏览器未能写入本地草稿（已保护当前内容并阻止刷新）</strong>
        <button
          type="button"
          className="secondary"
          onClick={() => setBlockedRecoveryDraft(null)}
        >
          已手动备份，关闭提示
        </button>
      </div>
      <p>请先复制保留你在 {blockedRecoveryDraft.label} 中未保存的最新内容，再重新登录原账号：</p>
      <textarea readOnly value={blockedRecoveryDraft.backupText} rows={4} aria-label="未保存内容应急备份" />
    </div>
  ) : null;

  const searchBox = (placeholder: string) => (
    <label className="search-box">
      <Search size={17} />
      <input
        aria-label={placeholder}
        placeholder={placeholder}
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      {search && (
        <button type="button" aria-label="清空搜索" onClick={() => setSearch('')}>
          <X size={14} />
        </button>
      )}
    </label>
  );

  const projectCard = (project: ProjectRecord) => (
    <article className="project-card" key={project.id}>
      <button
        type="button"
        className={`project-cover ${project.kind}`}
        onClick={() => navigate(project.kind === 'canvas' ? `/canvas/${project.id}` : `/projects/${project.id}`)}
        aria-label={`打开项目 ${project.name}`}
      >
        <div className="cover-grid" />
        {kindIcon(project.kind, 38)}
        <span className="project-cover-stats">{projectKindLabel(project.kind)}</span>
      </button>
      <div className="project-actions">
        <button
          type="button"
          aria-label={`重命名 ${project.name}`}
          onClick={() => setModal({ type: 'rename', project })}
        >
          <Pencil size={13} />
        </button>
        <button
          type="button"
          aria-label={`删除 ${project.name}`}
          onClick={() => void trashProject(project)}
        >
          <Trash2 size={13} />
        </button>
      </div>
      <button
        type="button"
        className="project-name"
        onClick={() => navigate(project.kind === 'canvas' ? `/canvas/${project.id}` : `/projects/${project.id}`)}
      >
        {project.name}
      </button>
      <div className="project-meta">
        {formatDateText(project.updatedAt)} <span>{project.style}</span>
      </div>
    </article>
  );

  const isFullBleedStage = isCanvasRoute || isVideoRoute;

  return (
    <>
      <UpdateNoticeBar scene={selectedProject || isFullBleedStage ? 'workspace' : 'app'} />

      <div className={`workspace ${isFullBleedStage ? 'is-stage-mode' : ''}`}>
        <header className="topbar">
          <div className="topbar-left">
            <button type="button" className="topbar-brand" onClick={() => navigate('/')}>
              <BrandLogo size={26} />
              <span>{APP_NAME}</span>
            </button>
            {(canvasProject || selectedProject || canvasSettingsMatch) && (
              <div className="topbar-crumb">
                <span className="topbar-crumb-sep">/</span>
                <span>
                  {canvasProject?.name ||
                    selectedProject?.name ||
                    (canvasSettingsMatch?.[1] === 'api' ? '模型接口设置' : 'ComfyUI 设置')}
                </span>
              </div>
            )}
          </div>

          <nav className="top-nav-pill" role="navigation" aria-label="核心工具导航">
            {[
              { id: 'script' as const, label: '剧本智能体', target: '/script', icon: <Bot size={16} strokeWidth={2} /> },
              { id: 'canvas' as const, label: '画布', target: '/canvas', icon: <LayoutGrid size={16} strokeWidth={2} /> },
              { id: 'video' as const, label: '一键成片', target: '/video', icon: <Clapperboard size={16} strokeWidth={2} /> },
              { id: 'assets' as const, label: '我的资产', target: '/assets', icon: <Box size={16} strokeWidth={2} /> },
            ].map((item) => (
              <button
                key={item.id}
                type="button"
                className={`top-nav-item ${activeTopTool === item.id ? 'active' : ''}`}
                aria-current={activeTopTool === item.id ? 'page' : undefined}
                onClick={() => {
                  if (item.id === 'assets') setAssetSubTab('items');
                  navigate(item.target);
                }}
              >
                <span className="top-nav-icon" aria-hidden="true">{item.icon}</span>
                <span>{item.label}</span>
              </button>
            ))}
          </nav>

          <div className="topbar-right">
            {user?.role === 'admin' && (
              <button
                type="button"
                className={`admin-console-pill ${modal?.type === 'model-settings' ? 'active' : ''}`}
                title="主管理员后台（员工积分、权限与模型渠道配置）"
                aria-label="主管理员后台"
                onClick={() => setModal({ type: 'model-settings' })}
              >
                <ShieldCheck size={14} />
                <span>管理后台</span>
              </button>
            )}
            {canRenderEmbeddedStudio && (
              <>
                <button
                  type="button"
                  className="header-button compact"
                  title="重新加载当前工作区"
                  aria-label="重新加载当前工作区"
                  onClick={() => {
                    void (async () => {
                      if (activeEmbeddedView === 'canvas' && canvasFlushRef.current) {
                        const flushed = await canvasFlushRef.current();
                        if (!flushed.ok) {
                          setToast(flushed.message || '画布未保存完成，已取消重新加载');
                          return;
                        }
                      }
                      setCanvasReloadSignal((n) => n + 1);
                    })();
                  }}
                >
                  <RefreshCw size={14} />
                </button>
                <a
                  className="header-button compact hide-mobile"
                  href={activeEmbeddedExternalHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="在新标签页全屏打开"
                  aria-label="在新标签页全屏打开"
                >
                  <ExternalLink size={14} />
                </a>
              </>
            )}

            {!isFullBleedStage && (
              <>
                <button
                  type="button"
                  className="header-button hide-mobile"
                  aria-label="创作指引"
                  title="创作指引"
                  onClick={() => setModal({ type: 'help' })}
                >
                  <BookOpen size={16} />
                </button>
                <button
                  type="button"
                  className="header-button hide-mobile"
                  aria-label="创作记录"
                  title="创作记录"
                  onClick={() => requireAuth(() => setModal({ type: 'history' }))}
                >
                  <Clock3 size={16} />
                </button>
              </>
            )}

            <button
              type="button"
              className="credits-pill"
              aria-label={`当前积分 ${user ? user.credits : 0}，点击打开积分中心`}
              onClick={() => requireAuth(() => setModal({ type: 'credits' }))}
            >
              <span className="credit-star">✦</span>
              <span>{user ? user.credits.toLocaleString('zh-CN') : 0}</span>
            </button>

            {user ? (
              <div className="profile-wrap">
                <button
                  type="button"
                  className="avatar"
                  aria-label={`${user.nickname}（打开账号菜单）`}
                  aria-expanded={profileOpen}
                  onClick={() => setProfileOpen(!profileOpen)}
                >
                  <span>{user.nickname.slice(0, 1) || '玄'}</span>
                  {hasUpdate && <span className="avatar-dot" />}
                </button>
                {profileOpen && (
                  <div className="profile-menu">
                    <strong>{user.nickname}</strong>
                    <small>
                      {user.maskedPhone} · {user.role === 'admin' ? '主管理员' : '员工'}
                    </small>
                    <button
                      type="button"
                      onClick={() => {
                        setProfileOpen(false);
                        setModal({ type: 'credits' });
                      }}
                    >
                      <Coins size={15} />
                      <span>积分中心（✦ {user.credits}）</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setProfileOpen(false);
                        setAssetSubTab('trash');
                        navigate('/assets');
                      }}
                    >
                      <Trash2 size={15} />
                      <span>回收站</span>
                    </button>
                    {user.role === 'admin' && (
                      <button
                        type="button"
                        onClick={() => {
                          setProfileOpen(false);
                          setModal({ type: 'model-settings' });
                        }}
                      >
                        <ShieldCheck size={15} />
                        <span>主管理员后台</span>
                      </button>
                    )}
                    <button type="button" onClick={() => void handleManualVersionCheck()}>
                      <RefreshCw size={15} className={checkingVersion ? 'spin' : ''} />
                      <span>
                        {hasUpdate
                          ? `更新至 ${latestInfo?.displayVersion || '新版'}`
                          : versionTip || `检查更新（${displayVersion}）`}
                      </span>
                      {hasUpdate && <span className="update-red-dot" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setProfileOpen(false);
                        setModal({ type: 'help' });
                      }}
                    >
                      <CircleHelp size={15} />
                      <span>使用帮助</span>
                    </button>
                    <button
                      type="button"
                      className="danger-menu-btn"
                      disabled={loggingOut}
                      onClick={() => void handleLogout()}
                    >
                      <LogOut size={15} />
                      <span>{loggingOut ? '正在退出…' : '退出登录'}</span>
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <button type="button" className="login-pill" onClick={() => setModal({ type: 'auth' })}>
                登录
              </button>
            )}
          </div>
        </header>

        {recoveryBanner}

        {/* 一体化保活内嵌画布/一键成片/素材库引擎：按账号保活，切项目与切顶栏工具绝不销毁重挂载 */}
        {user && canvasWorkspaceMounted && (
          <RouteErrorBoundary
            resetKey={user.id}
            onBack={() => navigate('/')}
          >
            <Suspense fallback={canRenderEmbeddedStudio ? <div className="wf-loading is-inline">正在打开玄机无限画布…</div> : null}>
              <CanvasStudio
                key={user.id}
                user={user}
                project={canvasProject}
                view={activeEmbeddedView}
                active={canRenderEmbeddedStudio && !isCanvasAssetsActive}
                reloadSignal={canvasReloadSignal}
                modelsVersion={modelsVersion}
                pendingFlowRefreshByProject={pendingCanvasRefreshByProject}
                onConsumeProjectFlowRefresh={(pid) =>
                  setPendingCanvasRefreshByProject((prev) => {
                    if (!(pid in prev)) return prev;
                    const next = { ...prev };
                    delete next[pid];
                    return next;
                  })
                }
                flushRef={canvasFlushRef}
                onBack={() => navigate('/')}
                onSwitchView={(nextView) => {
                  if (nextView === 'video') navigate('/video');
                  else if (nextView === 'assets') {
                    setAssetSubTab('canvas-library');
                    navigate('/assets');
                  } else if (nextView === 'comfyui-settings') navigate('/canvas-settings/comfyui');
                  else navigate('/canvas');
                }}
                onProjectChanged={(projectId) => {
                  const nextHash = `/canvas/${projectId}`;
                  if (displayedRouteRef.current !== nextHash && isCanvasRoute) {
                    displayedRouteRef.current = nextHash;
                    history.replaceState(null, '', `${location.pathname}${location.search}#${nextHash}`);
                    setRoute(nextHash);
                  }
                  if (!projects.some((p) => p.id === projectId && p.deletedAt === null)) {
                    void refreshWorkspaceSafely();
                  }
                }}
                onProjectSwitchRejected={(fallbackProjectId, message) => {
                  const restoredHash = fallbackProjectId ? `/canvas/${fallbackProjectId}` : '/canvas';
                  if (displayedRouteRef.current !== restoredHash) {
                    displayedRouteRef.current = restoredHash;
                    history.replaceState(null, '', `${location.pathname}${location.search}#${restoredHash}`);
                    setRoute(restoredHash);
                  }
                  if (message) setToast(message);
                }}
                onCreditsUpdated={handleCreditsUpdated}
                registerEmergencyDraftSaver={registerEmergencyDraftSaver}
                onUnauthorized={() => {
                  const ownerId = currentUserIdRef.current;
                  const saveOutcome = emergencyDraftSaverRef.current?.();
                  advanceApiAuthEpoch();
                  clearPrivateClientState(ownerId ? { preserveDraftForUserId: ownerId } : undefined);
                  if (saveOutcome?.hasDirty && saveOutcome.saved) {
                    setToast(`登录状态已失效，${saveOutcome.label}未保存修改已按当前账号暂存，重新登录原账号即可恢复`);
                  } else if (saveOutcome?.hasDirty && ownerId) {
                    setBlockedRecoveryDraft({
                      label: saveOutcome.label,
                      backupText: saveOutcome.backupText,
                      userId: ownerId,
                    });
                    setToast(`登录状态已失效且无法写入本地草稿，已在页面保留备份文本`);
                  } else {
                    setToast('登录状态已失效，请重新登录');
                  }
                  setModal({ type: 'auth' });
                }}
                onToast={setToast}
              />
            </Suspense>
          </RouteErrorBoundary>
        )}

        {/* 画布 / 一键成片 未登录或异常态：仍在同一顶栏下清晰提示 */}
        {(isCanvasRoute || isVideoRoute) && !canRenderEmbeddedStudio && (
          <div className="wf-loading is-inline">
            {!authLoaded ? (
              <span>正在核验登录状态…</span>
            ) : !user ? (
              <>
                <p>
                  {isVideoRoute
                    ? '请先登录玄机万构账号，即可进入一键成片工作台'
                    : '请先登录玄机万构账号，即可免二次登录直接使用无限画布'}
                </p>
                <div style={{ display: 'flex', gap: 10 }}>
                  <button type="button" className="primary" onClick={() => setModal({ type: 'auth' })}>
                    立即登录
                  </button>
                  <button type="button" className="secondary" onClick={() => navigate('/')}>
                    返回首页
                  </button>
                </div>
              </>
            ) : canvasSettingsMatch && user.role !== 'admin' ? (
              <>
                <p>模型接口与 ComfyUI 设置仅限管理员访问。</p>
                <button type="button" className="primary" onClick={() => navigate('/canvas')}>
                  返回画布
                </button>
              </>
            ) : canvasProjectMatch && (workspaceStatus === 'loading' || workspaceStatus === 'idle') ? (
              <span>正在载入玄机无限画布…</span>
            ) : canvasProjectMatch && workspaceStatus === 'error' ? (
              <>
                <p>{workspaceError || '画布项目数据加载失败，请重试。'}</p>
                <div style={{ display: 'flex', gap: 10 }}>
                  <button type="button" className="primary" onClick={() => void refreshWorkspaceSafely()}>
                    重新加载
                  </button>
                  <button type="button" className="secondary" onClick={() => navigate('/canvas')}>
                    直接打开画布
                  </button>
                </div>
              </>
            ) : (
              <>
                <p>没有找到这个画布项目，可能已被删除或移入回收站。</p>
                <div style={{ display: 'flex', gap: 10 }}>
                  <button type="button" className="primary" onClick={() => navigate('/canvas')}>
                    进入无限画布
                  </button>
                  <button type="button" className="secondary" onClick={() => navigate('/script')}>
                    返回剧本智能体
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {!(isCanvasRoute || isVideoRoute) && (
          <main key={route === '/' ? 'home' : route.split('/')[1] || 'other'} className="view-enter">
          {route === '/' && (() => {
            const spotlight = HERO_SPOTLIGHT_SLIDES[spotlightIdx];
            const filteredGallery =
              galleryCategory === '精选大片'
                ? GALLERY_WORKS
                : GALLERY_WORKS.filter((item) => item.category === galleryCategory);
            const composerModeLabel =
              composerKind === 'canvas'
                ? '节点画布模式'
                : composerKind === 'audio'
                  ? '声景配音模式'
                  : '短剧导演模式';

            return (
              <div className="home-page">
                <section className="dream-hero" aria-label="灵感创作指挥舱">
                  <h1 className="dream-hero-title">你好，今天想创作什么爆款？</h1>

                  <div className="dream-mode-switch" role="tablist" aria-label="创作模式切换">
                    <span
                      className={`dream-mode-thumb ${composerMode === 'canvas' ? 'is-right' : ''}`}
                      aria-hidden="true"
                    />
                    <button
                      type="button"
                      role="tab"
                      aria-selected={composerMode === 'create'}
                      className={`dream-mode-tab ${composerMode === 'create' ? 'active' : ''}`}
                      onClick={() => switchComposerMode('create')}
                    >
                      智能创作
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={composerMode === 'canvas'}
                      className={`dream-mode-tab ${composerMode === 'canvas' ? 'active' : ''}`}
                      onClick={() => switchComposerMode('canvas')}
                    >
                      无限画布
                    </button>
                  </div>

                  <div className={`dream-composer ${composerPulse ? 'is-pulsing' : ''} ${composerText.trim() ? 'has-text' : ''}`}>
                    <div className="dream-composer-top">
                      <button
                        type="button"
                        className="dream-plus-tile"
                        aria-label="新建自定义项目或画布"
                        title="自定义新建项目"
                        onClick={() => requireAuth(() => setModal({ type: 'new', kind: composerKind }))}
                      >
                        <Plus size={20} strokeWidth={2} />
                      </button>
                      <textarea
                        ref={composerInputRef}
                        className="dream-composer-input"
                        rows={2}
                        aria-label="输入创作灵感"
                        placeholder={
                          composerMode === 'canvas'
                            ? '输入一句故事设想或分镜想法，一键生成可自由拖拽编排的玄机智能画布…'
                            : '输入一句创意、短剧大纲或角色对白，和玄机万构一起直接开启创作…'
                        }
                        value={composerText}
                        onChange={(e) => setComposerText(e.target.value)}
                        onKeyDown={(e) => {
                          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                            e.preventDefault();
                            handleComposerLaunch();
                          }
                        }}
                      />
                    </div>
                    <div className="dream-composer-foot">
                      <div className="dream-composer-tools">
                        <button
                          type="button"
                          className="dream-tool-chip hi"
                          onClick={cycleComposerKind}
                          title="点击切换创作模式"
                        >
                          <Sparkles size={13} />
                          <span>{composerModeLabel}</span>
                        </button>
                        <button
                          type="button"
                          className="dream-tool-chip"
                          onClick={cycleComposerStyle}
                          title="点击切换画面风格"
                        >
                          <span>风格 · {composerStyle}</span>
                        </button>
                        <button
                          type="button"
                          className="dream-tool-chip"
                          onClick={handleEnterCanvasQuick}
                        >
                          <LayoutGrid size={13} />
                          <span>进入节点画布</span>
                        </button>
                      </div>
                      <button
                        type="button"
                        className={`dream-send-btn ${composerText.trim() ? 'charged' : ''}`}
                        aria-label={composerText.trim() ? '按当前灵感创建项目' : '快速进入创作'}
                        title={composerText.trim() ? '立即按当前灵感创建（Cmd/Ctrl + Enter）' : '立即开始创作'}
                        disabled={creatingFromComposer}
                        onClick={handleComposerLaunch}
                      >
                        {creatingFromComposer ? (
                          <Loader2 size={16} className="spin" />
                        ) : (
                          <ArrowUp size={17} strokeWidth={2.4} />
                        )}
                      </button>
                    </div>
                  </div>

                  <div className="dream-quick-prompts" aria-label="快捷灵感指令">
                    {QUICK_PROMPTS.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className="dream-prompt-chip"
                        onClick={() => applyTemplateToComposer(item)}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </section>

                <section className="dream-featured" aria-label="核心创作工坊">
                  <div className="dream-spotlight-card">
                    <button
                      type="button"
                      className="dream-spotlight-hit"
                      onClick={() => {
                        if (spotlight.action === 'canvas') handleEnterCanvasQuick();
                        else requireAuth(() => setModal({ type: 'new', kind: spotlight.action }));
                      }}
                    >
                      {HERO_SPOTLIGHT_SLIDES.map((s, idx) => (
                        <img
                          key={s.id}
                          src={s.image}
                          alt=""
                          aria-hidden="true"
                          className={`dream-spotlight-img ${idx === spotlightIdx ? 'active' : ''}`}
                        />
                      ))}
                      <div className="dream-spotlight-scrim" />
                      <div className="dream-spotlight-copy">
                        <span className="dream-spotlight-kicker">{spotlight.kicker}</span>
                        <h2>{spotlight.title}</h2>
                        <p>{spotlight.subtitle}</p>
                        <span className="dream-spotlight-cta">
                          {spotlight.ctaLabel}
                          <ArrowRight size={14} />
                        </span>
                      </div>
                    </button>
                    <div className="dream-spotlight-controls">
                      <button
                        type="button"
                        aria-label="上一张推荐"
                        onClick={() =>
                          setSpotlightIdx((prev) => (prev - 1 + HERO_SPOTLIGHT_SLIDES.length) % HERO_SPOTLIGHT_SLIDES.length)
                        }
                      >
                        <ChevronLeft size={15} />
                      </button>
                      <button
                        type="button"
                        aria-label="下一张推荐"
                        onClick={() => setSpotlightIdx((prev) => (prev + 1) % HERO_SPOTLIGHT_SLIDES.length)}
                      >
                        <ChevronRight size={15} />
                      </button>
                    </div>
                    <div className="dream-spotlight-bars" role="tablist" aria-label="主推工坊轮播">
                      {HERO_SPOTLIGHT_SLIDES.map((s, idx) => (
                        <button
                          key={s.id}
                          type="button"
                          role="tab"
                          aria-selected={idx === spotlightIdx}
                          aria-label={`切换到 ${s.title}`}
                          className={idx === spotlightIdx ? 'active' : ''}
                          onClick={() => setSpotlightIdx(idx)}
                        />
                      ))}
                    </div>
                  </div>

                  <div className="dream-split-grid">
                    {SHOWCASE_CARDS.map((card) => (
                      <button
                        key={card.id}
                        type="button"
                        className="dream-split-card"
                        onClick={() => handleShowcaseClick(card)}
                      >
                        <div className="dream-split-media">
                          <img src={card.image} alt="" aria-hidden="true" />
                        </div>
                        <div className="dream-split-body">
                          <div className="dream-split-head">
                            <h3>{card.title}</h3>
                            {card.badge && <Badge tone={card.badge === 'Hot' ? 'warm' : 'cyan'}>{card.badge}</Badge>}
                          </div>
                          <p>{card.subtitle}</p>
                          <span className="dream-split-link">
                            {card.statusLabel}
                            <ArrowUpRight size={13} />
                          </span>
                        </div>
                      </button>
                    ))}
                  </div>
                </section>

                <section className="agent-tools-section" aria-label="从 Agent 工具开始创作">
                  <div className="agent-tools-head">
                    <div className="agent-tools-title-wrap">
                      <h2>创作工具</h2>
                    </div>
                  </div>
                  <div className="agent-tools-grid">
                    {AGENT_TOOLS.map((tool) => (
                      <button
                        key={tool.id}
                        type="button"
                        className="agent-tool-card"
                        onClick={() => requireAuth(() => setModal({ type: 'agent-tool', tool }))}
                      >
                        <div className="agent-tool-top">
                          <span className="agent-tool-icon">{agentToolIcon(tool.icon, 19)}</span>
                        </div>
                        <div className="agent-tool-copy">
                          <div className="agent-tool-name-row">
                            <strong>{tool.title}</strong>
                            {tool.badge && <Badge>{tool.badge}</Badge>}
                            <ArrowUpRight size={14} className="agent-tool-arrow" />
                          </div>
                          <p>{tool.description}</p>
                        </div>
                      </button>
                    ))}
                  </div>
                </section>

                <section className="dream-gallery-section" aria-label="精选大片灵感画廊">
                  <div className="dream-gallery-bar">
                    <div className="dream-gallery-tabs" role="tablist" aria-label="大片题材筛选">
                      {GALLERY_CATEGORIES.map((cat) => (
                        <button
                          key={cat}
                          type="button"
                          role="tab"
                          aria-selected={galleryCategory === cat}
                          className={galleryCategory === cat ? 'active' : ''}
                          onClick={() => setGalleryCategory(cat)}
                        >
                          {cat}
                        </button>
                      ))}
                    </div>
                    <button
                      type="button"
                      className="text-button"
                      onClick={handleEnterCanvasQuick}
                    >
                      进入无限画布
                      <ChevronRight size={13} />
                    </button>
                  </div>

                  <div className="dream-gallery-grid">
                    {filteredGallery.map((work) => (
                      <button
                        key={work.id}
                        type="button"
                        className="dream-gal-card"
                        onClick={() => applyTemplateToComposer(work, work.title)}
                      >
                        <img src={work.image} alt="" aria-hidden="true" />
                        <div className="dream-gal-scrim" />
                        <div className="dream-gal-cap">
                          <div className="dream-gal-text">
                            <strong>{work.title}</strong>
                            <span>{work.meta}</span>
                          </div>
                          <span className="dream-gal-cta">做同款</span>
                        </div>
                      </button>
                    ))}
                  </div>
                </section>

                <footer className="home-footer">
                  <span>{APP_NAME}</span>
                  <span className="footer-dot">·</span>
                  <span>{displayVersion}</span>
                  <button type="button" onClick={() => setModal({ type: 'help' })}>
                    使用帮助
                    <ArrowUpRight size={12} />
                  </button>
                </footer>
              </div>
            );
          })()}

          {isScriptRoute && (
            <div className="listing-page script-workbench-page">
              <div className="listing-head-row">
                <div>
                  <h1>剧本智能体</h1>
                </div>
              </div>

              {/* A + B 融合优选版：左五右七「1 张写新剧首推主卡 + 4 张专项工具卡」 */}
              <section className="script-portal-12" aria-label="剧本智能体核心入口">
                <div className="script-hero-main-card">
                  <button
                    type="button"
                    className="script-hero-click-body"
                    onClick={() =>
                      requireAuth(() => {
                        setSaveError('');
                        setModal({ type: 'agent-tool', tool: HERO_SCRIPT_TOOL });
                      })
                    }
                  >
                    <div className="script-hero-head">
                      <div>
                        <h2>写一部新剧</h2>
                        <p>从一句话开始，定人物、写分集剧本，再拆成分镜</p>
                      </div>
                      <span className="script-hero-go" aria-hidden="true">
                        <ArrowUpRight size={17} />
                      </span>
                    </div>

                    <div className="script-hero-excerpt" aria-hidden="true">
                      <span className="script-excerpt-scene">1-1场　公寓玄关　夜　内</span>
                      <span>△ 门铃急响。可视监控里站着浑身湿透的“另一个我”。</span>
                      <span className="script-excerpt-cue">
                        <strong>屏幕里的我：</strong>别开门，屋里还有第三个人。
                      </span>
                    </div>
                  </button>

                  <div className="script-hero-modes">
                    <small>选编剧直接建空白项目（不扣积分）：</small>
                    <div className="script-hero-mode-chips">
                      <button
                        type="button"
                        onClick={() => requireAuth(() => void quickCreateScriptWithAgent('gm3-1', '中文原创'))}
                      >
                        ✦ 中文原创
                      </button>
                      <button
                        type="button"
                        onClick={() => requireAuth(() => void quickCreateScriptWithAgent('coauthor-2-2', '参考剧再创作'))}
                      >
                        ✦ 参考剧再创作
                      </button>
                      <button
                        type="button"
                        onClick={() => requireAuth(() => void quickCreateScriptWithAgent('vee-2-1', '海外付费短剧'))}
                      >
                        ✦ 海外付费短剧
                      </button>
                    </div>
                  </div>
                </div>

                <div className="script-specialists-grid">
                  {SCRIPT_AGENT_TOOLS.map((tool) => (
                    <button
                      key={tool.id}
                      type="button"
                      className="agent-tool-card script-spec-card"
                      onClick={() =>
                        requireAuth(() => {
                          setSaveError('');
                          setModal({ type: 'agent-tool', tool });
                        })
                      }
                    >
                      <div className="script-spec-top">
                        <div className="script-spec-title-wrap">
                          <span className="agent-tool-icon">{agentToolIcon(tool.icon, 18)}</span>
                          <strong>{tool.title}</strong>
                        </div>
                        {tool.priceHint && <span className="script-price-tag">{tool.priceHint}</span>}
                      </div>
                      <p className="script-spec-desc">{tool.description}</p>
                    </button>
                  ))}
                </div>
              </section>

              <div className="script-projects-head">
                <h2>我的剧本项目</h2>
              </div>

              {!user ? (
                <Empty
                  icon={<FolderOpen size={44} strokeWidth={1.2} />}
                  title="登录后查看你的剧本项目"
                >
                  <button type="button" className="primary" onClick={() => setModal({ type: 'auth' })}>
                    立即登录 / 注册
                  </button>
                </Empty>
              ) : workspaceStatus === 'error' ? (
                <Empty icon={<FolderOpen size={44} strokeWidth={1.2} />} title="工作区数据加载失败" description={workspaceError || '请稍后重试。'}>
                  <button type="button" className="primary" onClick={() => void refreshWorkspaceSafely()}>
                    重新加载
                  </button>
                </Empty>
              ) : (
                <>
                  <div className="toolbar">
                    <span className="count">共 {scriptProjects.length} 个剧本项目</span>
                    <div className="toolbar-right">
                      {searchBox('搜索剧本项目…')}
                    </div>
                  </div>
                  <div className="projects-grid">
                    <button
                      type="button"
                      className="create-tile"
                      onClick={() => void quickCreateScriptWithAgent('gm3-1', '未命名剧本')}
                    >
                      <Plus size={30} strokeWidth={1.2} />
                      <span>新建空白剧本</span>
                    </button>
                    {listedScriptProjects.map(projectCard)}
                  </div>
                  {search.trim() && !listedScriptProjects.length && (
                    <Empty
                      icon={<Search />}
                      title="没有找到相关剧本"
                      description="试试其他关键词，或新建一个空白剧本项目。"
                    />
                  )}
                </>
              )}
            </div>
          )}

          {user && selectedProject && selectedProject.kind === 'studio' && (
            <ScriptStudioWorkspace
              key={`${user.id}:${selectedProject.id}`}
              user={user}
              project={selectedProject}
              modelsVersion={modelsVersion}
              initialLaunch={
                pendingScriptLaunch?.projectId === selectedProject.id ? pendingScriptLaunch.launch : null
              }
              onConsumeInitialLaunch={() => setPendingScriptLaunch(null)}
              onBackToPortal={() => navigate('/script')}
              onRenameProject={() => setModal({ type: 'rename', project: selectedProject })}
              onOpenCanvas={() => {
                void (async () => {
                  const reqEpoch = getApiAuthEpoch();
                  try {
                    const ensured = await api.ensureProjectCanvas(selectedProject.id);
                    if (reqEpoch !== getApiAuthEpoch()) return;
                    updateProjectRecord(ensured.project);
                    navigate(`/canvas/${selectedProject.id}`);
                  } catch (err) {
                    if (reqEpoch !== getApiAuthEpoch()) return;
                    setToast(err instanceof ApiError ? err.message : '打开项目画布失败，请稍后重试');
                  }
                })();
              }}
              onOpenAssets={() => {
                setCategory('全部');
                setAssetSubTab('items');
                navigate('/assets');
              }}
              onOpenCredits={() => setModal({ type: 'credits' })}
              onOpenModelSettings={() => setModal({ type: 'model-settings' })}
              onCreditsChanged={(nextCredits) =>
                setUser((prev) => (prev ? { ...prev, credits: nextCredits } : prev))
              }
              onProjectUpdated={updateProjectRecord}
              onAssetsUpdated={(nextAssets) => setAssets(nextAssets)}
              onPrepareWriteCanvas={async () => {
                if (canvasFlushRef.current) {
                  const flushed = await canvasFlushRef.current();
                  if (!flushed.ok) {
                    return {
                      ok: false,
                      message: flushed.message || '智能画布存在未保存修改，请先处理画布草稿后再写入分镜',
                    };
                  }
                }
                const ensured = await api.ensureProjectCanvas(selectedProject.id);
                updateProjectRecord(ensured.project);
                return {
                  ok: true,
                  flowId: ensured.flowId,
                  expectedRevision: ensured.canvasRevision,
                };
              }}
              onFlushCanvasBeforeCommit={async () => {
                if (canvasFlushRef.current) {
                  const flushed = await canvasFlushRef.current();
                  if (!flushed.ok) {
                    return {
                      ok: false,
                      message: flushed.message || '智能画布存在未保存修改，请先处理画布草稿后再写入分镜',
                    };
                  }
                }
                return { ok: true };
              }}
              onAfterWriteCanvas={(info) =>
                setPendingCanvasRefreshByProject((prev) => ({
                  ...prev,
                  [info.projectId]: Math.max((prev[info.projectId] ?? 0) + 1, info.canvasRevision),
                }))
              }
              addExitGuard={addExitGuard}
              addEmergencyDraftSaver={addEmergencyDraftSaver}
              onToast={setToast}
              notesSlot={
                <ProjectNotes
                  key={`${user.id}:${selectedProject.id}`}
                  userId={user.id}
                  project={selectedProject}
                  registerExitGuard={registerExitGuard}
                  registerEmergencyDraftSaver={registerEmergencyDraftSaver}
                  onSaved={(updated, notify) => {
                    updateProjectRecord(updated);
                    if (notify) setToast('创作备忘已保存到云端');
                  }}
                  onToast={setToast}
                />
              }
            />
          )}

          {user && selectedProject && selectedProject.kind !== 'studio' && (
            <div className="project-detail">
              <button type="button" className="text-button back" onClick={() => navigate('/script')}>
                <ArrowLeft size={16} />
                返回剧本智能体
              </button>
              <div className="detail-heading">
                <div>
                  <h1>
                    {selectedProject.name}
                    <button
                      type="button"
                      className="icon-button"
                      aria-label="重命名项目"
                      onClick={() => setModal({ type: 'rename', project: selectedProject })}
                    >
                      <Pencil size={16} />
                    </button>
                  </h1>
                  <p className="page-description">
                    {selectedProject.style} · {formatDateText(selectedProject.updatedAt)}更新 ·{' '}
                    {projectKindLabel(selectedProject.kind)}
                  </p>
                </div>
                <button
                  type="button"
                  className="primary"
                  onClick={() => navigate(`/canvas/${selectedProject.id}`)}
                >
                  <Layers3 size={16} />
                  打开智能画布
                </button>
              </div>
              <div className="detail-tabs">
                <span>项目概览</span>
              </div>
              <div className="detail-grid">
                <div className="episode-card">
                  <div className="episode-cover">
                    {kindIcon(selectedProject.kind, 38)}
                    <span>{projectKindLabel(selectedProject.kind)}</span>
                  </div>
                  <div>
                    <h3>玄机智能画布</h3>
                    <p>共 {selectedProject.canvasNodeCount ?? selectedProject.canvasData.nodes.length} 个节点</p>
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => navigate(`/canvas/${selectedProject.id}`)}
                    >
                      进入画布编辑
                      <ArrowUpRight size={15} />
                    </button>
                  </div>
                </div>
                <div className="brief-card">
                  <h3>
                    <FileText size={18} />
                    创作备忘
                  </h3>
                  <ProjectNotes
                    key={`${user.id}:${selectedProject.id}`}
                    userId={user.id}
                    project={selectedProject}
                    registerExitGuard={registerExitGuard}
                    registerEmergencyDraftSaver={registerEmergencyDraftSaver}
                    onSaved={(updated, notify) => {
                      updateProjectRecord(updated);
                      if (notify) setToast('创作备忘已同步保存');
                    }}
                    onToast={setToast}
                  />
                </div>
              </div>
            </div>
          )}

          {isAssetsRoute && (
            <div className={`listing-page assets-page ${assetSubTab === 'canvas-library' ? 'is-library-stage' : ''}`}>
              <div className="listing-head-row">
                <div>
                  <h1>我的资产</h1>
                </div>
                <div className="assets-mode-tabs" role="tablist" aria-label="资产视图切换">
                  {[
                    { id: 'items' as const, label: '主体与资产' },
                    { id: 'canvas-library' as const, label: '画布素材库' },
                    { id: 'trash' as const, label: `回收站${trashedProjects.length + trashedAssets.length ? ` (${trashedProjects.length + trashedAssets.length})` : ''}` },
                  ].map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={assetSubTab === tab.id}
                      className={assetSubTab === tab.id ? 'active' : ''}
                      onClick={() => setAssetSubTab(tab.id)}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              </div>

              {!user ? (
                <Empty
                  icon={<Box size={44} strokeWidth={1.2} />}
                  title="登录后管理你的资产库"
                >
                  <button type="button" className="primary" onClick={() => setModal({ type: 'auth' })}>
                    立即登录 / 注册
                  </button>
                </Empty>
              ) : assetSubTab === 'canvas-library' ? (
                <div className="assets-canvas-frame-wrap">
                  <iframe
                    key={`${user.id}:asset-manager:${canvasReloadSignal}`}
                    className="assets-canvas-frame"
                    src={`/canvas-app/static/asset-manager.html?embed=mysticforge${canvasReloadSignal ? `&_r=${canvasReloadSignal}` : ''}`}
                    title="玄机万构 · 画布素材库"
                    allow="clipboard-read; clipboard-write"
                  />
                </div>
              ) : assetSubTab === 'trash' ? (
                workspaceStatus === 'error' ? (
                  <Empty icon={<Trash2 size={42} strokeWidth={1} />} title="回收站加载失败" description={workspaceError || '请稍后重试。'}>
                    <button type="button" className="primary" onClick={() => void refreshWorkspaceSafely()}>
                      重新加载
                    </button>
                  </Empty>
                ) : (
                  <>
                    <div className="toolbar">
                      <div className="tabs">
                        <button type="button" className="selected">
                          已删除项目与资产
                        </button>
                      </div>
                      {searchBox('搜索已删除的内容…')}
                    </div>
                    {trashedProjects.length + trashedAssets.length ? (
                      <div className="trash-list">
                        {trashedProjects.map((p) => (
                          <TrashRow
                            key={p.id}
                            name={p.name}
                            type={projectKindLabel(p.kind)}
                            date={p.deletedAt!}
                            onRestore={async () => {
                              const reqEpoch = getApiAuthEpoch();
                              try {
                                const res = await api.restoreProject(p.id, p.updatedAt);
                                if (reqEpoch !== getApiAuthEpoch()) return;
                                updateProjectRecord(res.project);
                                setToast('项目已恢复');
                              } catch (err) {
                                if (reqEpoch !== getApiAuthEpoch()) return;
                                if (err instanceof ApiError && err.status === 409) {
                                  await refreshWorkspaceSafely();
                                  setToast('项目状态已变化，已刷新最新列表');
                                } else {
                                  setToast(err instanceof ApiError ? err.message : '恢复失败');
                                }
                              }
                            }}
                            onDelete={() =>
                              setModal({
                                type: 'delete',
                                target: 'project',
                                id: p.id,
                                name: p.name,
                                expectedUpdatedAt: p.updatedAt,
                              })
                            }
                          />
                        ))}
                        {trashedAssets.map((a) => (
                          <TrashRow
                            key={a.id}
                            name={a.name}
                            type={a.category}
                            date={a.deletedAt!}
                            onRestore={async () => {
                              const reqEpoch = getApiAuthEpoch();
                              try {
                                const res = await api.restoreAsset(a.id, a.updatedAt);
                                if (reqEpoch !== getApiAuthEpoch()) return;
                                setAssets((prev) => prev.map((x) => (x.id === a.id ? res.asset : x)));
                                setToast('资产已恢复');
                              } catch (err) {
                                if (reqEpoch !== getApiAuthEpoch()) return;
                                if (err instanceof ApiError && err.status === 409) {
                                  await refreshWorkspaceSafely();
                                  setToast('资产状态已变化，已刷新最新列表');
                                } else {
                                  setToast(err instanceof ApiError ? err.message : '恢复失败');
                                }
                              }
                            }}
                            onDelete={() =>
                              setModal({
                                type: 'delete',
                                target: 'asset',
                                id: a.id,
                                name: a.name,
                                expectedUpdatedAt: a.updatedAt,
                              })
                            }
                          />
                        ))}
                      </div>
                    ) : (
                      <Empty
                        icon={<Trash2 size={42} strokeWidth={1} />}
                        title={search.trim() ? '没有找到相关内容' : '回收站空空如也'}
                        description={search.trim() ? '试试其他关键词' : '删除的项目和资产会出现在这里'}
                      />
                    )}
                  </>
                )
              ) : workspaceStatus === 'error' ? (
                <Empty icon={<Box size={44} strokeWidth={1.2} />} title="资产数据加载失败" description={workspaceError || '请稍后重试。'}>
                  <button type="button" className="primary" onClick={() => void refreshWorkspaceSafely()}>
                    重新加载
                  </button>
                </Empty>
              ) : (
                <>
                  <div className="toolbar asset-toolbar">
                    <div className="asset-filters">
                      <button
                        type="button"
                        className="all-projects"
                        onClick={() => {
                          setCategory('全部');
                          setSearch('');
                        }}
                      >
                        全部资产 <span>{activeAssets.length}</span>
                      </button>
                      <span className="divider" />
                      <div className="tabs" role="tablist" aria-label="资产类型">
                        {['全部', ...ASSET_CATEGORIES].map((t) => (
                          <button
                            key={t}
                            type="button"
                            role="tab"
                            aria-selected={category === t}
                            onClick={() => setCategory(t)}
                            className={category === t ? 'selected' : ''}
                          >
                            {t}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="toolbar-right">
                      <span className="count">共{listedAssets.length}个资产</span>
                      {searchBox('搜索资产…')}
                      <button
                        type="button"
                        className="header-button"
                        aria-label={sortNewest ? '改为最早创建排序' : '改为最近更新排序'}
                        title={sortNewest ? '排序：最近更新优先' : '排序：最早创建优先'}
                        onClick={() => setSortNewest(!sortNewest)}
                      >
                        <ArrowDownUp size={17} />
                      </button>
                      <button type="button" className="secondary" onClick={() => setModal({ type: 'asset' })}>
                        <Upload size={17} />
                        导入资产
                      </button>
                    </div>
                  </div>
                  <AssetGrid
                    assets={listedAssets}
                    onNew={() => setModal({ type: 'asset' })}
                    onOpen={(a) => setModal({ type: 'asset', asset: a })}
                  />
                  {search.trim() && !listedAssets.length && (
                    <Empty icon={<Search />} title="没有找到相关资产" description="试试其他关键词或资产分类。" />
                  )}
                </>
              )}
            </div>
          )}

          {route === '/trash' && (
            <div className="listing-page">
              <h1>回收站</h1>
              <p className="page-description">删除的项目与资产会保留在这里，你可以随时恢复或永久清理</p>
              {!user ? (
                <Empty
                  icon={<Trash2 size={42} strokeWidth={1} />}
                  title="登录后查看回收站"
                  description="已删除的云端项目和资产会在这里安全保留。"
                >
                  <button type="button" className="primary" onClick={() => setModal({ type: 'auth' })}>
                    立即登录
                  </button>
                </Empty>
              ) : workspaceStatus === 'error' ? (
                <Empty icon={<Trash2 size={42} strokeWidth={1} />} title="回收站加载失败" description={workspaceError || '请稍后重试。'}>
                  <button type="button" className="primary" onClick={() => void refreshWorkspaceSafely()}>
                    重新加载
                  </button>
                </Empty>
              ) : (
                <>
                  <div className="toolbar">
                    <div className="tabs">
                      <button type="button" className="selected">
                        全部内容
                      </button>
                    </div>
                    {searchBox('搜索已删除的内容…')}
                  </div>
                  {trashedProjects.length + trashedAssets.length ? (
                    <div className="trash-list">
                      {trashedProjects.map((p) => (
                        <TrashRow
                          key={p.id}
                          name={p.name}
                          type={projectKindLabel(p.kind)}
                          date={p.deletedAt!}
                          onRestore={async () => {
                            const reqEpoch = getApiAuthEpoch();
                            try {
                              const res = await api.restoreProject(p.id, p.updatedAt);
                              if (reqEpoch !== getApiAuthEpoch()) return;
                              updateProjectRecord(res.project);
                              setToast('项目已恢复');
                            } catch (err) {
                              if (reqEpoch !== getApiAuthEpoch()) return;
                              if (err instanceof ApiError && err.status === 409) {
                                await refreshWorkspaceSafely();
                                setToast('项目状态已变化，已刷新最新列表');
                              } else {
                                setToast(err instanceof ApiError ? err.message : '恢复失败');
                              }
                            }
                          }}
                          onDelete={() =>
                            setModal({
                              type: 'delete',
                              target: 'project',
                              id: p.id,
                              name: p.name,
                              expectedUpdatedAt: p.updatedAt,
                            })
                          }
                        />
                      ))}
                      {trashedAssets.map((a) => (
                        <TrashRow
                          key={a.id}
                          name={a.name}
                          type={a.category}
                          date={a.deletedAt!}
                          onRestore={async () => {
                            const reqEpoch = getApiAuthEpoch();
                            try {
                              const res = await api.restoreAsset(a.id, a.updatedAt);
                              if (reqEpoch !== getApiAuthEpoch()) return;
                              setAssets((prev) => prev.map((x) => (x.id === a.id ? res.asset : x)));
                              setToast('资产已恢复');
                            } catch (err) {
                              if (reqEpoch !== getApiAuthEpoch()) return;
                              if (err instanceof ApiError && err.status === 409) {
                                await refreshWorkspaceSafely();
                                setToast('资产状态已变化，已刷新最新列表');
                              } else {
                                setToast(err instanceof ApiError ? err.message : '恢复失败');
                              }
                            }
                          }}
                          onDelete={() =>
                            setModal({
                              type: 'delete',
                              target: 'asset',
                              id: a.id,
                              name: a.name,
                              expectedUpdatedAt: a.updatedAt,
                            })
                          }
                        />
                      ))}
                    </div>
                  ) : (
                    <Empty
                      icon={<Trash2 size={42} strokeWidth={1} />}
                      title={search.trim() ? '没有找到相关内容' : '回收站空空如也'}
                      description={search.trim() ? '试试其他关键词' : '删除的项目和资产会出现在这里'}
                    />
                  )}
                </>
              )}
            </div>
          )}

          {route !== '/' && !['/script', '/projects', '/assets', '/trash'].includes(route) && !selectedProject && (
            <Empty
              icon={<FolderOpen size={44} />}
              title={
                !user && route.startsWith('/projects/')
                  ? '请先登录后查看该项目'
                  : workspaceStatus === 'error'
                    ? '项目数据加载失败'
                    : '没有找到这个页面'
              }
              description={
                !user && route.startsWith('/projects/')
                  ? '项目内容仅对所属账号可见。'
                  : workspaceStatus === 'error'
                    ? workspaceError || '请稍后重试。'
                    : '项目可能已移入回收站。'
              }
            >
              {!user && route.startsWith('/projects/') ? (
                <button type="button" className="primary" onClick={() => setModal({ type: 'auth' })}>
                  立即登录
                </button>
              ) : workspaceStatus === 'error' ? (
                <button type="button" className="primary" onClick={() => void refreshWorkspaceSafely()}>
                  重新加载
                </button>
              ) : (
                <button type="button" className="primary" onClick={() => navigate('/')}>
                  返回首页
                </button>
              )}
            </Empty>
          )}
        </main>
        )}
      </div>

      {modal?.type === 'auth' && (
        <AuthModal
          smsEnabled={smsEnabled}
          onClose={handleCloseAuthModal}
          onSuccess={(u, w) => void handleAuthSuccess(u, w)}
        />
      )}
      {modal?.type === 'credits' && user && (
        <CreditsModal
          user={user}
          onClose={() => setModal(null)}
          onCreditsUpdated={handleCreditsUpdated}
          onToast={setToast}
        />
      )}
      {modal?.type === 'model-settings' && user?.role === 'admin' && (
        <AdminModelSettingsModal
          currentUserId={user.id}
          onClose={() => {
            setModal(null);
            setModelsVersion((v) => v + 1);
          }}
          onToast={setToast}
          onModelsChanged={() => setModelsVersion((v) => v + 1)}
          onOwnCreditsChanged={handleCreditsUpdated}
        />
      )}
      {modal?.type === 'new' && user && (
        <ProjectForm
          kind={modal.kind}
          saveError={saveError}
          onClose={() => setModal(null)}
          onSubmit={(name, kind, style) => void createNewProject(name, kind, style)}
        />
      )}
      {modal?.type === 'agent-tool' && user && (
        <AgentToolDialog
          tool={modal.tool}
          saveError={saveError}
          onClose={() => setModal(null)}
          onSubmit={(name, style, brief, extra) => launchAgentToolProject(modal.tool, name, style, brief, extra)}
        />
      )}
      {modal?.type === 'rename' && user && (
        <RenameDialog
          project={modal.project}
          saveError={saveError}
          onClose={() => setModal(null)}
          onSave={async (name) => {
            const reqEpoch = getApiAuthEpoch();
            try {
              const res = await api.updateProject(modal.project.id, {
                name,
                expectedUpdatedAt: modal.project.updatedAt,
              });
              if (reqEpoch !== getApiAuthEpoch()) return;
              updateProjectRecord(res.project);
              setModal(null);
              setToast('项目名称已更新');
            } catch (err) {
              if (reqEpoch !== getApiAuthEpoch()) return;
              if (err instanceof ApiError && err.status === 409) {
                await refreshWorkspaceSafely();
              }
              setSaveError(err instanceof ApiError ? err.message : '重命名失败');
            }
          }}
        />
      )}
      {modal?.type === 'asset' && user && (
        <AssetDialog
          asset={modal.asset}
          saveError={saveError}
          onClose={() => setModal(null)}
          onSave={async (payload, force = false) => {
            const reqEpoch = getApiAuthEpoch();
            try {
              if (modal.asset) {
                const res = await api.updateAsset(modal.asset.id, {
                  ...payload,
                  expectedUpdatedAt: force ? undefined : modal.asset.updatedAt,
                  force,
                });
                if (reqEpoch !== getApiAuthEpoch()) return;
                setAssets((prev) => prev.map((x) => (x.id === res.asset.id ? res.asset : x)));
              } else {
                const res = await api.createAsset(payload);
                if (reqEpoch !== getApiAuthEpoch()) return;
                setAssets((prev) => [res.asset, ...prev]);
              }
              setModal(null);
              setToast('资产已保存');
            } catch (err) {
              if (reqEpoch !== getApiAuthEpoch()) return;
              if (err instanceof ApiError && err.status === 409) {
                await refreshWorkspaceSafely();
                setSaveError('该资产已在其他页面修改或移入回收站，已刷新最新列表，请重新打开核对。');
              } else {
                setSaveError(err instanceof ApiError ? err.message : '保存资产失败');
              }
            }
          }}
          onTrash={
            modal.asset
              ? async () => {
                  const reqEpoch = getApiAuthEpoch();
                  try {
                    const res = await api.trashAsset(modal.asset!.id, modal.asset!.updatedAt);
                    if (reqEpoch !== getApiAuthEpoch()) return;
                    setAssets((prev) => prev.map((x) => (x.id === res.asset.id ? res.asset : x)));
                    setModal(null);
                    setToast('资产已移至回收站');
                  } catch (err) {
                    if (reqEpoch !== getApiAuthEpoch()) return;
                    if (err instanceof ApiError && err.status === 409) {
                      await refreshWorkspaceSafely();
                    }
                    setSaveError(err instanceof ApiError ? err.message : '移入回收站失败');
                  }
                }
              : undefined
          }
        />
      )}
      {modal?.type === 'delete' && user && (
        <Dialog title="永久删除" onClose={() => setModal(null)}>
          <p className="dialog-description">确认永久删除「{modal.name}」？删除后将无法恢复。</p>
          {saveError && (
            <p className="form-error" role="alert">
              {saveError}
            </p>
          )}
          <div className="dialog-actions">
            <button type="button" className="secondary" onClick={() => setModal(null)}>
              取消
            </button>
            <button
              type="button"
              className="danger"
              onClick={async () => {
                const reqEpoch = getApiAuthEpoch();
                try {
                  if (modal.target === 'project') {
                    await api.deleteProject(modal.id, modal.expectedUpdatedAt);
                    if (reqEpoch !== getApiAuthEpoch()) return;
                    setProjects((prev) => prev.filter((p) => p.id !== modal.id));
                  } else {
                    await api.deleteAsset(modal.id, modal.expectedUpdatedAt);
                    if (reqEpoch !== getApiAuthEpoch()) return;
                    setAssets((prev) => prev.filter((a) => a.id !== modal.id));
                  }
                  setModal(null);
                  setToast('已永久删除');
                } catch (err) {
                  if (reqEpoch !== getApiAuthEpoch()) return;
                  if (err instanceof ApiError && err.status === 409) {
                    await refreshWorkspaceSafely();
                    setSaveError(`${err.message}（已为你刷新最新列表）`);
                  } else {
                    setSaveError(err instanceof ApiError ? err.message : '删除失败');
                  }
                }
              }}
            >
              确认删除
            </button>
          </div>
        </Dialog>
      )}
      {modal?.type === 'history' && user && (
        <Dialog title="创作记录" onClose={() => setModal(null)}>
          {activeProjects.length ? (
            <div className="history-list">
              {activeProjects.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    setModal(null);
                    navigate(p.kind === 'canvas' ? `/canvas/${p.id}` : `/projects/${p.id}`);
                  }}
                >
                  <span className="recent-icon">{kindIcon(p.kind, 18)}</span>
                  <span>
                    <strong>{p.name}</strong>
                    <small>
                      {formatDateText(p.updatedAt)} · {projectKindLabel(p.kind)}
                    </small>
                  </span>
                  <ChevronRight size={15} />
                </button>
              ))}
            </div>
          ) : (
            <Empty icon={<Clock3 size={36} />} title="还没有创作记录" description="创建一个项目，让灵感从这里起步" />
          )}
        </Dialog>
      )}
      {modal?.type === 'help' && (
        <Dialog title={`欢迎来到${APP_NAME}`} wide onClose={() => setModal(null)}>
          <div className="help-intro">
            <BrandLogo size={46} />
            <h3>一起创作爆款内容</h3>
            <p>AI 影视与多模态创作工作台，支持剧本共创、视频拉片、无限画布与云端同步。</p>
          </div>
          <div className="help-steps">
            {[
              ['01', '账号与积分中心', '手机号注册即赠 100 体验积分，每日可签到领积分，扣费与退回明细随时可查。'],
              ['02', '剧本智能体与无限画布', '支持从一句话写分集剧本、传原片视频自动切镜拉片、五维评分与多语翻译，并可一键把人物场景存进资产、拆分镜写入画布。'],
              ['03', '自主热更新不丢稿', '发布新版本时会安静弹出提示条，你可点「稍后」继续干活，或等生成保存完成后再点「保存并更新」。'],
            ].map(([n, title, text]) => (
              <div key={n}>
                <span>{n}</span>
                <section>
                  <h4>{title}</h4>
                  <p>{text}</p>
                </section>
              </div>
            ))}
          </div>
          <div className="dialog-actions">
            <button type="button" className="primary" onClick={() => setModal(null)}>
              开始创作
              <ArrowRight size={16} />
            </button>
          </div>
        </Dialog>
      )}
      {toast && (
        <div className="toast" role="status">
          <CheckCircle2 size={18} />
          {toast}
        </div>
      )}
    </>
  );
}

function Empty({
  icon,
  title,
  description,
  children,
}: {
  icon: ReactNode;
  title: string;
  description?: string;
  children?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <div>{icon}</div>
      <h3>{title}</h3>
      {description ? <p>{description}</p> : null}
      {children}
    </div>
  );
}

function TrashRow({
  name,
  type,
  date,
  onRestore,
  onDelete,
}: {
  name: string;
  type: string;
  date: number;
  onRestore: () => void;
  onDelete: () => void;
}) {
  return (
    <div className="trash-row">
      <span className="recent-icon">
        <FileText size={20} />
      </span>
      <div>
        <strong>{name}</strong>
        <small>
          {type} · {formatDateText(date)}删除
        </small>
      </div>
      <button type="button" className="secondary" onClick={onRestore}>
        <RotateCcw size={15} />
        恢复
      </button>
      <button type="button" className="icon-button" aria-label={`永久删除 ${name}`} onClick={onDelete}>
        <Trash2 size={16} />
      </button>
    </div>
  );
}

function ProjectForm({
  kind,
  saveError,
  onClose,
  onSubmit,
}: {
  kind?: ProjectKind;
  saveError: string;
  onClose: () => void;
  onSubmit: (name: string, kind: ProjectKind, style: string) => void;
}) {
  const [name, setName] = useState('');
  const [type, setType] = useState<ProjectKind>(kind || 'canvas');
  const [style, setStyle] = useState<string>(PROJECT_STYLES[0]);
  return (
    <Dialog title="新建创作项目" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit(name, type, style);
        }}
      >
        <label className="field-label">
          项目名称
          <input
            autoFocus
            required
            maxLength={60}
            placeholder="给你的故事或画布起个名字"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className="field-label">创作类型</label>
        <div className="choice-grid">
          {(['canvas', 'studio', 'audio'] as const).map((k) => (
            <button
              key={k}
              type="button"
              className={`choice ${type === k ? 'selected' : ''}`}
              onClick={() => setType(k)}
            >
              {k === 'canvas' ? <Layers3 size={22} /> : k === 'audio' ? <Mic size={22} /> : <Sparkles size={22} />}
              <span>{projectKindLabel(k)}</span>
              {type === k && <Check size={13} />}
            </button>
          ))}
        </div>
        <label className="field-label">画面风格</label>
        <div className="pills">
          {PROJECT_STYLES.map((s) => (
            <button
              key={s}
              type="button"
              className={style === s ? 'selected' : ''}
              onClick={() => setStyle(s)}
            >
              {s}
            </button>
          ))}
        </div>
        {saveError && (
          <p className="form-error" role="alert">
            {saveError}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" className="secondary" onClick={onClose}>
            取消
          </button>
          <button type="submit" className="primary" disabled={!name.trim()}>
            创建项目
            <ArrowRight size={16} />
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function AgentToolDialog({
  tool,
  saveError,
  onClose,
  onSubmit,
}: {
  tool: AgentToolItem;
  saveError: string;
  onClose: () => void;
  onSubmit: (
    name: string,
    style: string,
    brief: string,
    extra?: {
      files?: File[];
      preprocessedVideoMap?: Map<File, VideoPreprocessResult>;
      taskTypeOverride?: ScriptTaskType;
      translationConfig?: TranslationConfig;
      signal?: AbortSignal;
      onStageProgress?: (msg: string) => void;
    },
  ) => Promise<void>;
}) {
  const [name, setName] = useState(`${tool.title} · 新项目`);
  const [style, setStyle] = useState<string>(tool.style);
  const [brief, setBrief] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [targetLang, setTargetLang] = useState('英语');
  const [targetMarket, setTargetMarket] = useState('北美');
  const [multiEpisodeTranslate, setMultiEpisodeTranslate] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [progressMsg, setProgressMsg] = useState('');
  const [videoPreviewLoading, setVideoPreviewLoading] = useState(false);
  const [videoPreviewProgress, setVideoPreviewProgress] = useState('');
  const [videoPreviewError, setVideoPreviewError] = useState('');
  const [preprocessedVideoEntry, setPreprocessedVideoEntry] = useState<{
    file: File;
    result: VideoPreprocessResult;
  } | null>(null);
  const mountedRef = useRef(true);
  const submitAbortRef = useRef<AbortController | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submitAbortRef.current?.abort();
      previewAbortRef.current?.abort();
    };
  }, []);

  const handleCloseDialog = () => {
    submitAbortRef.current?.abort();
    submitAbortRef.current = null;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    onClose();
  };

  const isStudio = tool.kind === 'studio';
  const isBreakdown = tool.id === 'script-breakdown';
  const isTranslate = tool.id === 'script-translate';

  const selectedVideoFile =
    files.find((f) => {
      const l = f.name.toLowerCase();
      return f.type.startsWith('video/') || l.endsWith('.mp4') || l.endsWith('.mov') || l.endsWith('.webm');
    }) ?? null;
  const hasVideoFile = Boolean(selectedVideoFile);

  // 付费确认前先在本地零扣分预检视频时长、切镜/均匀采样方式、关键帧抽图上限与音轨解码结果（B16）
  useEffect(() => {
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    setVideoPreviewError('');
    if (!selectedVideoFile) {
      setVideoPreviewLoading(false);
      setVideoPreviewProgress('');
      setPreprocessedVideoEntry(null);
      return;
    }
    const ctrl = new AbortController();
    previewAbortRef.current = ctrl;
    setVideoPreviewLoading(true);
    setVideoPreviewProgress('正在预检视频画面与音轨范围（不扣积分）…');
    setPreprocessedVideoEntry(null);

    void preprocessVideoForTeardown(
      selectedVideoFile,
      (p) => {
        if (mountedRef.current && !ctrl.signal.aborted) {
          setVideoPreviewProgress(`${p.message}（预检不扣积分）`);
        }
      },
      ctrl.signal,
    )
      .then((res) => {
        if (!mountedRef.current || ctrl.signal.aborted) return;
        setPreprocessedVideoEntry({ file: selectedVideoFile, result: res });
        setVideoPreviewLoading(false);
        setVideoPreviewProgress('');
      })
      .catch((err) => {
        if (!mountedRef.current || ctrl.signal.aborted) return;
        setVideoPreviewError(err instanceof Error ? err.message : '视频读取失败，请换用常见 MP4/WebM 视频或上传文稿');
        setVideoPreviewLoading(false);
        setVideoPreviewProgress('');
      });

    return () => {
      ctrl.abort();
    };
  }, [selectedVideoFile]);

  const effectiveTaskType: ScriptTaskType = hasVideoFile
    ? 'video_teardown'
    : isTranslate
      ? multiEpisodeTranslate
        ? 'multi_translate'
        : 'single_translate'
      : tool.defaultTaskType ?? 'chat';

  const hasInput = files.length > 0 || brief.trim().length > 0;
  const estimatedCost = isStudio && hasInput ? resolveScriptTaskCreditCost(effectiveTaskType) : 0;

  return (
    <Dialog title={tool.title} onClose={handleCloseDialog}>
      <div className="agent-tool-modal-hero">
        <span className="agent-tool-icon">{agentToolIcon(tool.icon, 20)}</span>
        <div>
          <div className="agent-tool-modal-meta">
            {tool.priceHint && <span className="agent-tool-pill is-agent">{tool.priceHint}</span>}
            <span className="agent-tool-modal-dest">
              {tool.kind === 'canvas' ? '进入无限智能画布' : '进入剧本智能体工作台'}
            </span>
          </div>
          <p>{tool.description}</p>
        </div>
      </div>

      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (submitting || videoPreviewLoading || Boolean(videoPreviewError) || !name.trim()) return;
          const ctrl = new AbortController();
          submitAbortRef.current = ctrl;
          setSubmitting(true);
          setProgressMsg('正在准备…');
          const preprocessedVideoMap = new Map<File, VideoPreprocessResult>();
          if (preprocessedVideoEntry) {
            preprocessedVideoMap.set(preprocessedVideoEntry.file, preprocessedVideoEntry.result);
          }
          try {
            await onSubmit(name, style, brief, {
              files,
              preprocessedVideoMap,
              taskTypeOverride: effectiveTaskType,
              translationConfig: isTranslate
                ? {
                    targetMarket,
                    scriptLanguage: '简体中文',
                    dialogueLanguage: targetLang,
                    promptLanguage: '英语',
                  }
                : undefined,
              signal: ctrl.signal,
              onStageProgress: (msg) => {
                if (mountedRef.current && !ctrl.signal.aborted) setProgressMsg(msg);
              },
            });
          } finally {
            if (submitAbortRef.current === ctrl) submitAbortRef.current = null;
            if (mountedRef.current) {
              setSubmitting(false);
              setProgressMsg('');
            }
          }
        }}
      >
        {isStudio && (
          <div className="field-label">
            <span>{isBreakdown ? '选择原片视频或剧本/字幕文件（选填）' : '选择原稿文件（选填）'}</span>
            <label className="script-modal-file-box">
              <Upload size={16} />
              <span>
                {files.length > 0
                  ? `已选择 ${files.length} 个文件：${files.map((f) => f.name).join('、')}`
                  : isBreakdown
                    ? '点击选择视频（MP4 / MOV / WebM）或文稿（TXT / MD / DOCX / SRT / VTT）'
                    : '点击选择原稿（支持 TXT / MD / DOCX / SRT / VTT，可多选）'}
              </span>
              <input
                type="file"
                multiple={!isBreakdown}
                accept={
                  isBreakdown
                    ? '.mp4,.mov,.webm,.txt,.md,.docx,.srt,.vtt,video/*'
                    : '.txt,.md,.docx,.srt,.vtt'
                }
                style={{ display: 'none' }}
                onChange={(e) => setFiles(e.target.files ? Array.from(e.target.files) : [])}
              />
            </label>
            {videoPreviewLoading && (
              <p className="script-modal-progress">
                <Loader2 size={14} className="spin" />
                <span>{videoPreviewProgress || '正在预检视频画面与音轨范围（不扣积分）…'}</span>
              </p>
            )}
            {videoPreviewError && (
              <p className="form-error" role="alert">
                {videoPreviewError}
              </p>
            )}
            {preprocessedVideoEntry && !videoPreviewLoading && (
              <div className="script-coverage-note" role="status">
                <strong>扣费前分析范围确认：</strong>
                画面分析 0–{preprocessedVideoEntry.result.coverage.analyzedDurationSec.toFixed(1)} 秒 / 原片总长{' '}
                {preprocessedVideoEntry.result.coverage.totalDurationSec.toFixed(1)} 秒
                {preprocessedVideoEntry.result.coverage.totalDurationSec >
                preprocessedVideoEntry.result.coverage.analyzedDurationSec + 0.5
                  ? '（单次最多分析前 150 秒）'
                  : ''}{' '}
                ｜{' '}
                {preprocessedVideoEntry.result.coverage.samplingMode === 'uniform_fallback'
                  ? `未检出明显剪辑硬切，按均匀节拍采样 ${preprocessedVideoEntry.result.shots.length} 段`
                  : `按画面帧差识别切出 ${preprocessedVideoEntry.result.shots.length} 个镜头`}
                （最多抽样送审 {Math.min(5, preprocessedVideoEntry.result.shots.length)} 张关键帧） ｜{' '}
                {preprocessedVideoEntry.result.coverage.audioStatus === 'audible'
                  ? `已提取前 ${preprocessedVideoEntry.result.coverage.audioAnalyzedSec.toFixed(1)} 秒音轨用于台词转写（若识别无对白将仅按画面分析）`
                  : preprocessedVideoEntry.result.coverage.audioStatus === 'skipped_oversize'
                    ? '文件超过 64 MB 已跳过音轨提取（本次仅按画面分析）'
                    : preprocessedVideoEntry.result.coverage.audioStatus === 'silent'
                      ? '原片检测为静音（0 秒人声，本次仅按画面分析）'
                      : '浏览器未能解码该视频音轨（0 秒音轨，本次仅依据画面分析；也可改传 SRT/VTT 字幕）'}
              </div>
            )}
          </div>
        )}

        {isTranslate && (
          <div className="script-modal-trans-grid">
            <label className="field-label">
              译成哪种语言
              <select value={targetLang} onChange={(e) => setTargetLang(e.target.value)}>
                {['英语', '西班牙语', '日语', '韩语', '印尼语', '泰语', '葡萄牙语', '阿拉伯语'].map((l) => (
                  <option key={l} value={l}>
                    {l}
                  </option>
                ))}
              </select>
            </label>
            <label className="field-label">
              目标发行地区
              <select value={targetMarket} onChange={(e) => setTargetMarket(e.target.value)}>
                {['北美', '拉美', '日韩', '东南亚', '中东', '欧洲'].map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </label>
            <label className="field-label">
              译制范围
              <select
                value={multiEpisodeTranslate ? 'multi' : 'single'}
                onChange={(e) => setMultiEpisodeTranslate(e.target.value === 'multi')}
              >
                <option value="single">单集剧本翻译（5 积分）</option>
                <option value="multi">多集统一人名术语翻译（15 积分）</option>
              </select>
            </label>
          </div>
        )}

        <label className="field-label">
          {isStudio ? '粘贴原文、故事想法或补充要求（选填）' : '创作输入（选填）'}
          <textarea
            rows={4}
            maxLength={30000}
            placeholder={tool.placeholder}
            value={brief}
            onChange={(e) => setBrief(e.target.value)}
          />
        </label>

        <div className="script-modal-meta-row">
          <label className="field-label">
            项目名称
            <input
              required
              maxLength={60}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>

          <div>
            <span className="field-label">画面风格</span>
            <div className="pills">
              {PROJECT_STYLES.map((s) => (
                <button
                  key={s}
                  type="button"
                  className={style === s ? 'selected' : ''}
                  onClick={() => setStyle(s)}
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        </div>

        {submitting && progressMsg && (
          <p className="script-modal-progress">
            <Loader2 size={14} className="spin" />
            <span>{progressMsg}</span>
          </p>
        )}

        {saveError && (
          <p className="form-error" role="alert">
            {saveError}
          </p>
        )}

        <div className="dialog-actions">
          <button type="button" className="secondary" onClick={handleCloseDialog}>
            {submitting ? '取消处理' : '取消'}
          </button>
          <button
            type="submit"
            className="primary"
            disabled={submitting || videoPreviewLoading || Boolean(videoPreviewError) || !name.trim()}
          >
            {submitting
              ? progressMsg || '正在处理…'
              : videoPreviewLoading
                ? '正在预检视频范围（不扣积分）…'
                : !isStudio
                  ? '立即创建并进入'
                  : hasInput
                    ? `创建并${tool.actionVerb || '开始'} · 共 ${estimatedCost} 积分`
                    : '创建空白项目 · 不扣积分'}
            <ArrowRight size={16} />
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function ProjectNotes({
  userId,
  project,
  registerExitGuard,
  registerEmergencyDraftSaver,
  onSaved,
  onToast,
}: {
  userId: string;
  project: ProjectRecord;
  registerExitGuard: (guard: (() => Promise<boolean>) | null) => void;
  registerEmergencyDraftSaver: (saver: (() => EmergencyDraftSaveOutcome) | null) => void;
  onSaved: (updated: ProjectRecord, notify: boolean) => void;
  onToast: (message: string) => void;
}) {
  const { registerBeforeUpdateHook } = useAppVersion();
  const initialDraft = useRef<NotesEmergencyDraft | null>(readNotesDraft(userId, project.id));

  const [draft, setDraft] = useState(() =>
    initialDraft.current ? initialDraft.current.description : project.description,
  );
  const [dirty, setDirty] = useState(() => Boolean(initialDraft.current));
  const [conflictLatest, setConflictLatest] = useState<ProjectRecord | null>(null);
  const [error, setError] = useState(() =>
    initialDraft.current ? '已恢复本地应急草稿，请保存以同步到云端。' : '',
  );

  const mountedRef = useRef(true);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const revRef = useRef(initialDraft.current ? 1 : 0);
  const syncedRevRef = useRef(0);
  const baseUpdatedAtRef = useRef(
    initialDraft.current ? initialDraft.current.baseUpdatedAt : project.updatedAt,
  );
  const inflightRef = useRef<
    Promise<{ ok: true } | { ok: false; reason: 'save_failed' | 'conflict' | 'hard_blocked'; message: string }> | null
  >(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (revRef.current === syncedRevRef.current && !inflightRef.current) {
      baseUpdatedAtRef.current = project.updatedAt;
      draftRef.current = project.description;
      setDraft(project.description);
      setDirty(false);
    }
  }, [project.description, project.updatedAt]);

  const flushSave = useCallback(
    async (
      force = false,
      notify = true,
    ): Promise<{ ok: true } | { ok: false; reason: 'save_failed' | 'conflict' | 'hard_blocked'; message: string }> => {
      if (inflightRef.current) {
        const prev = await inflightRef.current;
        if (!prev.ok && !force) return prev;
        if (revRef.current === syncedRevRef.current && !force) return { ok: true };
      }

      const run = async (): Promise<
        { ok: true } | { ok: false; reason: 'save_failed' | 'conflict' | 'hard_blocked'; message: string }
      > => {
        while (revRef.current > syncedRevRef.current || force) {
          const submittedRev = revRef.current;
          const submittedText = draftRef.current;
          const expectedUpdatedAt = baseUpdatedAtRef.current;
          const useForce = force;
          force = false;
          if (mountedRef.current) setError('');
          try {
            const res = await api.updateProject(project.id, {
              description: submittedText,
              expectedUpdatedAt: useForce ? undefined : expectedUpdatedAt,
              force: useForce,
            });
            baseUpdatedAtRef.current = res.project.updatedAt;
            syncedRevRef.current = Math.max(syncedRevRef.current, submittedRev);
            onSaved(res.project, notify);
            if (revRef.current === syncedRevRef.current) {
              clearNotesDraft(userId, project.id);
              if (mountedRef.current) {
                setDirty(false);
                setConflictLatest(null);
                setError('');
              }
              return { ok: true };
            }
          } catch (err) {
            if (err instanceof ApiError && err.status === 409) {
              const latest = (err.latest as ProjectRecord) || null;
              const msg = '这份创作备忘已在其他标签页更新，请选择载入最新内容或覆盖保存。';
              if (mountedRef.current) {
                setConflictLatest(latest);
                setError(msg);
              }
              return { ok: false, reason: 'conflict', message: msg };
            }
            if (err instanceof ApiError && err.status === 401) {
              const storedOk = writeVerifiedNotesDraft({
                userId,
                projectId: project.id,
                baseUpdatedAt: baseUpdatedAtRef.current,
                description: draftRef.current,
                savedAt: Date.now(),
              });
              const msg = storedOk
                ? '登录已失效，创作备忘已暂存本地，重新登录后可恢复。'
                : '登录已失效且无法写入本地草稿，已阻止刷新以防丢稿。';
              if (mountedRef.current) setError(msg);
              return { ok: false, reason: storedOk ? 'save_failed' : 'hard_blocked', message: msg };
            }
            const msg = err instanceof ApiError ? err.message : '保存失败，请稍后重试';
            if (mountedRef.current) setError(msg);
            return { ok: false, reason: 'save_failed', message: msg };
          }
        }
        return { ok: true };
      };

      const promise = run().finally(() => {
        if (inflightRef.current === promise) inflightRef.current = null;
      });
      inflightRef.current = promise;
      return promise;
    },
    [onSaved, project.id, userId],
  );

  useEffect(() => {
    return registerBeforeUpdateHook(async ({ allowLocalFallback }) => {
      if (revRef.current === syncedRevRef.current && !inflightRef.current) return { ok: true };
      const res = await flushSave(false, false);
      if (res.ok && revRef.current === syncedRevRef.current) return { ok: true };
      if (allowLocalFallback) {
        const storedOk = writeVerifiedNotesDraft({
          userId,
          projectId: project.id,
          baseUpdatedAt: baseUpdatedAtRef.current,
          description: draftRef.current,
          savedAt: Date.now(),
        });
        if (!storedOk) {
          return {
            ok: false,
            reason: 'hard_blocked',
            message: '浏览器无法写入备忘应急草稿，已阻止刷新以防丢稿，请先复制备份后再更新。',
          };
        }
        return { ok: true };
      }
      return res.ok
        ? { ok: false, reason: 'save_failed', message: '仍有最新备忘输入未保存，请重试更新。' }
        : res;
    });
  }, [flushSave, project.id, registerBeforeUpdateHook, userId]);

  useEffect(() => {
    registerExitGuard(async () => {
      if (revRef.current === syncedRevRef.current && !inflightRef.current) return true;
      const res = await flushSave(false, false);
      if (res.ok && revRef.current === syncedRevRef.current) return true;
      onToast('创作备忘仍有未保存修改或冲突，已留在当前页保护你的输入');
      return false;
    });
    return () => registerExitGuard(null);
  }, [flushSave, onToast, registerExitGuard]);

  useEffect(() => {
    registerEmergencyDraftSaver(() => {
      if (revRef.current === syncedRevRef.current) {
        return { hasDirty: false, saved: true, label: `备忘「${project.name}」`, backupText: '' };
      }
      const saved = writeVerifiedNotesDraft({
        userId,
        projectId: project.id,
        baseUpdatedAt: baseUpdatedAtRef.current,
        description: draftRef.current,
        savedAt: Date.now(),
      });
      return {
        hasDirty: true,
        saved,
        label: `备忘「${project.name}」`,
        backupText: draftRef.current,
      };
    });
    return () => registerEmergencyDraftSaver(null);
  }, [project.id, project.name, registerEmergencyDraftSaver, userId]);

  return (
    <>
      <textarea
        aria-label="创作备忘"
        maxLength={21000}
        placeholder="记录你的故事梗概、角色灵感和创作计划…"
        value={draft}
        onChange={(e) => {
          revRef.current += 1;
          draftRef.current = e.target.value;
          setDraft(e.target.value);
          setDirty(true);
        }}
        onBlur={() => void flushSave(false, true)}
      />
      <span>{dirty ? '未保存，失去焦点将自动保存到云端' : '已保存到云端'}</span>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {conflictLatest ? (
        <div className="dialog-actions" style={{ marginTop: 12 }}>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              baseUpdatedAtRef.current = conflictLatest.updatedAt;
              syncedRevRef.current = revRef.current;
              draftRef.current = conflictLatest.description;
              setDraft(conflictLatest.description);
              setDirty(false);
              setConflictLatest(null);
              setError('');
              clearNotesDraft(userId, project.id);
              onSaved(conflictLatest, false);
            }}
          >
            载入最新内容
          </button>
          <button type="button" className="primary" onClick={() => void flushSave(true, true)}>
            用当前内容覆盖
          </button>
        </div>
      ) : dirty ? (
        <div className="dialog-actions" style={{ marginTop: 12 }}>
          <button type="button" className="secondary" onClick={() => void flushSave(false, true)}>
            立即保存备忘
          </button>
        </div>
      ) : null}
    </>
  );
}

function RenameDialog({
  project,
  saveError,
  onClose,
  onSave,
}: {
  project: ProjectRecord;
  saveError: string;
  onClose: () => void;
  onSave: (name: string) => void;
}) {
  const [name, setName] = useState(project.name);
  return (
    <Dialog title="重命名项目" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) onSave(name.trim());
        }}
      >
        <label className="field-label">
          项目名称
          <input
            autoFocus
            value={name}
            maxLength={60}
            onChange={(e) => setName(e.target.value)}
            required
          />
        </label>
        {saveError && (
          <p className="form-error" role="alert">
            {saveError}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" className="secondary" onClick={onClose}>
            取消
          </button>
          <button type="submit" className="primary" disabled={!name.trim()}>
            保存
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function AssetArt({ asset }: { asset: AssetRecord }) {
  const idx = Math.max(0, ASSET_CATEGORIES.indexOf(asset.category));
  return (
    <div className={`asset-art art-${idx}`}>
      {asset.preview ? (
        <img src={asset.preview} alt={asset.name} />
      ) : (
        <>
          <div className="asset-orbit" />
          {asset.category === '人设' ? (
            <UserRound size={48} strokeWidth={1} />
          ) : asset.category === '场景' ? (
            <Mountain size={52} strokeWidth={1} />
          ) : asset.category === '音频' ? (
            <Music2 size={48} strokeWidth={1} />
          ) : asset.category === '站位' ? (
            <Layers3 size={48} strokeWidth={1} />
          ) : (
            <Box size={48} strokeWidth={1} />
          )}
          <span>{asset.category}</span>
        </>
      )}
    </div>
  );
}

function AssetGrid({
  assets,
  onNew,
  onOpen,
}: {
  assets: AssetRecord[];
  onNew?: () => void;
  onOpen: (a: AssetRecord) => void;
}) {
  return (
    <div className="projects-grid asset-grid">
      {onNew && (
        <button type="button" className="create-tile" onClick={onNew}>
          <Plus size={30} strokeWidth={1.2} />
          <span>新建资产</span>
          <small>选择类型</small>
        </button>
      )}
      {assets.map((a) => (
        <button type="button" className="asset-card" key={a.id} onClick={() => onOpen(a)}>
          <AssetArt asset={a} />
          <strong>{a.name}</strong>
          <small>
            {a.category} · {formatDateText(a.updatedAt)}
          </small>
        </button>
      ))}
    </div>
  );
}

function AssetDialog({
  asset,
  saveError,
  onClose,
  onSave,
  onTrash,
}: {
  asset?: AssetRecord;
  saveError: string;
  onClose: () => void;
  onSave: (
    payload: { name: string; category: AssetCategory; description: string; preview?: string },
    force?: boolean,
  ) => void;
  onTrash?: () => void;
}) {
  const [name, setName] = useState(asset?.name || '');
  const [category, setCategory] = useState<AssetCategory>(asset?.category || '人设');
  const [description, setDescription] = useState(asset?.description || '');
  const [preview, setPreview] = useState(asset?.preview);
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const pickFile = (file?: File) => {
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 1024 * 1024) {
      setError('支持 PNG、JPG、WebP 图片，大小不超过 1 MB。');
      return;
    }
    setReading(true);
    setError('');
    const reader = new FileReader();
    reader.onload = () => {
      setPreview(String(reader.result));
      if (!name) setName(file.name.replace(/\.[^.]+$/, ''));
      setReading(false);
    };
    reader.onerror = () => {
      setReading(false);
      setError('图片读取失败，请重试。');
    };
    reader.readAsDataURL(file);
  };

  return (
    <Dialog title={asset ? '编辑资产' : '新建资产'} onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!reading && name.trim()) {
            onSave({ name: name.trim(), category, description, preview }, false);
          }
        }}
      >
        <div className="asset-editor-top">
          <button type="button" className="upload-area" onClick={() => fileRef.current?.click()}>
            {preview ? (
              <img src={preview} alt="资产预览" />
            ) : (
              <>
                <Upload size={24} />
                <span>上传参考图</span>
                <small>PNG / JPG / WebP ≤ 1 MB</small>
              </>
            )}
          </button>
          <input
            ref={fileRef}
            hidden
            type="file"
            accept="image/png,image/jpeg,image/webp"
            onChange={(e) => {
              pickFile(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
        </div>
        <label className="field-label">
          资产名称
          <input
            autoFocus
            required
            maxLength={60}
            value={name}
            placeholder="为资产命名"
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className="field-label">
          资产类型
          <select value={category} onChange={(e) => setCategory(e.target.value as AssetCategory)}>
            {ASSET_CATEGORIES.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
        <label className="field-label">
          资产描述
          <textarea
            value={description}
            maxLength={5000}
            placeholder="描述角色特征、场景氛围或道具细节…"
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        {saveError && (
          <p className="form-error" role="alert">
            {saveError}
          </p>
        )}
        <div className="dialog-actions">
          {onTrash && (
            <button type="button" className="text-button danger-text" onClick={onTrash}>
              <Trash2 size={15} />
              移入回收站
            </button>
          )}
          <button type="button" className="secondary" onClick={onClose}>
            取消
          </button>
          <button type="submit" className="primary" disabled={!name.trim() || reading}>
            {reading ? '读取图片中…' : '保存资产'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <VersionProvider>
      <AppShell />
    </VersionProvider>,
  );
}
