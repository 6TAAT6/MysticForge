/**
 * 玄机万构 · 独立专项剧本工具左右双栏工作台（剧本拉片 / 剧本评分 / 小说转剧本 / 剧本翻译 / 短剧质检）：
 * - 剧本拉片：支持视频（自适应 HSV/暗场/渐隐切镜 + FunClip 风格声纹分角色识别）与 SRT/VTT 配对对齐、一键导出 SRT 字幕与套用骨架写新剧；
 * - 剧本评分：支持六大短剧赛道自适应量表、确定性剧本体检（预估时长/动作对白比/机器套话与干聊行号定位）及一键按建议生成优化剧本稿；
 * - 小说转剧本：支持多文件与 DOCX 统一长篇分章/无章号自动分段、按已成功覆盖进度推进下一批、本稿提取设定勾选与原子入库「我的资产」；
 * - 剧本翻译：按作品+市场+语种隔离术语锁定、支持三态视图（双语对照/纯译稿/三步直译反思解析）、按真实字幕时长校验口型及持久化时间轴 SRT 导出；
 * - 中间分隔线支持鼠标自由拖拽调整左右栏宽度，事前零积分标价，完成后轻提示实际消耗积分。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowUpRight,
  BookmarkCheck,
  Check,
  ChevronDown,
  Copy,
  Download,
  Edit3,
  Eye,
  FileText,
  Film,
  Layers3,
  Loader2,
  Play,
  Plus,
  Save,
  Sparkles,
  Square,
  Upload,
  Wand2,
  X,
} from 'lucide-react';
import {
  buildTranslatedSrt,
  combineNormalizedNovelMaterials,
  computeFullTextSignature,
  evaluateTranslationLineFit,
  extractCandidateGlossaryTerms,
  planNovelAdaptationBatches,
} from '../../shared/four-tools-intelligence';
import type {
  GlossaryLockEntry,
  ScoringGenreTrack,
  SpeechVadSegment,
} from '../../shared/four-tools-types';
import { analyzeScriptManuscript, splitManuscriptIntoChapters } from '../../shared/script-manuscript-core';
import {
  resolveScriptTaskCreditCost,
  type MainAgentId,
  type ScoringDimensionItem,
  type ScoringReport,
  type ScriptDocumentKind,
  type ScriptDocumentRecord,
  type ScriptMaterialItem,
  type ScriptTaskType,
  type SkillOverlayId,
  type StoryBibleItem,
  type TeardownReport,
  type TranslationConfig,
  type TranslationReport,
  type VideoCoverageMeta,
  type VideoShotFrameInput,
} from '../../shared/script-types';
import type { AssetRecord, ProjectRecord, UserProfile } from '../../shared/types';
import { buildTeardownSrt } from '../../shared/video-audio-teardown-core';
import type { AgentToolItem } from '../config';
import {
  api,
  ApiError,
  getApiAuthEpoch,
  StreamDisconnectedError,
  streamScriptSessionTurn,
  type StreamScriptTurnPayload,
} from '../lib/api';
import { useAppVersion } from '../stores/version';
import { preprocessVideoForTeardown } from '../utils/videoTeardown';

const TARGET_LANGUAGES = ['英语', '西班牙语', '日语', '韩语', '印尼语', '泰语', '葡萄牙语', '阿拉伯语'] as const;
const TARGET_MARKETS = ['北美', '拉美', '日韩', '东南亚', '中东', '欧洲'] as const;
const MAX_NOVEL_WINDOW_CHARS = 46_000;

const GENRE_TRACK_OPTIONS: ReadonlyArray<{ value: ScoringGenreTrack; label: string }> = [
  { value: 'auto', label: '自动识别题材' },
  { value: 'female_romance', label: '女频情感 · 甜宠虐恋' },
  { value: 'male_counterattack', label: '男频逆袭 · 战神都市' },
  { value: 'suspense_mystery', label: '悬疑惊悚 · 反转脑洞' },
  { value: 'urban_family', label: '家庭伦理 · 年代世情' },
  { value: 'overseas_vertical', label: '海外付费竖屏短剧' },
];

interface StagedVideoReady {
  fileName: string;
  mimeType: string;
  durationSec: number;
  width: number;
  height: number;
  shots: VideoShotFrameInput[];
  wavBase64: string | null;
  vadSegments: SpeechVadSegment[];
  speakerCount: number;
  coverage: VideoCoverageMeta;
  uploadedMaterialId?: string;
}

interface StagedTextFile {
  uid: string;
  name: string;
  mimeType: string;
  kind: 'document' | 'subtitle';
  docxBase64?: string;
  rawSubtitleText?: string;
  textContent?: string;
  charCount: number;
  uploadedMaterialId?: string;
}

interface ManuscriptExtraMeta {
  internalScoringSource?: boolean;
  isOptimizedRewrite?: boolean;
  extractedBibleIds?: string[];
  sourceSignature?: string;
  chapterCoverage?: {
    startChapter: number;
    endChapter: number;
    totalChapters: number;
    isAutoSegmented: boolean;
    nextChapter?: number | null;
    nextOffset?: number;
  };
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

function cleanToolArchivePrefix(title: string): string {
  return title
    .replace(/^【工具】[^\s·]*\s*(?:·\s*)?/u, '')
    .replace(/\s*·\s*拉片报告$/u, '')
    .trim();
}

function triggerTextDownload(filename: string, content: string, mime = 'text/plain;charset=utf-8'): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function toolArchiveProjectName(tool: AgentToolItem): string {
  return `【工具】${tool.title}`;
}

export interface ScriptStandaloneToolWorkspaceProps {
  user: UserProfile;
  tool: AgentToolItem;
  existingProjects: ProjectRecord[];
  modelsVersion?: number;
  onBack: () => void;
  onProjectCreated: (project: ProjectRecord) => void;
  onProjectUpdated: (project: ProjectRecord) => void;
  onOpenCanvasForProject: (projectId: string, canvasRevision?: number) => void;
  onOpenAssets?: () => void;
  onAssetsUpdated?: (assets: AssetRecord[]) => void;
  onStartNewDramaFromSkeleton?: (skeletonText: string, sourceTitle: string) => void;
  onOpenCredits: () => void;
  onOpenModelSettings: () => void;
  onCreditsChanged: (credits: number) => void;
  onToast: (message: string) => void;
}

export function ScriptStandaloneToolWorkspace({
  user,
  tool,
  existingProjects,
  modelsVersion = 0,
  onBack,
  onProjectCreated,
  onProjectUpdated,
  onOpenCanvasForProject,
  onOpenAssets,
  onAssetsUpdated,
  onStartNewDramaFromSkeleton,
  onOpenCredits,
  onOpenModelSettings,
  onCreditsChanged,
  onToast,
}: ScriptStandaloneToolWorkspaceProps) {
  const { registerBeforeUpdateHook } = useAppVersion();

  const archiveName = toolArchiveProjectName(tool);
  const matchedArchiveProj = useMemo(
    () => existingProjects.find((p) => p.deletedAt === null && p.kind === 'studio' && p.name === archiveName) ?? null,
    [archiveName, existingProjects],
  );

  const [backingProject, setBackingProject] = useState<ProjectRecord | null>(matchedArchiveProj);
  const [activeSessionId, setActiveSessionId] = useState('');
  const [documents, setDocuments] = useState<ScriptDocumentRecord[]>([]);
  const [bibleItems, setBibleItems] = useState<StoryBibleItem[]>([]);
  const [selectedDocId, setSelectedDocId] = useState('');
  const [loadingDocBody, setLoadingDocBody] = useState(false);
  const [failedDocLoadById, setFailedDocLoadById] = useState<Record<string, string>>({});
  const [textModels, setTextModels] = useState<
    Array<{ key: string; label: string; providerName: string; protocol: string }>
  >([]);
  const [selectedModelKey, setSelectedModelKey] = useState('');

  // 左侧通用输入状态
  const [rawInput, setRawInput] = useState('');
  const [extraRequirement, setExtraRequirement] = useState('');
  const [stagedVideo, setStagedVideo] = useState<StagedVideoReady | null>(null);
  const [stagedFiles, setStagedFiles] = useState<StagedTextFile[]>([]);
  const [readingFiles, setReadingFiles] = useState(false);
  const [readingMsg, setReadingMsg] = useState('');

  // 四大专项工具升级配置状态（术语按 作品签名+目标地区+译入语种 严格隔离，B09）
  const [scoringGenreTrack, setScoringGenreTrack] = useState<ScoringGenreTrack>('auto');
  const [targetLang, setTargetLang] = useState<string>('英语');
  const [targetMarket, setTargetMarket] = useState<string>('北美');
  const [userGlossaryByScope, setUserGlossaryByScope] = useState<Record<string, GlossaryLockEntry[]>>({});
  const [glossaryExpanded, setGlossaryExpanded] = useState(false);
  const [transViewMode, setTransViewMode] = useState<'bilingual' | 'target_only' | 'three_step'>('bilingual');
  const [novelOutputMode, setNovelOutputMode] = useState<'script' | 'outline'>('script');
  const [selectedStartChapter, setSelectedStartChapter] = useState<number>(1);
  const [selectedEndChapter, setSelectedEndChapter] = useState<number>(1);

  // 小说已成功交稿进度与按作品隔离的已确认设定（仅在成功落库后推进，换书或改模式自动隔离，B07 & B08）
  const [completedNovelProgress, setCompletedNovelProgress] = useState<{
    sourceSig: string;
    mode: 'script' | 'outline';
    endChapter: number;
    nextChapter: number | null;
    nextOffset: number;
  } | null>(null);
  const [confirmedBibleIdsBySource, setConfirmedBibleIdsBySource] = useState<Record<string, string[]>>({});
  const [selectedSyncBibleIds, setSelectedSyncBibleIds] = useState<string[]>([]);

  // 运行与结算后状态
  const [running, setRunning] = useState(false);
  const [streamingText, setStreamingText] = useState('');
  const [unsavedRecoveryText, setUnsavedRecoveryText] = useState('');
  const [stageMsg, setStageMsg] = useState('');
  const [errorNotice, setErrorNotice] = useState('');
  const [lastBillingNote, setLastBillingNote] = useState('');
  const [copied, setCopied] = useState(false);
  const [pushingCanvas, setPushingCanvas] = useState(false);
  const [syncingAssets, setSyncingAssets] = useState(false);
  const [startingSkeletonDrama, setStartingSkeletonDrama] = useState(false);

  // 评分原句对照与改编手改状态
  const [viewingSourceDocId, setViewingSourceDocId] = useState<string | null>(null);
  const [highlightedAnchorId, setHighlightedAnchorId] = useState<string | null>(null);
  const [highlightedShotNumber, setHighlightedShotNumber] = useState<number | null>(null);
  const [editingText, setEditingText] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);

  // 左右栏拖拽宽度
  const [leftWidth, setLeftWidth] = useState<number>(() => {
    if (typeof window === 'undefined') return 416;
    const saved = Number(window.localStorage.getItem('mysticforge:standalone-tool-left-w'));
    return Number.isFinite(saved) && saved >= 300 && saved <= 660 ? saved : 416;
  });
  const [draggingSplit, setDraggingSplit] = useState(false);

  const mountedRef = useRef(true);
  const runningLockRef = useRef(false);
  const runSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const fileAbortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const inflightDocLoadIdsRef = useRef<Set<string>>(new Set());
  const lastInitializedPlanKeyRef = useRef('');
  const pastedMaterialCacheRef = useRef<{ projectId: string; textSig: string; materialId: string } | null>(null);
  // B02：未结算操作的原始逻辑快照与幂等键驻留（优先于上传、余额检查与新建键，断流/查账断网重按零双扣）
  const unresolvedTaskRef = useRef<{
    logicalOpSig: string;
    clientTaskKey: string;
    expectedCost: number;
    proj: ProjectRecord;
    sessionId: string;
    fallbackSaveTitle: string;
    fallbackSaveKind: ScriptDocumentKind;
    onTurnSucceeded?: (info: {
      doc: ScriptDocumentRecord | null;
      chapterCoverage?: ManuscriptExtraMeta['chapterCoverage'];
      bible: StoryBibleItem[];
    }) => void;
  } | null>(null);

  const isBreakdown = tool.id === 'script-breakdown';
  const isScoring = tool.id === 'script-scoring';
  const isNovel = tool.id === 'novel-to-script';
  const isTranslate = tool.id === 'script-translate';

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runningLockRef.current = false;
      runSeqRef.current += 1;
      abortRef.current?.abort();
      fileAbortRef.current?.abort();
      dragCleanupRef.current?.();
      document.body.style.removeProperty('user-select');
      document.body.style.removeProperty('cursor');
    };
  }, []);

  useEffect(() => {
    setBackingProject(matchedArchiveProj);
  }, [matchedArchiveProj]);

  useEffect(() => {
    return registerBeforeUpdateHook(async () => {
      if (running || readingFiles || savingEdit || syncingAssets) {
        return {
          ok: false,
          reason: 'streaming',
          message: '当前工具正在生成或保存结果，请在完成后再点击更新。',
        };
      }
      return { ok: true };
    });
  }, [readingFiles, registerBeforeUpdateHook, running, savingEdit, syncingAssets]);

  // 加载已有历史记录、设定资产与可用文本模型列表
  useEffect(() => {
    const reqEpoch = getApiAuthEpoch();
    const loadModelsAndHistory = async () => {
      if (matchedArchiveProj) {
        try {
          const ws = await api.getScriptWorkspace(matchedArchiveProj.id);
          if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
          setTextModels(ws.textModels);
          setSelectedModelKey((prev) =>
            prev && ws.textModels.some((m) => m.key === prev) ? prev : (ws.textModels[0]?.key ?? ''),
          );
          setActiveSessionId(ws.activeSessionId);
          setDocuments(ws.documents);
          setBibleItems(ws.bible);
          if (ws.documents.length > 0) {
            setSelectedDocId((prev) => prev || ws.documents[0].id);
          }
          return;
        } catch {
          // 降级查询任意已有 studio 项目的模型池
        }
      }
      const anyStudio = existingProjects.find((p) => p.deletedAt === null && p.kind === 'studio');
      if (anyStudio) {
        try {
          const ws = await api.getScriptWorkspace(anyStudio.id);
          if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
          setTextModels(ws.textModels);
          setSelectedModelKey((prev) =>
            prev && ws.textModels.some((m) => m.key === prev) ? prev : (ws.textModels[0]?.key ?? ''),
          );
        } catch {
          // 首次执行建项后再刷新模型池
        }
      }
    };
    void loadModelsAndHistory();
  }, [existingProjects, matchedArchiveProj, modelsVersion]);

  // 合并当前全部输入原稿（与服务端共用同一清洗拼接函数，确保含首尾空白跨边界多文件分段与签名 100% 一致，B06 & B07）
  const combinedSourcePreviewText = useMemo(() => {
    if (stagedFiles.length > 0) {
      return combineNormalizedNovelMaterials(stagedFiles.map((f) => f.textContent || ''));
    }
    return combineNormalizedNovelMaterials([rawInput]);
  }, [rawInput, stagedFiles]);

  const currentSourceSig = useMemo(
    () => computeFullTextSignature(combinedSourcePreviewText),
    [combinedSourcePreviewText],
  );

  // 按「当前作品完整签名 + 目标地区 + 译入语言」隔离术语表，切换语种或换剧本绝不串用旧译名（B09）
  const glossaryScopeKey = `${currentSourceSig}::${targetMarket}::${targetLang}`;
  const glossaryLocks = userGlossaryByScope[glossaryScopeKey] ?? [];
  const updateCurrentGlossaryLocks = useCallback(
    (updater: (prev: GlossaryLockEntry[]) => GlossaryLockEntry[]) => {
      setUserGlossaryByScope((all) => ({
        ...all,
        [glossaryScopeKey]: updater(all[glossaryScopeKey] ?? []),
      }));
    },
    [glossaryScopeKey],
  );

  const firstStagedFileName = stagedFiles[0]?.name || '第 1 章';
  const novelPlan = useMemo(() => {
    if (!isNovel || !combinedSourcePreviewText) return null;
    return planNovelAdaptationBatches(combinedSourcePreviewText, firstStagedFileName, 12000);
  }, [combinedSourcePreviewText, firstStagedFileName, isNovel]);

  // 计算从起始章起单次最大可覆盖结束章（不超过服务端 46000 字窗口预算，防止手选超预算截断，B07）
  const clampEndChapterByBudget = useCallback(
    (startCh: number, desiredEndCh: number): number => {
      if (!novelPlan || novelPlan.chapters.length === 0) return 1;
      const validStart = Math.max(1, Math.min(novelPlan.chapters.length, startCh));
      const validDesired = Math.max(validStart, Math.min(novelPlan.chapters.length, desiredEndCh));
      let used = 0;
      let maxReachable = validStart;
      for (let i = validStart - 1; i < validDesired; i++) {
        const len = novelPlan.chapters[i].length;
        if (used > 0 && used + len > MAX_NOVEL_WINDOW_CHARS) break;
        used += len;
        maxReachable = novelPlan.chapters[i].chapter;
        if (used >= MAX_NOVEL_WINDOW_CHARS) break;
      }
      return maxReachable;
    },
    [novelPlan],
  );

  useEffect(() => {
    if (!novelPlan || novelPlan.batches.length === 0) {
      lastInitializedPlanKeyRef.current = '';
      setSelectedStartChapter(1);
      setSelectedEndChapter(1);
      return;
    }
    const planKey = `${currentSourceSig}::${novelOutputMode}`;
    if (lastInitializedPlanKeyRef.current === planKey) return;
    lastInitializedPlanKeyRef.current = planKey;
    const firstBatch = novelPlan.batches[0];
    setSelectedStartChapter(firstBatch.startChapter);
    setSelectedEndChapter(clampEndChapterByBudget(firstBatch.startChapter, firstBatch.endChapter));
  }, [clampEndChapterByBudget, currentSourceSig, novelOutputMode, novelPlan]);

  const handleSplitPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || window.innerWidth <= 920) return;
      e.preventDefault();
      const handle = e.currentTarget;
      const layout = handle.parentElement;
      const startX = e.clientX;
      const startW = leftWidth;
      let nextW = startW;

      try {
        handle.setPointerCapture?.(e.pointerId);
      } catch {
        // 忽略捕获异常
      }

      setDraggingSplit(true);
      document.body.style.userSelect = 'none';
      document.body.style.cursor = 'col-resize';

      const onMove = (ev: PointerEvent) => {
        const maxW = Math.max(300, Math.min(660, window.innerWidth - 360));
        nextW = Math.round(Math.min(maxW, Math.max(300, startW + (ev.clientX - startX))));
        layout?.style.setProperty('--tool-left-w', `${nextW}px`);
      };

      const onEnd = () => {
        dragCleanupRef.current?.();
        dragCleanupRef.current = null;
        setDraggingSplit(false);
        document.body.style.removeProperty('user-select');
        document.body.style.removeProperty('cursor');
        setLeftWidth(nextW);
        try {
          window.localStorage.setItem('mysticforge:standalone-tool-left-w', String(nextW));
        } catch {
          // 忽略存储限制
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onEnd, { once: true });
      window.addEventListener('pointercancel', onEnd, { once: true });
      dragCleanupRef.current = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onEnd);
        window.removeEventListener('pointercancel', onEnd);
      };
    },
    [leftWidth],
  );

  // 本地读取所选文件（DOCX 即时解析纯文本供分章规划，SRT/VTT 原样保留完整时间码与说话人标签，B06 & B11）
  const handleSelectFiles = async (files: FileList | null) => {
    if (!files || files.length === 0 || readingFiles || running || syncingAssets) return;
    const ctrl = new AbortController();
    fileAbortRef.current = ctrl;
    setReadingFiles(true);
    setErrorNotice('');

    try {
      const addedText: StagedTextFile[] = [];
      for (const file of Array.from(files)) {
        ctrl.signal.throwIfAborted();
        const lower = file.name.toLowerCase();
        const isVideo =
          file.type.startsWith('video/') || lower.endsWith('.mp4') || lower.endsWith('.mov') || lower.endsWith('.webm');

        if (isVideo) {
          if (!isBreakdown) {
            onToast('当前工具仅支持文稿或字幕文件');
            continue;
          }
          const pre = await preprocessVideoForTeardown(
            file,
            (prog) => {
              if (mountedRef.current && !ctrl.signal.aborted) setReadingMsg(prog.message);
            },
            ctrl.signal,
          );
          if (!mountedRef.current || ctrl.signal.aborted) return;
          setStagedVideo({
            fileName: file.name,
            mimeType: file.type || 'video/mp4',
            durationSec: pre.durationSec,
            width: pre.width,
            height: pre.height,
            shots: pre.shots,
            wavBase64: pre.wavBase64,
            vadSegments: pre.vadSegments,
            speakerCount: pre.speakerCount,
            coverage: pre.coverage,
          });
          continue;
        }

        if (lower.endsWith('.docx')) {
          setReadingMsg(`正在解析《${file.name}》…`);
          const buf = await file.arrayBuffer();
          ctrl.signal.throwIfAborted();
          const b64 = arrayBufferToBase64(buf);
          const parsedDocx = await api.parseScriptDocx(b64);
          ctrl.signal.throwIfAborted();
          if (!parsedDocx.textContent.trim()) {
            throw new Error(`《${file.name}》正文为空，请选择包含有效文字的文档`);
          }
          addedText.push({
            uid: `f-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            name: file.name,
            mimeType: file.type || 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            kind: 'document',
            docxBase64: b64,
            textContent: parsedDocx.textContent,
            charCount: parsedDocx.charCount,
          });
        } else {
          setReadingMsg(`正在读取《${file.name}》…`);
          const rawText = (await file.text()).replace(/^\uFEFF/, '');
          ctrl.signal.throwIfAborted();
          if (!rawText.trim()) {
            throw new Error(`《${file.name}》内容为空，请选择包含有效文字的文件`);
          }
          const isSub = lower.endsWith('.srt') || lower.endsWith('.vtt');
          addedText.push({
            uid: `f-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            name: file.name,
            mimeType: file.type || 'text/plain',
            kind: isSub ? 'subtitle' : 'document',
            ...(isSub ? { rawSubtitleText: rawText } : {}),
            textContent: rawText,
            charCount: rawText.length,
          });
        }
      }
      if (addedText.length > 0 && mountedRef.current) {
        setStagedFiles((prev) => [...prev, ...addedText]);
      }
    } catch (err) {
      if (!ctrl.signal.aborted && mountedRef.current) {
        setErrorNotice(err instanceof Error ? err.message : '读取文件失败，请重试');
      }
    } finally {
      if (fileAbortRef.current === ctrl) fileAbortRef.current = null;
      if (mountedRef.current) {
        setReadingFiles(false);
        setReadingMsg('');
      }
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  // 译前一键从输入文稿或 SRT 字幕预提取人名、称谓与专有名词（S03 & B09）
  const handleExtractGlossaryCandidates = () => {
    if (!combinedSourcePreviewText) {
      onToast('请先粘贴剧本或上传文档/字幕后再提取人名术语');
      return;
    }
    const extracted = extractCandidateGlossaryTerms(combinedSourcePreviewText, 18);
    if (extracted.length === 0) {
      onToast('未在当前文本中检出高频角色名或专有称谓，可点击「添加」手动锁定');
      setGlossaryExpanded(true);
      return;
    }
    updateCurrentGlossaryLocks((prev) => {
      const existing = new Set(prev.map((p) => p.sourceTerm.trim()));
      const merged = [...prev];
      for (const item of extracted) {
        if (!existing.has(item.sourceTerm)) {
          existing.add(item.sourceTerm);
          merged.push(item);
        }
      }
      return merged;
    });
    setGlossaryExpanded(true);
    onToast(`已提取 ${extracted.length} 个角色名与术语，填入目标译名即可为当前语种强制锁定`);
  };

  const ensureToolSession = async (): Promise<{ project: ProjectRecord; sessionId: string } | null> => {
    const reqEpoch = getApiAuthEpoch();
    let proj = backingProject;
    if (!proj) {
      const created = await api.createProject({
        name: archiveName,
        kind: 'studio',
        style: '真人',
        description: '',
      });
      if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return null;
      proj = created.project;
      setBackingProject(proj);
      onProjectCreated(proj);
    }

    let sessId = activeSessionId;
    if (!sessId) {
      const ws = await api.getScriptWorkspace(proj.id);
      if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return null;
      setTextModels(ws.textModels);
      setSelectedModelKey((prev) =>
        prev && ws.textModels.some((m) => m.key === prev) ? prev : (ws.textModels[0]?.key ?? ''),
      );
      setDocuments(ws.documents);
      setBibleItems(ws.bible);
      sessId = ws.activeSessionId;
      setActiveSessionId(sessId);
    }
    return { project: proj, sessionId: sessId };
  };

  /**
   * 核对驻留的未结算任务：优先于重新上传材料、余额拦截或新建操作号执行（B02）。
   * 返回 'done' 表示原任务已由云端结算恢复或仍处于在途/待退/断网保护态（调用方直接结束，绝不再发第二次模型请求）；
   * 返回 'proceed_fresh' 表示原操作号尚未进入服务端扣款（!found）或已确认失败退分，允许重新发起。
   */
  const reconcileUnresolvedSnapshot = async (
    snap: NonNullable<typeof unresolvedTaskRef.current>,
    reqEpoch: number,
    isActiveRun: () => boolean,
  ): Promise<'done' | 'proceed_fresh'> => {
    try {
      const check = await api.getScriptTaskStatus(snap.clientTaskKey);
      if (!isActiveRun() || reqEpoch !== getApiAuthEpoch()) return 'done';
      onCreditsChanged(check.credits);
      if (check.project) onProjectUpdated(check.project);

      if (!check.found) {
        unresolvedTaskRef.current = null;
        return 'proceed_fresh';
      }
      if (check.status === 'succeeded') {
        unresolvedTaskRef.current = null;
        setErrorNotice('');
        setLastBillingNote(`本次已消耗 ${check.creditCost || snap.expectedCost} 积分`);
        const nextBible = Array.isArray(check.bible) ? check.bible : bibleItems;
        if (Array.isArray(check.bible)) setBibleItems(check.bible);

        const addedDocs: ScriptDocumentRecord[] = [];
        let finalDoc = check.document ?? null;
        if (finalDoc) addedDocs.push(finalDoc);
        if (check.sourceDocument) addedDocs.push(check.sourceDocument);

        if (!finalDoc && check.assistantMessage?.content.trim()) {
          const rawGenerated = check.assistantMessage.content.trim();
          try {
            const saved = await api.saveScriptDocument(snap.proj.id, {
              title: snap.fallbackSaveTitle,
              kind: snap.fallbackSaveKind,
              content: rawGenerated,
              sessionId: snap.sessionId,
            });
            if (!isActiveRun() || reqEpoch !== getApiAuthEpoch()) return 'done';
            onProjectUpdated(saved.project);
            finalDoc = saved.document;
            addedDocs.unshift(finalDoc);
          } catch (saveErr) {
            if (!isActiveRun() || reqEpoch !== getApiAuthEpoch()) return 'done';
            setUnsavedRecoveryText(rawGenerated);
            setErrorNotice(
              saveErr instanceof Error ? `结果已生成但自动存稿未成功：${saveErr.message}` : '自动存稿失败，已在下方保留生成正文',
            );
          }
        }
        if (addedDocs.length > 0) {
          setDocuments((prev) => {
            const ids = new Set(addedDocs.map((d) => d.id));
            return [...addedDocs, ...prev.filter((d) => !ids.has(d.id))];
          });
          if (finalDoc) setSelectedDocId(finalDoc.id);
        }
        const docMeta = parseJsonOrNull<ManuscriptExtraMeta>(finalDoc?.structuredJson);
        snap.onTurnSucceeded?.({
          doc: finalDoc,
          chapterCoverage: docMeta?.chapterCoverage,
          bible: nextBible,
        });
        return 'done';
      }
      if (check.status === 'failed') {
        unresolvedTaskRef.current = null;
        if ((check.creditCost ?? 0) > 0) {
          setLastBillingNote(`已退回 ${check.creditCost} 积分`);
        }
        setErrorNotice(check.errorMessage || '任务已中止');
        return 'done';
      }
      // running 或 refund_pending：保留 unresolvedTaskRef，阻止另起新单双扣
      setErrorNotice(
        check.status === 'refund_pending'
          ? '任务已中止，积分正在退回，请稍候再试'
          : '上一轮任务仍在后台结算中，请稍候片刻后再试（不会重复扣费）',
      );
      return 'done';
    } catch {
      if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return 'done';
      // 断网查账失败时同样完整保留 unresolvedTaskRef，待网络恢复重按即自动核对恢复原成果
      setErrorNotice('网络连接暂未恢复，恢复后再次点击将自动核对原任务结果（不会重复扣费）');
      return 'done';
    }
  };

  /**
   * 统一任务流式执行与断流/取消账本核对内核（主运行与评分一键生成优化稿共用，调用前已同步加锁，B01 & B02 & B05）。
   */
  const executeLockedToolStream = async (params: {
    logicalOpSig: string;
    reqEpoch: number;
    ctrl: AbortController;
    isActiveRun: () => boolean;
    proj: ProjectRecord;
    sessionId: string;
    basePayload: Omit<StreamScriptTurnPayload, 'idempotencyKey' | 'taskType'>;
    initialTaskType: ScriptTaskType;
    fallbackSaveTitle: string;
    fallbackSaveKind: ScriptDocumentKind;
    onTurnSucceeded?: (info: {
      doc: ScriptDocumentRecord | null;
      chapterCoverage?: ManuscriptExtraMeta['chapterCoverage'];
      bible: StoryBibleItem[];
    }) => void;
  }) => {
    const { reqEpoch, ctrl, isActiveRun } = params;

    const attempt = async (taskToRun: ScriptTaskType, allowUpgrade: boolean): Promise<void> => {
      if (!isActiveRun()) return;
      let billedCost: number = resolveScriptTaskCreditCost(taskToRun);
      const existingSnap =
        unresolvedTaskRef.current?.logicalOpSig === params.logicalOpSig ? unresolvedTaskRef.current : null;

      if (!existingSnap && user.credits < billedCost) {
        onToast('当前积分余额不足，请先查看账户积分');
        onOpenCredits();
        return;
      }

      const taskKey =
        existingSnap?.clientTaskKey ??
        `standalone-${tool.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const currentSnap: NonNullable<typeof unresolvedTaskRef.current> = {
        logicalOpSig: params.logicalOpSig,
        clientTaskKey: taskKey,
        expectedCost: billedCost,
        proj: params.proj,
        sessionId: params.sessionId,
        fallbackSaveTitle: params.fallbackSaveTitle,
        fallbackSaveKind: params.fallbackSaveKind,
        onTurnSucceeded: params.onTurnSucceeded,
      };
      unresolvedTaskRef.current = currentSnap;
      let metaReceived = false;

      try {
        await streamScriptSessionTurn(
          params.sessionId,
          {
            ...params.basePayload,
            taskType: taskToRun,
            idempotencyKey: taskKey,
          },
          {
            onMeta: (meta) => {
              if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
              metaReceived = true;
              billedCost = meta.creditCost;
              currentSnap.expectedCost = meta.creditCost;
              onCreditsChanged(meta.credits);
            },
            onStage: (st) => {
              if (isActiveRun()) setStageMsg(st.message);
            },
            onDelta: (delta) => {
              if (isActiveRun()) {
                setStageMsg('');
                setStreamingText((prev) => prev + delta);
              }
            },
            onDone: async (done) => {
              unresolvedTaskRef.current = null;
              if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
              onCreditsChanged(done.credits);
              if (done.project) onProjectUpdated(done.project);
              if (Array.isArray(done.bible)) setBibleItems(done.bible);
              setLastBillingNote(`本次已消耗 ${billedCost} 积分`);

              const added: ScriptDocumentRecord[] = [];
              let primaryDoc = done.document ?? null;
              if (primaryDoc) added.push(primaryDoc);
              if (done.sourceDocument) added.push(done.sourceDocument);

              if (!primaryDoc && done.assistantMessage?.content.trim()) {
                const rawGenerated = done.assistantMessage.content.trim();
                try {
                  const saved = await api.saveScriptDocument(params.proj.id, {
                    title: params.fallbackSaveTitle,
                    kind: params.fallbackSaveKind,
                    content: rawGenerated,
                    sessionId: params.sessionId,
                  });
                  if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
                  onProjectUpdated(saved.project);
                  primaryDoc = saved.document;
                  added.unshift(primaryDoc);
                } catch (saveErr) {
                  if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
                  setUnsavedRecoveryText(rawGenerated);
                  setErrorNotice(
                    saveErr instanceof Error ? `结果已生成但自动存稿未成功：${saveErr.message}` : '自动存稿失败，已在下方保留生成正文',
                  );
                }
              }

              if (added.length > 0) {
                setDocuments((prev) => {
                  const ids = new Set(added.map((d) => d.id));
                  return [...added, ...prev.filter((d) => !ids.has(d.id))];
                });
                if (primaryDoc) {
                  setSelectedDocId(primaryDoc.id);
                }
              }

              params.onTurnSucceeded?.({
                doc: primaryDoc,
                chapterCoverage:
                  done.chapterCoverage ??
                  parseJsonOrNull<ManuscriptExtraMeta>(primaryDoc?.structuredJson)?.chapterCoverage,
                bible: Array.isArray(done.bible) ? done.bible : bibleItems,
              });
            },
            onError: (errData) => {
              if (!errData.refundPending) unresolvedTaskRef.current = null;
              if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
              if (typeof errData.credits === 'number') onCreditsChanged(errData.credits);
              if (errData.refundPending) {
                setErrorNotice('任务已中止，积分正在退回，请稍候再试');
              } else if (errData.refundedCredits) {
                setLastBillingNote(`已退回 ${errData.refundedCredits} 积分`);
                setErrorNotice(`处理未完成：${errData.error}`);
              } else {
                setErrorNotice(errData.error);
              }
            },
          },
          ctrl.signal,
        );
      } catch (err) {
        if (
          allowUpgrade &&
          err instanceof ApiError &&
          err.status === 409 &&
          err.latest &&
          typeof err.latest === 'object' &&
          typeof (err.latest as { requiredTaskType?: unknown }).requiredTaskType === 'string'
        ) {
          unresolvedTaskRef.current = null;
          const upTask = (err.latest as { requiredTaskType: ScriptTaskType }).requiredTaskType;
          if (user.credits >= resolveScriptTaskCreditCost(upTask)) {
            await attempt(upTask, false);
            return;
          }
          onToast('当前积分余额不足，请先查看账户积分');
          onOpenCredits();
          return;
        }
        if (err instanceof StreamDisconnectedError) {
          setErrorNotice('连接中断，正在核对结算结果…');
          await reconcileUnresolvedSnapshot(currentSnap, reqEpoch, isActiveRun);
          return;
        }
        if (ctrl.signal.aborted) {
          if (metaReceived) {
            await reconcileUnresolvedSnapshot(currentSnap, reqEpoch, isActiveRun);
          } else if (!existingSnap) {
            unresolvedTaskRef.current = null;
          }
          return;
        }
        // 若为该键已在生成中的 409，保留 currentSnap 以便下次重按直接查账恢复，绝不抹掉待核账记录（B02）
        if (err instanceof ApiError && err.status === 409 && /正在生成中/.test(err.message)) {
          setErrorNotice(err.message);
          return;
        }
        if (!existingSnap) {
          unresolvedTaskRef.current = null;
        }
        throw err;
      }
    };

    await attempt(params.initialTaskType, true);
  };

  const handleRunTool = async (overrideChapterRange?: {
    startChapter: number;
    endChapter: number;
    startOffset?: number;
  }) => {
    if (runningLockRef.current || running || readingFiles || syncingAssets) return;
    const trimmedText = rawInput.trim();
    const trimmedExtra = extraRequirement.trim();
    if (!stagedVideo && stagedFiles.length === 0 && !trimmedText) {
      onToast('请先上传文件或粘贴原文内容');
      return;
    }

    const effectiveChapterWindow =
      isNovel &&
      (overrideChapterRange ||
        (novelPlan && (novelPlan.chapters.length > 1 || combinedSourcePreviewText.length > MAX_NOVEL_WINDOW_CHARS)))
        ? {
            startChapter: overrideChapterRange?.startChapter ?? selectedStartChapter,
            endChapter: clampEndChapterByBudget(
              overrideChapterRange?.startChapter ?? selectedStartChapter,
              overrideChapterRange?.endChapter ?? selectedEndChapter,
            ),
            ...(overrideChapterRange?.startOffset && overrideChapterRange.startOffset > 0
              ? { startOffset: overrideChapterRange.startOffset }
              : {}),
          }
        : undefined;

    const activeCustomGlossary = glossaryLocks.filter((g) => g.sourceTerm.trim() && g.targetTerm.trim());
    const runSourceSig = currentSourceSig;
    const runNovelMode = novelOutputMode;
    const carryBibleIds =
      isNovel && (confirmedBibleIdsBySource[runSourceSig]?.length ?? 0) > 0
        ? confirmedBibleIdsBySource[runSourceSig]
        : undefined;

    const logicalOpSig = JSON.stringify([
      'run',
      tool.id,
      runSourceSig,
      stagedVideo
        ? [
            stagedVideo.fileName,
            stagedVideo.durationSec,
            stagedVideo.shots.length,
            stagedVideo.speakerCount,
            stagedVideo.vadSegments.map((v) => `${v.startSec}-${v.endSec}:${v.speakerTag}`),
          ]
        : null,
      stagedFiles.map((f) => [f.name, f.kind, computeFullTextSignature(f.textContent ?? '')]),
      computeFullTextSignature(trimmedText),
      trimmedExtra,
      selectedModelKey,
      isScoring ? scoringGenreTrack : null,
      isTranslate ? [targetMarket, targetLang, activeCustomGlossary] : null,
      isNovel ? [runNovelMode, effectiveChapterWindow ?? null, carryBibleIds ?? null] : null,
    ]);

    // 首次异步操作前立即同步锁定本次运行并注册 AbortController（防止慢上传期间重复点击双扣或卸载后后台误启动模型，B02）
    runningLockRef.current = true;
    const myRunSeq = ++runSeqRef.current;
    const reqEpoch = getApiAuthEpoch();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const isActiveRun = () =>
      mountedRef.current &&
      reqEpoch === getApiAuthEpoch() &&
      runSeqRef.current === myRunSeq &&
      !ctrl.signal.aborted;

    setErrorNotice('');
    setLastBillingNote('');
    setUnsavedRecoveryText('');
    setViewingSourceDocId(null);
    setEditingText(null);
    setRunning(true);
    setStreamingText('');
    setStageMsg(
      isScoring
        ? '正在结合剧本体检与题材标准逐句核对评分…'
        : stagedVideo
          ? '正在对齐说话人台词并拆解镜头钩子…'
          : isTranslate
            ? `正在按三步本土化流程译为${targetLang}…`
            : isNovel
              ? effectiveChapterWindow
                ? `正在改编第 ${effectiveChapterWindow.startChapter}–${effectiveChapterWindow.endChapter} ${novelPlan?.isAutoSegmented ? '段' : '章'}…`
                : '正在提取角色设定并改编标准剧本…'
              : '正在分析处理…',
    );

    try {
      // 若同一逻辑操作存在未确认终态的任务快照，优先查账恢复（不重复上传新材料 ID、不二次调上游模型、不双扣积分，B02）
      if (unresolvedTaskRef.current && unresolvedTaskRef.current.logicalOpSig === logicalOpSig) {
        const checkAction = await reconcileUnresolvedSnapshot(unresolvedTaskRef.current, reqEpoch, isActiveRun);
        if (checkAction === 'done' || !isActiveRun()) return;
      }

      const ready = await ensureToolSession();
      if (!ready || !isActiveRun()) return;
      const { project: proj, sessionId } = ready;

      const materialIds: string[] = [];
      let videoPayload: StreamScriptTurnPayload['videoPayload'] | undefined;

      if (stagedVideo) {
        let matId = stagedVideo.uploadedMaterialId;
        if (!matId) {
          const up = await api.uploadScriptMaterial(proj.id, {
            name: stagedVideo.fileName,
            mimeType: stagedVideo.mimeType,
            kind: 'video',
            meta: {
              durationSec: stagedVideo.durationSec,
              width: stagedVideo.width,
              height: stagedVideo.height,
              shotCount: stagedVideo.shots.length,
              coverage: stagedVideo.coverage,
            },
          });
          if (!isActiveRun()) return;
          matId = up.material.id;
          setStagedVideo((cur) => (cur ? { ...cur, uploadedMaterialId: matId } : cur));
        }
        materialIds.push(matId);
        // S02 (B04/B11)：已作为 subtitle 素材上传至 materialIds 的字幕不再在 videoPayload 重复拼接，避免多字幕翻倍送入模型
        videoPayload = {
          shots: stagedVideo.shots,
          wavBase64: stagedVideo.wavBase64,
          durationSec: stagedVideo.durationSec,
          coverage: stagedVideo.coverage,
          ...(stagedVideo.vadSegments.length ? { vadSegments: stagedVideo.vadSegments } : {}),
        };
      }

      if (stagedFiles.length > 0) {
        const updatedFiles: StagedTextFile[] = [];
        let anyUploadedNew = false;
        for (const sf of stagedFiles) {
          if (sf.uploadedMaterialId) {
            materialIds.push(sf.uploadedMaterialId);
            updatedFiles.push(sf);
            continue;
          }
          const up: { material: ScriptMaterialItem } = await api.uploadScriptMaterial(proj.id, {
            name: sf.name,
            mimeType: sf.mimeType,
            kind: sf.kind,
            ...(sf.docxBase64 ? { docxBase64: sf.docxBase64 } : { textContent: sf.textContent ?? '' }),
          });
          if (!isActiveRun()) return;
          anyUploadedNew = true;
          materialIds.push(up.material.id);
          updatedFiles.push({ ...sf, uploadedMaterialId: up.material.id, charCount: up.material.charCount });
        }
        if (anyUploadedNew) setStagedFiles(updatedFiles);
      }

      if (!stagedVideo && stagedFiles.length === 0 && trimmedText) {
        const pastedSig = computeFullTextSignature(trimmedText);
        if (
          pastedMaterialCacheRef.current &&
          pastedMaterialCacheRef.current.projectId === proj.id &&
          pastedMaterialCacheRef.current.textSig === pastedSig
        ) {
          materialIds.push(pastedMaterialCacheRef.current.materialId);
        } else {
          const pasted = await api.uploadScriptMaterial(proj.id, {
            name: `${tool.title} · 粘贴原文.txt`,
            mimeType: 'text/plain',
            kind: 'document',
            textContent: trimmedText,
          });
          if (!isActiveRun()) return;
          pastedMaterialCacheRef.current = {
            projectId: proj.id,
            textSig: pastedSig,
            materialId: pasted.material.id,
          };
          materialIds.push(pasted.material.id);
        }
      }

      const instructionNotes = [
        stagedVideo || stagedFiles.length > 0 ? trimmedText : '',
        trimmedExtra,
      ]
        .filter(Boolean)
        .join('\n')
        .trim();

      const mainAgent: MainAgentId = stagedVideo ? 'teardown' : (tool.defaultMainAgent ?? 'gm3-1');
      const skillOverlays: SkillOverlayId[] = tool.defaultSkillOverlays ? [...tool.defaultSkillOverlays] : [];

      let taskType: ScriptTaskType = tool.defaultTaskType ?? 'chat';
      if (stagedVideo) {
        taskType = 'video_teardown';
      } else if (isBreakdown) {
        taskType = 'text_teardown';
      } else if (isScoring) {
        taskType = 'deep_scoring';
      } else if (isNovel) {
        taskType = novelOutputMode === 'outline' ? 'novel_breakdown' : 'batch_episodes';
      } else if (isTranslate) {
        const sentSources = [
          ...stagedFiles.map((f) => (f.textContent ?? '').trim()),
          ...(stagedFiles.length === 0 && trimmedText ? [trimmedText] : []),
          ...(instructionNotes ? [instructionNotes] : []),
        ].filter((s) => s.length > 0);
        const epSet = new Set<number>();
        let multiChap = false;
        for (const s of sentSources) {
          const st = analyzeScriptManuscript(s).stats;
          for (const ep of st.episodes) epSet.add(ep.episodeNumber);
          if (st.episodes.length === 0 && splitManuscriptIntoChapters(s).length >= 2) {
            multiChap = true;
          }
        }
        const uniqueJoinedLength = Array.from(new Set(sentSources)).join('\n\n').length;
        taskType = epSet.size >= 2 || multiChap || uniqueJoinedLength > 5500 ? 'multi_translate' : 'single_translate';
      }

      if (effectiveChapterWindow) {
        setSelectedStartChapter(effectiveChapterWindow.startChapter);
        setSelectedEndChapter(effectiveChapterWindow.endChapter);
      }

      const translationConfig: TranslationConfig | undefined = isTranslate
        ? {
            targetMarket,
            scriptLanguage: '简体中文',
            dialogueLanguage: targetLang,
            promptLanguage: '英语',
            ...(activeCustomGlossary.length ? { customGlossary: activeCustomGlossary } : {}),
          }
        : undefined;

      await executeLockedToolStream({
        logicalOpSig,
        reqEpoch,
        ctrl,
        isActiveRun,
        proj,
        sessionId,
        initialTaskType: taskType,
        fallbackSaveTitle: `${tool.title} · ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`,
        fallbackSaveKind: isNovel ? (novelOutputMode === 'outline' ? 'outline' : 'script') : 'analysis',
        basePayload: {
          prompt: instructionNotes,
          isAutoPrompt: !instructionNotes,
          mainAgent: isNovel && taskType === 'batch_episodes' ? 'gm3-1' : mainAgent,
          skillOverlays,
          modelKey: selectedModelKey || undefined,
          materialIds,
          ...(effectiveChapterWindow ? { chapterWindow: effectiveChapterWindow } : {}),
          ...(carryBibleIds ? { carryBibleIds } : {}),
          ...(isNovel ? { sourceSignature: runSourceSig, preferredSaveKind: novelOutputMode === 'outline' ? 'outline' : 'script' } : {}),
          ...(isScoring ? { scoringGenreTrack } : {}),
          translationConfig,
          videoPayload,
        },
        onTurnSucceeded: ({ doc, chapterCoverage }) => {
          if (isNovel) {
            const coveredEnd =
              chapterCoverage?.endChapter ?? effectiveChapterWindow?.endChapter ?? 1;
            const totalCh = chapterCoverage?.totalChapters ?? novelPlan?.chapters.length ?? 1;
            const nextCh =
              chapterCoverage && 'nextChapter' in chapterCoverage
                ? (chapterCoverage.nextChapter ?? null)
                : coveredEnd < totalCh
                  ? coveredEnd + 1
                  : null;
            const nextOff = chapterCoverage?.nextOffset ?? 0;
            const docMeta = parseJsonOrNull<ManuscriptExtraMeta>(doc?.structuredJson);
            const extractedIds = docMeta?.extractedBibleIds ?? [];
            setSelectedSyncBibleIds(extractedIds);
            setCompletedNovelProgress({
              sourceSig: runSourceSig,
              mode: runNovelMode,
              endChapter: coveredEnd,
              nextChapter: nextCh,
              nextOffset: nextOff,
            });
          }
        },
      });
    } catch (err) {
      if (mountedRef.current && reqEpoch === getApiAuthEpoch() && !ctrl.signal.aborted) {
        setErrorNotice(err instanceof Error ? err.message : '准备资料失败，请重试');
      }
    } finally {
      if (runSeqRef.current === myRunSeq) {
        runningLockRef.current = false;
        abortRef.current = null;
        if (mountedRef.current) {
          setRunning(false);
          setStreamingText('');
          setStageMsg('');
        }
      }
    }
  };

  // 过滤出当前工具对应的结果文档列表（排除内部自动存档的评分源稿，完整保留优化剧本稿，B05）
  const resultDocs = useMemo(
    () =>
      documents.filter((d) => {
        if (isScoring) {
          if (d.kind === 'scoring') return true;
          if (d.kind === 'script') {
            const meta = parseJsonOrNull<ManuscriptExtraMeta>(d.structuredJson);
            return !meta?.internalScoringSource;
          }
          return false;
        }
        if (isBreakdown) return d.kind === 'teardown';
        if (isTranslate) return d.kind === 'translation';
        return true;
      }),
    [documents, isBreakdown, isScoring, isTranslate],
  );

  const activeDoc = useMemo(
    () => resultDocs.find((d) => d.id === selectedDocId) ?? resultDocs[0] ?? null,
    [resultDocs, selectedDocId],
  );

  // S02：按稿件 ID 记录在途与失败状态，按需加载超过首屏 12 份缓存上限的历史报告正文（失败绝不自动死循环重试，仅在切换或手动点击重试时重拉）
  const loadDocumentDetailById = useCallback(
    (docId: string, isPrimaryActive: boolean, forceRetry = false) => {
      if (!docId || inflightDocLoadIdsRef.current.has(docId)) return;
      if (!forceRetry && failedDocLoadById[docId]) return;
      const reqEpoch = getApiAuthEpoch();
      inflightDocLoadIdsRef.current.add(docId);
      if (forceRetry) {
        setFailedDocLoadById((prev) => {
          const next = { ...prev };
          delete next[docId];
          return next;
        });
      }
      if (isPrimaryActive) setLoadingDocBody(true);
      void api
        .getScriptDocument(docId)
        .then((res) => {
          if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
          setFailedDocLoadById((prev) => {
            if (!prev[docId]) return prev;
            const next = { ...prev };
            delete next[docId];
            return next;
          });
          setDocuments((prev) => prev.map((d) => (d.id === res.document.id ? res.document : d)));
        })
        .catch((err) => {
          if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
          setFailedDocLoadById((prev) => ({
            ...prev,
            [docId]: err instanceof Error ? err.message : '读取历史稿件全文失败',
          }));
        })
        .finally(() => {
          inflightDocLoadIdsRef.current.delete(docId);
          if (isPrimaryActive && mountedRef.current) setLoadingDocBody(false);
        });
    },
    [failedDocLoadById],
  );

  useEffect(() => {
    if (!activeDoc || activeDoc.contentLoaded !== false) return;
    loadDocumentDetailById(activeDoc.id, true, false);
  }, [activeDoc, loadDocumentDetailById]);

  const teardownReport = useMemo(
    () => (activeDoc?.kind === 'teardown' ? parseJsonOrNull<TeardownReport>(activeDoc.structuredJson) : null),
    [activeDoc],
  );
  const scoringReport = useMemo(
    () =>
      activeDoc?.kind === 'scoring'
        ? parseJsonOrNull<ScoringReport & { sourceDocumentId?: string | null }>(activeDoc.structuredJson)
        : null,
    [activeDoc],
  );
  const translationReport = useMemo(
    () => (activeDoc?.kind === 'translation' ? parseJsonOrNull<TranslationReport>(activeDoc.structuredJson) : null),
    [activeDoc],
  );

  const scoringSourceDoc = useMemo(() => {
    if (!scoringReport?.sourceDocumentId) return null;
    return documents.find((d) => d.id === scoringReport.sourceDocumentId) ?? null;
  }, [documents, scoringReport?.sourceDocumentId]);

  useEffect(() => {
    if (!scoringSourceDoc || scoringSourceDoc.contentLoaded !== false) return;
    loadDocumentDetailById(scoringSourceDoc.id, false, false);
  }, [loadDocumentDetailById, scoringSourceDoc]);

  // 评分：按报告全部修改建议与套话清单一键重写优化剧本稿（同步加锁、优先查账、显式传空 materialIds 隔离其他原稿，B02 & B05）
  const handleGenerateOptimizedScriptFromScore = async () => {
    if (!activeDoc || !scoringReport || !scoringSourceDoc || runningLockRef.current || running || readingFiles || syncingAssets) {
      return;
    }

    const logicalOpSig = JSON.stringify([
      'optimize',
      tool.id,
      activeDoc.id,
      scoringSourceDoc.id,
      scoringSourceDoc.version,
      selectedModelKey,
    ]);

    runningLockRef.current = true;
    const myRunSeq = ++runSeqRef.current;
    const reqEpoch = getApiAuthEpoch();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const isActiveRun = () =>
      mountedRef.current &&
      reqEpoch === getApiAuthEpoch() &&
      runSeqRef.current === myRunSeq &&
      !ctrl.signal.aborted;

    setErrorNotice('');
    setLastBillingNote('');
    setUnsavedRecoveryText('');
    setViewingSourceDocId(null);
    setEditingText(null);
    setRunning(true);
    setStreamingText('');
    setStageMsg('正在按五维修改建议与去套话清单重写优化稿…');

    try {
      if (unresolvedTaskRef.current && unresolvedTaskRef.current.logicalOpSig === logicalOpSig) {
        const checkAction = await reconcileUnresolvedSnapshot(unresolvedTaskRef.current, reqEpoch, isActiveRun);
        if (checkAction === 'done' || !isActiveRun()) return;
      }

      const ready = await ensureToolSession();
      if (!ready || !isActiveRun()) return;

      const fixList = scoringReport.dimensions
        .map(
          (d, i) =>
            `${i + 1}. 【${d.dimension}${d.episodeScene ? ` · ${d.episodeScene}` : ''}】问题：${d.issue} → 改法：${d.fixSuggestion}`,
        )
        .join('\n');
      const slopList = (scoringReport.healthMetrics?.slopHits ?? [])
        .slice(0, 10)
        .map((h) => `「${h.phrase}」（${h.episodeScene}）`)
        .join('、');

      const cleanSourceTitle = cleanToolArchivePrefix(scoringSourceDoc.title) || '待评剧本';
      const preferredTitle = `${cleanSourceTitle} · 优化稿`;
      const rewritePrompt = [
        `请仅基于当前指定工作稿件《${scoringSourceDoc.title}》，严格落实以下五维审稿修改建议${slopList ? `并彻底剔除这些机器套话（${slopList}）` : ''}，直接输出完整可拍的优化版标准分场剧本：`,
        fixList,
      ].join('\n');

      await executeLockedToolStream({
        logicalOpSig,
        reqEpoch,
        ctrl,
        isActiveRun,
        proj: ready.project,
        sessionId: activeDoc.sessionId || ready.sessionId,
        initialTaskType: 'polish',
        fallbackSaveTitle: preferredTitle,
        fallbackSaveKind: 'script',
        basePayload: {
          prompt: rewritePrompt,
          isAutoPrompt: true,
          mainAgent: 'gm3-1',
          skillOverlays: ['humanize'],
          modelKey: selectedModelKey || undefined,
          materialIds: [],
          targetDocumentId: scoringSourceDoc.id,
          preferredSaveTitle: preferredTitle,
          preferredSaveKind: 'script',
        },
        onTurnSucceeded: ({ doc }) => {
          if (doc) {
            onToast('已生成优化版剧本稿，可在右上角历史结果中随时切回评分报告');
          }
        },
      });
    } catch (err) {
      if (mountedRef.current && reqEpoch === getApiAuthEpoch() && !ctrl.signal.aborted) {
        setErrorNotice(err instanceof Error ? err.message : '生成优化稿失败，请重试');
      }
    } finally {
      if (runSeqRef.current === myRunSeq) {
        runningLockRef.current = false;
        abortRef.current = null;
        if (mountedRef.current) {
          setRunning(false);
          setStreamingText('');
          setStageMsg('');
        }
      }
    }
  };

  // 小说转剧本：仅展示当前选中改编文稿所绑定的提取设定，按该文稿所属作品签名更新续写设定，绝不污染另一部书（B08）
  const activeDocMeta = useMemo(
    () => parseJsonOrNull<ManuscriptExtraMeta>(activeDoc?.structuredJson),
    [activeDoc?.structuredJson],
  );

  const extractableVisualBible = useMemo(() => {
    const boundIds = activeDocMeta?.extractedBibleIds;
    if (!boundIds || boundIds.length === 0) return [];
    const boundSet = new Set(boundIds);
    return bibleItems.filter(
      (b) => boundSet.has(b.id) && b.status !== 'rejected' && ['character', 'scene', 'key_item'].includes(b.category),
    );
  }, [activeDocMeta?.extractedBibleIds, bibleItems]);

  useEffect(() => {
    setSelectedSyncBibleIds(extractableVisualBible.map((b) => b.id));
  }, [activeDoc?.id, extractableVisualBible.length]);

  const handleSyncNovelAssetsToLibrary = async () => {
    if (!backingProject || running || syncingAssets || selectedSyncBibleIds.length === 0) return;
    const reqEpoch = getApiAuthEpoch();
    const docOwnerSourceSig = activeDocMeta?.sourceSignature || '';
    setSyncingAssets(true);
    try {
      const expectedUpdatedAtById: Record<string, number> = {};
      for (const item of extractableVisualBible) {
        if (selectedSyncBibleIds.includes(item.id)) {
          expectedUpdatedAtById[item.id] = item.updatedAt;
        }
      }
      const synced = await api.syncScriptAssets(backingProject.id, {
        bibleIds: selectedSyncBibleIds,
        confirmProposed: true,
        expectedUpdatedAtById,
      });
      if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
      setBibleItems(synced.bible);
      onProjectUpdated(synced.project);
      onAssetsUpdated?.(synced.assets);
      if (docOwnerSourceSig) {
        setConfirmedBibleIdsBySource((prev) => ({
          ...prev,
          [docOwnerSourceSig]: Array.from(new Set([...(prev[docOwnerSourceSig] ?? []), ...selectedSyncBibleIds])),
        }));
      }
      onToast(synced.summaryText || '已保存所选人物与场景设定到「我的资产」');
    } catch (err) {
      if (mountedRef.current && reqEpoch === getApiAuthEpoch()) {
        onToast(err instanceof ApiError ? err.message : '保存到我的资产失败');
      }
    } finally {
      if (mountedRef.current) setSyncingAssets(false);
    }
  };

  // B07：仅当「当前原稿签名 + 输出模式」已有成功交稿记录且 nextChapter 非空（含超长单章的章内偏移续读）时计算下一批
  const nextNovelBatch = useMemo(() => {
    if (!isNovel || !novelPlan || novelPlan.chapters.length === 0) return null;
    if (
      !completedNovelProgress ||
      completedNovelProgress.sourceSig !== currentSourceSig ||
      completedNovelProgress.mode !== novelOutputMode ||
      completedNovelProgress.nextChapter === null
    ) {
      return null;
    }
    const nextStart = completedNovelProgress.nextChapter;
    if (nextStart > novelPlan.chapters.length) return null;
    if (completedNovelProgress.nextOffset > 0) {
      return {
        startChapter: nextStart,
        endChapter: nextStart,
        startOffset: completedNovelProgress.nextOffset,
        isContinuation: true,
      };
    }
    const matchedBatch = novelPlan.batches.find(
      (b) => nextStart >= b.startChapter && nextStart <= b.endChapter,
    );
    const desiredEnd = matchedBatch
      ? Math.max(nextStart, matchedBatch.endChapter)
      : Math.min(novelPlan.chapters.length, nextStart + 2);
    return {
      startChapter: nextStart,
      endChapter: clampEndChapterByBudget(nextStart, desiredEnd),
      startOffset: 0,
      isContinuation: false,
    };
  }, [clampEndChapterByBudget, completedNovelProgress, currentSourceSig, isNovel, novelOutputMode, novelPlan]);

  const displayedManuscriptDoc = viewingSourceDocId
    ? (documents.find((d) => d.id === viewingSourceDocId) ?? activeDoc)
    : activeDoc;

  const renderedBlocks = useMemo(
    () => analyzeScriptManuscript(displayedManuscriptDoc?.content ?? '').blocks,
    [displayedManuscriptDoc?.content],
  );

  const handleSaveManualEdit = async () => {
    if (!backingProject || !activeDoc || editingText === null || !editingText.trim() || savingEdit) return;
    const reqEpoch = getApiAuthEpoch();
    setSavingEdit(true);
    try {
      const saved = await api.saveScriptDocument(backingProject.id, {
        title: activeDoc.title,
        kind: activeDoc.kind,
        content: editingText,
        sessionId: activeSessionId || null,
      });
      if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
      onProjectUpdated(saved.project);
      setDocuments((prev) => [saved.document, ...prev.filter((d) => d.id !== saved.document.id)]);
      setSelectedDocId(saved.document.id);
      setEditingText(null);
      onToast(`已保存第 ${saved.document.version} 版`);
    } catch (err) {
      if (mountedRef.current && reqEpoch === getApiAuthEpoch()) {
        onToast(err instanceof ApiError ? err.message : '保存失败');
      }
    } finally {
      if (mountedRef.current) setSavingEdit(false);
    }
  };

  const handlePushResultToCanvas = async () => {
    if (!backingProject || !activeDoc || pushingCanvas) return;
    const reqEpoch = getApiAuthEpoch();
    setPushingCanvas(true);
    try {
      const ensured = await api.ensureProjectCanvas(backingProject.id);
      if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
      const pushed = await api.pushScriptToCanvas(backingProject.id, {
        documentId: activeDoc.id,
        mode: 'append',
        flowId: ensured.flowId,
        expectedRevision: ensured.canvasRevision,
        ...(ensured.beeftvCanvasId ? { expectedBeeftvCanvasId: ensured.beeftvCanvasId } : {}),
        ...(typeof ensured.beeftvRevision === 'number' ? { expectedBeeftvRevision: ensured.beeftvRevision } : {}),
      });
      if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
      if (pushed.project) onProjectUpdated(pushed.project);
      onToast(pushed.summaryText);
      onOpenCanvasForProject(backingProject.id, pushed.canvasRevision);
    } catch (err) {
      if (mountedRef.current && reqEpoch === getApiAuthEpoch()) {
        onToast(err instanceof ApiError ? err.message : '写入画布失败');
      }
    } finally {
      if (mountedRef.current) setPushingCanvas(false);
    }
  };

  const jumpToSourceAnchor = (anchorId: string | null | undefined) => {
    if (!anchorId || !scoringSourceDoc) {
      onToast('该条为整体结构诊断，暂无单行定位');
      return;
    }
    setViewingSourceDocId(scoringSourceDoc.id);
    setHighlightedAnchorId(anchorId);
    window.setTimeout(() => {
      document.getElementById(`tool-anchor-${anchorId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 60);
  };

  const handleLocateQuote = (dim: ScoringDimensionItem) => {
    jumpToSourceAnchor(dim.matchedAnchorId);
  };

  const handleDownloadTeardownSrt = () => {
    if (!teardownReport || !activeDoc) return;
    const dialogueSrt = buildTeardownSrt(teardownReport.shots, 'dialogue_only');
    const finalSrt = dialogueSrt || buildTeardownSrt(teardownReport.shots, 'with_shot_notes');
    if (!finalSrt) {
      onToast('当前拉片结果暂无可导出的时间轴条目');
      return;
    }
    const baseName = (cleanToolArchivePrefix(activeDoc.title) || '拉片字幕').replace(/[\\/:*?"<>|]/g, '_');
    triggerTextDownload(`${baseName}.srt`, finalSrt, 'application/x-subrip;charset=utf-8');
    onToast('已导出 SRT 时间轴字幕文件');
  };

  // B10：严格使用译本持久化保存的已校验时间轴导出 SRT，绝不读取当前暂存区的其他附件
  const handleDownloadTranslatedSrt = () => {
    if (!translationReport || translationReport.lines.length === 0 || !activeDoc) return;
    const srt = buildTranslatedSrt(translationReport.lines, {
      bilingual: transViewMode !== 'target_only',
    });
    if (!srt) {
      onToast('当前译本暂无可导出的对白条目');
      return;
    }
    const suffix = transViewMode === 'target_only' ? translationReport.config.dialogueLanguage : '双语对照';
    const baseName = (cleanToolArchivePrefix(activeDoc.title) || '译本字幕').replace(/[\\/:*?"<>|]/g, '_');
    triggerTextDownload(`${baseName}_${suffix}.srt`, srt, 'application/x-subrip;charset=utf-8');
    onToast(
      translationReport.hasMatchedTimeline
        ? `已按原片真实时间轴导出${suffix} SRT 字幕`
        : `原稿无字幕时间码，已按台词长度生成估算时间轴${suffix} SRT`,
    );
  };

  const actionButtonText = isBreakdown
    ? '开始拉片'
    : isScoring
      ? '开始评分'
      : isNovel
        ? '开始改编'
        : isTranslate
          ? '开始翻译'
          : '开始质检';

  const cleanStreamingPreview = useMemo(
    () => streamingText.replace(/```studio-meta[\s\S]*$/i, '').trimEnd(),
    [streamingText],
  );

  const pureTargetTranslationText = useMemo(() => {
    if (!translationReport?.lines?.length) return activeDoc?.content ?? '';
    return translationReport.lines
      .map((l) => `${l.speaker ? `${l.speaker}: ` : ''}${l.localizedText}`)
      .join('\n\n');
  }, [activeDoc?.content, translationReport]);

  return (
    <div className="standalone-tool-shell view-enter">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={
          isBreakdown
            ? '.mp4,.mov,.webm,.txt,.md,.docx,.srt,.vtt,video/*'
            : '.txt,.md,.docx,.srt,.vtt'
        }
        style={{ display: 'none' }}
        onChange={(e) => void handleSelectFiles(e.target.files)}
      />

      {/* 顶部工具导航条 */}
      <header className="standalone-tool-header">
        <div className="standalone-tool-header-left">
          <button type="button" className="jubao-text-btn" onClick={onBack}>
            <ArrowLeft size={15} />
            <span>返回</span>
          </button>
          <span className="jubao-toolbar-divider" />
          <h1>{tool.title}</h1>
          <span className="standalone-tool-sub">{tool.description}</span>
        </div>

        <div className="standalone-tool-header-right">
          {textModels.length > 0 ? (
            <label className="jubao-model-select-wrap" title="选择模型">
              <span className="jubao-status-dot" />
              <select
                aria-label="选择模型"
                value={selectedModelKey}
                disabled={running}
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
            <button type="button" className="jubao-conn-pill is-warn" onClick={onOpenModelSettings}>
              <AlertCircle size={13} />
              <span>配置模型</span>
            </button>
          ) : null}

          {resultDocs.length > 1 && (
            <select
              aria-label="切换历史结果"
              className="jubao-mini-select"
              value={activeDoc?.id ?? ''}
              disabled={running}
              onChange={(e) => {
                setViewingSourceDocId(null);
                setEditingText(null);
                setSelectedDocId(e.target.value);
              }}
            >
              {resultDocs.map((doc, idx) => (
                <option key={doc.id} value={doc.id}>
                  {idx === 0 ? '最新 · ' : ''}
                  {doc.title}（V{doc.version}）
                </option>
              ))}
            </select>
          )}
        </div>
      </header>

      {/* 左右双栏主体（中间分隔条可自由拖拽） */}
      <div
        className={`standalone-tool-split ${draggingSplit ? 'is-resizing' : ''}`}
        style={{ '--tool-left-w': `${leftWidth}px` } as CSSProperties}
      >
        {/* 左栏：上传 / 粘贴输入 + 专属智能配置 + 一键执行 */}
        <aside className="standalone-tool-left">
          <div className="standalone-tool-left-scroll">
            <div className="standalone-upload-zone">
              <button
                type="button"
                className="standalone-drop-btn"
                disabled={running || readingFiles || syncingAssets}
                onClick={() => fileInputRef.current?.click()}
              >
                {readingFiles ? <Loader2 size={20} className="spin" /> : <Upload size={20} />}
                <strong>
                  {readingFiles
                    ? readingMsg || '正在读取文件…'
                    : isBreakdown
                      ? '上传原片视频（可配对 SRT 字幕）或剧本'
                      : isNovel
                        ? '上传小说文档'
                        : '上传剧本文档'}
                </strong>
                <small>
                  {isBreakdown
                    ? '支持 MP4 / MOV / WebM（自动切镜+声纹分角色）及 SRT / DOCX / TXT'
                    : '支持 DOCX / TXT / MD / SRT'}
                </small>
              </button>

              {(stagedVideo || stagedFiles.length > 0) && (
                <div className="jubao-attachment-chips standalone-file-chips">
                  {stagedVideo && (
                    <div className="jubao-attachment-chip is-video">
                      <Film size={13} />
                      <span>
                        {stagedVideo.fileName} · {stagedVideo.shots.length} 镜
                        {stagedVideo.speakerCount > 0 ? ` · ${stagedVideo.speakerCount} 声线` : ''}
                      </span>
                      <button
                        type="button"
                        aria-label="移除视频"
                        disabled={running}
                        onClick={() => setStagedVideo(null)}
                      >
                        <X size={13} />
                      </button>
                    </div>
                  )}
                  {stagedFiles.map((f) => (
                    <div key={f.uid} className="jubao-attachment-chip">
                      <FileText size={13} />
                      <span>
                        {f.name}
                        {isBreakdown && stagedVideo && f.kind === 'subtitle' ? '（配对时间轴）' : ''}
                      </span>
                      <button
                        type="button"
                        aria-label={`移除 ${f.name}`}
                        disabled={running}
                        onClick={() => setStagedFiles((prev) => prev.filter((x) => x.uid !== f.uid))}
                      >
                        <X size={13} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* 剧本评分：题材赛道动态量表 */}
            {isScoring && (
              <label className="standalone-field">
                <span>题材赛道（按赛道权重与毒点审稿）</span>
                <select
                  aria-label="题材赛道"
                  value={scoringGenreTrack}
                  disabled={running}
                  onChange={(e) => setScoringGenreTrack(e.target.value as ScoringGenreTrack)}
                >
                  {GENRE_TRACK_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {/* 剧本翻译：目标语种/地区 + 按语种隔离的译前术语锁定器 */}
            {isTranslate && (
              <>
                <div className="standalone-options-grid">
                  <label className="standalone-field">
                    <span>译入语言</span>
                    <select
                      value={targetLang}
                      disabled={running}
                      onChange={(e) => setTargetLang(e.target.value)}
                    >
                      {TARGET_LANGUAGES.map((l) => (
                        <option key={l} value={l}>
                          {l}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="standalone-field">
                    <span>目标地区</span>
                    <select
                      value={targetMarket}
                      disabled={running}
                      onChange={(e) => setTargetMarket(e.target.value)}
                    >
                      {TARGET_MARKETS.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                <div className="standalone-sub-card">
                  <div className="standalone-sub-card-head">
                    <strong>
                      锁定{targetLang}译名
                      {glossaryLocks.filter((g) => g.targetTerm.trim()).length > 0
                        ? `（已锁 ${glossaryLocks.filter((g) => g.targetTerm.trim()).length} 项）`
                        : ''}
                    </strong>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="jubao-text-btn is-accent"
                        disabled={running}
                        onClick={handleExtractGlossaryCandidates}
                      >
                        <Sparkles size={12} />
                        <span>提取人名</span>
                      </button>
                      <button
                        type="button"
                        className="jubao-text-btn"
                        disabled={running}
                        onClick={() => {
                          setGlossaryExpanded(true);
                          updateCurrentGlossaryLocks((prev) => [
                            ...prev,
                            { sourceTerm: '', targetTerm: '', category: '人名', locked: true },
                          ]);
                        }}
                      >
                        <Plus size={12} />
                        <span>添加</span>
                      </button>
                    </div>
                  </div>

                  {(glossaryExpanded || glossaryLocks.length > 0) && (
                    <div className="standalone-glossary-rows">
                      {glossaryLocks.map((item, idx) => (
                        <div key={idx} className="standalone-glossary-row">
                          <input
                            placeholder="原文（如：林默）"
                            value={item.sourceTerm}
                            disabled={running}
                            onChange={(e) => {
                              const v = e.target.value;
                              updateCurrentGlossaryLocks((prev) =>
                                prev.map((g, i) => (i === idx ? { ...g, sourceTerm: v } : g)),
                              );
                            }}
                          />
                          <span className="standalone-glossary-arrow">→</span>
                          <input
                            placeholder={`固定${targetLang}译名（留空自动）`}
                            value={item.targetTerm}
                            disabled={running}
                            onChange={(e) => {
                              const v = e.target.value;
                              updateCurrentGlossaryLocks((prev) =>
                                prev.map((g, i) => (i === idx ? { ...g, targetTerm: v } : g)),
                              );
                            }}
                          />
                          <button
                            type="button"
                            className="jubao-icon-btn"
                            aria-label="删除该术语"
                            disabled={running}
                            onClick={() =>
                              updateCurrentGlossaryLocks((prev) => prev.filter((_, i) => i !== idx))
                            }
                          >
                            <X size={12} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}

            {/* 小说转剧本：输出形式 + 长篇统一分章批次选择 */}
            {isNovel && (
              <>
                <div className="standalone-mode-pills" role="group" aria-label="改编输出形式">
                  <button
                    type="button"
                    className={novelOutputMode === 'script' ? 'is-on' : ''}
                    disabled={running}
                    onClick={() => setNovelOutputMode('script')}
                  >
                    标准分场剧本
                  </button>
                  <button
                    type="button"
                    className={novelOutputMode === 'outline' ? 'is-on' : ''}
                    disabled={running}
                    onClick={() => setNovelOutputMode('outline')}
                  >
                    分集改编细纲
                  </button>
                </div>

                {novelPlan && novelPlan.chapters.length > 1 && (
                  <div className="standalone-sub-card">
                    <div className="standalone-sub-card-head">
                      <strong>
                        已识别 {novelPlan.chapters.length} {novelPlan.isAutoSegmented ? '段' : '章'} · 分批防漏改编
                      </strong>
                      <small>跨批沿用已确认设定</small>
                    </div>

                    {novelPlan.batches.length > 1 && (
                      <div className="standalone-batch-chips">
                        {novelPlan.batches.slice(0, 8).map((b) => {
                          const cappedEnd = clampEndChapterByBudget(b.startChapter, b.endChapter);
                          const active =
                            selectedStartChapter === b.startChapter && selectedEndChapter === cappedEnd;
                          return (
                            <button
                              key={b.batchIndex}
                              type="button"
                              disabled={running}
                              className={`standalone-batch-chip ${active ? 'is-active' : ''}`}
                              onClick={() => {
                                setSelectedStartChapter(b.startChapter);
                                setSelectedEndChapter(cappedEnd);
                              }}
                            >
                              第{b.batchIndex}批（{b.startChapter}–{cappedEnd}
                              {novelPlan.isAutoSegmented ? '段' : '章'} · 约{b.suggestedEpisodes}集）
                            </button>
                          );
                        })}
                      </div>
                    )}

                    <div className="standalone-chapter-range-row">
                      <select
                        aria-label="起始章节"
                        value={selectedStartChapter}
                        disabled={running}
                        onChange={(e) => {
                          const nextS = Number(e.target.value);
                          setSelectedStartChapter(nextS);
                          setSelectedEndChapter((prevEnd) =>
                            clampEndChapterByBudget(nextS, Math.max(nextS, prevEnd)),
                          );
                        }}
                      >
                        {novelPlan.chapters.map((ch) => (
                          <option key={ch.chapter} value={ch.chapter}>
                            从：{ch.title.slice(0, 18)}
                          </option>
                        ))}
                      </select>
                      <select
                        aria-label="结束章节"
                        value={selectedEndChapter}
                        disabled={running}
                        onChange={(e) =>
                          setSelectedEndChapter(
                            clampEndChapterByBudget(selectedStartChapter, Number(e.target.value)),
                          )
                        }
                      >
                        {novelPlan.chapters
                          .filter(
                            (ch) =>
                              ch.chapter >= selectedStartChapter &&
                              ch.chapter <=
                                clampEndChapterByBudget(selectedStartChapter, novelPlan.chapters.length),
                          )
                          .map((ch) => (
                            <option key={ch.chapter} value={ch.chapter}>
                              至：{ch.title.slice(0, 18)}
                            </option>
                          ))}
                      </select>
                    </div>
                  </div>
                )}
              </>
            )}

            <label className="standalone-field is-grow">
              <span>{stagedVideo || stagedFiles.length > 0 ? '补充重点' : '直接粘贴原文'}</span>
              <textarea
                className="standalone-textarea"
                placeholder={
                  stagedVideo || stagedFiles.length > 0
                    ? '可补充关注重点，留空则直接开始…'
                    : tool.placeholder
                }
                disabled={running}
                value={rawInput}
                onChange={(e) => setRawInput(e.target.value)}
              />
            </label>

            {isNovel && stagedFiles.length === 0 && rawInput.trim().length > 0 && (
              <label className="standalone-field">
                <span>改编要求</span>
                <input
                  placeholder="如：改编为快节奏现代悬疑短剧，每集结尾留强钩子"
                  disabled={running}
                  value={extraRequirement}
                  onChange={(e) => setExtraRequirement(e.target.value)}
                />
              </label>
            )}
          </div>

          <div className="standalone-tool-left-foot">
            {running ? (
              <button
                type="button"
                className="standalone-run-btn is-stop"
                onClick={() => abortRef.current?.abort()}
              >
                <Square size={14} fill="currentColor" />
                <span>停止生成</span>
              </button>
            ) : (
              <button
                type="button"
                className="standalone-run-btn"
                disabled={
                  readingFiles ||
                  syncingAssets ||
                  (!stagedVideo && stagedFiles.length === 0 && !rawInput.trim())
                }
                onClick={() => void handleRunTool()}
              >
                <Play size={15} fill="currentColor" />
                <span>{actionButtonText}</span>
              </button>
            )}

            {lastBillingNote && <small className="standalone-billing-note">{lastBillingNote}</small>}
          </div>
        </aside>

        {/* 中间可拖拽分隔线 */}
        <div
          className={`standalone-split-handle ${draggingSplit ? 'is-dragging' : ''}`}
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="拖动调整输入与结果区域宽度"
          onPointerDown={handleSplitPointerDown}
        />

        {/* 右栏：结构化结果直出、视图切换与多格式导出 */}
        <main className="standalone-tool-right">
          {errorNotice && (
            <div className="jubao-inline-alert standalone-error-bar" role="alert">
              <span>{errorNotice}</span>
              <button type="button" className="jubao-icon-btn" aria-label="关闭" onClick={() => setErrorNotice('')}>
                <X size={13} />
              </button>
            </div>
          )}

          {running ? (
            <div className="standalone-result-scroll">
              <div className="jubao-thinking" role="status">
                <span className="jubao-thinking-dot" />
                <span>{stageMsg || '正在生成结果…'}</span>
              </div>
              {cleanStreamingPreview && <pre className="standalone-stream-pre">{cleanStreamingPreview}</pre>}
            </div>
          ) : loadingDocBody ? (
            <div className="standalone-empty-result">
              <Loader2 size={22} className="spin" />
              <p>正在加载历史报告全文…</p>
            </div>
          ) : activeDoc && activeDoc.contentLoaded === false && failedDocLoadById[activeDoc.id] ? (
            <div className="standalone-empty-result">
              <AlertCircle size={22} />
              <p>{failedDocLoadById[activeDoc.id]}</p>
              <button
                type="button"
                className="jubao-btn-primary is-compact"
                onClick={() => loadDocumentDetailById(activeDoc.id, true, true)}
              >
                <span>重试加载全文</span>
              </button>
            </div>
          ) : activeDoc ? (
            <>
              <div className="standalone-result-toolbar">
                <div className="standalone-result-meta">
                  {viewingSourceDocId ? (
                    <button
                      type="button"
                      className="jubao-text-btn is-accent"
                      onClick={() => setViewingSourceDocId(null)}
                    >
                      <ArrowLeft size={14} />
                      <span>返回评分报告</span>
                    </button>
                  ) : (
                    <>
                      <strong>{activeDoc.title}</strong>
                      <small>{activeDoc.stats.hanCharacters.toLocaleString('zh-CN')} 汉字</small>
                    </>
                  )}

                  {!viewingSourceDocId && activeDoc.kind === 'translation' && translationReport && (
                    <div className="standalone-view-tabs" role="tablist" aria-label="译本对照视图">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={transViewMode === 'bilingual'}
                        className={transViewMode === 'bilingual' ? 'is-on' : ''}
                        onClick={() => setTransViewMode('bilingual')}
                      >
                        双语对照
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={transViewMode === 'target_only'}
                        className={transViewMode === 'target_only' ? 'is-on' : ''}
                        onClick={() => setTransViewMode('target_only')}
                      >
                        纯译文稿
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={transViewMode === 'three_step'}
                        className={transViewMode === 'three_step' ? 'is-on' : ''}
                        onClick={() => setTransViewMode('three_step')}
                      >
                        三步润色解析
                      </button>
                    </div>
                  )}

                  {displayedManuscriptDoc &&
                    displayedManuscriptDoc.toc.length > 0 &&
                    !['teardown', 'scoring', 'translation'].includes(displayedManuscriptDoc.kind) &&
                    editingText === null && (
                      <select
                        aria-label="章节场次跳转"
                        className="jubao-mini-select"
                        defaultValue=""
                        onChange={(e) => {
                          const anchor = e.target.value;
                          if (!anchor) return;
                          setHighlightedAnchorId(anchor);
                          document
                            .getElementById(`tool-anchor-${anchor}`)
                            ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                        }}
                      >
                        <option value="">目录（{displayedManuscriptDoc.toc.length}）</option>
                        {displayedManuscriptDoc.toc.map((t) => (
                          <option key={t.anchorId} value={t.anchorId}>
                            {t.level === 'scene' ? `　${t.label}` : t.label}
                          </option>
                        ))}
                      </select>
                    )}
                </div>

                <div className="standalone-result-actions">
                  {!viewingSourceDocId && activeDoc.kind === 'scoring' && scoringReport && scoringSourceDoc && (
                    <button
                      type="button"
                      className="jubao-btn-secondary is-compact"
                      onClick={() => void handleGenerateOptimizedScriptFromScore()}
                    >
                      <Wand2 size={13} />
                      <span>按建议生成优化稿</span>
                    </button>
                  )}

                  {!viewingSourceDocId && isNovel && nextNovelBatch && editingText === null && (
                    <button
                      type="button"
                      className="jubao-btn-secondary is-compact"
                      disabled={syncingAssets}
                      onClick={() => void handleRunTool(nextNovelBatch)}
                    >
                      <Play size={12} fill="currentColor" />
                      <span>
                        {nextNovelBatch.isContinuation
                          ? `继续第 ${nextNovelBatch.startChapter} ${novelPlan?.isAutoSegmented ? '段' : '章'}剩余内容`
                          : `继续下一批（${nextNovelBatch.startChapter}–${nextNovelBatch.endChapter}${novelPlan?.isAutoSegmented ? '段' : '章'}）`}
                      </span>
                    </button>
                  )}

                  {!viewingSourceDocId && activeDoc.kind === 'teardown' && teardownReport && (
                    <>
                      {onStartNewDramaFromSkeleton && teardownReport.reusableSkeleton && (
                        <button
                          type="button"
                          className="jubao-btn-secondary is-compact"
                          disabled={startingSkeletonDrama}
                          onClick={async () => {
                            setStartingSkeletonDrama(true);
                            try {
                              const baseLabel =
                                cleanToolArchivePrefix(activeDoc.title) ||
                                stagedVideo?.fileName.replace(/\.[^.]+$/, '') ||
                                '参考样片';
                              await onStartNewDramaFromSkeleton(
                                [
                                  `【参考拉片钩子模型】${teardownReport.hookType}`,
                                  `【开场前3秒拆解】${teardownReport.goldenThreeSecReview}`,
                                  `【可复用反转骨架】${teardownReport.reusableSkeleton}`,
                                  `【集尾付费卡点】${teardownReport.payoffCliffhanger}`,
                                ].join('\n'),
                                baseLabel,
                              );
                            } finally {
                              if (mountedRef.current) setStartingSkeletonDrama(false);
                            }
                          }}
                        >
                          <Sparkles size={13} />
                          <span>套用骨架写新剧</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="jubao-btn-secondary is-compact"
                        onClick={handleDownloadTeardownSrt}
                      >
                        <Download size={13} />
                        <span>下载 SRT</span>
                      </button>
                    </>
                  )}

                  {!viewingSourceDocId &&
                    activeDoc.kind === 'translation' &&
                    translationReport &&
                    translationReport.lines.length > 0 && (
                      <button
                        type="button"
                        className="jubao-btn-secondary is-compact"
                        onClick={handleDownloadTranslatedSrt}
                      >
                        <Download size={13} />
                        <span>下载 SRT</span>
                      </button>
                    )}

                  {!viewingSourceDocId &&
                    !['teardown', 'scoring', 'translation'].includes(activeDoc.kind) &&
                    (editingText !== null ? (
                      <>
                        <button
                          type="button"
                          className="jubao-btn-primary is-compact"
                          disabled={savingEdit}
                          onClick={() => void handleSaveManualEdit()}
                        >
                          <Save size={13} />
                          <span>{savingEdit ? '保存中…' : '保存'}</span>
                        </button>
                        <button
                          type="button"
                          className="jubao-btn-secondary is-compact"
                          disabled={savingEdit}
                          onClick={() => setEditingText(null)}
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="jubao-btn-secondary is-compact"
                        onClick={() => setEditingText(activeDoc.content)}
                      >
                        <Edit3 size={13} />
                        <span>编辑</span>
                      </button>
                    ))}

                  {['script', 'outline', 'teardown'].includes(activeDoc.kind) && backingProject && (
                    <button
                      type="button"
                      className="jubao-btn-secondary is-compact"
                      disabled={pushingCanvas}
                      onClick={() => void handlePushResultToCanvas()}
                    >
                      <Layers3 size={13} />
                      <span>{pushingCanvas ? '写入中…' : '写入画布'}</span>
                      <ArrowUpRight size={12} />
                    </button>
                  )}

                  <button
                    type="button"
                    className="jubao-btn-secondary is-compact"
                    onClick={async () => {
                      try {
                        const copyBody =
                          activeDoc.kind === 'translation' && transViewMode === 'target_only'
                            ? pureTargetTranslationText
                            : activeDoc.content;
                        await navigator.clipboard.writeText(copyBody);
                        setCopied(true);
                        onToast(
                          activeDoc.kind === 'translation' && transViewMode === 'target_only'
                            ? '已复制纯译文稿'
                            : '已复制全文',
                        );
                        window.setTimeout(() => setCopied(false), 1800);
                      } catch {
                        // 忽略剪贴板限制
                      }
                    }}
                  >
                    {copied ? <Check size={13} /> : <Copy size={13} />}
                    <span>{copied ? '已复制' : '复制'}</span>
                  </button>

                  <a
                    className="jubao-btn-primary is-compact"
                    href={`/api/script/documents/${encodeURIComponent(activeDoc.id)}/docx`}
                    download
                  >
                    <Download size={13} />
                    <span>下载 Word</span>
                  </a>
                </div>
              </div>

              {unsavedRecoveryText && (
                <div className="standalone-error-bar" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <strong>待补存生成正文（可直接复制或重试存稿）</strong>
                    <div style={{ display: 'flex', gap: 6 }}>
                      {backingProject && (
                        <button
                          type="button"
                          className="jubao-btn-primary is-compact"
                          onClick={async () => {
                            try {
                              const saved = await api.saveScriptDocument(backingProject.id, {
                                title: `${tool.title} · 补存稿件`,
                                kind: isNovel ? (novelOutputMode === 'outline' ? 'outline' : 'script') : 'script',
                                content: unsavedRecoveryText,
                                sessionId: activeSessionId || null,
                              });
                              onProjectUpdated(saved.project);
                              setDocuments((prev) => [saved.document, ...prev.filter((d) => d.id !== saved.document.id)]);
                              setSelectedDocId(saved.document.id);
                              setUnsavedRecoveryText('');
                              setErrorNotice('');
                              onToast('已成功补存稿件');
                            } catch (e) {
                              onToast(e instanceof ApiError ? e.message : '补存仍未成功，请先复制备份');
                            }
                          }}
                        >
                          <span>重试存稿</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="jubao-btn-secondary is-compact"
                        onClick={() => {
                          void navigator.clipboard.writeText(unsavedRecoveryText).catch(() => {});
                          onToast('已复制待恢复正文');
                        }}
                      >
                        <span>复制正文</span>
                      </button>
                    </div>
                  </div>
                  <pre className="standalone-stream-pre" style={{ maxHeight: 220, overflow: 'auto' }}>
                    {unsavedRecoveryText}
                  </pre>
                </div>
              )}

              <div className="standalone-result-scroll">
                {editingText !== null ? (
                  <textarea
                    className="script-editor-textarea jubao-editor-area"
                    value={editingText}
                    onChange={(e) => setEditingText(e.target.value)}
                  />
                ) : !viewingSourceDocId && activeDoc.kind === 'scoring' && scoringReport ? (
                  <div className="standalone-result-content">
                    <div className="script-score-hero">
                      <div className="script-score-circle">
                        <strong>{scoringReport.overallScore}</strong>
                        <small>/ 100</small>
                      </div>
                      <div className="script-score-summary">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <span className="script-verdict-pill">{scoringReport.verdict}</span>
                          {scoringReport.detectedGenre && (
                            <span className="standalone-shot-tag">{scoringReport.detectedGenre}</span>
                          )}
                        </div>
                        <h3>{scoringReport.logline || activeDoc.title}</h3>
                        <p>{scoringReport.summary}</p>
                      </div>
                    </div>

                    {scoringReport.healthMetrics && (
                      <div className="standalone-health-panel">
                        <div className="standalone-health-metrics">
                          <div className="standalone-health-stat">
                            <small>客观文本体检</small>
                            <strong>{scoringReport.healthMetrics.healthScore100} / 100</strong>
                          </div>
                          <div className="standalone-health-stat">
                            <small>预估演出时长</small>
                            <strong>约 {scoringReport.healthMetrics.estimatedDurationSec} 秒</strong>
                          </div>
                          <div className="standalone-health-stat">
                            <small>动作 / 对白数</small>
                            <strong>
                              {scoringReport.healthMetrics.totalActions} 处 / {scoringReport.healthMetrics.totalDialogues} 句
                            </strong>
                          </div>
                          <div className="standalone-health-stat">
                            <small>最长单句台词</small>
                            <strong>{scoringReport.healthMetrics.maxDialogueChars} 汉字</strong>
                          </div>
                        </div>

                        {(scoringReport.healthMetrics.slopHits.length > 0 ||
                          scoringReport.healthMetrics.pacingAlerts.length > 0) && (
                          <div className="standalone-alert-pills">
                            {scoringReport.healthMetrics.slopHits.slice(0, 8).map((hit, idx) => (
                              <button
                                key={`slop-${idx}`}
                                type="button"
                                className="standalone-alert-pill is-slop"
                                title={`点击定位原稿：${hit.snippet}`}
                                onClick={() => jumpToSourceAnchor(hit.anchorId)}
                              >
                                <span>
                                  {hit.category} · {hit.episodeScene}「{hit.phrase}」
                                </span>
                              </button>
                            ))}
                            {scoringReport.healthMetrics.pacingAlerts.slice(0, 6).map((al, idx) => (
                              <button
                                key={`pace-${idx}`}
                                type="button"
                                className="standalone-alert-pill"
                                title="点击定位原稿对应位置"
                                onClick={() => jumpToSourceAnchor(al.anchorId)}
                              >
                                <span>
                                  {al.episodeScene} · {al.detail}
                                </span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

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
                          <div className="script-rubric-bar">
                            <span style={{ width: `${Math.min(100, (dim.score / 5) * 100)}%` }} />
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
                            <strong>修改建议：</strong>
                            {dim.fixSuggestion}
                          </p>
                          {Boolean(dim.matchedAnchorId && scoringSourceDoc) && (
                            <div className="script-rubric-actions">
                              <button
                                type="button"
                                className="jubao-btn-secondary is-compact"
                                onClick={() => handleLocateQuote(dim)}
                              >
                                <Eye size={13} />
                                <span>{dim.episodeScene || '原稿'} · 查看原句位置</span>
                              </button>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                ) : !viewingSourceDocId && activeDoc.kind === 'teardown' && teardownReport ? (
                  <div className="standalone-result-content">
                    <div className="script-teardown-hero">
                      <div>
                        <span className="script-kicker-tag">
                          前 3 秒钩子：{teardownReport.hookType || '开场悬念拆解'}
                        </span>
                        <h3>{activeDoc.title}</h3>
                        <p>{teardownReport.goldenThreeSecReview}</p>
                      </div>
                      <div className="script-teardown-metrics">
                        <div>
                          <small>镜头数</small>
                          <strong>{teardownReport.shots.length} 镜</strong>
                        </div>
                        <div>
                          <small>平均时长</small>
                          <strong>{Number(teardownReport.avgShotDurationSec || 0).toFixed(1)}s</strong>
                        </div>
                        {typeof teardownReport.coverage?.speakerCount === 'number' &&
                          teardownReport.coverage.speakerCount > 0 && (
                            <div>
                              <small>识别声线</small>
                              <strong>{teardownReport.coverage.speakerCount} 人</strong>
                            </div>
                          )}
                      </div>
                    </div>

                    {teardownReport.shots.length > 0 && (
                      <div className="script-emotion-ruler">
                        <div className="script-ruler-head">
                          <strong>情绪变化节拍（点击柱条定位镜头）</strong>
                          <small>1 平稳 → 5 爆发</small>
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
                                  .getElementById(`tool-shot-${shot.shotNumber}`)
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
                          id={`tool-shot-${shot.shotNumber}`}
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
                          {(shot.transitionType || shot.speakerHint) && (
                            <div className="standalone-shot-tags">
                              {shot.transitionType === 'fade' && (
                                <span className="standalone-shot-tag">渐隐转场</span>
                              )}
                              {shot.transitionType === 'hard_cut' && (
                                <span className="standalone-shot-tag">硬切</span>
                              )}
                              {shot.speakerHint && (
                                <span className="standalone-shot-tag is-speaker">{shot.speakerHint}</span>
                              )}
                            </div>
                          )}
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
                        <strong>集尾付费卡点：</strong>
                        <span>{teardownReport.payoffCliffhanger || '—'}</span>
                      </div>
                      <div>
                        <strong>可复用骨架：</strong>
                        <span>{teardownReport.reusableSkeleton || '—'}</span>
                      </div>
                    </div>
                  </div>
                ) : !viewingSourceDocId && activeDoc.kind === 'translation' && translationReport ? (
                  <div className="standalone-result-content">
                    {translationReport.glossary.length > 0 && (
                      <div className="script-glossary-box">
                        <h4>本稿术语与人名对照表</h4>
                        <div className="script-glossary-grid">
                          {translationReport.glossary.map((g, idx) => (
                            <div key={idx} className="script-glossary-chip">
                              <strong>
                                {g.sourceTerm} → {g.targetTerm}
                              </strong>
                              <small>{g.note || g.category}</small>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {transViewMode === 'three_step' && translationReport.culturalNotes.length > 0 && (
                      <div className="standalone-cultural-notes">
                        <h4>本土化语境与文化改写说明</h4>
                        <ul>
                          {translationReport.culturalNotes.map((note, idx) => (
                            <li key={idx}>{note}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {transViewMode === 'target_only' ? (
                      <pre className="standalone-stream-pre">{pureTargetTranslationText}</pre>
                    ) : translationReport.lines.length > 0 ? (
                      <>
                        <div className="standalone-billing-note" style={{ marginBottom: 10 }}>
                          {translationReport.hasMatchedTimeline
                            ? '时间轴依据：已绑定原字幕真实起止秒数校验口型时长与导出 SRT'
                            : '时间轴依据：当前原稿无匹配字幕时间码，口型时长与 SRT 导出按配音语速估算时间计算'}
                        </div>
                        <div className="script-bilingual-list">
                          {translationReport.lines.map((line, idx) => {
                            const realCueDuration =
                              typeof line.startSec === 'number' &&
                              typeof line.endSec === 'number' &&
                              line.endSec > line.startSec
                                ? line.endSec - line.startSec
                                : undefined;
                            const fit = evaluateTranslationLineFit(
                              line.sourceText,
                              line.localizedText,
                              translationReport.config.dialogueLanguage,
                              realCueDuration,
                            );
                            return (
                              <div key={idx} className="script-bilingual-row">
                                <div className="script-bi-col">
                                  {line.speaker && <strong>{line.speaker}</strong>}
                                  <p>{line.sourceText}</p>
                                  {transViewMode === 'three_step' && line.literalDraft && (
                                    <div className="standalone-literal-draft">直译底稿：{line.literalDraft}</div>
                                  )}
                                </div>
                                <div className="script-bi-col is-target">
                                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                                    {line.speaker ? <strong>{line.speaker}</strong> : <span />}
                                    <span className={`standalone-fit-tag is-${fit.status}`}>
                                      {realCueDuration ? fit.hint : `估算 · ${fit.hint}`}
                                    </span>
                                  </div>
                                  <p>{line.localizedText}</p>
                                  {line.lipSyncHint && <small>{line.lipSyncHint}</small>}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </>
                    ) : (
                      <pre className="standalone-stream-pre">{activeDoc.content}</pre>
                    )}
                  </div>
                ) : (
                  <div className="standalone-result-content">
                    {/* 小说转剧本：完整展示本稿绑定的全部提取设定（无数量截断，可逐项勾选并展示替换差异，B08） */}
                    {isNovel && !viewingSourceDocId && extractableVisualBible.length > 0 && (
                      <div className="standalone-asset-lock-bar">
                        <div className="standalone-asset-lock-head">
                          <div>
                            <strong>
                              本稿提取角色与场景设定（已选 {selectedSyncBibleIds.length} / {extractableVisualBible.length} 项）
                            </strong>
                          </div>
                          <div style={{ display: 'flex', gap: 8 }}>
                            <button
                              type="button"
                              className="jubao-btn-secondary is-compact"
                              disabled={syncingAssets || running || selectedSyncBibleIds.length === 0}
                              onClick={() => void handleSyncNovelAssetsToLibrary()}
                            >
                              <BookmarkCheck size={13} />
                              <span>{syncingAssets ? '保存中…' : '保存所选设定到我的资产'}</span>
                            </button>
                            {onOpenAssets && (
                              <button
                                type="button"
                                className="jubao-text-btn is-accent"
                                onClick={onOpenAssets}
                              >
                                <span>查看我的资产</span>
                                <ArrowUpRight size={12} />
                              </button>
                            )}
                          </div>
                        </div>
                        <div className="standalone-asset-cards">
                          {extractableVisualBible.map((b) => {
                            const checked = selectedSyncBibleIds.includes(b.id);
                            return (
                              <label
                                key={b.id}
                                className="standalone-asset-card"
                                style={{ cursor: 'pointer', opacity: checked ? 1 : 0.58 }}
                              >
                                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    disabled={syncingAssets || running}
                                    onChange={(e) => {
                                      const on = e.target.checked;
                                      setSelectedSyncBibleIds((prev) =>
                                        on ? Array.from(new Set([...prev, b.id])) : prev.filter((x) => x !== b.id),
                                      );
                                    }}
                                  />
                                  <strong>
                                    {b.category === 'character' ? '人物' : b.category === 'scene' ? '场景' : '道具'} · {b.name}
                                  </strong>
                                </div>
                                <span>{b.summary}</span>
                                {b.previousSummary && (
                                  <small style={{ color: '#fcd34d' }}>
                                    将更新原设定：{b.previousSummary.slice(0, 48)}
                                  </small>
                                )}
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    <article className="jubao-manuscript-blocks">
                      {renderedBlocks.map((b) => (
                        <div
                          key={b.anchorId}
                          id={`tool-anchor-${b.anchorId}`}
                          className={`script-block script-block-${b.kind} ${
                            highlightedAnchorId === b.anchorId ? 'is-ice-pinned' : ''
                          }`}
                        >
                          {b.kind === 'dialogue' && b.speaker ? (
                            <div className="script-dialogue-row">
                              <strong className="script-speaker">{b.speaker}</strong>
                              <span className="script-speech-body">
                                {b.stageDirection ? <em className="script-stage-dir">（{b.stageDirection}）</em> : null}
                                {b.dialogue}
                              </span>
                            </div>
                          ) : (
                            <div>{b.text}</div>
                          )}
                        </div>
                      ))}
                    </article>
                  </div>
                )}
              </div>
            </>
          ) : unsavedRecoveryText ? (
            <div className="standalone-result-scroll">
              <div className="standalone-error-bar" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <strong>待补存生成正文（可直接复制或重试存稿）</strong>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {backingProject && (
                      <button
                        type="button"
                        className="jubao-btn-primary is-compact"
                        onClick={async () => {
                          try {
                            const saved = await api.saveScriptDocument(backingProject.id, {
                              title: `${tool.title} · 补存稿件`,
                              kind: isNovel ? (novelOutputMode === 'outline' ? 'outline' : 'script') : 'script',
                              content: unsavedRecoveryText,
                              sessionId: activeSessionId || null,
                            });
                            onProjectUpdated(saved.project);
                            setDocuments((prev) => [saved.document, ...prev.filter((d) => d.id !== saved.document.id)]);
                            setSelectedDocId(saved.document.id);
                            setUnsavedRecoveryText('');
                            setErrorNotice('');
                            onToast('已成功补存稿件');
                          } catch (e) {
                            onToast(e instanceof ApiError ? e.message : '补存仍未成功，请先复制备份');
                          }
                        }}
                      >
                        <span>重试存稿</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="jubao-btn-secondary is-compact"
                      onClick={() => {
                        void navigator.clipboard.writeText(unsavedRecoveryText).catch(() => {});
                        onToast('已复制待恢复正文');
                      }}
                    >
                      <span>复制正文</span>
                    </button>
                  </div>
                </div>
                <pre className="standalone-stream-pre">{unsavedRecoveryText}</pre>
              </div>
            </div>
          ) : (
            <div className="standalone-empty-result">
              <div className="jubao-empty-illust" aria-hidden="true">
                <Sparkles size={26} />
              </div>
              <p>在左侧上传文件或粘贴原文后点击「{actionButtonText}」</p>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
