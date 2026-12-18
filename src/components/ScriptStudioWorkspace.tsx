/**
 * 玄机万构 · 剧本智能体三栏对话创作工作台（复用巨豹智能体交互架构）：
 * - 左栏：新的创作、对话搜索（⌘K）、项目分组与历史对话树；
 * - 中栏：空对话时段问候欢迎页 + 圆角输入舱（回形针传资料、/ 与「调用」浮层选编剧 Agent 或叠加技能、模型选择），
 *         对话展开后内嵌完整稿件保存交付卡、核心设定确认卡与下一步建议卡（事前零积分标价，仅在消耗完成后记录）；
 * - 右栏：可收起的「创作资料」面板（原稿与成果、设定库、要求与备忘）与展开式「稿件预览」（支持单飞手改保存、集场跳转、
 *         五维评分原句冰青定位、视频分镜拉片、双语译本对照、原生 Word 下载及拆分镜写入智能画布）。
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  Edit3,
  Eye,
  FileText,
  Film,
  FolderOpen,
  FolderPlus,
  Layers,
  Layers3,
  Loader2,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  Paperclip,
  Pencil,
  PencilLine,
  Plus,
  RefreshCw,
  Save,
  Search,
  ShieldAlert,
  Sparkles,
  Square,
  SquarePen,
  Trash2,
  Upload,
  Wand2,
  X,
} from 'lucide-react';
import { analyzeScriptManuscript, splitManuscriptIntoChapters } from '../../shared/script-manuscript-core';
import {
  inferMainAgentForTask,
  MAIN_AGENT_CATALOG,
  resolveScriptTaskCreditCost,
  SKILL_OVERLAY_CATALOG,
  type MainAgentId,
  type NextActionSuggestion,
  type RequirementItem,
  type ScoringDimensionItem,
  type ScoringReport,
  type ScriptDocumentKind,
  type ScriptDocumentRecord,
  type ScriptMaterialItem,
  type ScriptMessageRecord,
  type ScriptSessionRecord,
  type ScriptTaskType,
  type SkillOverlayId,
  type StoryBibleCategory,
  type StoryBibleItem,
  type TeardownReport,
  type TranslationConfig,
  type TranslationReport,
  type VideoCoverageMeta,
  type VideoShotFrameInput,
} from '../../shared/script-types';
import type { AssetRecord, ProjectRecord, UserProfile } from '../../shared/types';
import type { EmergencyDraftSaveOutcome } from './CanvasStudio';
import {
  api,
  ApiError,
  getApiAuthEpoch,
  StreamDisconnectedError,
  streamScriptSessionTurn,
} from '../lib/api';
import { useAppVersion } from '../stores/version';
import { parseSubtitleCues, preprocessVideoForTeardown } from '../utils/videoTeardown';

export interface ScriptInitialLaunch {
  launchKey: string;
  mainAgent: MainAgentId;
  taskType: ScriptTaskType;
  skillOverlays: SkillOverlayId[];
  prompt: string;
  isAutoPrompt?: boolean;
  materialIds?: string[];
  translationConfig?: TranslationConfig;
  videoPayload?: {
    shots: VideoShotFrameInput[];
    wavBase64?: string | null;
    durationSec?: number;
    coverage?: VideoCoverageMeta;
    vadSegments?: import('../../shared/four-tools-types').SpeechVadSegment[];
    pairedSubtitleText?: string;
  };
}

export interface ScriptDocEmergencyDraft {
  userId: string;
  projectId: string;
  sessionId?: string | null;
  docId: string;
  title: string;
  kind: ScriptDocumentKind;
  baseVersion: number;
  originalContent: string;
  content: string;
  savedAt: number;
}

function scriptDocDraftKey(userId: string, projectId: string): string {
  return `mysticforge_script_doc_draft:${userId}:${projectId}`;
}

function readScriptDocDraft(userId: string, projectId: string): ScriptDocEmergencyDraft | null {
  try {
    const raw = sessionStorage.getItem(scriptDocDraftKey(userId, projectId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ScriptDocEmergencyDraft>;
    if (
      parsed.userId === userId &&
      parsed.projectId === projectId &&
      typeof parsed.docId === 'string' &&
      typeof parsed.title === 'string' &&
      typeof parsed.kind === 'string' &&
      typeof parsed.baseVersion === 'number' &&
      typeof parsed.originalContent === 'string' &&
      typeof parsed.content === 'string'
    ) {
      return parsed as ScriptDocEmergencyDraft;
    }
  } catch {
    // 忽略损坏草稿
  }
  return null;
}

function writeVerifiedScriptDocDraft(draft: ScriptDocEmergencyDraft): boolean {
  const key = scriptDocDraftKey(draft.userId, draft.projectId);
  const serialized = JSON.stringify(draft);
  try {
    sessionStorage.setItem(key, serialized);
    return sessionStorage.getItem(key) === serialized;
  } catch {
    return false;
  }
}

function clearScriptDocDraft(userId: string, projectId: string): void {
  try {
    sessionStorage.removeItem(scriptDocDraftKey(userId, projectId));
  } catch {
    // 忽略存储限制
  }
}

interface StagedVideoReady {
  materialId: string;
  fileName: string;
  durationSec: number;
  shots: VideoShotFrameInput[];
  wavBase64: string | null;
  vadSegments?: import('../../shared/four-tools-types').SpeechVadSegment[];
  coverage: VideoCoverageMeta;
}

interface ActiveEditingDraft {
  draftUid: string;
  sessionId: string | null;
  docId: string;
  title: string;
  kind: ScriptDocumentKind;
  baseVersion: number;
  originalContent: string;
  content: string;
  rev: number;
}

interface PreparedCanvasPushTarget {
  source: 'manuscript' | 'teardown';
  docId: string;
  docTitle: string;
  docVersion: number;
  flowId: string;
  expectedRevision: number;
  expectedBeeftvCanvasId?: string;
  expectedBeeftvRevision?: number;
}

type InspectorTab = 'files' | 'bible' | 'requirements';
type PreviewTarget =
  | { type: 'doc'; docId: string }
  | { type: 'material'; materialId: string }
  | null;

export interface ScriptStudioWorkspaceProps {
  user: UserProfile;
  project: ProjectRecord;
  allStudioProjects?: ProjectRecord[];
  onSelectProject?: (projectId: string) => void;
  onCreateStudioProject?: (name: string) => Promise<ProjectRecord | null>;
  onTrashProject?: (project: ProjectRecord) => void;
  modelsVersion?: number;
  initialLaunch?: ScriptInitialLaunch | null;
  onConsumeInitialLaunch?: () => void;
  onBackToPortal?: () => void;
  onRenameProject: () => void;
  onOpenCanvas: () => void;
  onOpenAssets: () => void;
  onOpenCredits: () => void;
  onOpenModelSettings: () => void;
  onCreditsChanged: (credits: number) => void;
  onProjectUpdated?: (project: ProjectRecord) => void;
  onAssetsUpdated?: (assets: AssetRecord[]) => void;
  onPrepareWriteCanvas?: () => Promise<{
    ok: boolean;
    flowId?: string;
    expectedRevision?: number;
    expectedBeeftvCanvasId?: string;
    expectedBeeftvRevision?: number;
    message?: string;
  }>;
  onFlushCanvasBeforeCommit?: () => Promise<{ ok: boolean; message?: string }>;
  onAfterWriteCanvas?: (info: { projectId: string; flowId: string; canvasRevision: number }) => void;
  addExitGuard?: (guard: () => Promise<boolean>) => () => void;
  addEmergencyDraftSaver?: (saver: () => EmergencyDraftSaveOutcome) => () => void;
  onToast: (message: string) => void;
  notesSlot?: ReactNode;
}

const BIBLE_CATEGORY_LABELS: Record<StoryBibleCategory, string> = {
  character: '人物设定',
  scene: '核心场景',
  key_item: '关键道具',
  relationship: '人物关系',
  world_rule: '世界观与规则',
  timeline: '分集结尾状态',
};

const DOC_KIND_LABELS: Record<ScriptDocumentKind, string> = {
  script: '剧本正文',
  outline: '大纲',
  teardown: '拉片报告',
  scoring: '评分报告',
  translation: '双语译本',
  analysis: '分析稿',
};

const DIALOGUE_LANGUAGES = ['英语', '西班牙语', '日语', '韩语', '印尼语', '泰语', '葡萄牙语', '阿拉伯语'] as const;

type ResizableSide = 'left' | 'right-list' | 'right-reading';

function clampSidebarWidth(width: number, viewportW: number, side: ResizableSide): number {
  const minW = side === 'left' ? 180 : side === 'right-reading' ? 260 : 230;
  const hardMax = side === 'left' ? 460 : side === 'right-reading' ? 760 : 680;
  const maxW = Math.max(minW, Math.min(hardMax, viewportW - 340));
  return Math.round(Math.min(maxW, Math.max(minW, width)));
}

function useResizableSidebar(enabled: boolean, side: ResizableSide) {
  const storageKey =
    side === 'left'
      ? 'mysticforge:script-sidebar-w'
      : side === 'right-reading'
        ? 'mysticforge:script-reading-w'
        : 'mysticforge:script-inspector-w';
  const defaultW = side === 'left' ? 246 : side === 'right-reading' ? 420 : 288;

  const [width, setWidth] = useState<number>(() => {
    if (typeof window === 'undefined') return defaultW;
    try {
      const raw = window.localStorage.getItem(storageKey);
      const num = Number(raw);
      if (raw && Number.isFinite(num) && num > 0) {
        return clampSidebarWidth(num, Math.max(960, window.innerWidth), side);
      }
    } catch {
      // 忽略存储受限
    }
    return defaultW;
  });
  const [dragging, setDragging] = useState(false);
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem(storageKey, String(width));
    } catch {
      // 忽略存储受限
    }
  }, [storageKey, width]);

  useEffect(() => {
    const onResize = () => {
      if (window.innerWidth > 980) {
        setWidth((cur) => clampSidebarWidth(cur, window.innerWidth, side));
      }
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      cleanupRef.current?.();
      document.body.style.removeProperty('user-select');
      document.body.style.removeProperty('cursor');
    };
  }, [side]);

  const onPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (!enabled || e.button !== 0 || window.innerWidth <= 980) return;
      e.preventDefault();
      const handle = e.currentTarget;
      const panel = handle.parentElement;
      const cssVar = side === 'left' ? '--jubao-sidebar-w' : '--jubao-inspector-w';
      const panelRect = panel?.getBoundingClientRect();
      const startX = e.clientX;
      const startW = panelRect ? panelRect.width : width;
      let nextW = startW;

      try {
        handle.setPointerCapture?.(e.pointerId);
      } catch {
        // 忽略捕获异常
      }

      setDragging(true);
      document.body.style.userSelect = 'none';
      document.body.style.cursor = 'col-resize';

      const onMove = (ev: PointerEvent) => {
        const delta = side === 'left' ? ev.clientX - startX : startX - ev.clientX;
        nextW = clampSidebarWidth(startW + delta, window.innerWidth, side);
        panel?.style.setProperty(cssVar, `${nextW}px`);
      };

      const onEnd = () => {
        cleanupRef.current?.();
        cleanupRef.current = null;
        setDragging(false);
        document.body.style.removeProperty('user-select');
        document.body.style.removeProperty('cursor');
        setWidth(nextW);
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onEnd, { once: true });
      window.addEventListener('pointercancel', onEnd, { once: true });
      cleanupRef.current = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onEnd);
        window.removeEventListener('pointercancel', onEnd);
      };
    },
    [enabled, side, width],
  );

  const onKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (!enabled || window.innerWidth <= 980) return;
      const step = e.shiftKey ? 48 : 18;
      const dir = side === 'left' ? 1 : -1;
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        setWidth((cur) => clampSidebarWidth(cur + step * dir, window.innerWidth, side));
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setWidth((cur) => clampSidebarWidth(cur - step * dir, window.innerWidth, side));
      }
    },
    [enabled, side],
  );

  return {
    width,
    dragging,
    handleProps: {
      role: 'separator' as const,
      tabIndex: 0,
      'aria-orientation': 'vertical' as const,
      'aria-label': side === 'left' ? '拖动调整左侧边栏宽度' : '拖动调整创作资料侧边栏宽度',
      'aria-valuenow': width,
      onPointerDown,
      onKeyDown,
    },
  };
}

const GREETING_PERIODS = [
  { start: 18, text: '晚上好' },
  { start: 14, text: '下午好' },
  { start: 12, text: '中午好' },
  { start: 9, text: '上午好' },
  { start: 5, text: '早上好' },
];

function welcomeGreeting(hour = new Date().getHours()): string {
  const period = GREETING_PERIODS.find((item) => hour >= item.start);
  return period ? period.text : '晚上好';
}

const SIDEBAR_DATE_FMT = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });
function formatSessionDate(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return '';
  return SIDEBAR_DATE_FMT.format(new Date(ts));
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return window.btoa(binary);
}

function parseJsonOrNull<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

interface SlashCapabilityOption {
  kind: 'agent' | 'skill';
  id: string;
  label: string;
  description: string;
  keywords: string;
}

const SLASH_OPTIONS: SlashCapabilityOption[] = [
  ...MAIN_AGENT_CATALOG.map((ag) => ({
    kind: 'agent' as const,
    id: ag.id,
    label: ag.shortLabel,
    description: ag.description,
    keywords: `${ag.shortLabel} ${ag.label} ${ag.description} ${ag.id}`.toLowerCase(),
  })),
  ...SKILL_OVERLAY_CATALOG.map((sk) => ({
    kind: 'skill' as const,
    id: sk.id,
    label: sk.label,
    description: sk.description,
    keywords: `${sk.label} ${sk.description} ${sk.id}`.toLowerCase(),
  })),
];

function ScriptConversationText({ text }: { text: string }) {
  const lines = useMemo(
    () =>
      text
        .replace(/```studio-meta[\s\S]*$/i, '')
        .replace(/\r\n/g, '\n')
        .trimEnd()
        .split('\n'),
    [text],
  );
  return (
    <div className="jubao-markdown">
      {lines.map((raw, idx) => {
        const line = raw.trimEnd();
        if (!line.trim()) return <div key={idx} className="jubao-md-gap" />;
        if (line.startsWith('### ')) return <h3 key={idx}>{line.slice(4)}</h3>;
        if (line.startsWith('## ')) return <h2 key={idx}>{line.slice(3)}</h2>;
        if (line.startsWith('# ')) return <h1 key={idx}>{line.slice(2)}</h1>;
        if (/^第\s*[0-9一二三四五六七八九十百]+\s*[集章回]/.test(line.trim())) {
          return <h3 key={idx}>{line.trim()}</h3>;
        }
        if (/^\d+\s*[-－.]\s*\d+\s*场/.test(line.trim())) {
          return <h4 key={idx}>{line.trim()}</h4>;
        }
        if (line.trim().startsWith('> ')) {
          return <blockquote key={idx}>{line.trim().slice(2)}</blockquote>;
        }
        return <p key={idx}>{line}</p>;
      })}
    </div>
  );
}

function ManuscriptDeliveryCard({
  doc,
  onOpenPreview,
  onCopySuccess,
}: {
  doc: ScriptDocumentRecord;
  onOpenPreview: (doc: ScriptDocumentRecord) => void;
  onCopySuccess: (msg: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const bodyId = useId();
  const kindLabel = DOC_KIND_LABELS[doc.kind] || '稿件';

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(doc.content);
      setCopied(true);
      onCopySuccess(`已复制《${doc.title}》全文`);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  return (
    <section className="jubao-delivery-card" aria-label={`完整${kindLabel}：${doc.title}`}>
      <div className="jubao-delivery-heading">
        <span className="jubao-delivery-icon" aria-hidden="true">
          <FileText size={17} />
        </span>
        <strong>完整{kindLabel}已保存</strong>
        <span>{doc.title}</span>
        {doc.version > 1 && <small className="jubao-delivery-ver">第 {doc.version} 版（最新）</small>}
      </div>

      {doc.stats.episodes.length > 0 ? (
        <>
          <ul className="jubao-delivery-episodes">
            {doc.stats.episodes.slice(0, 8).map((ep) => (
              <li key={ep.episodeNumber}>
                <span>第 {ep.episodeNumber} 集</span>
                {ep.hanCharacters.toLocaleString('zh-CN')} 汉字 · {ep.netCharacters.toLocaleString('zh-CN')} 非空白字符
              </li>
            ))}
          </ul>
          <p className="jubao-delivery-meta">
            全文 {doc.stats.hanCharacters.toLocaleString('zh-CN')} 汉字 ·{' '}
            {doc.stats.netCharacters.toLocaleString('zh-CN')} 非空白字符
          </p>
        </>
      ) : (
        <p className="jubao-delivery-meta">
          {doc.stats.hanCharacters.toLocaleString('zh-CN')} 汉字 ·{' '}
          {doc.stats.netCharacters.toLocaleString('zh-CN')} 非空白字符
        </p>
      )}

      <div className="jubao-delivery-actions">
        <button type="button" className="jubao-text-btn is-accent" onClick={() => onOpenPreview(doc)}>
          <Eye size={13} />
          <span>在创作资料中查看</span>
        </button>
        {doc.content && (
          <button
            type="button"
            className="jubao-text-btn"
            aria-expanded={expanded}
            aria-controls={bodyId}
            onClick={() => setExpanded((v) => !v)}
          >
            <span>{expanded ? '收起完整正文' : '展开完整正文'}</span>
          </button>
        )}
        {doc.content && (
          <button type="button" className="jubao-text-btn" onClick={() => void handleCopy()}>
            {copied ? <Check size={13} /> : <Copy size={13} />}
            <span>{copied ? '已复制' : '复制全文'}</span>
          </button>
        )}
        <a
          className="jubao-text-btn"
          href={`/api/script/documents/${encodeURIComponent(doc.id)}/docx`}
          download
        >
          <Download size={13} />
          <span>下载 Word</span>
        </a>
      </div>

      {expanded && doc.content && (
        <div id={bodyId} className="jubao-delivery-body">
          <ScriptConversationText text={doc.content} />
        </div>
      )}
    </section>
  );
}

export function ScriptStudioWorkspace({
  user,
  project,
  allStudioProjects,
  onSelectProject,
  onCreateStudioProject,
  onTrashProject,
  modelsVersion = 0,
  initialLaunch,
  onConsumeInitialLaunch,
  onBackToPortal,
  onRenameProject,
  onOpenCanvas,
  onOpenAssets,
  onOpenCredits,
  onOpenModelSettings,
  onCreditsChanged,
  onProjectUpdated,
  onAssetsUpdated,
  onPrepareWriteCanvas,
  onFlushCanvasBeforeCommit,
  onAfterWriteCanvas,
  addExitGuard,
  addEmergencyDraftSaver,
  onToast,
  notesSlot,
}: ScriptStudioWorkspaceProps) {
  const { registerBeforeUpdateHook } = useAppVersion();

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [mobileRailOpen, setMobileRailOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(() =>
    typeof window === 'undefined' ? true : window.innerWidth > 960,
  );
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('files');
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget>(null);
  const [refreshingFiles, setRefreshingFiles] = useState(false);

  const leftSidebarPane = useResizableSidebar(!railCollapsed, 'left');
  const rightListPane = useResizableSidebar(inspectorOpen && !previewTarget, 'right-list');
  const rightReadingPane = useResizableSidebar(inspectorOpen && Boolean(previewTarget), 'right-reading');
  const activeRightPane = previewTarget ? rightReadingPane : rightListPane;

  // 左侧对话搜索与新建项目弹窗
  const [sidebarSearch, setSidebarSearch] = useState('');
  const [collapsedProjIds, setCollapsedProjIds] = useState<Set<string>>(() => new Set());
  const [createProjOpen, setCreateProjOpen] = useState(false);
  const [newProjName, setNewProjName] = useState('');
  const [creatingProjBusy, setCreatingProjBusy] = useState(false);

  const [sessions, setSessions] = useState<ScriptSessionRecord[]>([]);
  const [activeSessionId, setActiveSessionId] = useState('');
  const [messages, setMessages] = useState<ScriptMessageRecord[]>([]);
  const [documents, setDocuments] = useState<ScriptDocumentRecord[]>([]);
  const [selectedDocId, setSelectedDocId] = useState<string>('');
  const [loadingDocBody, setLoadingDocBody] = useState(false);
  const [materials, setMaterials] = useState<ScriptMaterialItem[]>([]);
  const [selectedMaterialIds, setSelectedMaterialIds] = useState<string[]>([]);
  const [bible, setBible] = useState<StoryBibleItem[]>([]);
  const [requirements, setRequirements] = useState<RequirementItem[]>([]);
  const [textModels, setTextModels] = useState<
    Array<{ key: string; label: string; providerName: string; protocol: string }>
  >([]);
  const [selectedModelKey, setSelectedModelKey] = useState('');

  // 能力与译制默认配置
  const [mainAgent, setMainAgent] = useState<MainAgentId>('gm3-1');
  const [agentPinnedInComposer, setAgentPinnedInComposer] = useState(false);
  const [skillOverlays, setSkillOverlays] = useState<SkillOverlayId[]>([]);
  const [translationConfig, setTranslationConfig] = useState<TranslationConfig>({
    targetMarket: '北美',
    scriptLanguage: '简体中文',
    dialogueLanguage: '英语',
    promptLanguage: '英语',
  });

  // 「调用」与 `/` 斜杠能力菜单状态
  const [agentMenuOpen, setAgentMenuOpen] = useState(false);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashActiveIdx, setSlashActiveIdx] = useState(0);
  const [slashPos, setSlashPos] = useState<{
    left: number;
    top?: number;
    bottom?: number;
    maxHeight: number;
    ready: boolean;
  }>({ left: 0, bottom: 0, maxHeight: 340, ready: false });
  const agentMenuId = useId();

  // 输入、流式生成、视频就绪暂存与未扣费临时消息集合
  const [inputText, setInputText] = useState('');
  const [stagedVideo, setStagedVideo] = useState<StagedVideoReady | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [streamingText, setStreamingText] = useState('');
  const [stageMessage, setStageMessage] = useState('');
  const [refundNotice, setRefundNotice] = useState('');
  const [unsettledMsgIds, setUnsettledMsgIds] = useState<Set<string>>(() => new Set());
  const [uploadingMaterial, setUploadingMaterial] = useState(false);
  const [switchingSession, setSwitchingSession] = useState(false);

  // 2px 冰青原句/视频帧定位与精确版本返回面包屑（B10）
  const [highlightedAnchorId, setHighlightedAnchorId] = useState<string | null>(null);
  const [activeQuoteFix, setActiveQuoteFix] = useState<{
    quote: string;
    fix: string;
    scene: string;
    sourceDocId?: string;
  } | null>(null);
  const [returnLocateState, setReturnLocateState] = useState<{
    reportDocId: string;
  } | null>(null);
  const [highlightedShotNumber, setHighlightedShotNumber] = useState<number | null>(null);

  // 单飞串行手改保存状态（B07 / B08）
  const [editingDraft, setEditingDraft] = useState<ActiveEditingDraft | null>(null);
  const [savingDoc, setSavingDoc] = useState(false);
  const [copiedPreviewDocId, setCopiedPreviewDocId] = useState('');

  const [preparingCanvasPush, setPreparingCanvasPush] = useState<'manuscript' | 'teardown' | null>(null);
  const [preparedCanvasPush, setPreparedCanvasPush] = useState<PreparedCanvasPushTarget | null>(null);
  const [pushingCanvas, setPushingCanvas] = useState(false);
  const [canvasSyncReceipt, setCanvasSyncReceipt] = useState<string>('');
  const [syncingAssets, setSyncingAssets] = useState(false);
  const [assetSyncReceipt, setAssetSyncReceipt] = useState<string>('');

  const [newBibleName, setNewBibleName] = useState('');
  const [newBibleSummary, setNewBibleSummary] = useState('');
  const [newBibleCategory, setNewBibleCategory] = useState<StoryBibleCategory>('character');
  const [addingBible, setAddingBible] = useState(false);
  const [newReqText, setNewReqText] = useState('');

  const mountedRef = useRef(true);
  const sessionEpochRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const createProjDialogRef = useRef<HTMLDialogElement | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const launchedKeyRef = useRef<string>('');
  const pendingRetryRef = useRef<{ fingerprint: string; clientTaskKey: string } | null>(null);
  const editingDraftRef = useRef(editingDraft);
  editingDraftRef.current = editingDraft;
  const inflightDocSaveRef = useRef<Promise<{ ok: boolean; latestDoc?: ScriptDocumentRecord }> | null>(null);
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const switchingSessionRef = useRef(false);
  const pendingModelsRefreshRef = useRef(false);

  const initialLaunchRef = useRef(initialLaunch);
  initialLaunchRef.current = initialLaunch;
  const projectDescriptionRef = useRef(project.description);
  projectDescriptionRef.current = project.description;
  const onProjectUpdatedRef = useRef(onProjectUpdated);
  onProjectUpdatedRef.current = onProjectUpdated;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      uploadAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (createProjOpen && createProjDialogRef.current && !createProjDialogRef.current.open) {
      createProjDialogRef.current.showModal();
    }
  }, [createProjOpen]);

  // ⌘K / Ctrl+K 聚焦左侧搜索框
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (railCollapsed) setRailCollapsed(false);
        window.setTimeout(() => searchInputRef.current?.focus(), 20);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [railCollapsed]);

  // 输入框自适应高度
  useLayoutEffect(() => {
    const el = composerInputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(220, Math.max(68, el.scrollHeight))}px`;
  }, [inputText, mainAgent, agentPinnedInComposer, skillOverlays.length]);

  const isEditingDirty = Boolean(
    editingDraft && editingDraft.content !== editingDraft.originalContent && editingDraft.content.trim().length > 0,
  );

  // 实时将脏改稿备份到 sessionStorage
  useEffect(() => {
    if (!editingDraft) return;
    if (editingDraft.content === editingDraft.originalContent) {
      clearScriptDocDraft(user.id, project.id);
      return;
    }
    writeVerifiedScriptDocDraft({
      userId: user.id,
      projectId: project.id,
      sessionId: editingDraft.sessionId,
      docId: editingDraft.docId,
      title: editingDraft.title,
      kind: editingDraft.kind,
      baseVersion: editingDraft.baseVersion,
      originalContent: editingDraft.originalContent,
      content: editingDraft.content,
      savedAt: Date.now(),
    });
  }, [editingDraft, project.id, user.id]);

  // 单飞串行保存绑定草稿（B07 / B08）
  const flushEditedDocSave = useCallback(
    async (notify = true): Promise<{ ok: boolean; latestDoc?: ScriptDocumentRecord }> => {
      if (inflightDocSaveRef.current) {
        await inflightDocSaveRef.current;
      }
      const snap0 = editingDraftRef.current;
      if (!snap0) return { ok: true };
      if (snap0.content === snap0.originalContent) {
        clearScriptDocDraft(user.id, project.id);
        editingDraftRef.current = null;
        if (mountedRef.current) setEditingDraft(null);
        return { ok: true };
      }
      if (!snap0.content.trim()) {
        onToastRef.current('稿件正文不能为空，请补充内容或取消编辑');
        return { ok: false };
      }

      const runSave = async (): Promise<{ ok: boolean; latestDoc?: ScriptDocumentRecord }> => {
        const reqEpoch = getApiAuthEpoch();
        if (mountedRef.current) setSavingDoc(true);
        let lastSavedDoc: ScriptDocumentRecord | undefined;
        try {
          const snap = editingDraftRef.current;
          if (!snap) return { ok: true };
          if (snap.content === snap.originalContent) {
            clearScriptDocDraft(user.id, project.id);
            editingDraftRef.current = null;
            if (mountedRef.current) setEditingDraft(null);
            return { ok: true };
          }
          if (!snap.content.trim()) {
            onToastRef.current('稿件正文不能为空，请补充内容或取消编辑');
            return { ok: false };
          }

          const res = await api.saveScriptDocument(project.id, {
            title: snap.title,
            kind: snap.kind,
            content: snap.content,
            sessionId: snap.sessionId || activeSessionIdRef.current || null,
          });
          if (reqEpoch !== getApiAuthEpoch() || !mountedRef.current) {
            return { ok: false };
          }
          lastSavedDoc = res.document;
          onProjectUpdatedRef.current?.(res.project);
          setDocuments((prev) => [res.document, ...prev.filter((d) => d.id !== res.document.id)]);

          const latestDraft = editingDraftRef.current;
          if (!latestDraft || latestDraft.draftUid !== snap.draftUid) {
            return { ok: true, latestDoc: res.document };
          }

          if (latestDraft.rev !== snap.rev && latestDraft.content !== res.document.content) {
            const advancedDraft: ActiveEditingDraft = {
              ...latestDraft,
              docId: res.document.id,
              title: res.document.title,
              kind: res.document.kind,
              baseVersion: res.document.version,
              originalContent: res.document.content,
            };
            editingDraftRef.current = advancedDraft;
            setSelectedDocId(res.document.id);
            setPreviewTarget((cur) => (cur?.type === 'doc' ? { type: 'doc', docId: res.document.id } : cur));
            setEditingDraft(advancedDraft);
            if (notify) {
              onToastRef.current(`已保存第 ${res.document.version} 版，保留你刚继续输入的新改动`);
            }
            return { ok: false, latestDoc: res.document };
          }

          clearScriptDocDraft(user.id, project.id);
          editingDraftRef.current = null;
          setSelectedDocId(res.document.id);
          setPreviewTarget((cur) => (cur?.type === 'doc' ? { type: 'doc', docId: res.document.id } : cur));
          setEditingDraft(null);
          if (notify) {
            onToastRef.current(`已保存《${res.document.title}》第 ${res.document.version} 版`);
          }
          return { ok: true, latestDoc: res.document };
        } catch (err) {
          if (reqEpoch === getApiAuthEpoch() && mountedRef.current) {
            onToastRef.current(
              err instanceof ApiError ? err.message : '保存稿件失败，草稿已保留在当前编辑器',
            );
          }
          return { ok: false, latestDoc: lastSavedDoc };
        } finally {
          if (mountedRef.current) setSavingDoc(false);
        }
      };

      const task = runSave();
      inflightDocSaveRef.current = task;
      try {
        return await task;
      } finally {
        if (inflightDocSaveRef.current === task) {
          inflightDocSaveRef.current = null;
        }
      }
    },
    [project.id, user.id],
  );

  // 热更新防丢稿保护
  useEffect(() => {
    return registerBeforeUpdateHook(async ({ allowLocalFallback }) => {
      if (streaming || uploadingMaterial) {
        return {
          ok: false,
          reason: 'streaming',
          message: '剧本正在生成或读取资料，本次未更新，请在保存完成后再点「保存并更新」。',
        };
      }
      const snap = editingDraftRef.current;
      if ((snap && snap.content !== snap.originalContent) || inflightDocSaveRef.current) {
        const savedRes = await flushEditedDocSave(false);
        if (savedRes.ok) return { ok: true };
        if (allowLocalFallback) {
          const latest = editingDraftRef.current ?? snap;
          if (!latest) return { ok: true };
          const localOk = writeVerifiedScriptDocDraft({
            userId: user.id,
            projectId: project.id,
            sessionId: latest.sessionId,
            docId: latest.docId,
            title: latest.title,
            kind: latest.kind,
            baseVersion: latest.baseVersion,
            originalContent: latest.originalContent,
            content: latest.content,
            savedAt: Date.now(),
          });
          if (localOk) return { ok: true };
          return {
            ok: false,
            reason: 'hard_blocked',
            message: '浏览器无法写入剧本应急草稿，已阻止刷新以防丢稿，请先复制正文备份。',
          };
        }
        return {
          ok: false,
          reason: 'save_failed',
          message: '剧本改稿尚未完成云端保存，请保存后再更新。',
        };
      }
      return { ok: true };
    });
  }, [flushEditedDocSave, project.id, registerBeforeUpdateHook, streaming, uploadingMaterial, user.id]);

  // 路由离开与退出登录防丢稿守卫（B07）
  useEffect(() => {
    if (!addExitGuard) return;
    return addExitGuard(async () => {
      if (uploadingMaterial) {
        uploadAbortRef.current?.abort();
      }
      const snap = editingDraftRef.current;
      if ((!snap || snap.content === snap.originalContent) && !inflightDocSaveRef.current) return true;
      const savedRes = await flushEditedDocSave(false);
      if (savedRes.ok) return true;
      onToast('当前剧本改稿尚未保存成功，已留在页面保护你的修改');
      return false;
    });
  }, [addExitGuard, flushEditedDocSave, onToast, uploadingMaterial]);

  // 401 会话失效应急草稿转存（B07）
  useEffect(() => {
    if (!addEmergencyDraftSaver) return;
    return addEmergencyDraftSaver(() => {
      const snap = editingDraftRef.current;
      if (!snap || snap.content === snap.originalContent) {
        return { hasDirty: false, saved: true, label: `剧本《${project.name}》`, backupText: '' };
      }
      const saved = writeVerifiedScriptDocDraft({
        userId: user.id,
        projectId: project.id,
        sessionId: snap.sessionId,
        docId: snap.docId,
        title: snap.title,
        kind: snap.kind,
        baseVersion: snap.baseVersion,
        originalContent: snap.originalContent,
        content: snap.content,
        savedAt: Date.now(),
      });
      return {
        hasDirty: true,
        saved,
        label: `剧本《${snap.title}》`,
        backupText: saved ? '' : snap.content,
      };
    });
  }, [addEmergencyDraftSaver, project.id, project.name, user.id]);

  const loadWorkspace = useCallback(
    async (modelsOnly = false) => {
      const reqEpoch = getApiAuthEpoch();
      if (!modelsOnly) {
        sessionEpochRef.current += 1;
        setLoading(true);
        setLoadError('');
      }
      const sessEpoch = sessionEpochRef.current;
      try {
        const res = await api.getScriptWorkspace(project.id);
        if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
        if (!modelsOnly && sessEpoch !== sessionEpochRef.current) return;

        setTextModels(res.textModels);
        setSelectedModelKey((prev) =>
          prev && res.textModels.some((m) => m.key === prev) ? prev : (res.textModels[0]?.key ?? ''),
        );
        if (res.project) onProjectUpdatedRef.current?.(res.project);
        if (modelsOnly) return;

        setSessions(res.sessions);
        activeSessionIdRef.current = res.activeSessionId;
        setActiveSessionId(res.activeSessionId);
        setMessages(res.messages);
        setDocuments(res.documents);
        setMaterials(res.materials);
        setSelectedMaterialIds(res.materials.filter((m) => m.kind !== 'video').map((m) => m.id));
        setBible(res.bible);
        setRequirements(res.requirements);

        const recoveredDraft = readScriptDocDraft(user.id, project.id);
        if (recoveredDraft && recoveredDraft.content !== recoveredDraft.originalContent) {
          setSelectedDocId(recoveredDraft.docId);
          setInspectorOpen(true);
          setPreviewTarget({ type: 'doc', docId: recoveredDraft.docId });
          const restored: ActiveEditingDraft = {
            draftUid: `draft-recovered-${Date.now()}`,
            sessionId: recoveredDraft.sessionId ?? res.activeSessionId ?? null,
            docId: recoveredDraft.docId,
            title: recoveredDraft.title,
            kind: recoveredDraft.kind,
            baseVersion: recoveredDraft.baseVersion,
            originalContent: recoveredDraft.originalContent,
            content: recoveredDraft.content,
            rev: 1,
          };
          editingDraftRef.current = restored;
          setEditingDraft(restored);
          onToastRef.current(`已恢复《${recoveredDraft.title}》未保存的改稿草稿`);
        } else {
          if (res.documents.length > 0) {
            setSelectedDocId(res.documents[0].id);
          }
          if (
            res.messages.length === 0 &&
            res.materials.length === 0 &&
            !initialLaunchRef.current &&
            projectDescriptionRef.current.trim()
          ) {
            setInputText((prev) => prev || projectDescriptionRef.current.trim());
          }
        }

        const activeSess = res.sessions.find((s) => s.id === res.activeSessionId) ?? res.sessions[0];
        if (activeSess) {
          setMainAgent(activeSess.mainAgent);
          setAgentPinnedInComposer(activeSess.mainAgent !== 'gm3-1');
          setSkillOverlays(activeSess.skillOverlays);
          if (activeSess.mainAgent === 'translate') {
            setTranslationConfig((cur) => ({
              ...cur,
              targetMarket: cur.targetMarket === '中国' ? '北美' : cur.targetMarket,
              dialogueLanguage: cur.dialogueLanguage === '简体中文' ? '英语' : cur.dialogueLanguage,
            }));
          }
        }
      } catch (err) {
        if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
        if (!modelsOnly) {
          setLoadError(err instanceof ApiError ? err.message : '加载剧本工作台失败，请稍后重试');
        }
      } finally {
        if (!modelsOnly && mountedRef.current && reqEpoch === getApiAuthEpoch()) {
          setLoading(false);
          if (pendingModelsRefreshRef.current) {
            pendingModelsRefreshRef.current = false;
            void loadWorkspace(true);
          }
        }
      }
    },
    [project.id, user.id],
  );

  useEffect(() => {
    void loadWorkspace(false);
  }, [loadWorkspace]);

  const prevModelsVersionRef = useRef(modelsVersion);
  useEffect(() => {
    if (prevModelsVersionRef.current !== modelsVersion) {
      prevModelsVersionRef.current = modelsVersion;
      if (loading) {
        pendingModelsRefreshRef.current = true;
      } else {
        void loadWorkspace(true);
      }
    }
  }, [loadWorkspace, loading, modelsVersion]);

  const handleRefreshMaterials = async () => {
    if (refreshingFiles || streaming) return;
    const reqEpoch = getApiAuthEpoch();
    setRefreshingFiles(true);
    try {
      const res = await api.getScriptWorkspace(project.id);
      if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
      setDocuments(res.documents);
      setMaterials(res.materials);
      setBible(res.bible);
      setRequirements(res.requirements);
    } catch {
      // 忽略静默刷新失败
    } finally {
      if (mountedRef.current) setRefreshingFiles(false);
    }
  };

  // 按需加载超过首屏缓存数量的历史稿件完整正文（S4）
  const ensureDocumentLoaded = useCallback(async (doc: ScriptDocumentRecord): Promise<ScriptDocumentRecord> => {
    if (doc.contentLoaded !== false) return doc;
    const reqEpoch = getApiAuthEpoch();
    setLoadingDocBody(true);
    try {
      const res = await api.getScriptDocument(doc.id);
      if (mountedRef.current && reqEpoch === getApiAuthEpoch()) {
        setDocuments((prev) => prev.map((item) => (item.id === res.document.id ? res.document : item)));
      }
      return res.document;
    } finally {
      if (mountedRef.current) setLoadingDocBody(false);
    }
  }, []);

  const handleOpenDocPreview = useCallback(
    async (doc: ScriptDocumentRecord) => {
      if ((editingDraftRef.current && editingDraftRef.current.docId !== doc.id) || inflightDocSaveRef.current) {
        if (
          inflightDocSaveRef.current ||
          (editingDraftRef.current && editingDraftRef.current.content !== editingDraftRef.current.originalContent)
        ) {
          const savedRes = await flushEditedDocSave(true);
          if (!savedRes.ok) return;
        } else {
          editingDraftRef.current = null;
          setEditingDraft(null);
        }
      }
      setPreparedCanvasPush(null);
      setSelectedDocId(doc.id);
      setHighlightedAnchorId(null);
      setActiveQuoteFix(null);
      setInspectorOpen(true);
      setPreviewTarget({ type: 'doc', docId: doc.id });
      if (doc.contentLoaded === false) {
        try {
          await ensureDocumentLoaded(doc);
        } catch (err) {
          onToast(err instanceof ApiError ? err.message : '读取历史稿件失败');
        }
      }
    },
    [ensureDocumentLoaded, flushEditedDocSave, onToast],
  );

  const handleSelectMainAgent = async (nextAgent: MainAgentId, pinned = true) => {
    setMainAgent(nextAgent);
    setAgentPinnedInComposer(pinned);
    if (nextAgent === 'translate') {
      setTranslationConfig((cur) => ({
        ...cur,
        targetMarket: cur.targetMarket === '中国' ? '北美' : cur.targetMarket,
        dialogueLanguage: cur.dialogueLanguage === '简体中文' ? '英语' : cur.dialogueLanguage,
      }));
    } else if (nextAgent === 'vee-2-1') {
      setTranslationConfig((cur) => ({
        ...cur,
        targetMarket: cur.targetMarket === '中国' ? '北美' : cur.targetMarket,
        dialogueLanguage: cur.dialogueLanguage === '简体中文' ? '英语' : cur.dialogueLanguage,
      }));
    }
    if (activeSessionId) {
      const reqEpoch = getApiAuthEpoch();
      const sessEpoch = sessionEpochRef.current;
      try {
        const res = await api.updateScriptSession(activeSessionId, { mainAgent: nextAgent });
        if (!mountedRef.current || reqEpoch !== getApiAuthEpoch() || sessEpoch !== sessionEpochRef.current) return;
        setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
      } catch {
        // 下次发送时携带最新配置
      }
    }
  };

  const handleToggleOverlay = async (id: SkillOverlayId) => {
    const next = skillOverlays.includes(id) ? skillOverlays.filter((x) => x !== id) : [...skillOverlays, id];
    setSkillOverlays(next);
    if (activeSessionId) {
      const reqEpoch = getApiAuthEpoch();
      const sessEpoch = sessionEpochRef.current;
      try {
        const res = await api.updateScriptSession(activeSessionId, { skillOverlays: next });
        if (!mountedRef.current || reqEpoch !== getApiAuthEpoch() || sessEpoch !== sessionEpochRef.current) return;
        setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
      } catch {
        // 发送时同步落库
      }
    }
  };

  const toggleMaterialSelection = (materialId: string) => {
    setSelectedMaterialIds((prev) =>
      prev.includes(materialId) ? prev.filter((id) => id !== materialId) : [...prev, materialId],
    );
  };

  // 同名同类型成果稿件只展示最新版（历史版本在预览页内切换）
  const latestDocsList = useMemo(() => {
    const seen = new Set<string>();
    const out: ScriptDocumentRecord[] = [];
    for (const d of documents) {
      const key = `${d.kind}::${d.title}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(d);
    }
    return out;
  }, [documents]);

  const previewDoc = useMemo(() => {
    if (previewTarget?.type !== 'doc') return null;
    return documents.find((d) => d.id === previewTarget.docId) ?? null;
  }, [documents, previewTarget]);

  const previewMaterial = useMemo(() => {
    if (previewTarget?.type !== 'material') return null;
    return materials.find((m) => m.id === previewTarget.materialId) ?? null;
  }, [materials, previewTarget]);

  const latestWorkingDoc = useMemo(() => {
    if (previewDoc && !['teardown', 'scoring', 'translation'].includes(previewDoc.kind)) {
      return previewDoc;
    }
    const sel = documents.find((d) => d.id === selectedDocId);
    if (sel && !['teardown', 'scoring', 'translation'].includes(sel.kind)) {
      return sel;
    }
    return documents.find((d) => d.kind === 'script' || d.kind === 'outline' || d.kind === 'analysis') ?? null;
  }, [documents, previewDoc, selectedDocId]);

  const sameTitleVersions = useMemo(() => {
    if (!previewDoc) return [];
    return documents
      .filter((d) => d.title === previewDoc.title && d.kind === previewDoc.kind)
      .sort((a, b) => b.version - a.version);
  }, [documents, previewDoc]);

  const teardownReport = useMemo(
    () => (previewDoc?.kind === 'teardown' ? parseJsonOrNull<TeardownReport>(previewDoc.structuredJson) : null),
    [previewDoc],
  );
  const scoringReport = useMemo(
    () =>
      previewDoc?.kind === 'scoring'
        ? parseJsonOrNull<ScoringReport & { sourceDocumentId?: string | null }>(previewDoc.structuredJson)
        : null,
    [previewDoc],
  );
  const translationReport = useMemo(
    () => (previewDoc?.kind === 'translation' ? parseJsonOrNull<TranslationReport>(previewDoc.structuredJson) : null),
    [previewDoc],
  );

  const scoringSourceDoc = useMemo(() => {
    if (!scoringReport?.sourceDocumentId) return null;
    return documents.find((d) => d.id === scoringReport.sourceDocumentId) ?? null;
  }, [documents, scoringReport?.sourceDocumentId]);

  const renderedPreviewBlocks = useMemo(
    () =>
      previewDoc && !['teardown', 'scoring', 'translation'].includes(previewDoc.kind)
        ? analyzeScriptManuscript(previewDoc.content ?? '').blocks
        : [],
    [previewDoc],
  );

  const proposedBibleItems = useMemo(() => bible.filter((b) => b.status === 'proposed'), [bible]);
  const confirmedBibleItems = useMemo(() => bible.filter((b) => b.status === 'confirmed'), [bible]);

  // 自动根据当前选定能力、附件、待译多集内容和偏好推断后端任务类型（界面事前零积分展示）
  const inferAutomaticTaskType = useCallback(
    (
      agent: MainAgentId,
      promptStr: string,
      hasVideo: boolean,
      matIds: string[],
      targetDoc: ScriptDocumentRecord | null,
    ): ScriptTaskType => {
      if (hasVideo) return 'video_teardown';
      if (agent === 'teardown') return 'text_teardown';
      if (agent === 'scoring') return 'deep_scoring';
      if (agent === 'translate') {
        const selectedMats = materials.filter((m) => matIds.includes(m.id) && m.kind !== 'video');
        const sources = [
          ...selectedMats.map((m) => m.textPreview || ''),
          ...(targetDoc?.content.trim() ? [targetDoc.content.trim()] : []),
          ...(promptStr.trim() ? [promptStr.trim()] : []),
        ].filter((s) => s.length > 0);
        const epNums = new Set<number>();
        let multiChap = false;
        for (const s of sources) {
          const st = analyzeScriptManuscript(s).stats;
          for (const ep of st.episodes) epNums.add(ep.episodeNumber);
          if (st.episodes.length === 0 && splitManuscriptIntoChapters(s).length >= 2) {
            multiChap = true;
          }
        }
        const totalMatChars = selectedMats.reduce((acc, m) => acc + (m.charCount || 0), 0);
        const totalChars = totalMatChars + (targetDoc?.content.length ?? 0) + promptStr.length;
        const multiRequested = /多集|全集|批量|第\s*\d+\s*[-~至到]\s*\d+\s*集/.test(promptStr);
        return epNums.size >= 2 || multiChap || totalChars > 5500 || multiRequested
          ? 'multi_translate'
          : 'single_translate';
      }
      if (agent === 'novel-1-2') {
        const hasOutlineOrScript = documents.some((d) => d.kind === 'outline' || d.kind === 'script');
        if (!hasOutlineOrScript && (matIds.length > 0 || /拆解|原著|分集细纲|拆出/.test(promptStr))) {
          return 'novel_breakdown';
        }
        if (/连写|多集|写\s*[2-9]\s*集/.test(promptStr)) {
          return 'batch_episodes';
        }
        return 'chat';
      }
      if (agent === 'coauthor-2-2') {
        const hasScriptYet = documents.some((d) => d.kind === 'script' || d.kind === 'outline');
        if (!hasScriptYet && (matIds.length > 0 || documents.some((d) => d.kind === 'teardown') || /二创|拆骨|换壳|三个.*方向/.test(promptStr))) {
          return 'coauthor_plan';
        }
      }
      if (/连写\s*\d*\s*集|写\s*[2-9]\s*集/.test(promptStr)) {
        return 'batch_episodes';
      }
      return 'chat';
    },
    [documents, materials],
  );

  const executeTurn = useCallback(
    async (opts: {
      prompt: string;
      isAutoPrompt?: boolean;
      overrideTaskType?: ScriptTaskType;
      overrideAgent?: MainAgentId;
      overrideOverlays?: SkillOverlayId[];
      materialIds?: string[];
      targetDocId?: string | null;
      overrideTranslationConfig?: TranslationConfig;
      videoPayload?: ScriptInitialLaunch['videoPayload'];
      consumeStagedVideo?: boolean;
      fallbackRestoreInput?: string;
      fallbackRestoreVideo?: StagedVideoReady | null;
    }) => {
      if (!activeSessionId || streaming || switchingSessionRef.current) return;
      const boundSessionId = activeSessionId;

      const usingStaged = opts.consumeStagedVideo && stagedVideo;
      const effectiveVideo =
        opts.videoPayload ??
        (usingStaged
          ? {
              shots: stagedVideo.shots,
              wavBase64: stagedVideo.wavBase64,
              durationSec: stagedVideo.durationSec,
              coverage: stagedVideo.coverage,
              ...(stagedVideo.vadSegments?.length ? { vadSegments: stagedVideo.vadSegments } : {}),
            }
          : undefined);

      const effectiveAgent: MainAgentId = effectiveVideo
        ? 'teardown'
        : (opts.overrideAgent ??
          (opts.overrideTaskType ? inferMainAgentForTask(opts.overrideTaskType, mainAgent) : mainAgent));
      const effectiveOverlays = opts.overrideOverlays ?? skillOverlays;

      const pairedSelectedSubIds = usingStaged
        ? materials
            .filter((m) => selectedMaterialIds.includes(m.id) && m.kind === 'subtitle')
            .map((m) => m.id)
        : [];
      const effectiveMaterialIds =
        opts.materialIds ?? (usingStaged ? [stagedVideo.materialId, ...pairedSelectedSubIds] : selectedMaterialIds);

      let latestTargetDocId = opts.targetDocId !== undefined ? opts.targetDocId : (latestWorkingDoc?.id ?? null);
      const activeDraftBeforeSend = editingDraftRef.current;
      if (
        inflightDocSaveRef.current ||
        (activeDraftBeforeSend && activeDraftBeforeSend.content !== activeDraftBeforeSend.originalContent)
      ) {
        const targetsEditedDoc = !latestTargetDocId || latestTargetDocId === activeDraftBeforeSend?.docId;
        const savedRes = await flushEditedDocSave(true);
        if (!savedRes.ok) return;
        if (targetsEditedDoc && savedRes.latestDoc) {
          latestTargetDocId = savedRes.latestDoc.id;
        }
      }
      if (!mountedRef.current || switchingSessionRef.current || activeSessionIdRef.current !== boundSessionId) {
        return;
      }

      const targetDocObj = latestTargetDocId ? (documents.find((d) => d.id === latestTargetDocId) ?? null) : null;
      let requestedTask: ScriptTaskType = effectiveVideo
        ? 'video_teardown'
        : (opts.overrideTaskType ??
          inferAutomaticTaskType(effectiveAgent, opts.prompt, false, effectiveMaterialIds, targetDocObj));
      let cost = resolveScriptTaskCreditCost(requestedTask);

      const savedInputCopy = opts.fallbackRestoreInput !== undefined ? opts.fallbackRestoreInput : inputText;
      const savedStagedVideo =
        opts.fallbackRestoreVideo !== undefined ? opts.fallbackRestoreVideo : (usingStaged ? stagedVideo : null);

      if (user.credits < cost) {
        if (savedInputCopy) setInputText((prev) => prev || savedInputCopy);
        if (savedStagedVideo) setStagedVideo((prev) => prev ?? savedStagedVideo);
        onToast('当前积分余额不足，请先查看账户积分');
        onOpenCredits();
        return;
      }

      const effectivePrompt =
        opts.prompt ||
        (usingStaged
          ? `已上传参考视频《${stagedVideo.fileName}》（0–${stagedVideo.coverage.analyzedDurationSec}s / 全长 ${stagedVideo.coverage.totalDurationSec}s），请拆解开场钩子、逐镜台词、情绪曲线与付费卡点。`
          : '');
      const effectiveIsAutoPrompt = opts.isAutoPrompt ?? (!opts.prompt && Boolean(usingStaged));
      const matchedLang = DIALOGUE_LANGUAGES.find((lang) => effectivePrompt.includes(lang));
      const effectiveTranslationCfg: TranslationConfig | undefined =
        effectiveAgent === 'translate'
          ? {
              ...(opts.overrideTranslationConfig ?? translationConfig),
              dialogueLanguage:
                matchedLang ??
                ((opts.overrideTranslationConfig ?? translationConfig).dialogueLanguage === '简体中文'
                  ? '英语'
                  : (opts.overrideTranslationConfig ?? translationConfig).dialogueLanguage),
            }
          : undefined;

      const buildTurnKey = (taskForKey: ScriptTaskType) => {
        const videoFingerprintPart = effectiveVideo
          ? effectiveVideo.shots.map((s) => [
              s.shotNumber,
              s.startSec,
              s.endSec,
              s.transcript ?? '',
              s.thumbnailDataUrl?.length ?? 0,
              s.thumbnailDataUrl?.slice(-32) ?? '',
            ])
          : null;
        const fp = JSON.stringify([
          boundSessionId,
          effectiveAgent,
          effectiveOverlays,
          taskForKey,
          selectedModelKey,
          effectivePrompt,
          effectiveIsAutoPrompt,
          effectiveMaterialIds,
          latestTargetDocId,
          effectiveTranslationCfg ?? null,
          videoFingerprintPart,
          effectiveVideo?.vadSegments ?? null,
          effectiveVideo?.wavBase64?.length ?? 0,
        ]);
        const key =
          pendingRetryRef.current?.fingerprint === fp
            ? pendingRetryRef.current.clientTaskKey
            : `${boundSessionId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        pendingRetryRef.current = { fingerprint: fp, clientTaskKey: key };
        return key;
      };

      const reqAuthEpoch = getApiAuthEpoch();
      const reqSessEpoch = sessionEpochRef.current;
      const isSameActiveSession = () =>
        mountedRef.current &&
        reqAuthEpoch === getApiAuthEpoch() &&
        reqSessEpoch === sessionEpochRef.current &&
        activeSessionIdRef.current === boundSessionId;

      setRefundNotice('');
      setStreaming(true);
      setStreamingText('');
      setStageMessage(
        requestedTask === 'video_teardown'
          ? '正在转写台词并标注时间…'
          : requestedTask === 'deep_scoring'
            ? '正在按五个维度核对原句评分…'
            : '正在创作…',
      );

      const tempMsgId = `temp-user-${Date.now()}`;
      setUnsettledMsgIds((prev) => {
        const next = new Set(prev);
        next.add(tempMsgId);
        return next;
      });
      const optimisticUserMsg: ScriptMessageRecord = {
        id: tempMsgId,
        sessionId: boundSessionId,
        role: 'user',
        content: effectivePrompt || '按已上传的资料开始处理',
        mainAgent: effectiveAgent,
        skillOverlays: effectiveOverlays,
        suggestions: [],
        proposals: [],
        creditCost: cost,
        createdAt: Date.now(),
      };
      setMessages((prev) => [...prev, optimisticUserMsg]);
      if (opts.prompt === inputText.trim() || usingStaged) {
        setInputText('');
      }
      if (usingStaged) {
        setStagedVideo(null);
      }

      const controller = new AbortController();
      abortRef.current = controller;

      const runStreamAttempt = async (taskToRun: ScriptTaskType, allowAutoUpgrade: boolean): Promise<void> => {
        cost = resolveScriptTaskCreditCost(taskToRun);
        const clientTaskKey = buildTurnKey(taskToRun);
        try {
          await streamScriptSessionTurn(
            boundSessionId,
            {
              prompt: effectivePrompt,
              isAutoPrompt: effectiveIsAutoPrompt,
              taskType: taskToRun,
              mainAgent: effectiveAgent,
              skillOverlays: effectiveOverlays,
              modelKey: selectedModelKey || undefined,
              materialIds: effectiveMaterialIds,
              targetDocumentId: latestTargetDocId || undefined,
              translationConfig: effectiveTranslationCfg,
              videoPayload: effectiveVideo,
              idempotencyKey: clientTaskKey,
            },
            {
              onMeta: (meta) => {
                if (!mountedRef.current || reqAuthEpoch !== getApiAuthEpoch()) return;
                onCreditsChanged(meta.credits);
                if (isSameActiveSession()) {
                  setMessages((prev) =>
                    prev.map((m) => (m.id === tempMsgId ? { ...m, creditCost: meta.creditCost } : m)),
                  );
                }
              },
              onStage: (st) => {
                if (!isSameActiveSession()) return;
                setStageMessage(st.message);
              },
              onDelta: (delta) => {
                if (!isSameActiveSession()) return;
                setStageMessage('');
                setStreamingText((prev) => prev + delta);
              },
              onDone: (done) => {
                pendingRetryRef.current = null;
                if (!mountedRef.current || reqAuthEpoch !== getApiAuthEpoch()) return;
                onCreditsChanged(done.credits);
                if (done.project) onProjectUpdated?.(done.project);
                if (!isSameActiveSession()) return;

                setUnsettledMsgIds((prev) => {
                  const next = new Set(prev);
                  next.delete(tempMsgId);
                  return next;
                });

                if (done.assistantMessage) {
                  setMessages((prev) => {
                    const withoutDup = prev.filter((m) => m.id !== done.assistantMessage!.id);
                    return [...withoutDup, done.assistantMessage!];
                  });
                }
                setBible(done.bible);
                setRequirements(done.requirements);

                // 若当前会话仍是默认标题，随首轮对话同步更新会话列表时间戳与标题
                if (effectivePrompt) {
                  setSessions((prev) =>
                    prev.map((s) =>
                      s.id === boundSessionId
                        ? {
                            ...s,
                            title:
                              s.title === '主线共创' || s.title === '新的创作'
                                ? effectivePrompt.replace(/\s+/g, ' ').slice(0, 22)
                                : s.title,
                            updatedAt: Date.now(),
                          }
                        : s,
                    ),
                  );
                }

                const addedDocs: ScriptDocumentRecord[] = [];
                if (done.document) addedDocs.push(done.document);
                if (done.sourceDocument) addedDocs.push(done.sourceDocument);

                if (addedDocs.length > 0) {
                  setDocuments((prev) => {
                    const newIds = new Set(addedDocs.map((d) => d.id));
                    return [...addedDocs, ...prev.filter((d) => !newIds.has(d.id))];
                  });
                  if (done.document) {
                    if (editingDraftRef.current) {
                      onToast(`新生成的《${done.document.title}》已保存到右侧「创作资料」`);
                    } else {
                      setSelectedDocId(done.document.id);
                      if (['teardown', 'scoring', 'translation'].includes(done.document.kind)) {
                        setInspectorOpen(true);
                        setPreviewTarget({ type: 'doc', docId: done.document.id });
                      }
                    }
                  }
                }
              },
              onError: (errData) => {
                if (!mountedRef.current || reqAuthEpoch !== getApiAuthEpoch()) return;
                if (typeof errData.credits === 'number') {
                  onCreditsChanged(errData.credits);
                }
                if (!errData.refundPending) {
                  pendingRetryRef.current = null;
                }
                if (!isSameActiveSession()) return;

                setUnsettledMsgIds((prev) => {
                  const next = new Set(prev);
                  if (errData.refundedCredits) next.delete(tempMsgId);
                  else next.add(tempMsgId);
                  return next;
                });
                setMessages((prev) =>
                  prev.map((m) => (m.id === tempMsgId ? { ...m, refunded: Boolean(errData.refundedCredits) } : m)),
                );
                if (savedInputCopy) setInputText((prev) => prev || savedInputCopy);
                if (savedStagedVideo) setStagedVideo((prev) => prev ?? savedStagedVideo);

                if (errData.refundPending) {
                  setRefundNotice(errData.error);
                } else if (errData.refundedCredits) {
                  setRefundNotice(`本次未完成（${errData.error}），已退回 ${errData.refundedCredits} 积分`);
                } else {
                  setRefundNotice(errData.error);
                }
              },
            },
            controller.signal,
          );
        } catch (err) {
          if (
            allowAutoUpgrade &&
            err instanceof ApiError &&
            err.status === 409 &&
            err.latest &&
            typeof err.latest === 'object' &&
            typeof (err.latest as { requiredTaskType?: unknown }).requiredTaskType === 'string'
          ) {
            const upgradedTask = (err.latest as { requiredTaskType: ScriptTaskType }).requiredTaskType;
            const upgradedCost = resolveScriptTaskCreditCost(upgradedTask);
            if (user.credits >= upgradedCost) {
              pendingRetryRef.current = null;
              requestedTask = upgradedTask;
              await runStreamAttempt(upgradedTask, false);
              return;
            }
            pendingRetryRef.current = null;
            onToast('当前积分余额不足，请先查看账户积分');
            onOpenCredits();
            throw new ApiError('当前积分余额不足，请先查看账户积分', 402);
          }
          throw err;
        }
      };

      try {
        await runStreamAttempt(requestedTask, true);
      } catch (err) {
        if (!mountedRef.current || reqAuthEpoch !== getApiAuthEpoch()) return;

        // 任何读流中断、网络掉线或冲突终态：一律保留 clientTaskKey 并向云端账本核对真实状态（B03）
        if (err instanceof StreamDisconnectedError) {
          if (isSameActiveSession()) {
            setRefundNotice('连接已中断，正在核对云端任务状态与结算结果，请勿重复提交…');
          }
          try {
            const check = await api.getScriptTaskStatus(err.clientTaskKey);
            if (!mountedRef.current || reqAuthEpoch !== getApiAuthEpoch()) return;
            onCreditsChanged(check.credits);
            if (check.project) onProjectUpdated?.(check.project);

            if (!check.found) {
              pendingRetryRef.current = null;
              if (isSameActiveSession()) {
                setMessages((prev) => prev.filter((m) => m.id !== tempMsgId));
                if (savedInputCopy) setInputText((prev) => prev || savedInputCopy);
                if (savedStagedVideo) setStagedVideo((prev) => prev ?? savedStagedVideo);
                setRefundNotice('网络连接中断，本次未产生消耗，可直接重新发送');
              }
            } else if (check.status === 'succeeded') {
              pendingRetryRef.current = null;
              if (isSameActiveSession()) {
                setUnsettledMsgIds((prev) => {
                  const next = new Set(prev);
                  next.delete(tempMsgId);
                  return next;
                });
                if (check.assistantMessage) {
                  setMessages((prev) => {
                    const withoutDup = prev.filter((m) => m.id !== check.assistantMessage!.id);
                    return [...withoutDup, check.assistantMessage!];
                  });
                }
                if (check.document) {
                  setDocuments((prev) => [check.document!, ...prev.filter((d) => d.id !== check.document!.id)]);
                  if (!editingDraftRef.current) {
                    setSelectedDocId(check.document.id);
                  }
                }
                setRefundNotice('');
                onToast('已恢复断线期间完成的创作内容');
              }
            } else if (check.status === 'failed') {
              pendingRetryRef.current = null;
              if (isSameActiveSession()) {
                setUnsettledMsgIds((prev) => {
                  const next = new Set(prev);
                  next.delete(tempMsgId);
                  return next;
                });
                setMessages((prev) =>
                  prev.map((m) => (m.id === tempMsgId ? { ...m, refunded: true } : m)),
                );
                if (savedInputCopy) setInputText((prev) => prev || savedInputCopy);
                if (savedStagedVideo) setStagedVideo((prev) => prev ?? savedStagedVideo);
                setRefundNotice(
                  `连接中断，任务未完成（${check.errorMessage || '已中止'}），已退回 ${check.creditCost || cost} 积分`,
                );
              }
            } else {
              if (isSameActiveSession()) {
                setRefundNotice('网络中断，云端仍在收尾核对，请稍后刷新页面或查看「积分明细」，切勿重复提交');
              }
            }
          } catch {
            if (isSameActiveSession()) {
              setRefundNotice('网络尚未恢复，请恢复网络后刷新页面或查看「积分明细」');
            }
          }
          return;
        }

        pendingRetryRef.current = null;
        if (isSameActiveSession()) {
          setMessages((prev) => prev.filter((m) => m.id !== tempMsgId));
          if (savedInputCopy) setInputText((prev) => prev || savedInputCopy);
          if (savedStagedVideo) setStagedVideo((prev) => prev ?? savedStagedVideo);
          if (err instanceof ApiError) {
            setRefundNotice(err.message);
          } else if (!controller.signal.aborted) {
            setRefundNotice('请求已取消');
          }
        }
      } finally {
        if (mountedRef.current) {
          setStreaming(false);
          setStreamingText('');
          setStageMessage('');
          window.setTimeout(() => chatEndRef.current?.scrollIntoView({ behavior: 'smooth' }), 60);
        }
        abortRef.current = null;
      }
    },
    [
      activeSessionId,
      documents,
      flushEditedDocSave,
      inferAutomaticTaskType,
      inputText,
      latestWorkingDoc?.id,
      mainAgent,
      onCreditsChanged,
      onOpenCredits,
      onProjectUpdated,
      onToast,
      selectedMaterialIds,
      selectedModelKey,
      skillOverlays,
      stagedVideo,
      streaming,
      translationConfig,
      user.credits,
    ],
  );

  // 承接首页或外部入口带入的能力预选或首发任务（B07）
  useEffect(() => {
    if (loading || !activeSessionId || !initialLaunch) return;
    if (launchedKeyRef.current === initialLaunch.launchKey) return;
    launchedKeyRef.current = initialLaunch.launchKey;

    const launchSnap = initialLaunch;
    setMainAgent(launchSnap.mainAgent);
    setAgentPinnedInComposer(true);
    setSkillOverlays(launchSnap.skillOverlays);
    if (launchSnap.mainAgent === 'translate' && !launchSnap.translationConfig) {
      setTranslationConfig((cur) => ({
        ...cur,
        targetMarket: cur.targetMarket === '中国' ? '北美' : cur.targetMarket,
        dialogueLanguage: cur.dialogueLanguage === '简体中文' ? '英语' : cur.dialogueLanguage,
      }));
    } else if (launchSnap.translationConfig) {
      setTranslationConfig(launchSnap.translationConfig);
    }
    if (launchSnap.materialIds?.length) {
      const nonVideoIds = launchSnap.materialIds.filter((id) => {
        const matched = materials.find((m) => m.id === id);
        return !matched || matched.kind !== 'video';
      });
      if (nonVideoIds.length > 0) {
        setSelectedMaterialIds(nonVideoIds);
      }
    }

    const launchVideoMat =
      launchSnap.videoPayload && launchSnap.materialIds?.length
        ? materials.find((m) => launchSnap.materialIds!.includes(m.id) && m.kind === 'video')
        : undefined;
    const fallbackRestoreVideo: StagedVideoReady | null =
      launchSnap.videoPayload && launchSnap.videoPayload.shots.length > 0
        ? {
            materialId: launchVideoMat?.id ?? launchSnap.materialIds?.[0] ?? '',
            fileName: launchVideoMat?.name ?? '参考原片视频',
            durationSec:
              launchSnap.videoPayload.durationSec ??
              launchSnap.videoPayload.coverage?.totalDurationSec ??
              0,
            shots: launchSnap.videoPayload.shots,
            wavBase64: launchSnap.videoPayload.wavBase64 ?? null,
            coverage: launchSnap.videoPayload.coverage ?? {
              totalDurationSec: launchSnap.videoPayload.durationSec ?? 0,
              analyzedDurationSec: launchSnap.videoPayload.durationSec ?? 0,
              audioAnalyzedSec: 0,
              samplingMode: 'scene_cut',
              audioStatus: 'silent',
            },
          }
        : null;
    const fallbackRestoreInput = !launchSnap.isAutoPrompt ? launchSnap.prompt : '';

    onConsumeInitialLaunch?.();

    const hasWorkToRun =
      Boolean(launchSnap.prompt.trim()) ||
      Boolean(launchSnap.materialIds?.length) ||
      Boolean(launchSnap.videoPayload?.shots.length);

    if (hasWorkToRun) {
      void executeTurn({
        prompt: launchSnap.prompt,
        isAutoPrompt: launchSnap.isAutoPrompt,
        overrideAgent: launchSnap.mainAgent,
        overrideOverlays: launchSnap.skillOverlays,
        overrideTaskType: launchSnap.taskType,
        materialIds: launchSnap.materialIds,
        overrideTranslationConfig: launchSnap.translationConfig,
        videoPayload: launchSnap.videoPayload,
        fallbackRestoreInput,
        fallbackRestoreVideo,
      });
    } else {
      void api.updateScriptSession(activeSessionId, {
        mainAgent: launchSnap.mainAgent,
        skillOverlays: launchSnap.skillOverlays,
      });
      window.setTimeout(() => composerInputRef.current?.focus(), 40);
    }
  }, [activeSessionId, executeTurn, initialLaunch, loading, materials, onConsumeInitialLaunch]);

  // 上传文件：准备资料并收入右侧「创作资料」，不自动触发生成（B05 / B08）
  const handleUploadFiles = async (files: FileList | null) => {
    if (!files || files.length === 0 || uploadingMaterial || streaming || switchingSessionRef.current) return;
    const reqEpoch = getApiAuthEpoch();
    const sessEpoch = sessionEpochRef.current;
    const upCtrl = new AbortController();
    uploadAbortRef.current = upCtrl;
    setUploadingMaterial(true);
    setRefundNotice('');

    try {
      const uploadedTextMatIds: string[] = [];
      for (const file of Array.from(files)) {
        upCtrl.signal.throwIfAborted();
        const lower = file.name.toLowerCase();
        const isVideo =
          file.type.startsWith('video/') || lower.endsWith('.mp4') || lower.endsWith('.mov') || lower.endsWith('.webm');

        if (isVideo) {
          const pre = await preprocessVideoForTeardown(
            file,
            (prog) => {
              if (mountedRef.current && reqEpoch === getApiAuthEpoch()) {
                setStageMessage(prog.message);
              }
            },
            upCtrl.signal,
          );
          if (!mountedRef.current || upCtrl.signal.aborted || reqEpoch !== getApiAuthEpoch()) return;

          const matRes = await api.uploadScriptMaterial(project.id, {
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
          if (!mountedRef.current || upCtrl.signal.aborted || reqEpoch !== getApiAuthEpoch() || sessEpoch !== sessionEpochRef.current) {
            return;
          }
          setMaterials((prev) => [...prev, matRes.material]);
          setMainAgent('teardown');
          setAgentPinnedInComposer(true);
          setStagedVideo({
            materialId: matRes.material.id,
            fileName: file.name,
            durationSec: pre.durationSec,
            shots: pre.shots,
            wavBase64: pre.wavBase64,
            vadSegments: pre.vadSegments,
            coverage: pre.coverage,
          });
          onToast(`已载入视频《${file.name}》（${pre.shots.length} 镜），按发送即可拉片`);
          continue;
        }

        if (lower.endsWith('.docx')) {
          setStageMessage(`正在读取《${file.name}》…`);
          const buf = await file.arrayBuffer();
          upCtrl.signal.throwIfAborted();
          const b64 = arrayBufferToBase64(buf);
          const matRes = await api.uploadScriptMaterial(project.id, {
            name: file.name,
            mimeType: file.type || 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            kind: 'document',
            docxBase64: b64,
          });
          if (!mountedRef.current || upCtrl.signal.aborted || reqEpoch !== getApiAuthEpoch() || sessEpoch !== sessionEpochRef.current) {
            return;
          }
          setMaterials((prev) => [...prev, matRes.material]);
          uploadedTextMatIds.push(matRes.material.id);
        } else {
          setStageMessage(`正在读取《${file.name}》…`);
          const rawText = await file.text();
          upCtrl.signal.throwIfAborted();
          const isSub = lower.endsWith('.srt') || lower.endsWith('.vtt');
          // 保留原始 SRT/VTT 时间码与说话人标签供服务端精准逐镜对齐（仅在完全非时间轴文本时原样上传，B11）
          const finalContent = isSub && parseSubtitleCues(rawText).length > 0 ? rawText : rawText;
          const matRes = await api.uploadScriptMaterial(project.id, {
            name: file.name,
            mimeType: file.type || 'text/plain',
            kind: isSub ? 'subtitle' : 'document',
            textContent: finalContent,
          });
          if (!mountedRef.current || upCtrl.signal.aborted || reqEpoch !== getApiAuthEpoch() || sessEpoch !== sessionEpochRef.current) {
            return;
          }
          setMaterials((prev) => [...prev, matRes.material]);
          uploadedTextMatIds.push(matRes.material.id);
        }
      }

      if (uploadedTextMatIds.length > 0 && mountedRef.current) {
        setSelectedMaterialIds((prev) => {
          const next = [...prev];
          for (const id of uploadedTextMatIds) {
            if (!next.includes(id)) next.push(id);
          }
          return next;
        });
        onToast(`已添加 ${uploadedTextMatIds.length} 份资料到右侧「创作资料」`);
      }
    } catch (err) {
      if (upCtrl.signal.aborted || !mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
      onToast(err instanceof Error ? err.message : '读取文件失败，请重试');
    } finally {
      if (uploadAbortRef.current === upCtrl) uploadAbortRef.current = null;
      if (mountedRef.current) {
        setUploadingMaterial(false);
        setStageMessage('');
      }
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  // 从五维评分点击定位原句（记住当前历史评分报告 ID 以便原样返回，B10）
  const handleLocateScoreQuote = async (dim: ScoringDimensionItem) => {
    if (!dim.matchedAnchorId || !scoringSourceDoc) {
      onToast('该条意见为全剧结构诊断或原稿已变更，暂无单行锚点');
      return;
    }
    const currentScoringDocId = previewDoc?.id ?? '';
    if (
      inflightDocSaveRef.current ||
      (editingDraftRef.current && editingDraftRef.current.content !== editingDraftRef.current.originalContent)
    ) {
      const savedRes = await flushEditedDocSave(true);
      if (!savedRes.ok) return;
    } else if (editingDraftRef.current) {
      editingDraftRef.current = null;
      setEditingDraft(null);
    }

    let loadedSource = scoringSourceDoc;
    if (loadedSource.contentLoaded === false) {
      try {
        loadedSource = await ensureDocumentLoaded(loadedSource);
      } catch {
        onToast('读取对应原稿失败，请稍后重试');
        return;
      }
    }

    setSelectedDocId(loadedSource.id);
    setReturnLocateState({ reportDocId: currentScoringDocId });
    setInspectorOpen(true);
    setPreviewTarget({ type: 'doc', docId: loadedSource.id });
    setHighlightedAnchorId(dim.matchedAnchorId);
    setActiveQuoteFix(
      dim.quote
        ? {
            quote: dim.quote,
            fix: dim.fixSuggestion,
            scene: dim.episodeScene || '当前场次',
            sourceDocId: loadedSource.id,
          }
        : null,
    );

    window.setTimeout(() => {
      document.getElementById(`script-anchor-${dim.matchedAnchorId}`)?.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
      });
    }, 90);
  };

  const handleSwitchSession = async (session: ScriptSessionRecord) => {
    if (streaming || switchingSessionRef.current || session.id === activeSessionId) {
      setMobileRailOpen(false);
      return;
    }
    const reqEpoch = getApiAuthEpoch();
    switchingSessionRef.current = true;
    setSwitchingSession(true);
    sessionEpochRef.current += 1;
    const switchEpoch = sessionEpochRef.current;
    try {
      const res = await api.getScriptSessionMessages(session.id);
      if (!mountedRef.current || reqEpoch !== getApiAuthEpoch() || switchEpoch !== sessionEpochRef.current) return;
      activeSessionIdRef.current = res.session.id;
      setActiveSessionId(res.session.id);
      setMainAgent(res.session.mainAgent);
      setAgentPinnedInComposer(res.session.mainAgent !== 'gm3-1');
      setSkillOverlays(res.session.skillOverlays);
      setMessages(res.messages);
      setRefundNotice('');
      setMobileRailOpen(false);
    } catch (err) {
      if (mountedRef.current && reqEpoch === getApiAuthEpoch()) {
        onToast(err instanceof ApiError ? err.message : '切换对话失败');
      }
    } finally {
      if (switchEpoch === sessionEpochRef.current) {
        switchingSessionRef.current = false;
        if (mountedRef.current) setSwitchingSession(false);
      }
    }
  };

  const handleCreateSession = async () => {
    if (streaming || switchingSessionRef.current) return;
    if (messages.length === 0) {
      setMobileRailOpen(false);
      composerInputRef.current?.focus();
      return;
    }
    const reqEpoch = getApiAuthEpoch();
    switchingSessionRef.current = true;
    setSwitchingSession(true);
    sessionEpochRef.current += 1;
    const createEpoch = sessionEpochRef.current;
    try {
      const res = await api.createScriptSession(project.id, {
        title: '新的创作',
        mainAgent,
        skillOverlays,
      });
      if (!mountedRef.current || reqEpoch !== getApiAuthEpoch() || createEpoch !== sessionEpochRef.current) return;
      setSessions((prev) => [res.session, ...prev]);
      activeSessionIdRef.current = res.session.id;
      setActiveSessionId(res.session.id);
      setMessages([]);
      setRefundNotice('');
      setMobileRailOpen(false);
      window.setTimeout(() => composerInputRef.current?.focus(), 40);
    } catch (err) {
      if (mountedRef.current && reqEpoch === getApiAuthEpoch()) {
        onToast(err instanceof ApiError ? err.message : '新建对话失败');
      }
    } finally {
      if (createEpoch === sessionEpochRef.current) {
        switchingSessionRef.current = false;
        if (mountedRef.current) setSwitchingSession(false);
      }
    }
  };

  const handleSubmitNewProject = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = newProjName.trim();
    if (!trimmed || !onCreateStudioProject || creatingProjBusy) return;
    setCreatingProjBusy(true);
    try {
      const created = await onCreateStudioProject(trimmed);
      if (created && mountedRef.current) {
        setCreateProjOpen(false);
        setNewProjName('');
        setMobileRailOpen(false);
      }
    } finally {
      if (mountedRef.current) setCreatingProjBusy(false);
    }
  };

  const handleBibleDecision = async (bibleId: string, decision: 'confirm' | 'reject') => {
    const reqEpoch = getApiAuthEpoch();
    try {
      const res = await api.decideStoryBible(bibleId, decision);
      if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
      if (res.bible) {
        setBible(res.bible);
      } else {
        setBible((prev) => prev.map((b) => (b.id === res.item.id ? res.item : b)));
      }
      setMessages((prev) =>
        prev.map((m) => ({
          ...m,
          proposals: m.proposals.map((p) =>
            p.name === res.item.name && p.category === res.item.category ? { ...p, status: res.item.status } : p,
          ),
        })),
      );
      onToast(
        decision === 'confirm'
          ? `已写入设定库：${res.item.name}`
          : `已保留原设定：${res.item.name}`,
      );
    } catch (err) {
      if (mountedRef.current && reqEpoch === getApiAuthEpoch()) {
        onToast(err instanceof ApiError ? err.message : '更新设定状态失败');
      }
    }
  };

  const handleSyncToAssets = async () => {
    if (syncingAssets) return;
    const reqEpoch = getApiAuthEpoch();
    setSyncingAssets(true);
    try {
      const res = await api.syncScriptAssets(project.id);
      if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
      if (res.assets) onAssetsUpdated?.(res.assets);
      if (res.bible) setBible(res.bible);
      if (res.project) onProjectUpdated?.(res.project);
      setAssetSyncReceipt(res.summaryText);
      onToast(res.summaryText);
    } catch (err) {
      if (mountedRef.current && reqEpoch === getApiAuthEpoch()) {
        onToast(err instanceof ApiError ? err.message : '同步到我的资产失败');
      }
    } finally {
      if (mountedRef.current) setSyncingAssets(false);
    }
  };

  // 拆分镜并写入画布：锁定 expectedRevision 防多标签页覆盖（B08 / B12）
  const handleToggleCanvasPushPopover = async (
    source: 'manuscript' | 'teardown',
    doc: ScriptDocumentRecord,
  ) => {
    if (pushingCanvas || preparingCanvasPush) return;
    if (preparedCanvasPush?.source === source) {
      setPreparedCanvasPush(null);
      return;
    }

    let targetDoc = doc;
    const activeDraft = editingDraftRef.current;
    if (
      source === 'manuscript' &&
      (inflightDocSaveRef.current ||
        (activeDraft && activeDraft.docId === doc.id && activeDraft.content !== activeDraft.originalContent))
    ) {
      const savedRes = await flushEditedDocSave(true);
      if (!savedRes.ok) return;
      if (savedRes.latestDoc) {
        targetDoc = savedRes.latestDoc;
      }
    }

    const reqEpoch = getApiAuthEpoch();
    setPreparingCanvasPush(source);
    try {
      let flowId = '';
      let expectedRevision: number | undefined;
      let expectedBeeftvCanvasId: string | undefined;
      let expectedBeeftvRevision: number | undefined;
      if (onPrepareWriteCanvas) {
        const precheck = await onPrepareWriteCanvas();
        if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
        if (!precheck.ok) {
          onToast(precheck.message || '智能画布存在未保存修改，请先处理后再写入分镜');
          return;
        }
        flowId = precheck.flowId ?? '';
        expectedRevision = precheck.expectedRevision;
        expectedBeeftvCanvasId = precheck.expectedBeeftvCanvasId;
        expectedBeeftvRevision = precheck.expectedBeeftvRevision;
      } else {
        const ensured = await api.ensureProjectCanvas(project.id);
        if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
        if (ensured.project) onProjectUpdated?.(ensured.project);
        flowId = ensured.flowId;
        expectedRevision = ensured.canvasRevision;
        expectedBeeftvCanvasId = ensured.beeftvCanvasId;
        expectedBeeftvRevision = ensured.beeftvRevision;
      }

      if (!expectedRevision || expectedRevision <= 0) {
        onToast('未能锁定当前项目画布版本，请稍后重试');
        return;
      }
      setPreparedCanvasPush({
        source,
        docId: targetDoc.id,
        docTitle: targetDoc.title,
        docVersion: targetDoc.version,
        flowId,
        expectedRevision,
        expectedBeeftvCanvasId,
        expectedBeeftvRevision,
      });
    } catch (err) {
      if (mountedRef.current && reqEpoch === getApiAuthEpoch()) {
        onToast(err instanceof ApiError ? err.message : '准备项目画布失败，请稍后重试');
      }
    } finally {
      if (mountedRef.current) setPreparingCanvasPush(null);
    }
  };

  const handlePushToCanvas = async (mode: 'replace' | 'append') => {
    if (pushingCanvas || !preparedCanvasPush) return;
    const lockedTarget = preparedCanvasPush;
    let effectiveDocId = lockedTarget.docId;

    const activeDraft = editingDraftRef.current;
    if (
      lockedTarget.source === 'manuscript' &&
      (inflightDocSaveRef.current ||
        (activeDraft && activeDraft.docId === lockedTarget.docId && activeDraft.content !== activeDraft.originalContent))
    ) {
      const savedRes = await flushEditedDocSave(true);
      if (!savedRes.ok) return;
      if (savedRes.latestDoc) {
        effectiveDocId = savedRes.latestDoc.id;
      }
    }

    const reqEpoch = getApiAuthEpoch();
    setPushingCanvas(true);
    setPreparedCanvasPush(null);
    try {
      if (onFlushCanvasBeforeCommit) {
        const flushed = await onFlushCanvasBeforeCommit();
        if (!flushed.ok) {
          onToast(flushed.message || '智能画布存在未保存修改，请先处理后再写入分镜');
          return;
        }
      }
      const res = await api.pushScriptToCanvas(project.id, {
        documentId: effectiveDocId,
        mode,
        ...(lockedTarget.flowId ? { flowId: lockedTarget.flowId } : {}),
        expectedRevision: lockedTarget.expectedRevision,
        ...(lockedTarget.expectedBeeftvCanvasId
          ? { expectedBeeftvCanvasId: lockedTarget.expectedBeeftvCanvasId }
          : {}),
        ...(typeof lockedTarget.expectedBeeftvRevision === 'number'
          ? { expectedBeeftvRevision: lockedTarget.expectedBeeftvRevision }
          : {}),
      });
      if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
      if (res.project) onProjectUpdated?.(res.project);
      onAfterWriteCanvas?.({
        projectId: project.id,
        flowId: res.flowId,
        canvasRevision: res.canvasRevision,
      });
      setCanvasSyncReceipt(res.summaryText);
      onToast(res.summaryText);
    } catch (err) {
      if (mountedRef.current && reqEpoch === getApiAuthEpoch()) {
        onToast(err instanceof ApiError ? err.message : '拆分镜写入画布失败');
      }
    } finally {
      if (mountedRef.current) setPushingCanvas(false);
    }
  };

  const handleAddManualBible = async (e: FormEvent) => {
    e.preventDefault();
    if (!newBibleName.trim() || !newBibleSummary.trim()) return;
    const reqEpoch = getApiAuthEpoch();
    try {
      const res = await api.createStoryBible(project.id, {
        category: newBibleCategory,
        name: newBibleName.trim(),
        summary: newBibleSummary.trim(),
      });
      if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
      if (res.bible) setBible(res.bible);
      else setBible((prev) => [res.item, ...prev]);
      setNewBibleName('');
      setNewBibleSummary('');
      setAddingBible(false);
    } catch (err) {
      if (mountedRef.current && reqEpoch === getApiAuthEpoch()) {
        onToast(err instanceof ApiError ? err.message : '添加设定失败');
      }
    }
  };

  const handleAddManualReq = async (e: FormEvent) => {
    e.preventDefault();
    if (!newReqText.trim()) return;
    const reqEpoch = getApiAuthEpoch();
    try {
      const res = await api.createScriptRequirement(project.id, { ruleText: newReqText.trim() });
      if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
      setRequirements((prev) => [res.requirement, ...prev]);
      setNewReqText('');
    } catch (err) {
      if (mountedRef.current && reqEpoch === getApiAuthEpoch()) {
        onToast(err instanceof ApiError ? err.message : '添加要求失败');
      }
    }
  };

  // `/` 与「调用」浮层过滤与定位
  const slashQuery =
    !agentMenuOpen && inputText.startsWith('/') && !inputText.includes('\n')
      ? inputText.slice(1).trim().replace(/^调用\s*/, '').toLowerCase()
      : '';
  const slashOpen =
    (agentMenuOpen || (inputText.startsWith('/') && !inputText.includes('\n') && !slashDismissed)) &&
    !streaming &&
    !uploadingMaterial &&
    !switchingSession;

  const filteredSlashOptions = useMemo(
    () => SLASH_OPTIONS.filter((opt) => !slashQuery || opt.keywords.includes(slashQuery)),
    [slashQuery],
  );

  useEffect(() => {
    if (!slashOpen) return;
    const dismiss = (e: PointerEvent) => {
      if (
        e.target instanceof Element &&
        e.target.closest('.jubao-slash-menu, .jubao-composer-input, .jubao-capability-add')
      ) {
        return;
      }
      setAgentMenuOpen(false);
      setSlashDismissed(true);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [slashOpen]);

  useLayoutEffect(() => {
    if (!slashOpen || !composerInputRef.current) {
      setSlashPos((cur) => (cur.ready ? { ...cur, ready: false } : cur));
      return;
    }
    const place = () => {
      const rect = composerInputRef.current?.getBoundingClientRect();
      if (!rect) return;
      const vp = window.visualViewport;
      const visibleTop = vp?.offsetTop ?? 0;
      const visibleBottom = visibleTop + (vp?.height ?? window.innerHeight);
      const above = rect.top - visibleTop - 20;
      const below = visibleBottom - rect.bottom - 20;
      const openAbove = above >= Math.min(340, below);
      const menuWidth = Math.min(430, window.innerWidth - 24);
      setSlashPos({
        left: Math.max(12, Math.min(rect.left, window.innerWidth - menuWidth - 12)),
        ...(openAbove ? { bottom: Math.max(12, window.innerHeight - rect.top + 8) } : { top: rect.bottom + 8 }),
        maxHeight: Math.max(140, Math.min(380, openAbove ? above : below)),
        ready: true,
      });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [slashOpen, inputText, mainAgent, skillOverlays.length, messages.length]);

  const chooseSlashOption = (opt: SlashCapabilityOption) => {
    if (streaming || uploadingMaterial || switchingSession) return;
    if (inputText.startsWith('/') && !inputText.includes('\n')) {
      setInputText('');
    }
    if (opt.kind === 'agent') {
      void handleSelectMainAgent(opt.id as MainAgentId, true);
      setAgentMenuOpen(false);
      setSlashDismissed(true);
    } else {
      void handleToggleOverlay(opt.id as SkillOverlayId);
    }
    composerInputRef.current?.focus();
  };

  const studioProjects = useMemo(() => {
    const list = allStudioProjects && allStudioProjects.length > 0 ? allStudioProjects : [project];
    return list.some((p) => p.id === project.id) ? list : [project, ...list];
  }, [allStudioProjects, project]);

  const searchLower = sidebarSearch.trim().toLowerCase();
  const filteredSessions = useMemo(
    () => sessions.filter((s) => !searchLower || s.title.toLowerCase().includes(searchLower)),
    [searchLower, sessions],
  );
  const filteredProjects = useMemo(
    () =>
      studioProjects.filter(
        (p) =>
          !searchLower ||
          p.name.toLowerCase().includes(searchLower) ||
          (p.id === project.id && filteredSessions.length > 0),
      ),
    [filteredSessions.length, project.id, searchLower, studioProjects],
  );

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? sessions[0] ?? null,
    [activeSessionId, sessions],
  );

  const lastAssistantMsg = useMemo(
    () => [...messages].reverse().find((m) => m.role === 'assistant') ?? null,
    [messages],
  );

  const canSubmitTurn =
    !streaming &&
    !switchingSession &&
    !uploadingMaterial &&
    (Boolean(inputText.trim()) ||
      Boolean(stagedVideo) ||
      (mainAgent !== 'gm3-1' && (selectedMaterialIds.length > 0 || Boolean(latestWorkingDoc))));

  const handleComposerKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (slashOpen && filteredSlashOptions.length > 0) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashActiveIdx((cur) =>
          e.key === 'ArrowDown'
            ? Math.min(cur + 1, filteredSlashOptions.length - 1)
            : Math.max(cur - 1, 0),
        );
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        const chosen = filteredSlashOptions[slashActiveIdx] ?? filteredSlashOptions[0];
        if (chosen) chooseSlashOption(chosen);
        return;
      }
    }
    if (slashOpen && e.key === 'Escape') {
      e.preventDefault();
      setAgentMenuOpen(false);
      setSlashDismissed(true);
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (canSubmitTurn) {
        void executeTurn({ prompt: inputText.trim(), consumeStagedVideo: Boolean(stagedVideo) });
      }
    }
  };

  if (loading) {
    return (
      <div className="script-ws-loading">
        <Loader2 size={22} className="spin" />
        <span>正在载入剧本工作台…</span>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="script-ws-loading">
        <AlertCircle size={24} />
        <p>{loadError}</p>
        <button type="button" className="primary" onClick={() => void loadWorkspace(false)}>
          重新加载
        </button>
      </div>
    );
  }

  const activeAgentMeta = MAIN_AGENT_CATALOG.find((a) => a.id === mainAgent);
  const selectedTextMats = materials.filter((m) => selectedMaterialIds.includes(m.id) && m.kind !== 'video');
  const activeModelObj = textModels.find((m) => m.key === selectedModelKey) ?? textModels[0] ?? null;

  // 圆角输入舱（欢迎页居中与对话底部停靠复用同一套无标价交互）
  const composerElement = (
    <div className="jubao-composer-region">
      <div className={`jubao-composer-box ${streaming ? 'is-running' : ''}`}>
        {(uploadingMaterial || stagedVideo || selectedTextMats.length > 0) && (
          <div className="jubao-attachment-chips">
            {uploadingMaterial && (
              <div className="jubao-attachment-chip is-busy">
                <Loader2 size={13} className="spin" />
                <span>{stageMessage || '正在读取文件…'}</span>
                <button
                  type="button"
                  aria-label="取消上传"
                  onClick={() => uploadAbortRef.current?.abort()}
                >
                  <X size={13} />
                </button>
              </div>
            )}
            {stagedVideo && (
              <div className="jubao-attachment-chip is-video">
                <Film size={13} />
                <span>
                  {stagedVideo.fileName} · {stagedVideo.shots.length} 镜
                </span>
                <button
                  type="button"
                  aria-label="移除待分析视频"
                  onClick={() => setStagedVideo(null)}
                >
                  <X size={13} />
                </button>
              </div>
            )}
            {selectedTextMats.map((mat) => (
              <div key={mat.id} className="jubao-attachment-chip">
                <FileText size={13} />
                <span>{mat.name}</span>
                <button
                  type="button"
                  aria-label={`取消挂载 ${mat.name}`}
                  title="从本轮上下文取下（文件仍保留在右侧创作资料）"
                  onClick={() => toggleMaterialSelection(mat.id)}
                >
                  <X size={13} />
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="jubao-composer-input">
          {(agentPinnedInComposer || mainAgent !== 'gm3-1' || skillOverlays.length > 0) && (
            <div className="jubao-capability-tokens" role="group" aria-label="已选择的创作能力">
              {(agentPinnedInComposer || mainAgent !== 'gm3-1') && activeAgentMeta && (
                <span className="jubao-cap-token is-agent">
                  <button
                    type="button"
                    className="jubao-cap-token-name"
                    disabled={streaming}
                    onClick={() => {
                      setAgentMenuOpen((v) => !v);
                      composerInputRef.current?.focus();
                    }}
                  >
                    <Layers size={12} />
                    <span>{activeAgentMeta.shortLabel}</span>
                  </button>
                  <button
                    type="button"
                    className="jubao-cap-token-remove"
                    aria-label={`移除 ${activeAgentMeta.shortLabel}`}
                    disabled={streaming}
                    onClick={() => {
                      setAgentPinnedInComposer(false);
                      if (mainAgent !== 'gm3-1') void handleSelectMainAgent('gm3-1', false);
                    }}
                  >
                    <X size={12} />
                  </button>
                </span>
              )}
              {skillOverlays.map((skId) => {
                const sk = SKILL_OVERLAY_CATALOG.find((s) => s.id === skId);
                if (!sk) return null;
                return (
                  <span key={sk.id} className="jubao-cap-token is-skill">
                    <span className="jubao-cap-token-name">
                      <Sparkles size={12} />
                      <span>{sk.label}</span>
                    </span>
                    <button
                      type="button"
                      className="jubao-cap-token-remove"
                      aria-label={`停用 ${sk.label}`}
                      disabled={streaming}
                      onClick={() => void handleToggleOverlay(sk.id)}
                    >
                      <X size={12} />
                    </button>
                  </span>
                );
              })}
            </div>
          )}

          <textarea
            ref={composerInputRef}
            aria-label="发送剧本创作消息"
            aria-controls={slashOpen ? agentMenuId : undefined}
            rows={2}
            maxLength={12000}
            disabled={streaming || uploadingMaterial || switchingSession}
            placeholder={
              stagedVideo
                ? '补充关注重点，或直接按回车开始视频拉片…'
                : messages.length > 0
                  ? '继续对话，或提出修改需求…'
                  : '输入故事想法、创作需求，或输入 / 调用编剧与专项能力…'
            }
            value={inputText}
            onChange={(e) => {
              setAgentMenuOpen(false);
              setSlashDismissed(false);
              setSlashActiveIdx(0);
              setInputText(e.target.value);
            }}
            onKeyDown={handleComposerKeyDown}
          />
        </div>

        <div className="jubao-composer-toolbar">
          <div className="jubao-composer-tools">
            <button
              type="button"
              className="jubao-icon-btn"
              aria-label="上传文稿或视频"
              title="上传小说、剧本、字幕（TXT / MD / DOCX / SRT / VTT）或原片视频（MP4 / MOV / WebM）"
              disabled={streaming || uploadingMaterial || switchingSession}
              onClick={() => fileInputRef.current?.click()}
            >
              {uploadingMaterial ? <Loader2 size={17} className="spin" /> : <Paperclip size={17} />}
            </button>

            <button
              type="button"
              className="jubao-capability-add"
              aria-label="调用剧本 Agent 或独立技能"
              aria-haspopup="listbox"
              aria-expanded={slashOpen}
              disabled={streaming || uploadingMaterial || switchingSession}
              onClick={() => {
                setAgentMenuOpen((v) => !v);
                setSlashActiveIdx(0);
                composerInputRef.current?.focus();
              }}
            >
              <Layers size={14} />
              <span>调用</span>
            </button>

            <span className="jubao-toolbar-divider" />

            {textModels.length > 0 ? (
              <label className="jubao-model-select-wrap" title="选择创作模型">
                <span className="jubao-status-dot" />
                <select
                  aria-label="创作模型"
                  value={activeModelObj?.key ?? ''}
                  disabled={streaming || switchingSession}
                  onChange={(e) => setSelectedModelKey(e.target.value)}
                >
                  {textModels.map((m) => (
                    <option key={m.key} value={m.key}>
                      {m.label}
                    </option>
                  ))}
                </select>
                <ChevronDown size={13} />
              </label>
            ) : user.role === 'admin' ? (
              <button type="button" className="jubao-text-btn is-warn" onClick={onOpenModelSettings}>
                <AlertCircle size={13} />
                <span>配置模型</span>
              </button>
            ) : (
              <span className="jubao-model-placeholder">等待模型连接</span>
            )}
          </div>

          {streaming ? (
            <button
              type="button"
              className="jubao-send-btn is-stop"
              aria-label="停止创作"
              onClick={() => abortRef.current?.abort()}
            >
              <Square size={13} fill="currentColor" />
            </button>
          ) : (
            <button
              type="button"
              className="jubao-send-btn"
              aria-label="发送消息"
              disabled={!canSubmitTurn}
              onClick={() => void executeTurn({ prompt: inputText.trim(), consumeStagedVideo: Boolean(stagedVideo) })}
            >
              <ArrowUp size={18} />
            </button>
          )}
        </div>
      </div>

      {slashOpen &&
        slashPos.ready &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            id={agentMenuId}
            className="jubao-slash-menu"
            role="listbox"
            aria-label="选择剧本 Agent 或独立技能"
            style={{
              left: slashPos.left,
              top: slashPos.top,
              bottom: slashPos.bottom,
              maxHeight: slashPos.maxHeight,
            }}
          >
            {(
              [
                { kind: 'agent' as const, title: '剧本 Agent', hint: '同一对话按选定流程推进' },
                { kind: 'skill' as const, title: '独立技能', hint: '可单独或叠加启用' },
              ] as const
            ).map((grp) => {
              const opts = filteredSlashOptions.filter((o) => o.kind === grp.kind);
              if (!opts.length) return null;
              return (
                <div key={grp.kind} className={`jubao-slash-group is-${grp.kind}`}>
                  <div className="jubao-slash-heading">
                    <h3>{grp.title}</h3>
                    <p>{grp.hint}</p>
                  </div>
                  {opts.map((opt) => {
                    const idx = filteredSlashOptions.indexOf(opt);
                    const isSelected =
                      opt.kind === 'agent'
                        ? opt.id === mainAgent
                        : skillOverlays.includes(opt.id as SkillOverlayId);
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        className={[
                          isSelected ? 'is-selected' : '',
                          idx === slashActiveIdx ? 'is-active' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        onMouseDown={(ev) => ev.preventDefault()}
                        onClick={() => chooseSlashOption(opt)}
                      >
                        <span className="jubao-slash-opt-title">
                          <strong>{opt.label}</strong>
                          {isSelected && <Check size={14} className="jubao-slash-check" />}
                        </span>
                        <small>{opt.description}</small>
                      </button>
                    );
                  })}
                </div>
              );
            })}
            {filteredSlashOptions.length === 0 && (
              <div className="jubao-slash-empty">没有匹配的 Agent 或技能</div>
            )}
          </div>,
          document.body,
        )}
    </div>
  );

  return (
    <div className="script-studio-shell is-jubao-mode view-enter">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".txt,.md,.docx,.srt,.vtt,.mp4,.mov,.webm,video/*"
        style={{ display: 'none' }}
        onChange={(e) => void handleUploadFiles(e.target.files)}
      />

      {mobileRailOpen && (
        <div
          className="jubao-mobile-backdrop"
          aria-hidden="true"
          onClick={() => setMobileRailOpen(false)}
        />
      )}

      <div
        className={[
          'script-studio-grid',
          'jubao-studio-layout',
          railCollapsed ? 'is-rail-collapsed' : '',
          !inspectorOpen ? 'is-inspector-collapsed' : '',
        ]
          .filter(Boolean)
          .join(' ')}
      >
        {/* 左栏：新的创作 + 搜索对话 + 项目与对话树（支持边缘自由拖拽调宽） */}
        <aside
          className={`script-pane script-left-rail jubao-sidebar ${mobileRailOpen ? 'is-mobile-open' : ''} ${
            leftSidebarPane.dragging ? 'is-resizing' : ''
          }`}
          style={{ '--jubao-sidebar-w': `${leftSidebarPane.width}px` } as CSSProperties}
          aria-label="项目与对话导航"
        >
          <div
            className={`jubao-sidebar-resize-handle ${leftSidebarPane.dragging ? 'is-dragging' : ''}`}
            {...leftSidebarPane.handleProps}
          />
          <div className="jubao-sidebar-inner">
          <div className="jubao-sidebar-brand">
            <div className="jubao-brand-badge" aria-hidden="true">
              <Sparkles size={14} />
            </div>
            <span>剧本智能体</span>
            <button
              type="button"
              className="jubao-icon-btn"
              aria-label="收起侧边栏"
              onClick={() => {
                setMobileRailOpen(false);
                setRailCollapsed(true);
              }}
            >
              <PanelLeftClose size={16} />
            </button>
          </div>

          <div className="jubao-sidebar-top">
            <button
              type="button"
              className="jubao-new-chat-btn"
              disabled={streaming || switchingSession}
              onClick={() => void handleCreateSession()}
            >
              <SquarePen size={15} />
              <span>新的创作</span>
            </button>

            <label className="jubao-sidebar-search">
              <Search size={14} />
              <input
                ref={searchInputRef}
                type="search"
                placeholder="搜索对话"
                value={sidebarSearch}
                onChange={(e) => setSidebarSearch(e.target.value)}
              />
              <kbd>⌘K</kbd>
            </label>
          </div>

          <div className="jubao-sidebar-section-head">
            <span>项目</span>
            {onCreateStudioProject && (
              <button
                type="button"
                className="jubao-icon-btn"
                aria-label="新建项目"
                title="新建项目"
                onClick={() => {
                  setNewProjName('');
                  setCreateProjOpen(true);
                }}
              >
                <Plus size={15} />
              </button>
            )}
          </div>

          <div className="jubao-sidebar-projects">
            {filteredProjects.map((proj) => {
              const isCurrentProj = proj.id === project.id;
              const isCollapsed = collapsedProjIds.has(proj.id);
              return (
                <div key={proj.id} className="jubao-project-block">
                  <div className={`jubao-project-row ${isCurrentProj ? 'is-selected' : ''}`}>
                    <button
                      type="button"
                      className="jubao-project-main"
                      disabled={streaming || switchingSession}
                      onClick={() => {
                        if (!isCurrentProj) {
                          onSelectProject?.(proj.id);
                          setMobileRailOpen(false);
                        } else {
                          setCollapsedProjIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(proj.id)) next.delete(proj.id);
                            else next.add(proj.id);
                            return next;
                          });
                        }
                      }}
                    >
                      <FolderOpen size={15} />
                      <span className="jubao-project-name">{proj.name}</span>
                    </button>

                    {isCurrentProj && (
                      <div className="jubao-project-actions">
                        <button
                          type="button"
                          className="jubao-icon-btn is-mini"
                          aria-label="在此项目新建对话"
                          title="新建对话"
                          disabled={streaming || switchingSession}
                          onClick={() => void handleCreateSession()}
                        >
                          <Plus size={13} />
                        </button>
                        <button
                          type="button"
                          className="jubao-icon-btn is-mini"
                          aria-label="重命名项目"
                          title="重命名项目"
                          onClick={onRenameProject}
                        >
                          <Pencil size={12} />
                        </button>
                        {onTrashProject && studioProjects.length > 1 && (
                          <button
                            type="button"
                            className="jubao-icon-btn is-mini"
                            aria-label="移入回收站"
                            title="移入回收站"
                            disabled={streaming}
                            onClick={() => onTrashProject(proj)}
                          >
                            <Trash2 size={12} />
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {isCurrentProj && !isCollapsed && (
                    <div className="jubao-session-list">
                      {filteredSessions.map((sess) => {
                        const isActive = sess.id === activeSessionId;
                        return (
                          <button
                            key={sess.id}
                            type="button"
                            disabled={streaming || switchingSession}
                            className={`jubao-session-row ${isActive ? 'is-active' : ''}`}
                            onClick={() => void handleSwitchSession(sess)}
                          >
                            <MessageSquare size={14} />
                            <span>{sess.title === '主线共创' ? '新的创作' : sess.title}</span>
                            <time>{formatSessionDate(sess.updatedAt)}</time>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          </div>
        </aside>

        {/* 中栏：对话主工作区 */}
        <main className="jubao-main">
          <header className="jubao-header">
            <div className="jubao-breadcrumb">
              {onBackToPortal && (
                <button
                  type="button"
                  className="jubao-text-btn"
                  title="返回剧本工具页"
                  onClick={onBackToPortal}
                >
                  <ArrowLeft size={14} />
                  <span>全部工具</span>
                </button>
              )}
              {railCollapsed && (
                <button
                  type="button"
                  className="jubao-icon-btn jubao-desktop-expand"
                  aria-label="展开项目侧栏"
                  onClick={() => setRailCollapsed(false)}
                >
                  <PanelLeftOpen size={16} />
                </button>
              )}
              <button
                type="button"
                className="jubao-icon-btn jubao-mobile-menu-btn"
                aria-label="打开项目与对话列表"
                onClick={() => setMobileRailOpen(true)}
              >
                <PanelLeftOpen size={16} />
              </button>
              <FolderOpen size={15} />
              <span className="jubao-crumb-proj">{project.name}</span>
              <ChevronRight size={13} />
              <strong>
                {messages.length === 0
                  ? '新的创作'
                  : activeSession?.title === '主线共创'
                    ? '新的创作'
                    : activeSession?.title || '新的创作'}
              </strong>
            </div>

            <div className="jubao-header-actions">
              {textModels.length > 0 ? (
                <span className="jubao-conn-pill">
                  <span className="jubao-status-dot" />
                  <span>创作服务已连接</span>
                </span>
              ) : user.role === 'admin' ? (
                <button type="button" className="jubao-conn-pill is-warn" onClick={onOpenModelSettings}>
                  <AlertCircle size={13} />
                  <span>配置模型</span>
                </button>
              ) : null}

              <button type="button" className="jubao-pane-btn" onClick={onOpenCanvas}>
                <Layers3 size={14} />
                <span>智能画布</span>
              </button>

              <button
                type="button"
                className={`jubao-pane-btn ${inspectorOpen ? 'is-selected' : ''}`}
                aria-expanded={inspectorOpen}
                onClick={() => setInspectorOpen((v) => !v)}
              >
                <FileText size={14} />
                <span>创作资料</span>
                {latestDocsList.length + materials.length > 0 && (
                  <em className="jubao-pane-count">{latestDocsList.length + materials.length}</em>
                )}
              </button>
            </div>
          </header>

          {messages.length === 0 && !streaming ? (
            <section className="jubao-welcome">
              <div className="jubao-welcome-heading">
                <div className="jubao-welcome-mark" aria-hidden="true">
                  <div className="jubao-welcome-emblem">
                    <BookOpen size={21} />
                    <Sparkles size={11} className="jubao-emblem-spark" />
                  </div>
                </div>
                <h1>{welcomeGreeting()}，开始创作吧！</h1>
              </div>

              <div className="jubao-welcome-dest">
                <FolderOpen size={13} />
                <span>保存到：</span>
                <select
                  aria-label="保存到项目"
                  value={project.id}
                  onChange={(e) => {
                    if (e.target.value === '__create__') {
                      setNewProjName('');
                      setCreateProjOpen(true);
                    } else if (e.target.value !== project.id) {
                      onSelectProject?.(e.target.value);
                    }
                  }}
                >
                  {studioProjects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                  {onCreateStudioProject && <option value="__create__">+ 新建项目…</option>}
                </select>
              </div>

              {composerElement}

              {refundNotice && (
                <div className="jubao-inline-alert" role="alert">
                  <span>{refundNotice}</span>
                  <button type="button" className="jubao-icon-btn" aria-label="关闭提示" onClick={() => setRefundNotice('')}>
                    <X size={13} />
                  </button>
                </div>
              )}
            </section>
          ) : (
            <>
              <div className="jubao-transcript-scroll">
                <div className="jubao-transcript-content">
                  {messages.map((msg) => {
                    if (msg.role === 'user') {
                      const msgAgent = MAIN_AGENT_CATALOG.find((a) => a.id === msg.mainAgent);
                      const showCreditRecord =
                        msg.creditCost > 0 && !unsettledMsgIds.has(msg.id);
                      return (
                        <div key={msg.id} className="jubao-user-msg">
                          <div className="jubao-user-bubble-wrap">
                            <div className="jubao-user-bubble">
                              {(msg.mainAgent !== 'gm3-1' || msg.skillOverlays.length > 0) && (
                                <div className="jubao-msg-caps">
                                  {msg.mainAgent !== 'gm3-1' && msgAgent && (
                                    <span className="jubao-cap-token is-agent is-readonly">
                                      <Layers size={11} />
                                      <span>{msgAgent.shortLabel}</span>
                                    </span>
                                  )}
                                  {msg.skillOverlays.map((skId) => {
                                    const sk = SKILL_OVERLAY_CATALOG.find((s) => s.id === skId);
                                    return sk ? (
                                      <span key={sk.id} className="jubao-cap-token is-skill is-readonly">
                                        <Sparkles size={11} />
                                        <span>{sk.label}</span>
                                      </span>
                                    ) : null;
                                  })}
                                </div>
                              )}
                              <div>{msg.content}</div>
                            </div>
                            {showCreditRecord && (
                              <small className="jubao-msg-credit-note">
                                {msg.refunded
                                  ? `已退回 ${msg.creditCost} 积分`
                                  : `已消耗 ${msg.creditCost} 积分`}
                              </small>
                            )}
                          </div>
                        </div>
                      );
                    }

                    const linkedDoc = msg.documentId ? documents.find((d) => d.id === msg.documentId) : undefined;
                    const displayReply =
                      linkedDoc && msg.content.length > 900 && msg.content.trim() === linkedDoc.content.trim()
                        ? `${msg.content.slice(0, 360).trim()}…`
                        : msg.content;

                    return (
                      <article key={msg.id} className="jubao-assistant-msg">
                        <ScriptConversationText text={displayReply} />
                        {linkedDoc && (
                          <ManuscriptDeliveryCard
                            doc={linkedDoc}
                            onOpenPreview={(d) => void handleOpenDocPreview(d)}
                            onCopySuccess={onToast}
                          />
                        )}
                      </article>
                    );
                  })}

                  {/* 待确认设定提议卡（B09） */}
                  {proposedBibleItems.map((prop) => (
                    <div key={prop.id} className="jubao-request-card">
                      <div className="jubao-request-head">
                        <ShieldAlert size={15} />
                        <strong>
                          {prop.replacesId
                            ? `拟修改${BIBLE_CATEGORY_LABELS[prop.category]}：${prop.name}`
                            : `拟添加${BIBLE_CATEGORY_LABELS[prop.category]}：${prop.name}`}
                        </strong>
                      </div>
                      {prop.replacesId ? (
                        <div className="jubao-proposal-diff">
                          {prop.previousSummary && <small>原设定：{prop.previousSummary}</small>}
                          <p>拟改为：{prop.summary}</p>
                        </div>
                      ) : (
                        <p>{prop.summary}</p>
                      )}
                      <div className="jubao-request-actions">
                        <button
                          type="button"
                          className="jubao-btn-primary"
                          onClick={() => void handleBibleDecision(prop.id, 'confirm')}
                        >
                          <Check size={13} />
                          <span>{prop.replacesId ? '确认修改' : '确认添加'}</span>
                        </button>
                        <button
                          type="button"
                          className="jubao-btn-secondary"
                          onClick={() => void handleBibleDecision(prop.id, 'reject')}
                        >
                          <span>{prop.replacesId ? '保留原设定' : '暂不添加'}</span>
                        </button>
                      </div>
                    </div>
                  ))}

                  {streaming && (
                    <div className="jubao-streaming-block">
                      <div className="jubao-thinking" role="status">
                        <span className="jubao-thinking-dot" />
                        <span>{stageMessage || '正在创作…'}</span>
                      </div>
                      {streamingText && <ScriptConversationText text={streamingText} />}
                    </div>
                  )}

                  {refundNotice && (
                    <div className="jubao-inline-alert" role="alert">
                      <span>{refundNotice}</span>
                      <button
                        type="button"
                        className="jubao-icon-btn"
                        aria-label="关闭提示"
                        onClick={() => setRefundNotice('')}
                      >
                        <X size={13} />
                      </button>
                    </div>
                  )}

                  {/* 下一步建议卡（零积分标价，支持直接发送或填入编辑） */}
                  {!streaming && lastAssistantMsg && lastAssistantMsg.suggestions.length > 0 && (
                    <section className="jubao-next-steps" aria-label="接下来，你可以">
                      <div className="jubao-next-steps-head">
                        <span>接下来，你可以</span>
                      </div>
                      <div className="jubao-next-steps-grid">
                        {lastAssistantMsg.suggestions.slice(0, 3).map((sug: NextActionSuggestion, idx: number) => {
                          const matchedAgent = inferMainAgentForTask(sug.taskType, mainAgent);
                          return (
                            <article
                              key={idx}
                              className={`jubao-next-step-card ${sug.recommended ? 'is-recommended' : ''}`}
                            >
                              <div className="jubao-next-step-top">
                                <strong>{sug.label}</strong>
                                {sug.recommended && <span className="jubao-rec-badge">推荐</span>}
                              </div>
                              <p>{sug.prompt}</p>
                              <div className="jubao-next-step-actions">
                                <button
                                  type="button"
                                  className="jubao-step-send"
                                  onClick={() => {
                                    void handleSelectMainAgent(matchedAgent, matchedAgent !== 'gm3-1');
                                    void executeTurn({
                                      prompt: sug.prompt,
                                      overrideAgent: matchedAgent,
                                      overrideTaskType: sug.taskType,
                                    });
                                  }}
                                >
                                  <span>直接发送</span>
                                  <ArrowUpRight size={13} />
                                </button>
                                <button
                                  type="button"
                                  className="jubao-step-fill"
                                  onClick={() => {
                                    void handleSelectMainAgent(matchedAgent, matchedAgent !== 'gm3-1');
                                    setInputText(sug.prompt);
                                    composerInputRef.current?.focus();
                                  }}
                                >
                                  <PencilLine size={13} />
                                  <span>填入编辑</span>
                                </button>
                              </div>
                            </article>
                          );
                        })}
                      </div>
                    </section>
                  )}

                  <div ref={chatEndRef} />
                </div>
              </div>

              <div className="jubao-conversation-dock">{composerElement}</div>
            </>
          )}
        </main>

        {/* 右栏：创作资料（原稿与成果 / 设定库 / 要求与备忘）与展开式稿件预览（支持左边缘自由拖拽调宽） */}
        {inspectorOpen && (
          <aside
            className={`jubao-inspector ${previewTarget ? 'is-reading' : ''} ${
              activeRightPane.dragging ? 'is-resizing' : ''
            }`}
            style={{ '--jubao-inspector-w': `${activeRightPane.width}px` } as CSSProperties}
            aria-label="稿件与创作资料"
          >
            <div
              className={`jubao-inspector-resize-handle ${activeRightPane.dragging ? 'is-dragging' : ''}`}
              {...activeRightPane.handleProps}
            />
            <div className="jubao-inspector-inner">
            <div className="jubao-inspector-header">
              <div>
                <FileText size={16} />
                <strong>{previewTarget ? (isEditingDirty ? '稿件预览 *' : '稿件预览') : '创作资料'}</strong>
              </div>
              <button
                type="button"
                className="jubao-icon-btn"
                aria-label="收起创作资料面板"
                onClick={() => setInspectorOpen(false)}
              >
                <PanelRightClose size={16} />
              </button>
            </div>

            {previewTarget ? (
              <div className="jubao-preview-shell">
                <div className="jubao-preview-toolbar">
                  <div className="jubao-preview-toolbar-left">
                    <button
                      type="button"
                      className="jubao-text-btn"
                      onClick={async () => {
                        if (
                          inflightDocSaveRef.current ||
                          (editingDraftRef.current &&
                            editingDraftRef.current.content !== editingDraftRef.current.originalContent)
                        ) {
                          const savedRes = await flushEditedDocSave(true);
                          if (!savedRes.ok) return;
                        } else if (editingDraftRef.current) {
                          editingDraftRef.current = null;
                          setEditingDraft(null);
                        }
                        setPreparedCanvasPush(null);
                        setReturnLocateState(null);
                        setPreviewTarget(null);
                      }}
                    >
                      <ChevronLeft size={14} />
                      <span>返回资料</span>
                    </button>

                    {returnLocateState && (
                      <button
                        type="button"
                        className="jubao-text-btn is-accent"
                        onClick={() => {
                          if (returnLocateState.reportDocId) {
                            setSelectedDocId(returnLocateState.reportDocId);
                            setPreviewTarget({ type: 'doc', docId: returnLocateState.reportDocId });
                          }
                          setReturnLocateState(null);
                        }}
                      >
                        <ArrowLeft size={13} />
                        <span>返回评分</span>
                      </button>
                    )}
                  </div>

                  {previewDoc && (
                    <div className="jubao-preview-toolbar-right">
                      {sameTitleVersions.length > 1 && !editingDraft && (
                        <select
                          aria-label="选择稿件版本"
                          className="jubao-mini-select"
                          value={previewDoc.id}
                          onChange={(e) => {
                            const target = documents.find((d) => d.id === e.target.value);
                            if (target) void handleOpenDocPreview(target);
                          }}
                        >
                          {sameTitleVersions.map((v, idx) => (
                            <option key={v.id} value={v.id}>
                              第 {v.version} 版{idx === 0 ? '（最新）' : ''}
                            </option>
                          ))}
                        </select>
                      )}

                      {previewDoc.toc.length > 0 && !editingDraft && (
                        <select
                          aria-label="集场目录跳转"
                          className="jubao-mini-select"
                          defaultValue=""
                          onChange={(e) => {
                            const anchor = e.target.value;
                            if (!anchor) return;
                            setHighlightedAnchorId(anchor);
                            document
                              .getElementById(`script-anchor-${anchor}`)
                              ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                          }}
                        >
                          <option value="">目录（{previewDoc.toc.length}）</option>
                          {previewDoc.toc.map((t) => (
                            <option key={t.anchorId} value={t.anchorId}>
                              {t.level === 'scene' ? `　${t.label}` : t.label}
                            </option>
                          ))}
                        </select>
                      )}

                      {!['teardown', 'scoring', 'translation'].includes(previewDoc.kind) &&
                        (editingDraft && editingDraft.docId === previewDoc.id ? (
                          <>
                            <button
                              type="button"
                              className="jubao-btn-primary is-compact"
                              disabled={savingDoc}
                              onClick={() => void flushEditedDocSave(true)}
                            >
                              <Save size={13} />
                              <span>{savingDoc ? '保存中…' : '保存'}</span>
                            </button>
                            <button
                              type="button"
                              className="jubao-btn-secondary is-compact"
                              disabled={savingDoc}
                              onClick={() => {
                                clearScriptDocDraft(user.id, project.id);
                                editingDraftRef.current = null;
                                setEditingDraft(null);
                              }}
                            >
                              <span>取消</span>
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="jubao-icon-btn"
                            title="编辑稿件"
                            aria-label="编辑稿件"
                            disabled={loadingDocBody || previewDoc.contentLoaded === false}
                            onClick={() => {
                              const nextDraft: ActiveEditingDraft = {
                                draftUid: `draft-${previewDoc.id}-${Date.now()}`,
                                sessionId: activeSessionId || null,
                                docId: previewDoc.id,
                                title: previewDoc.title,
                                kind: previewDoc.kind,
                                baseVersion: previewDoc.version,
                                originalContent: previewDoc.content,
                                content: previewDoc.content,
                                rev: 0,
                              };
                              editingDraftRef.current = nextDraft;
                              setEditingDraft(nextDraft);
                            }}
                          >
                            <Edit3 size={15} />
                          </button>
                        ))}

                      {['script', 'outline', 'teardown'].includes(previewDoc.kind) && (
                        <div className="script-canvas-push-wrap">
                          <button
                            type="button"
                            className="jubao-btn-secondary is-compact"
                            disabled={pushingCanvas || preparingCanvasPush !== null}
                            onClick={() =>
                              void handleToggleCanvasPushPopover(
                                previewDoc.kind === 'teardown' ? 'teardown' : 'manuscript',
                                previewDoc,
                              )
                            }
                          >
                            <Layers3 size={13} />
                            <span>
                              {pushingCanvas
                                ? '写入中…'
                                : preparingCanvasPush
                                  ? '核对中…'
                                  : '写入画布'}
                            </span>
                          </button>
                          {preparedCanvasPush && (
                            <div className="script-popover-card is-right">
                              <p>
                                将《{preparedCanvasPush.docTitle}》第 {preparedCanvasPush.docVersion} 版写入画布（V
                                {preparedCanvasPush.expectedRevision}）：
                              </p>
                              <div className="script-popover-actions">
                                <button
                                  type="button"
                                  className="jubao-btn-primary is-compact"
                                  onClick={() => void handlePushToCanvas('append')}
                                >
                                  追加分镜
                                </button>
                                <button
                                  type="button"
                                  className="jubao-btn-secondary is-compact"
                                  onClick={() => void handlePushToCanvas('replace')}
                                >
                                  替换现有节点
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      )}

                      <button
                        type="button"
                        className="jubao-icon-btn"
                        aria-label="复制全文"
                        title="复制全文"
                        onClick={async () => {
                          try {
                            await navigator.clipboard.writeText(previewDoc.content);
                            setCopiedPreviewDocId(previewDoc.id);
                            onToast('已复制全文');
                            window.setTimeout(() => setCopiedPreviewDocId(''), 1800);
                          } catch {
                            // 忽略剪贴板异常
                          }
                        }}
                      >
                        {copiedPreviewDocId === previewDoc.id ? <Check size={15} /> : <Copy size={15} />}
                      </button>

                      <a
                        className="jubao-icon-btn"
                        aria-label="下载 Word"
                        title="下载 Word"
                        href={`/api/script/documents/${encodeURIComponent(previewDoc.id)}/docx`}
                        download
                      >
                        <Download size={15} />
                      </a>
                    </div>
                  )}
                </div>

                {canvasSyncReceipt && (
                  <div className="script-receipt-banner">
                    <span>{canvasSyncReceipt}</span>
                    <button type="button" className="script-inline-cta" onClick={onOpenCanvas}>
                      <span>查看分镜</span>
                      <ArrowUpRight size={13} />
                    </button>
                  </div>
                )}

                <div className="jubao-preview-body">
                  {previewMaterial ? (
                    <>
                      <span className="jubao-doc-kicker">原始资料</span>
                      <h2 className="jubao-doc-title">{previewMaterial.name}</h2>
                      {previewMaterial.kind === 'video' ? (
                        <p className="jubao-doc-muted">参考原片视频已载入项目资料库。</p>
                      ) : (
                        <ScriptConversationText
                          text={previewMaterial.textPreview || '文件已保存到项目资料库。'}
                        />
                      )}
                    </>
                  ) : previewDoc ? (
                    loadingDocBody ? (
                      <div className="jubao-preview-loading">
                        <Loader2 size={18} className="spin" />
                        <span>正在读取稿件…</span>
                      </div>
                    ) : editingDraft && editingDraft.docId === previewDoc.id ? (
                      <textarea
                        className="script-editor-textarea jubao-editor-area"
                        value={editingDraft.content}
                        onChange={(e) => {
                          const nextVal = e.target.value;
                          setEditingDraft((prev) => {
                            if (!prev) return prev;
                            const updated = { ...prev, content: nextVal, rev: prev.rev + 1 };
                            editingDraftRef.current = updated;
                            return updated;
                          });
                        }}
                      />
                    ) : previewDoc.kind === 'teardown' && teardownReport ? (
                      <div className="jubao-specialist-view">
                        <span className="jubao-doc-kicker">
                          拉片报告 · {teardownReport.hookType || '开场钩子拆解'}
                        </span>
                        <h2 className="jubao-doc-title">
                          {previewDoc.title} · 第 {previewDoc.version} 版
                        </h2>
                        <p className="jubao-specialist-lead">{teardownReport.goldenThreeSecReview}</p>

                        {teardownReport.shots.length > 0 && (
                          <div className="script-emotion-ruler">
                            <div className="script-ruler-head">
                              <strong>情绪节拍（点击柱条定位镜头）</strong>
                              <small>{teardownReport.shots.length} 镜</small>
                            </div>
                            <div className="script-emotion-bars">
                              {teardownReport.shots.map((shot) => (
                                <button
                                  key={shot.shotNumber}
                                  type="button"
                                  className={`script-emo-bar ${shot.emotionScore >= 4 ? 'is-peak' : ''} ${
                                    highlightedShotNumber === shot.shotNumber ? 'is-selected' : ''
                                  }`}
                                  style={{ height: `${Math.max(22, shot.emotionScore * 20)}%` }}
                                  onClick={() => {
                                    setHighlightedShotNumber(shot.shotNumber);
                                    document
                                      .getElementById(`teardown-shot-${shot.shotNumber}`)
                                      ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                                  }}
                                >
                                  <span>#{shot.shotNumber}</span>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}

                        <div className="script-shots-grid">
                          {teardownReport.shots.map((shot) => (
                            <div
                              key={shot.shotNumber}
                              id={`teardown-shot-${shot.shotNumber}`}
                              className={`script-shot-card ${
                                highlightedShotNumber === shot.shotNumber ? 'is-ice-pinned' : ''
                              }`}
                            >
                              {shot.thumbnailDataUrl && (
                                <img
                                  src={shot.thumbnailDataUrl}
                                  alt={`镜头 ${shot.shotNumber}`}
                                  className="script-shot-img"
                                />
                              )}
                              <div className="script-shot-meta">
                                <strong>
                                  #{String(shot.shotNumber).padStart(2, '0')} · {shot.shotScale || '常景'}
                                </strong>
                                <span>{shot.timeRange}</span>
                              </div>
                              <p className="script-shot-action">{shot.visualAction}</p>
                              {shot.dialogue && <p className="script-shot-line">“{shot.dialogue}”</p>}
                              <div className="script-shot-beat">
                                <span>{shot.hookOrBeat}</span>
                                <em>情绪 {shot.emotionScore}/5</em>
                              </div>
                            </div>
                          ))}
                        </div>

                        <div className="script-skeleton-box">
                          <div>
                            <strong>付费卡点：</strong>
                            <span>{teardownReport.payoffCliffhanger || '—'}</span>
                          </div>
                          <div>
                            <strong>可复用骨架：</strong>
                            <span>{teardownReport.reusableSkeleton || '—'}</span>
                          </div>
                          <div className="script-skeleton-actions">
                            <button
                              type="button"
                              className="jubao-btn-primary is-compact"
                              disabled={streaming}
                              onClick={() => {
                                void handleSelectMainAgent('coauthor-2-2', true);
                                void executeTurn({
                                  prompt: `请基于《${previewDoc.title}》提取的可复用骨架（${teardownReport.reusableSkeleton}）与开场钩子结构，启动参考剧再创作流程，先给出三个全新故事方向供我选择。`,
                                  overrideAgent: 'coauthor-2-2',
                                  overrideTaskType: 'coauthor_plan',
                                });
                              }}
                            >
                              <Sparkles size={13} />
                              <span>用此骨架做参考剧再创作</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : previewDoc.kind === 'scoring' && scoringReport ? (
                      <div className="jubao-specialist-view">
                        <div className="script-score-hero">
                          <div className="script-score-circle">
                            <strong>{scoringReport.overallScore}</strong>
                            <small>/ 100</small>
                          </div>
                          <div className="script-score-summary">
                            <span className="script-verdict-pill">
                              {scoringReport.verdict} · 第 {previewDoc.version} 版
                            </span>
                            <h3>{scoringReport.logline || previewDoc.title}</h3>
                            <p>{scoringReport.summary}</p>
                          </div>
                        </div>

                        <div className="script-rubric-list">
                          {scoringReport.dimensions.map((dim, idx) => (
                            <div key={idx} className="script-rubric-card">
                              <div className="script-rubric-head">
                                <div>
                                  <strong>{dim.dimension}</strong>
                                  <span className="script-rubric-anchor">{dim.anchorSummary}</span>
                                </div>
                                <span className="script-rubric-num">
                                  {dim.score} / {dim.maxScore}
                                </span>
                              </div>
                              {dim.quote && (
                                <blockquote className="script-rubric-quote">
                                  <span>{dim.episodeScene ? `【${dim.episodeScene}】` : ''}</span>“{dim.quote}”
                                </blockquote>
                              )}
                              <p className="script-rubric-issue">
                                <strong>问题：</strong>
                                {dim.issue}
                              </p>
                              <p className="script-rubric-fix">
                                <strong>改法：</strong>
                                {dim.fixSuggestion}
                              </p>
                              <div className="script-rubric-actions">
                                {Boolean(dim.matchedAnchorId && scoringSourceDoc) && (
                                  <button
                                    type="button"
                                    className="jubao-btn-secondary is-compact"
                                    onClick={() => void handleLocateScoreQuote(dim)}
                                  >
                                    <Eye size={13} />
                                    <span>{dim.episodeScene || '回原稿'} · 查看原句</span>
                                  </button>
                                )}
                                {scoringSourceDoc && (
                                  <button
                                    type="button"
                                    className="jubao-btn-primary is-compact"
                                    disabled={streaming}
                                    onClick={() => {
                                      const writerAgent = inferMainAgentForTask('polish', mainAgent);
                                      void handleSelectMainAgent(writerAgent, writerAgent !== 'gm3-1');
                                      void executeTurn({
                                        prompt: `请按评分建议（${dim.fixSuggestion}），针对《${scoringSourceDoc.title}》第 ${scoringSourceDoc.version} 版中 ${dim.episodeScene || '对应场次'} ${dim.quote ? `原句「${dim.quote}」所在段落` : '的问题'}进行改写并另存新版稿件。`,
                                        overrideAgent: writerAgent,
                                        overrideTaskType: 'polish',
                                        targetDocId: scoringSourceDoc.id,
                                      });
                                    }}
                                  >
                                    <Wand2 size={13} />
                                    <span>按建议改写</span>
                                  </button>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : previewDoc.kind === 'translation' && translationReport ? (
                      <div className="jubao-specialist-view">
                        <span className="jubao-doc-kicker">
                          双语译本 · {translationReport.config.targetMarket} / {translationReport.config.dialogueLanguage}
                        </span>
                        <h2 className="jubao-doc-title">
                          {previewDoc.title} · 第 {previewDoc.version} 版
                        </h2>

                        {translationReport.glossary.length > 0 && (
                          <div className="script-glossary-box">
                            <h4>统一术语表</h4>
                            <div className="script-glossary-grid">
                              {translationReport.glossary.map((g, idx) => (
                                <div key={idx} className="script-glossary-chip">
                                  <strong>
                                    {g.sourceTerm} → {g.targetTerm}
                                  </strong>
                                  <small>{g.note}</small>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}

                        {translationReport.lines.length > 0 ? (
                          <div className="script-bilingual-list">
                            {translationReport.lines.map((line, idx) => (
                              <div key={idx} className="script-bilingual-row">
                                <div className="script-bi-col">
                                  {line.speaker && <strong>{line.speaker}</strong>}
                                  <p>{line.sourceText}</p>
                                </div>
                                <div className="script-bi-col is-target">
                                  {line.speaker && <strong>{line.speaker}</strong>}
                                  <p>{line.localizedText}</p>
                                  {line.lipSyncHint && <small>{line.lipSyncHint}</small>}
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <ScriptConversationText text={previewDoc.content} />
                        )}
                      </div>
                    ) : (
                      <>
                        <span className="jubao-doc-kicker">
                          {DOC_KIND_LABELS[previewDoc.kind] || '创作稿件'} · 第 {previewDoc.version} 版
                        </span>
                        <h2 className="jubao-doc-title">{previewDoc.title}</h2>
                        <article className="jubao-manuscript-blocks">
                          {renderedPreviewBlocks.map((b) => {
                            const isPinned = highlightedAnchorId === b.anchorId;
                            return (
                              <div
                                key={b.anchorId}
                                id={`script-anchor-${b.anchorId}`}
                                className={`script-block script-block-${b.kind} ${isPinned ? 'is-ice-pinned' : ''}`}
                              >
                                {b.kind === 'dialogue' && b.speaker ? (
                                  <div className="script-dialogue-row">
                                    <strong className="script-speaker">{b.speaker}</strong>
                                    <span className="script-speech-body">
                                      {b.stageDirection ? (
                                        <em className="script-stage-dir">（{b.stageDirection}）</em>
                                      ) : null}
                                      {b.dialogue}
                                    </span>
                                  </div>
                                ) : (
                                  <div>{b.text}</div>
                                )}

                                {isPinned && activeQuoteFix && (
                                  <div className="script-pin-inline-fix">
                                    <span>改法：{activeQuoteFix.fix}</span>
                                    <button
                                      type="button"
                                      className="jubao-btn-primary is-compact"
                                      disabled={streaming}
                                      onClick={() => {
                                        const writerAgent = inferMainAgentForTask('polish', mainAgent);
                                        void handleSelectMainAgent(writerAgent, writerAgent !== 'gm3-1');
                                        void executeTurn({
                                          prompt: `请针对 ${activeQuoteFix.scene} 中的原句「${activeQuoteFix.quote}」，按修改建议（${activeQuoteFix.fix}）定向改写该场对白与动作，并另存为新版稿件。`,
                                          overrideAgent: writerAgent,
                                          overrideTaskType: 'polish',
                                          targetDocId: activeQuoteFix.sourceDocId ?? previewDoc.id,
                                        });
                                      }}
                                    >
                                      <Wand2 size={12} />
                                      <span>改写这句</span>
                                    </button>
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </article>
                        <div className="jubao-preview-stats">
                          {previewDoc.stats.hanCharacters.toLocaleString('zh-CN')} 汉字 ·{' '}
                          {previewDoc.stats.netCharacters.toLocaleString('zh-CN')} 非空白字符
                        </div>
                      </>
                    )
                  ) : null}
                </div>
              </div>
            ) : (
              <>
                <div className="jubao-inspector-tabs" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={inspectorTab === 'files'}
                    onClick={() => setInspectorTab('files')}
                  >
                    原稿与成果
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={inspectorTab === 'bible'}
                    onClick={() => setInspectorTab('bible')}
                  >
                    设定库
                    {proposedBibleItems.length > 0 && <span className="jubao-tab-dot" />}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={inspectorTab === 'requirements'}
                    onClick={() => setInspectorTab('requirements')}
                  >
                    要求与备忘
                  </button>
                </div>

                {inspectorTab === 'files' && (
                  <div className="jubao-inspector-body">
                    <div className="jubao-file-section-head">
                      <span>原稿与成果</span>
                      <em>{latestDocsList.length + materials.length}</em>
                      <div className="jubao-file-section-tools">
                        <button
                          type="button"
                          className="jubao-icon-btn is-mini"
                          aria-label="上传资料"
                          title="上传资料"
                          disabled={uploadingMaterial || streaming}
                          onClick={() => fileInputRef.current?.click()}
                        >
                          <Upload size={13} />
                        </button>
                        <button
                          type="button"
                          className="jubao-icon-btn is-mini"
                          aria-label="刷新创作资料"
                          title="刷新创作资料"
                          disabled={refreshingFiles}
                          onClick={() => void handleRefreshMaterials()}
                        >
                          <RefreshCw size={13} className={refreshingFiles ? 'spin' : undefined} />
                        </button>
                      </div>
                    </div>

                    {latestDocsList.length === 0 && materials.length === 0 ? (
                      <button
                        type="button"
                        className="jubao-files-empty"
                        disabled={uploadingMaterial || streaming}
                        onClick={() => fileInputRef.current?.click()}
                      >
                        <span className="jubao-empty-illust" aria-hidden="true">
                          <BookOpen size={30} />
                          <Sparkles size={14} className="jubao-empty-sparkle" />
                        </span>
                        <p>上传资料，开始创作</p>
                      </button>
                    ) : (
                      <div className="jubao-file-list">
                        {latestDocsList.map((doc) => (
                          <button
                            key={doc.id}
                            type="button"
                            className="jubao-file-row"
                            onClick={() => void handleOpenDocPreview(doc)}
                          >
                            <span className="jubao-file-icon is-result">
                              <FileText size={16} />
                            </span>
                            <span className="jubao-file-info">
                              <strong>{doc.title}</strong>
                              <small>
                                {DOC_KIND_LABELS[doc.kind] || '阶段稿件'}
                                {doc.version > 1 ? ` · 第 ${doc.version} 版（最新）` : ''} ·{' '}
                                {doc.stats.hanCharacters.toLocaleString('zh-CN')} 汉字
                              </small>
                            </span>
                          </button>
                        ))}

                        {materials.map((mat) => {
                          const isMounted = selectedMaterialIds.includes(mat.id);
                          return (
                            <div key={mat.id} className="jubao-file-row is-source-row">
                              <button
                                type="button"
                                className="jubao-file-row-main"
                                onClick={() => setPreviewTarget({ type: 'material', materialId: mat.id })}
                              >
                                <span className="jubao-file-icon is-source">
                                  {mat.kind === 'video' ? <Film size={16} /> : <FileText size={16} />}
                                </span>
                                <span className="jubao-file-info">
                                  <strong>{mat.name}</strong>
                                  <small>
                                    原始资料 ·{' '}
                                    {mat.kind === 'video'
                                      ? '参考视频'
                                      : `${mat.charCount.toLocaleString('zh-CN')} 字`}
                                  </small>
                                </span>
                              </button>
                              {mat.kind !== 'video' && (
                                <button
                                  type="button"
                                  className={`jubao-mount-pill ${isMounted ? 'is-on' : ''}`}
                                  title={isMounted ? '已加入对话上下文' : '点击加入对话上下文'}
                                  onClick={() => toggleMaterialSelection(mat.id)}
                                >
                                  {isMounted ? '已挂载' : '挂载'}
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {inspectorTab === 'bible' && (
                  <div className="jubao-inspector-body">
                    <div className="jubao-file-section-head">
                      <span>设定库</span>
                      <em>{confirmedBibleItems.length}</em>
                      <div className="jubao-file-section-tools">
                        <button
                          type="button"
                          className="jubao-icon-btn is-mini"
                          title="添加设定"
                          aria-label="添加设定"
                          onClick={() => setAddingBible((v) => !v)}
                        >
                          <Plus size={14} />
                        </button>
                        {confirmedBibleItems.length > 0 && (
                          <button
                            type="button"
                            className="jubao-icon-btn is-mini"
                            title="同步人物、场景和道具到我的资产"
                            aria-label="同步到我的资产"
                            disabled={syncingAssets}
                            onClick={() => void handleSyncToAssets()}
                          >
                            <FolderPlus size={14} />
                          </button>
                        )}
                      </div>
                    </div>

                    {assetSyncReceipt && (
                      <div className="jubao-mini-receipt">
                        <span>{assetSyncReceipt}</span>
                        <button type="button" className="jubao-text-btn is-accent" onClick={onOpenAssets}>
                          <span>查看资产</span>
                          <ArrowUpRight size={12} />
                        </button>
                      </div>
                    )}

                    {addingBible && (
                      <form className="jubao-mini-form" onSubmit={handleAddManualBible}>
                        <select
                          value={newBibleCategory}
                          onChange={(e) => setNewBibleCategory(e.target.value as StoryBibleCategory)}
                        >
                          <option value="character">人物设定</option>
                          <option value="scene">核心场景</option>
                          <option value="key_item">关键道具</option>
                          <option value="relationship">人物关系</option>
                          <option value="world_rule">世界观规则</option>
                        </select>
                        <input
                          placeholder="名称（如：林默）"
                          value={newBibleName}
                          onChange={(e) => setNewBibleName(e.target.value)}
                          required
                        />
                        <textarea
                          rows={2}
                          placeholder="外貌、性格或固定特征…"
                          value={newBibleSummary}
                          onChange={(e) => setNewBibleSummary(e.target.value)}
                          required
                        />
                        <div className="jubao-mini-form-actions">
                          <button type="submit" className="jubao-btn-primary is-compact">
                            保存
                          </button>
                          <button
                            type="button"
                            className="jubao-btn-secondary is-compact"
                            onClick={() => setAddingBible(false)}
                          >
                            取消
                          </button>
                        </div>
                      </form>
                    )}

                    {confirmedBibleItems.length === 0 && !addingBible ? (
                      <div className="jubao-files-empty is-static">
                        <p>对话中确认的人物、场景与分集状态会汇总在这里</p>
                      </div>
                    ) : (
                      <div className="jubao-memory-list">
                        {confirmedBibleItems.map((item) => (
                          <div key={item.id} className="jubao-memory-card">
                            <div className="jubao-memory-card-head">
                              <span className="jubao-cat-pill">{BIBLE_CATEGORY_LABELS[item.category]}</span>
                              <strong>{item.name}</strong>
                            </div>
                            <p>{item.summary}</p>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* 要求与备忘常驻挂载，防止 ProjectNotes 失焦保存卸载（B07） */}
                <div
                  className="jubao-inspector-body"
                  style={{ display: inspectorTab === 'requirements' ? undefined : 'none' }}
                  aria-hidden={inspectorTab !== 'requirements'}
                >
                  <div className="jubao-file-section-head">
                    <span>创作要求</span>
                    <em>{requirements.filter((r) => r.active).length}</em>
                  </div>

                  <form className="jubao-req-add-row" onSubmit={handleAddManualReq}>
                    <input
                      placeholder="添加要求，如：每集 1400 字…"
                      value={newReqText}
                      onChange={(e) => setNewReqText(e.target.value)}
                    />
                    <button type="submit" className="jubao-btn-primary is-compact">
                      添加
                    </button>
                  </form>

                  {requirements.length > 0 && (
                    <div className="jubao-memory-list">
                      {requirements.map((req) => (
                        <div key={req.id} className={`jubao-req-card ${req.active ? '' : 'is-off'}`}>
                          <span>{req.ruleText}</span>
                          <button
                            type="button"
                            className="jubao-text-btn"
                            onClick={async () => {
                              try {
                                const res = await api.updateScriptRequirement(req.id, { active: !req.active });
                                if (mountedRef.current) {
                                  setRequirements((prev) =>
                                    prev.map((r) => (r.id === res.requirement.id ? res.requirement : r)),
                                  );
                                }
                              } catch {
                                onToast('更新要求状态失败');
                              }
                            }}
                          >
                            {req.active ? '停用' : '启用'}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {notesSlot && (
                    <div className="jubao-notes-section">
                      <div className="jubao-file-section-head">
                        <span>随手备忘</span>
                      </div>
                      {notesSlot}
                    </div>
                  )}
                </div>

                <div className="jubao-inspector-footer">
                  <span className="jubao-status-dot" />
                  <span>
                    {latestDocsList.length + materials.length + messages.length > 0
                      ? '已载入项目记录'
                      : '准备好，就开始写吧'}
                  </span>
                </div>
              </>
            )}
            </div>
          </aside>
        )}
      </div>

      {/* 极简新建项目顶层弹窗 */}
      {createProjOpen && (
        <dialog
          ref={createProjDialogRef}
          className="dialog jubao-create-proj-dialog"
          aria-label="新建剧本项目"
          onCancel={(e) => {
            e.preventDefault();
            if (!creatingProjBusy) setCreateProjOpen(false);
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget && !creatingProjBusy) {
              const r = e.currentTarget.getBoundingClientRect();
              if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
                setCreateProjOpen(false);
              }
            }
          }}
        >
          <div className="dialog-head">
            <h2>新建项目</h2>
            <button
              type="button"
              className="icon-button"
              aria-label="关闭"
              disabled={creatingProjBusy}
              onClick={() => setCreateProjOpen(false)}
            >
              <X size={18} />
            </button>
          </div>
          <form className="jubao-create-proj-form" onSubmit={(e) => void handleSubmitNewProject(e)}>
            <input
              autoFocus
              maxLength={60}
              placeholder="输入项目名称"
              value={newProjName}
              onChange={(e) => setNewProjName(e.target.value)}
              required
            />
            <div className="jubao-dialog-actions">
              <button
                type="button"
                className="jubao-btn-secondary"
                disabled={creatingProjBusy}
                onClick={() => setCreateProjOpen(false)}
              >
                取消
              </button>
              <button
                type="submit"
                className="jubao-btn-primary"
                disabled={creatingProjBusy || !newProjName.trim()}
              >
                {creatingProjBusy ? '创建中…' : '创建'}
              </button>
            </div>
          </form>
        </dialog>
      )}
    </div>
  );
}
