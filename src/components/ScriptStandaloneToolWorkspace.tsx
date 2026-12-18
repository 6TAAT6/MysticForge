/**
 * 玄机万构 · 独立专项剧本工具左右双栏工作台（剧本拉片 / 剧本评分 / 小说转剧本 / 剧本翻译 / 短剧质检）：
 * - 左栏：极简文件上传与原文粘贴区、按工具精简的必要参数、一键执行按钮（事前零积分标价，执行完成后静默记录消耗）；
 * - 右栏：直接呈现结构化结果（拉片分镜与情绪曲线、五维诊断评分与原句定位、标准分场改编剧本、双语对照译本），支持复制、Word 下载与写入画布；
 * - 中间分隔线支持鼠标自由拖拽调整左右栏宽度，两侧独立顺畅滚动。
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
  Save,
  Sparkles,
  Square,
  Upload,
  X,
} from 'lucide-react';
import { analyzeScriptManuscript, splitManuscriptIntoChapters } from '../../shared/script-manuscript-core';
import {
  resolveScriptTaskCreditCost,
  type MainAgentId,
  type ScoringDimensionItem,
  type ScoringReport,
  type ScriptDocumentRecord,
  type ScriptMaterialItem,
  type ScriptTaskType,
  type SkillOverlayId,
  type TeardownReport,
  type TranslationConfig,
  type TranslationReport,
  type VideoCoverageMeta,
  type VideoShotFrameInput,
} from '../../shared/script-types';
import type { ProjectRecord, UserProfile } from '../../shared/types';
import type { AgentToolItem } from '../config';
import {
  api,
  ApiError,
  getApiAuthEpoch,
  StreamDisconnectedError,
  streamScriptSessionTurn,
} from '../lib/api';
import { useAppVersion } from '../stores/version';
import { parseSubtitleCues, preprocessVideoForTeardown } from '../utils/videoTeardown';

const TARGET_LANGUAGES = ['英语', '西班牙语', '日语', '韩语', '印尼语', '泰语', '葡萄牙语', '阿拉伯语'] as const;
const TARGET_MARKETS = ['北美', '拉美', '日韩', '东南亚', '中东', '欧洲'] as const;

interface StagedVideoReady {
  fileName: string;
  mimeType: string;
  durationSec: number;
  width: number;
  height: number;
  shots: VideoShotFrameInput[];
  wavBase64: string | null;
  coverage: VideoCoverageMeta;
  uploadedMaterialId?: string;
}

interface StagedTextFile {
  uid: string;
  name: string;
  mimeType: string;
  kind: 'document' | 'subtitle';
  docxBase64?: string;
  textContent?: string;
  charCount: number;
  uploadedMaterialId?: string;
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
  onOpenCanvasForProject: (projectId: string) => void;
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
  const [selectedDocId, setSelectedDocId] = useState('');
  const [textModels, setTextModels] = useState<
    Array<{ key: string; label: string; providerName: string; protocol: string }>
  >([]);
  const [selectedModelKey, setSelectedModelKey] = useState('');

  // 左侧输入状态
  const [rawInput, setRawInput] = useState('');
  const [extraRequirement, setExtraRequirement] = useState('');
  const [stagedVideo, setStagedVideo] = useState<StagedVideoReady | null>(null);
  const [stagedFiles, setStagedFiles] = useState<StagedTextFile[]>([]);
  const [readingFiles, setReadingFiles] = useState(false);
  const [readingMsg, setReadingMsg] = useState('');

  // 翻译与小说改编精简选项
  const [targetLang, setTargetLang] = useState<string>('英语');
  const [targetMarket, setTargetMarket] = useState<string>('北美');
  const [novelOutputMode, setNovelOutputMode] = useState<'script' | 'outline'>('script');

  // 运行与结算后状态
  const [running, setRunning] = useState(false);
  const [streamingText, setStreamingText] = useState('');
  const [stageMsg, setStageMsg] = useState('');
  const [errorNotice, setErrorNotice] = useState('');
  const [lastBillingNote, setLastBillingNote] = useState('');
  const [copied, setCopied] = useState(false);
  const [pushingCanvas, setPushingCanvas] = useState(false);

  // 评分原句对照与改编手改状态
  const [viewingSourceDocId, setViewingSourceDocId] = useState<string | null>(null);
  const [highlightedAnchorId, setHighlightedAnchorId] = useState<string | null>(null);
  const [highlightedShotNumber, setHighlightedShotNumber] = useState<number | null>(null);
  const [editingText, setEditingText] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);

  // 左右栏拖拽宽度
  const [leftWidth, setLeftWidth] = useState<number>(() => {
    if (typeof window === 'undefined') return 410;
    const saved = Number(window.localStorage.getItem('mysticforge:standalone-tool-left-w'));
    return Number.isFinite(saved) && saved >= 300 && saved <= 660 ? saved : 410;
  });
  const [draggingSplit, setDraggingSplit] = useState(false);

  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);
  const fileAbortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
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

  // 热更新防中断保护
  useEffect(() => {
    return registerBeforeUpdateHook(async () => {
      if (running || readingFiles || savingEdit) {
        return {
          ok: false,
          reason: 'streaming',
          message: '当前工具正在生成或保存结果，请在完成后再点击更新。',
        };
      }
      return { ok: true };
    });
  }, [readingFiles, registerBeforeUpdateHook, running, savingEdit]);

  // 加载已有历史记录与可用文本模型列表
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

  const isBreakdown = tool.id === 'script-breakdown';
  const isScoring = tool.id === 'script-scoring';
  const isNovel = tool.id === 'novel-to-script';
  const isTranslate = tool.id === 'script-translate';

  // 本地读取所选文件（不提前建空项目、不自动触发执行）
  const handleSelectFiles = async (files: FileList | null) => {
    if (!files || files.length === 0 || readingFiles || running) return;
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
            coverage: pre.coverage,
          });
          continue;
        }

        if (lower.endsWith('.docx')) {
          setReadingMsg(`正在读取《${file.name}》…`);
          const buf = await file.arrayBuffer();
          ctrl.signal.throwIfAborted();
          addedText.push({
            uid: `f-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            name: file.name,
            mimeType: file.type || 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            kind: 'document',
            docxBase64: arrayBufferToBase64(buf),
            charCount: Math.max(1, Math.round(file.size / 3)),
          });
        } else {
          setReadingMsg(`正在读取《${file.name}》…`);
          const text = await file.text();
          ctrl.signal.throwIfAborted();
          const isSub = lower.endsWith('.srt') || lower.endsWith('.vtt');
          let normalized = text;
          if (isSub) {
            const cues = parseSubtitleCues(text);
            if (cues.length) {
              normalized = cues.map((c) => `[${c.startSec}s - ${c.endSec}s] ${c.text}`).join('\n');
            }
          }
          addedText.push({
            uid: `f-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            name: file.name,
            mimeType: file.type || 'text/plain',
            kind: isSub ? 'subtitle' : 'document',
            textContent: normalized,
            charCount: normalized.length,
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
      sessId = ws.activeSessionId;
      setActiveSessionId(sessId);
    }
    return { project: proj, sessionId: sessId };
  };

  const handleRunTool = async () => {
    if (running || readingFiles) return;
    const trimmedText = rawInput.trim();
    const trimmedExtra = extraRequirement.trim();
    if (!stagedVideo && stagedFiles.length === 0 && !trimmedText) {
      onToast('请先上传文件或粘贴原文内容');
      return;
    }

    const reqEpoch = getApiAuthEpoch();
    setErrorNotice('');
    setLastBillingNote('');
    setViewingSourceDocId(null);
    setEditingText(null);
    setRunning(true);
    setStreamingText('');
    setStageMsg('正在准备输入资料…');

    const ctrl = new AbortController();
    abortRef.current = ctrl;

    try {
      const ready = await ensureToolSession();
      if (!ready || ctrl.signal.aborted || reqEpoch !== getApiAuthEpoch()) return;
      const { project: proj, sessionId } = ready;

      const materialIds: string[] = [];
      let videoPayload:
        | {
            shots: VideoShotFrameInput[];
            wavBase64?: string | null;
            durationSec?: number;
            coverage?: VideoCoverageMeta;
          }
        | undefined;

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
          if (ctrl.signal.aborted || reqEpoch !== getApiAuthEpoch()) return;
          matId = up.material.id;
          setStagedVideo((cur) => (cur ? { ...cur, uploadedMaterialId: matId } : cur));
        }
        materialIds.push(matId);
        videoPayload = {
          shots: stagedVideo.shots,
          wavBase64: stagedVideo.wavBase64,
          durationSec: stagedVideo.durationSec,
          coverage: stagedVideo.coverage,
        };
      }

      if (stagedFiles.length > 0) {
        const updatedFiles: StagedTextFile[] = [];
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
          if (ctrl.signal.aborted || reqEpoch !== getApiAuthEpoch()) return;
          materialIds.push(up.material.id);
          updatedFiles.push({ ...sf, uploadedMaterialId: up.material.id, charCount: up.material.charCount });
        }
        setStagedFiles(updatedFiles);
      }

      // 若用户直接粘贴了原文（无文件上传），存为独立原稿素材以隔离剧本台词与指令（B09）
      if (!stagedVideo && stagedFiles.length === 0 && trimmedText) {
        const pasted = await api.uploadScriptMaterial(proj.id, {
          name: `${tool.title} · 粘贴原文.txt`,
          mimeType: 'text/plain',
          kind: 'document',
          textContent: trimmedText,
        });
        if (ctrl.signal.aborted || reqEpoch !== getApiAuthEpoch()) return;
        materialIds.push(pasted.material.id);
      }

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
        const checkSources = [
          ...stagedFiles.map((f) => f.textContent || ''),
          ...(stagedFiles.length === 0 && trimmedText ? [trimmedText] : []),
        ].filter(Boolean);
        const epSet = new Set<number>();
        let multiChap = false;
        for (const s of checkSources) {
          const st = analyzeScriptManuscript(s).stats;
          for (const ep of st.episodes) epSet.add(ep.episodeNumber);
          if (st.episodes.length === 0 && splitManuscriptIntoChapters(s).length >= 2) {
            multiChap = true;
          }
        }
        const totalChars =
          stagedFiles.reduce((a, b) => a + b.charCount, 0) + (stagedFiles.length === 0 ? trimmedText.length : 0);
        taskType = epSet.size >= 2 || multiChap || totalChars > 5500 ? 'multi_translate' : 'single_translate';
      }

      let cost: number = resolveScriptTaskCreditCost(taskType);
      if (user.credits < cost) {
        onToast('当前积分余额不足，请先查看账户积分');
        onOpenCredits();
        return;
      }

      const instructionNotes =
        (stagedVideo || stagedFiles.length > 0 ? trimmedText : '') +
        (trimmedExtra ? `${trimmedText && (stagedVideo || stagedFiles.length > 0) ? '\n' : ''}${trimmedExtra}` : '');

      const autoPrompt = stagedVideo
        ? `请结合原片视频《${stagedVideo.fileName}》（0–${stagedVideo.coverage.analyzedDurationSec}s）的关键帧与音轨，拆解开场前 3 秒钩子、逐镜台词、情绪变化曲线与付费卡点。${instructionNotes ? `\n补充关注：${instructionNotes}` : ''}`
        : isBreakdown
          ? `请拆解已提供剧本或字幕的开场前 3 秒钩子、逐场情绪变化曲线、集尾付费卡点与可复用反转骨架。${instructionNotes ? `\n补充关注：${instructionNotes}` : ''}`
          : isScoring
            ? `请对已提供的剧本按五个维度进行结构化深度评分，引用具体原句指出问题并给出可直接落地的改法。${instructionNotes ? `\n补充关注：${instructionNotes}` : ''}`
            : isNovel
              ? novelOutputMode === 'outline'
                ? `请拆解已提供的小说原文，提炼核心人物设定并输出结构清晰的分集短剧改编细纲。${instructionNotes ? `\n改编要求：${instructionNotes}` : ''}`
                : `请将已提供的小说原文直接改编为符合短剧拍摄规范的标准分场剧本（含集场号、人物表、△动作画面与强潜台词对白），并保存完整剧本正文。${instructionNotes ? `\n改编要求：${instructionNotes}` : ''}`
              : isTranslate
                ? `请先提取统一的人名与专有术语表，再将剧本按${targetMarket}观众习惯本土化翻译为地道${targetLang}，输出双语逐句对照译本。${instructionNotes ? `\n翻译要求：${instructionNotes}` : ''}`
                : `请逐场排查已提供剧本或字幕的平台合规风险原句，并给出保留戏剧张力的替换改法。${instructionNotes ? `\n补充说明：${instructionNotes}` : ''}`;

      const translationConfig: TranslationConfig | undefined = isTranslate
        ? {
            targetMarket,
            scriptLanguage: '简体中文',
            dialogueLanguage: targetLang,
            promptLanguage: '英语',
          }
        : undefined;

      setStageMsg(
        isScoring
          ? '正在按五个维度核对原句评分…'
          : stagedVideo
            ? '正在转写台词并拆解镜头…'
            : isTranslate
              ? `正在统一人名术语并译为${targetLang}…`
              : isNovel
                ? '正在改编标准剧本…'
                : '正在分析处理…',
      );

      const attemptStream = async (taskToRun: ScriptTaskType, allowUpgrade: boolean): Promise<void> => {
        cost = resolveScriptTaskCreditCost(taskToRun);
        const taskKey = `standalone-${tool.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        try {
          await streamScriptSessionTurn(
            sessionId,
            {
              prompt: autoPrompt,
              isAutoPrompt: !instructionNotes,
              taskType: taskToRun,
              mainAgent,
              skillOverlays,
              modelKey: selectedModelKey || undefined,
              materialIds,
              translationConfig,
              videoPayload,
              idempotencyKey: taskKey,
            },
            {
              onMeta: (meta) => {
                if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
                cost = meta.creditCost;
                onCreditsChanged(meta.credits);
              },
              onStage: (st) => {
                if (mountedRef.current && reqEpoch === getApiAuthEpoch()) setStageMsg(st.message);
              },
              onDelta: (delta) => {
                if (mountedRef.current && reqEpoch === getApiAuthEpoch()) {
                  setStageMsg('');
                  setStreamingText((prev) => prev + delta);
                }
              },
              onDone: (done) => {
                if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
                onCreditsChanged(done.credits);
                if (done.project) onProjectUpdated(done.project);
                setLastBillingNote(`本次已消耗 ${cost} 积分`);

                const added: ScriptDocumentRecord[] = [];
                if (done.document) added.push(done.document);
                if (done.sourceDocument) added.push(done.sourceDocument);

                if (added.length > 0) {
                  setDocuments((prev) => {
                    const ids = new Set(added.map((d) => d.id));
                    return [...added, ...prev.filter((d) => !ids.has(d.id))];
                  });
                  if (done.document) {
                    setSelectedDocId(done.document.id);
                  }
                } else if (done.assistantMessage?.content.trim()) {
                  // 若模型未显式附带文档块，自动把完整答复保存为可下载文档
                  void api
                    .saveScriptDocument(proj.id, {
                      title: `${tool.title} · ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`,
                      kind: isNovel ? (novelOutputMode === 'outline' ? 'outline' : 'script') : 'analysis',
                      content: done.assistantMessage.content.trim(),
                      sessionId,
                    })
                    .then((saved) => {
                      if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
                      onProjectUpdated(saved.project);
                      setDocuments((prev) => [saved.document, ...prev.filter((d) => d.id !== saved.document.id)]);
                      setSelectedDocId(saved.document.id);
                    })
                    .catch(() => {});
                }
              },
              onError: (errData) => {
                if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
                if (typeof errData.credits === 'number') onCreditsChanged(errData.credits);
                if (errData.refundedCredits) {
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
            const upTask = (err.latest as { requiredTaskType: ScriptTaskType }).requiredTaskType;
            if (user.credits >= resolveScriptTaskCreditCost(upTask)) {
              await attemptStream(upTask, false);
              return;
            }
          }
          if (err instanceof StreamDisconnectedError) {
            setErrorNotice('连接中断，正在核对结果…');
            const check = await api.getScriptTaskStatus(err.clientTaskKey);
            if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
            onCreditsChanged(check.credits);
            if (check.status === 'succeeded' && check.document) {
              setDocuments((prev) => [check.document!, ...prev.filter((d) => d.id !== check.document!.id)]);
              setSelectedDocId(check.document.id);
              setErrorNotice('');
              setLastBillingNote(`本次已消耗 ${check.creditCost || cost} 积分`);
              return;
            }
            if (check.status === 'failed') {
              setLastBillingNote(`已退回 ${check.creditCost || cost} 积分`);
              setErrorNotice(check.errorMessage || '连接中断，任务已中止');
              return;
            }
          }
          throw err;
        }
      };

      await attemptStream(taskType, true);
    } catch (err) {
      if (!mountedRef.current || reqEpoch !== getApiAuthEpoch() || ctrl.signal.aborted) return;
      setErrorNotice(err instanceof Error ? err.message : '执行失败，请稍后重试');
    } finally {
      if (mountedRef.current) {
        setRunning(false);
        setStreamingText('');
        setStageMsg('');
      }
      abortRef.current = null;
    }
  };

  // 过滤出当前工具对应的结果文档列表（排除内部保存的评分源稿）
  const resultDocs = useMemo(
    () =>
      documents.filter((d) => {
        if (isScoring) return d.kind === 'scoring';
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
      });
      if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
      if (pushed.project) onProjectUpdated(pushed.project);
      onToast(pushed.summaryText);
      onOpenCanvasForProject(backingProject.id);
    } catch (err) {
      if (mountedRef.current && reqEpoch === getApiAuthEpoch()) {
        onToast(err instanceof ApiError ? err.message : '写入画布失败');
      }
    } finally {
      if (mountedRef.current) setPushingCanvas(false);
    }
  };

  const handleLocateQuote = (dim: ScoringDimensionItem) => {
    if (!dim.matchedAnchorId || !scoringSourceDoc) {
      onToast('该条为整体结构诊断，暂无单行定位');
      return;
    }
    setViewingSourceDocId(scoringSourceDoc.id);
    setHighlightedAnchorId(dim.matchedAnchorId);
    window.setTimeout(() => {
      document
        .getElementById(`tool-anchor-${dim.matchedAnchorId}`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 60);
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

  return (
    <div className="standalone-tool-shell view-enter">
      <input
        ref={fileInputRef}
        type="file"
        multiple={!isBreakdown}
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
        {/* 左栏：上传 / 粘贴输入 + 必要选项 + 一键执行 */}
        <aside className="standalone-tool-left">
          <div className="standalone-tool-left-scroll">
            <div className="standalone-upload-zone">
              <button
                type="button"
                className="standalone-drop-btn"
                disabled={running || readingFiles}
                onClick={() => fileInputRef.current?.click()}
              >
                {readingFiles ? <Loader2 size={20} className="spin" /> : <Upload size={20} />}
                <strong>
                  {readingFiles
                    ? readingMsg || '正在读取文件…'
                    : isBreakdown
                      ? '上传原片视频或剧本文件'
                      : isNovel
                        ? '上传小说文档'
                        : '上传剧本文档'}
                </strong>
                <small>
                  {isBreakdown
                    ? '支持 MP4 / MOV / WebM / DOCX / TXT / SRT'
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
                      <span>{f.name}</span>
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

            {isTranslate && (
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
            )}

            {isNovel && (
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
            )}

            <label className="standalone-field is-grow">
              <span>{stagedVideo || stagedFiles.length > 0 ? '补充重点' : '直接粘贴原文'}</span>
              <textarea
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
                  placeholder="如：改编为 2 集现代悬疑短剧，每集结尾留钩子"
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
                disabled={readingFiles || (!stagedVideo && stagedFiles.length === 0 && !rawInput.trim())}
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

        {/* 右栏：结构化结果直出与下载 */}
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
                      <small>
                        {activeDoc.stats.hanCharacters.toLocaleString('zh-CN')} 汉字
                      </small>
                    </>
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
                        await navigator.clipboard.writeText(activeDoc.content);
                        setCopied(true);
                        onToast('已复制全文');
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
                        <span className="script-verdict-pill">{scoringReport.verdict}</span>
                        <h3>{scoringReport.logline || activeDoc.title}</h3>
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
                        <h4>统一术语与人名表</h4>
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
                      <pre className="standalone-stream-pre">{activeDoc.content}</pre>
                    )}
                  </div>
                ) : (
                  <article className="standalone-result-content jubao-manuscript-blocks">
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
                )}
              </div>
            </>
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
