/**
 * 玄机万构 · 剧本智能体沉浸创作工作台（A + B 融合优选版）：
 * - 左栏：可一键收起的创作会话、完整分集/成果稿件列表与可勾选排序的项目原稿窄轨；
 * - 中栏：大幅作品稿面（带 2px 冰青证据定位线、版本与集场目录跳转、确定性汉字/非空白字符统计、原生 Word 下载、拆分镜写入画布）
 *         及视频采样转写拉片、五维锚点评分、双语对照译本、防吃书设定库（按基线同步至我的资产）与常驻挂载的创作要求/备忘；
 * - 右栏：主编剧与可叠加手艺配置、流式共创对话、设定新增/变更确认卡、下一步动作建议卡、原片就绪确认卡与明码标价积分提交舱。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowUpRight,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Coins,
  Download,
  Edit3,
  Eye,
  FileText,
  Film,
  FolderPlus,
  Layers3,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  Save,
  Send,
  ShieldAlert,
  Sparkles,
  Upload,
  Wand2,
  X,
} from 'lucide-react';
import { analyzeScriptManuscript } from '../../shared/script-manuscript-core';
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
}

interface ScriptStudioWorkspaceProps {
  user: UserProfile;
  project: ProjectRecord;
  modelsVersion?: number;
  initialLaunch?: ScriptInitialLaunch | null;
  onConsumeInitialLaunch?: () => void;
  onBackToPortal: () => void;
  onRenameProject: () => void;
  onOpenCanvas: () => void;
  onOpenAssets: () => void;
  onOpenCredits: () => void;
  onOpenModelSettings: () => void;
  onCreditsChanged: (credits: number) => void;
  onProjectUpdated?: (project: ProjectRecord) => void;
  onAssetsUpdated?: (assets: AssetRecord[]) => void;
  onPrepareWriteCanvas?: () => Promise<{ ok: boolean; flowId?: string; expectedRevision?: number; message?: string }>;
  onFlushCanvasBeforeCommit?: () => Promise<{ ok: boolean; message?: string }>;
  onAfterWriteCanvas?: (info: { projectId: string; flowId: string; canvasRevision: number }) => void;
  addExitGuard?: (guard: () => Promise<boolean>) => () => void;
  addEmergencyDraftSaver?: (saver: () => EmergencyDraftSaveOutcome) => () => void;
  onToast: (message: string) => void;
  notesSlot?: ReactNode;
}

type CenterTab = 'manuscript' | 'teardown' | 'scoring' | 'translation' | 'bible' | 'requirements';
type MobilePane = 'rail' | 'stage' | 'chat';

const BIBLE_CATEGORY_LABELS: Record<StoryBibleCategory, string> = {
  character: '人物设定',
  scene: '核心场景',
  key_item: '关键道具',
  relationship: '人物关系',
  world_rule: '世界观与规则',
  timeline: '分集结尾状态',
};

const TARGET_LANGUAGES = ['英语', '西班牙语', '日语', '韩语', '印尼语', '泰语', '葡萄牙语', '阿拉伯语'] as const;
const TARGET_MARKETS = ['北美', '拉美', '日韩', '东南亚', '中东', '欧洲'] as const;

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

export function ScriptStudioWorkspace({
  user,
  project,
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
  const [mobilePane, setMobilePane] = useState<MobilePane>('stage');
  const [centerTab, setCenterTab] = useState<CenterTab>('manuscript');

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
  const [textModels, setTextModels] = useState<Array<{ key: string; label: string; providerName: string; protocol: string }>>([]);
  const [selectedModelKey, setSelectedModelKey] = useState('');

  // 当前会话能力选择
  const [mainAgent, setMainAgent] = useState<MainAgentId>('gm3-1');
  const [skillOverlays, setSkillOverlays] = useState<SkillOverlayId[]>([]);
  const [showOverlayMenu, setShowOverlayMenu] = useState(false);
  const [taskType, setTaskType] = useState<ScriptTaskType>('chat');
  const [translationConfig, setTranslationConfig] = useState<TranslationConfig>({
    targetMarket: '北美',
    scriptLanguage: '简体中文',
    dialogueLanguage: '英语',
    promptLanguage: '英语',
  });

  // 输入、流式生成、视频就绪暂存与文件预处理状态（上传绝不自动扣费，须点击明码标价按钮才提交）
  const [inputText, setInputText] = useState('');
  const [stagedVideo, setStagedVideo] = useState<StagedVideoReady | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [streamingText, setStreamingText] = useState('');
  const [stageMessage, setStageMessage] = useState('');
  const [refundNotice, setRefundNotice] = useState('');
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
    tab: CenterTab;
    reportDocId: string;
  } | null>(null);
  const [highlightedShotNumber, setHighlightedShotNumber] = useState<number | null>(null);

  // 绑定具体草稿身份、会话 ID、文档 ID 与修订号的手改状态，单飞串行保存杜绝并发覆盖（B07 / B08）
  const [editingDraft, setEditingDraft] = useState<ActiveEditingDraft | null>(null);
  const [savingDoc, setSavingDoc] = useState(false);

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

  // 稳定非标识属性的引用，避免消费 initialLaunch 或更新项目时间戳时意外触发工作台整页重载（B07）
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

  const isEditingDirty = Boolean(
    editingDraft && editingDraft.content !== editingDraft.originalContent && editingDraft.content.trim().length > 0,
  );

  // 实时将脏改稿备份到 sessionStorage，即使刷新或 401 也能精确按账号与项目恢复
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

  // 单飞串行保存绑定草稿；按草稿身份（draftUid）和修订号（rev）推进基线，旧回执绝不清理新输入（B07 / B08）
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
          // 若用户在请求期间已主动放弃或换了新的草稿身份，不触碰当前状态
          if (!latestDraft || latestDraft.draftUid !== snap.draftUid) {
            return { ok: true, latestDoc: res.document };
          }

          // 保存飞行期间用户继续输入了新字符：无缝把基线推进到刚保存的新版，保留增量文字继续编辑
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
            setEditingDraft(advancedDraft);
            if (notify) {
              onToastRef.current(`已保存第 ${res.document.version} 版，保留你刚继续输入的新改动`);
            }
            return { ok: false, latestDoc: res.document };
          }

          clearScriptDocDraft(user.id, project.id);
          editingDraftRef.current = null;
          setSelectedDocId(res.document.id);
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
          message: '剧本正在生成或处理素材，本次未更新，请在保存完成后再点「保存并更新」。',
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

        // 恢复可能因刷新或 401 暂存的剧本编辑草稿
        const recoveredDraft = readScriptDocDraft(user.id, project.id);
        if (recoveredDraft && recoveredDraft.content !== recoveredDraft.originalContent) {
          setSelectedDocId(recoveredDraft.docId);
          setCenterTab('manuscript');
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
        } else if (res.documents.length > 0) {
          setSelectedDocId(res.documents[0].id);
          const firstKind = res.documents[0].kind;
          if (firstKind === 'teardown') setCenterTab('teardown');
          else if (firstKind === 'scoring') setCenterTab('scoring');
          else if (firstKind === 'translation') setCenterTab('translation');
          else setCenterTab('manuscript');
        } else {
          setMobilePane('chat');
          // 兼容从首页输入框新建的 studio 项目：将简介预填为待发送输入，不自动扣费（S2）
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
          setSkillOverlays(activeSess.skillOverlays);
          const meta = MAIN_AGENT_CATALOG.find((a) => a.id === activeSess.mainAgent);
          if (meta) setTaskType(meta.defaultTaskType);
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

  // 管理员在弹窗中增删/启停平台模型或关闭弹窗后，保证刷新可选文本模型选择器（即使首次加载尚未完成也不会丢失信号，S1）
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

  const handleSelectDocument = useCallback(
    async (doc: ScriptDocumentRecord, nextTab?: CenterTab) => {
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
      const targetTab =
        nextTab ??
        (doc.kind === 'teardown'
          ? 'teardown'
          : doc.kind === 'scoring'
            ? 'scoring'
            : doc.kind === 'translation'
              ? 'translation'
              : 'manuscript');
      setCenterTab(targetTab);
      setMobilePane('stage');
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

  // 根据主编剧切换自动同步合理的默认任务计费档位
  const handleSelectMainAgent = async (nextAgent: MainAgentId) => {
    setMainAgent(nextAgent);
    const meta = MAIN_AGENT_CATALOG.find((a) => a.id === nextAgent);
    if (meta) {
      setTaskType(stagedVideo && nextAgent === 'teardown' ? 'video_teardown' : meta.defaultTaskType);
    }
    if (activeSessionId) {
      const reqEpoch = getApiAuthEpoch();
      const sessEpoch = sessionEpochRef.current;
      try {
        const res = await api.updateScriptSession(activeSessionId, { mainAgent: nextAgent });
        if (!mountedRef.current || reqEpoch !== getApiAuthEpoch() || sessEpoch !== sessionEpochRef.current) return;
        setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
      } catch {
        // 下次发送时也会携带最新配置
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

  const selectedDoc = useMemo(
    () => documents.find((d) => d.id === selectedDocId) ?? documents[0] ?? null,
    [documents, selectedDocId],
  );

  const latestScriptDoc = useMemo(
    () => documents.find((d) => d.kind === 'script' || d.kind === 'outline') ?? null,
    [documents],
  );

  // 专项报告严格优先展示用户当前点选的该类历史版本，而非永远写死最新一版（B10）
  const activeTeardownDoc = useMemo(
    () => (selectedDoc?.kind === 'teardown' ? selectedDoc : (documents.find((d) => d.kind === 'teardown') ?? null)),
    [documents, selectedDoc],
  );
  const activeScoringDoc = useMemo(
    () => (selectedDoc?.kind === 'scoring' ? selectedDoc : (documents.find((d) => d.kind === 'scoring') ?? null)),
    [documents, selectedDoc],
  );
  const activeTranslationDoc = useMemo(
    () => (selectedDoc?.kind === 'translation' ? selectedDoc : (documents.find((d) => d.kind === 'translation') ?? null)),
    [documents, selectedDoc],
  );

  const teardownReport = useMemo(
    () => parseJsonOrNull<TeardownReport>(activeTeardownDoc?.structuredJson),
    [activeTeardownDoc],
  );
  const scoringReport = useMemo(
    () => parseJsonOrNull<ScoringReport & { sourceDocumentId?: string | null }>(activeScoringDoc?.structuredJson),
    [activeScoringDoc],
  );
  const translationReport = useMemo(
    () => parseJsonOrNull<TranslationReport>(activeTranslationDoc?.structuredJson),
    [activeTranslationDoc],
  );

  const scoringSourceDoc = useMemo(() => {
    if (!scoringReport?.sourceDocumentId) return null;
    return documents.find((d) => d.id === scoringReport.sourceDocumentId) ?? null;
  }, [documents, scoringReport?.sourceDocumentId]);

  const manuscriptDocForView = useMemo(() => {
    if (selectedDoc && !['teardown', 'scoring', 'translation'].includes(selectedDoc.kind)) {
      return selectedDoc;
    }
    return latestScriptDoc;
  }, [latestScriptDoc, selectedDoc]);

  const sameTitleVersions = useMemo(() => {
    if (!manuscriptDocForView) return [];
    return documents
      .filter((d) => d.title === manuscriptDocForView.title && d.kind === manuscriptDocForView.kind)
      .sort((a, b) => b.version - a.version);
  }, [documents, manuscriptDocForView]);

  // 统一复用 shared 同构剧本解析纯函数，单次解析无需前后端各写一套（S4）
  const renderedBlocks = useMemo(
    () => analyzeScriptManuscript(manuscriptDocForView?.content ?? '').blocks,
    [manuscriptDocForView?.content],
  );

  const proposedBibleItems = useMemo(() => bible.filter((b) => b.status === 'proposed'), [bible]);
  const confirmedBibleItems = useMemo(() => bible.filter((b) => b.status === 'confirmed'), [bible]);

  const effectiveTaskTypeForDisplay: ScriptTaskType = stagedVideo ? 'video_teardown' : taskType;
  const currentCreditCost = resolveScriptTaskCreditCost(effectiveTaskTypeForDisplay);
  const creditShortfall = Math.max(0, currentCreditCost - user.credits);

  const hasLongSelectedMaterial = useMemo(
    () => materials.some((m) => selectedMaterialIds.includes(m.id) && m.charCount > 46000),
    [materials, selectedMaterialIds],
  );

  const currentActionButtonLabel = useMemo(() => {
    switch (effectiveTaskTypeForDisplay) {
      case 'video_teardown':
        return `视频拉片 · 共 ${currentCreditCost} 积分`;
      case 'text_teardown':
        return `文本拉片 · 共 ${currentCreditCost} 积分`;
      case 'deep_scoring':
        return `开始评分 · 共 ${currentCreditCost} 积分`;
      case 'novel_breakdown':
        return `拆解原著 · 共 ${currentCreditCost} 积分`;
      case 'batch_episodes':
        return `写 3 集 · 共 ${currentCreditCost} 积分`;
      case 'coauthor_plan':
        return `生成共创方案 · 共 ${currentCreditCost} 积分`;
      case 'multi_translate':
        return `多集翻译 · 共 ${currentCreditCost} 积分`;
      case 'single_translate':
        return `翻译对白 · 共 ${currentCreditCost} 积分`;
      case 'polish':
        return `改写润色 · 共 ${currentCreditCost} 积分`;
      default:
        return `发送 · 共 ${currentCreditCost} 积分`;
    }
  }, [currentCreditCost, effectiveTaskTypeForDisplay]);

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
            }
          : undefined);

      const requestedTask = effectiveVideo ? 'video_teardown' : (opts.overrideTaskType ?? taskType);
      const effectiveAgent = effectiveVideo
        ? 'teardown'
        : (opts.overrideAgent ??
          (opts.overrideTaskType ? inferMainAgentForTask(opts.overrideTaskType, mainAgent) : mainAgent));
      const effectiveOverlays = opts.overrideOverlays ?? skillOverlays;
      const cost = resolveScriptTaskCreditCost(requestedTask);

      const savedInputCopy = opts.fallbackRestoreInput !== undefined ? opts.fallbackRestoreInput : inputText;
      const savedStagedVideo =
        opts.fallbackRestoreVideo !== undefined ? opts.fallbackRestoreVideo : (usingStaged ? stagedVideo : null);

      if (user.credits < cost) {
        if (savedInputCopy) setInputText((prev) => prev || savedInputCopy);
        if (savedStagedVideo) setStagedVideo((prev) => prev ?? savedStagedVideo);
        onToast(`当前积分不足（需要 ${cost} 积分，还差 ${cost - user.credits} 积分）`);
        onOpenCredits();
        return;
      }

      // 若用户正在手改某篇稿件且有未保存改动（或在途保存），先串行落库并切换为新版文档 ID，杜绝仍拿旧版续写（B07 / B08）
      let latestTargetDocId = opts.targetDocId !== undefined ? opts.targetDocId : (manuscriptDocForView?.id ?? null);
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

      const effectiveMaterialIds =
        opts.materialIds ??
        (usingStaged ? [stagedVideo.materialId] : selectedMaterialIds);

      const effectivePrompt =
        opts.prompt ||
        (usingStaged
          ? `已上传参考视频《${stagedVideo.fileName}》（已分析 0–${stagedVideo.coverage.analyzedDurationSec}s / 全长 ${stagedVideo.coverage.totalDurationSec}s），请结合关键帧与音轨拆解前 3 秒钩子、逐镜情绪曲线与付费卡点。`
          : '');
      const effectiveIsAutoPrompt = opts.isAutoPrompt ?? (!opts.prompt && Boolean(usingStaged));
      const effectiveTranslationCfg =
        effectiveAgent === 'translate' ? (opts.overrideTranslationConfig ?? translationConfig) : undefined;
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

      const turnFingerprint = JSON.stringify([
        boundSessionId,
        effectiveAgent,
        effectiveOverlays,
        requestedTask,
        selectedModelKey,
        effectivePrompt,
        effectiveIsAutoPrompt,
        effectiveMaterialIds,
        latestTargetDocId,
        effectiveTranslationCfg ?? null,
        videoFingerprintPart,
        effectiveVideo?.wavBase64?.length ?? 0,
      ]);
      const clientTaskKey =
        pendingRetryRef.current?.fingerprint === turnFingerprint
          ? pendingRetryRef.current.clientTaskKey
          : `${boundSessionId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      pendingRetryRef.current = { fingerprint: turnFingerprint, clientTaskKey };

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
          ? '正在转写台词并标注时间'
          : requestedTask === 'deep_scoring'
            ? '正在按五个维度核对原句评分'
            : '正在构思并生成内容',
      );

      if (['batch_episodes', 'novel_breakdown', 'coauthor_plan'].includes(requestedTask) && !editingDraftRef.current) {
        setCenterTab('manuscript');
      }

      const optimisticUserMsg: ScriptMessageRecord = {
        id: `temp-user-${Date.now()}`,
        sessionId: boundSessionId,
        role: 'user',
        content: effectivePrompt || '按已选择的原稿与当前稿件开始执行',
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

      try {
        await streamScriptSessionTurn(
          boundSessionId,
          {
            prompt: effectivePrompt,
            isAutoPrompt: effectiveIsAutoPrompt,
            taskType: requestedTask,
            expectedCreditCost: cost,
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

              if (done.assistantMessage) {
                setMessages((prev) => {
                  const withoutDup = prev.filter((m) => m.id !== done.assistantMessage!.id);
                  return [...withoutDup, done.assistantMessage!];
                });
              }
              setBible(done.bible);
              setRequirements(done.requirements);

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
                    onToast(`新生成的《${done.document.title}》已存入左侧列表（未打断当前改稿）`);
                  } else {
                    setSelectedDocId(done.document.id);
                    if (done.document.kind === 'teardown') setCenterTab('teardown');
                    else if (done.document.kind === 'scoring') setCenterTab('scoring');
                    else if (done.document.kind === 'translation') setCenterTab('translation');
                    else setCenterTab('manuscript');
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

              setMessages((prev) =>
                prev.map((m) => (m.id === optimisticUserMsg.id ? { ...m, refunded: Boolean(errData.refundedCredits) } : m)),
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
        if (!mountedRef.current || reqAuthEpoch !== getApiAuthEpoch()) return;

        // 任何读流中断、网络掉线或冲突终态：一律保留 clientTaskKey 并向云端账本核对真实状态，绝不盲报“未扣积分”（B03）
        if (err instanceof StreamDisconnectedError) {
          if (isSameActiveSession()) {
            setRefundNotice('连接已中断，正在核对云端任务状态与积分结算，请勿重复提交…');
          }
          try {
            const check = await api.getScriptTaskStatus(err.clientTaskKey);
            if (!mountedRef.current || reqAuthEpoch !== getApiAuthEpoch()) return;
            onCreditsChanged(check.credits);
            if (check.project) onProjectUpdated?.(check.project);

            if (!check.found) {
              pendingRetryRef.current = null;
              if (isSameActiveSession()) {
                setMessages((prev) => prev.filter((m) => m.id !== optimisticUserMsg.id));
                if (savedInputCopy) setInputText((prev) => prev || savedInputCopy);
                if (savedStagedVideo) setStagedVideo((prev) => prev ?? savedStagedVideo);
                setRefundNotice('网络连接中断，经核对本次未扣积分，可直接重新提交');
              }
            } else if (check.status === 'succeeded') {
              pendingRetryRef.current = null;
              if (isSameActiveSession()) {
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
                    if (check.document.kind === 'teardown') setCenterTab('teardown');
                    else if (check.document.kind === 'scoring') setCenterTab('scoring');
                    else if (check.document.kind === 'translation') setCenterTab('translation');
                    else setCenterTab('manuscript');
                  }
                }
                setRefundNotice('');
                onToast('已恢复断线期间完成的创作内容');
              }
            } else if (check.status === 'failed') {
              pendingRetryRef.current = null;
              if (isSameActiveSession()) {
                setMessages((prev) =>
                  prev.map((m) => (m.id === optimisticUserMsg.id ? { ...m, refunded: true } : m)),
                );
                if (savedInputCopy) setInputText((prev) => prev || savedInputCopy);
                if (savedStagedVideo) setStagedVideo((prev) => prev ?? savedStagedVideo);
                setRefundNotice(
                  `连接中断，任务未完成（${check.errorMessage || '已中止'}），已退回 ${check.creditCost || cost} 积分`,
                );
              }
            } else {
              // running 或 refund_pending：保留 clientTaskKey 供幂等保护，不盲清
              if (isSameActiveSession()) {
                setRefundNotice('网络中断，云端仍在收尾或核对退分，请稍后刷新工作台或查看「积分明细」，切勿重复提交');
              }
            }
          } catch {
            // 查询接口也断网时，保留 pendingRetryRef 供恢复网络后同键安全查询/重放
            if (isSameActiveSession()) {
              setRefundNotice('网络尚未恢复，任务结算状态待核实，请恢复网络后刷新页面或查看「积分明细」');
            }
          }
          return;
        }

        // 明确收到服务端 HTTP 前置拒绝（ApiError，确认未进入预扣流水）或用户主动取消：恢复输入与待提交视频（B03 / B07）
        pendingRetryRef.current = null;
        if (isSameActiveSession()) {
          setMessages((prev) => prev.filter((m) => m.id !== optimisticUserMsg.id));
          if (savedInputCopy) setInputText((prev) => prev || savedInputCopy);
          if (savedStagedVideo) setStagedVideo((prev) => prev ?? savedStagedVideo);
          if (err instanceof ApiError) {
            setRefundNotice(`${err.message}（本次未扣积分）`);
          } else if (!controller.signal.aborted) {
            setRefundNotice('请求已取消，本次未扣积分');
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
      flushEditedDocSave,
      inputText,
      mainAgent,
      manuscriptDocForView?.id,
      onCreditsChanged,
      onOpenCredits,
      onProjectUpdated,
      onToast,
      selectedMaterialIds,
      selectedModelKey,
      skillOverlays,
      stagedVideo,
      streaming,
      taskType,
      translationConfig,
      user.credits,
    ],
  );

  // 承接门户已明码标价弹窗创建项目后带入的首发自动任务（严格单次幂等，失败时保留原始输入与待分析视频以便直接重试，B07）
  useEffect(() => {
    if (loading || !activeSessionId || !initialLaunch) return;
    if (launchedKeyRef.current === initialLaunch.launchKey) return;
    launchedKeyRef.current = initialLaunch.launchKey;

    const launchSnap = initialLaunch;
    setMainAgent(launchSnap.mainAgent);
    setSkillOverlays(launchSnap.skillOverlays);
    setTaskType(launchSnap.taskType);
    if (launchSnap.translationConfig) {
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
    }
  }, [activeSessionId, executeTurn, initialLaunch, loading, materials, onConsumeInitialLaunch]);

  // 上传文件：仅准备素材并勾选或暂存就绪卡片，绝不在选文件后自动暗扣 15 积分（B05 / B08）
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
          setTaskType('video_teardown');
          setStagedVideo({
            materialId: matRes.material.id,
            fileName: file.name,
            durationSec: pre.durationSec,
            shots: pre.shots,
            wavBase64: pre.wavBase64,
            coverage: pre.coverage,
          });
          setMobilePane('chat');
          onToast(`视频《${file.name}》已切分就绪（未扣积分），请点击下方「视频拉片 · 共 15 积分」开始分析`);
          continue;
        }

        if (lower.endsWith('.docx')) {
          setStageMessage(`正在读取 Word 文档《${file.name}》…`);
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
          setStageMessage(`正在读取文稿《${file.name}》…`);
          const rawText = await file.text();
          upCtrl.signal.throwIfAborted();
          const isSub = lower.endsWith('.srt') || lower.endsWith('.vtt');
          let finalContent = rawText;
          if (isSub) {
            const cues = parseSubtitleCues(rawText);
            if (cues.length) {
              finalContent = cues.map((c) => `[${c.startSec}s - ${c.endSec}s] ${c.text}`).join('\n');
            }
          }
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
        // 按用户上传文件的真实先后顺序追加进已勾选原稿列表（B08）
        setSelectedMaterialIds((prev) => {
          const next = [...prev];
          for (const id of uploadedTextMatIds) {
            if (!next.includes(id)) next.push(id);
          }
          return next;
        });
        onToast(`已按顺序勾选 ${uploadedTextMatIds.length} 份原稿，可在右侧确认积分后发送处理`);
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

  // 从五维评分点击定位原句（严格按已匹配的 sourceDocumentId 与 matchedAnchorId 跳转，同时记住当前历史评分报告 ID 以便原样返回，B10）
  const handleLocateScoreQuote = async (dim: ScoringDimensionItem) => {
    if (!dim.matchedAnchorId || !scoringSourceDoc) {
      onToast('该条意见为全剧结构诊断或原稿已变更，暂无精确单行锚点');
      return;
    }
    const currentScoringDocId = activeScoringDoc?.id ?? '';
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
    setReturnLocateState({ tab: 'scoring', reportDocId: currentScoringDocId });
    setCenterTab('manuscript');
    setMobilePane('stage');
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
    if (streaming || switchingSessionRef.current || session.id === activeSessionId) return;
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
      setSkillOverlays(res.session.skillOverlays);
      setMessages(res.messages);
      setRefundNotice('');
      const meta = MAIN_AGENT_CATALOG.find((a) => a.id === res.session.mainAgent);
      if (meta) setTaskType(stagedVideo && res.session.mainAgent === 'teardown' ? 'video_teardown' : meta.defaultTaskType);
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
    const reqEpoch = getApiAuthEpoch();
    switchingSessionRef.current = true;
    setSwitchingSession(true);
    sessionEpochRef.current += 1;
    const createEpoch = sessionEpochRef.current;
    try {
      const res = await api.createScriptSession(project.id, { mainAgent, skillOverlays });
      if (!mountedRef.current || reqEpoch !== getApiAuthEpoch() || createEpoch !== sessionEpochRef.current) return;
      setSessions((prev) => [res.session, ...prev]);
      activeSessionIdRef.current = res.session.id;
      setActiveSessionId(res.session.id);
      setMessages([]);
      setRefundNotice('');
      setMobilePane('chat');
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
          ? `已确认写入设定库：${res.item.name}`
          : `已保留原设定（未采纳对 ${res.item.name} 的变更）`,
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
        onToast(err instanceof ApiError ? err.message : '保存到我的资产失败');
      }
    } finally {
      if (mountedRef.current) setSyncingAssets(false);
    }
  };

  // 用户点击「拆分镜并写入画布」时，先保存当前手改稿并锁定目标画布流 ID 与当前版本号，确认写入时严格校验防多标签页覆盖（B08 / B12）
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
      if (onPrepareWriteCanvas) {
        const precheck = await onPrepareWriteCanvas();
        if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
        if (!precheck.ok) {
          onToast(precheck.message || '智能画布存在未保存修改，请先处理后再写入分镜');
          return;
        }
        flowId = precheck.flowId ?? '';
        expectedRevision = precheck.expectedRevision;
      } else {
        const ensured = await api.ensureProjectCanvas(project.id);
        if (!mountedRef.current || reqEpoch !== getApiAuthEpoch()) return;
        if (ensured.project) onProjectUpdated?.(ensured.project);
        flowId = ensured.flowId;
        expectedRevision = ensured.canvasRevision;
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

  const handleAddManualBible = async (e: React.FormEvent) => {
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

  const handleAddManualReq = async (e: React.FormEvent) => {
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

  if (loading) {
    return (
      <div className="script-ws-loading">
        <Loader2 size={24} className="spin" />
        <span>正在加载剧本工作台…</span>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="script-ws-loading">
        <AlertCircle size={26} />
        <p>{loadError}</p>
        <button type="button" className="primary" onClick={() => void loadWorkspace(false)}>
          重新加载
        </button>
      </div>
    );
  }

  const lastAssistantMsg = [...messages].reverse().find((m) => m.role === 'assistant');
  const canSubmitTurn =
    !streaming &&
    !switchingSession &&
    !uploadingMaterial &&
    (Boolean(inputText.trim()) ||
      Boolean(stagedVideo) ||
      selectedMaterialIds.length > 0 ||
      Boolean(manuscriptDocForView));

  return (
    <div className="script-studio-shell view-enter">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".txt,.md,.docx,.srt,.vtt,.mp4,.mov,.webm,video/*"
        style={{ display: 'none' }}
        onChange={(e) => void handleUploadFiles(e.target.files)}
      />

      {/* 顶部紧凑项目操作条 */}
      <header className="script-studio-header">
        <div className="script-studio-header-left">
          <button type="button" className="text-button" onClick={onBackToPortal}>
            <ArrowLeft size={15} />
            <span>剧本智能体</span>
          </button>
          <span className="script-divider">/</span>
          <h1 className="script-proj-title">
            <span>{project.name}</span>
            <button type="button" className="icon-button" aria-label="重命名项目" onClick={onRenameProject}>
              <Pencil size={14} />
            </button>
          </h1>
          <button
            type="button"
            className="script-rail-toggle"
            onClick={() => setRailCollapsed((v) => !v)}
            title={railCollapsed ? '展开集数与原稿栏' : '收起集数栏让作品铺满'}
          >
            {railCollapsed ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}
            <span>{railCollapsed ? '展开集数栏' : '收起集数栏'}</span>
          </button>
        </div>

        {/* 移动端视图分段切换 */}
        <div className="script-mobile-switcher" role="tablist" aria-label="工作台视图切换">
          <button type="button" className={mobilePane === 'rail' ? 'on' : ''} onClick={() => setMobilePane('rail')}>
            集数与原稿
          </button>
          <button type="button" className={mobilePane === 'stage' ? 'on' : ''} onClick={() => setMobilePane('stage')}>
            作品与成果
          </button>
          <button type="button" className={mobilePane === 'chat' ? 'on' : ''} onClick={() => setMobilePane('chat')}>
            共创
          </button>
        </div>

        <div className="script-studio-header-right">
          {textModels.length === 0 && user.role === 'admin' && (
            <button type="button" className="script-warn-pill" onClick={onOpenModelSettings}>
              <AlertCircle size={13} />
              <span>配置平台文本模型</span>
            </button>
          )}
          <button type="button" className="secondary script-open-canvas-btn" onClick={onOpenCanvas}>
            <Layers3 size={14} />
            <span>打开智能画布</span>
          </button>
        </div>
      </header>

      {/* A + B 融合三栏主体 */}
      <div className={`script-studio-grid ${railCollapsed ? 'is-rail-collapsed' : ''}`}>
        {/* 左栏：始终挂载，桌面折叠由 .is-rail-collapsed 控制，窄屏由 .is-mobile-active 控制，跨断点缩放零错位（S3） */}
        <aside className={`script-pane script-left-rail ${mobilePane === 'rail' ? 'is-mobile-active' : ''}`}>
          <div className="script-rail-group">
            <div className="script-rail-head">
              <span>分集与成果稿件</span>
              <span className="script-rail-count">{documents.length}</span>
            </div>
            {documents.length === 0 ? (
              <p className="script-rail-empty">在「共创」里说说你想写的故事，生成的剧本与报告会全部保存在这里。</p>
            ) : (
              <div className="script-rail-list">
                {documents.map((doc) => (
                  <button
                    key={doc.id}
                    type="button"
                    className={`script-rail-item ${selectedDoc?.id === doc.id ? 'is-active' : ''}`}
                    onClick={() => void handleSelectDocument(doc)}
                  >
                    <span className="script-dot-ok" />
                    <span className="script-rail-item-title">{doc.title}</span>
                    <small>V{doc.version}</small>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="script-rail-group">
            <div className="script-rail-head">
              <span>项目原稿（点击勾选参与本轮）</span>
              <button
                type="button"
                className="script-mini-link"
                disabled={uploadingMaterial || streaming || switchingSession}
                onClick={() => fileInputRef.current?.click()}
              >
                <Plus size={12} />
                <span>上传</span>
              </button>
            </div>
            {materials.length === 0 ? (
              <button
                type="button"
                className="script-upload-drop-mini"
                disabled={uploadingMaterial || streaming || switchingSession}
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={14} />
                <span>传原片视频 / 小说 / 剧本（不扣分）</span>
              </button>
            ) : (
              <div className="script-rail-list">
                {materials.map((mat) => {
                  const orderIdx = selectedMaterialIds.indexOf(mat.id);
                  const isChecked = orderIdx >= 0;
                  return (
                    <button
                      key={mat.id}
                      type="button"
                      className={`script-rail-mat-btn ${isChecked ? 'is-selected' : ''}`}
                      title={
                        mat.kind === 'video'
                          ? `参考视频：${mat.name}`
                          : `${mat.name}（${mat.charCount.toLocaleString()} 字）\n点击勾选或取消参与本轮上下文`
                      }
                      onClick={() => {
                        if (mat.kind !== 'video') toggleMaterialSelection(mat.id);
                      }}
                    >
                      {mat.kind === 'video' ? <Film size={13} /> : <FileText size={13} />}
                      <span className="script-rail-item-title">{mat.name}</span>
                      {isChecked && <span className="script-rail-mat-order">#{orderIdx + 1}</span>}
                    </button>
                  );
                })}
              </div>
            )}
            {hasLongSelectedMaterial && (
              <small className="script-rail-empty">
                已选超长原著：可在指令中写明「第 15-20 章」或「尾章」按章节窗口精确读取。
              </small>
            )}
          </div>

          <div className="script-rail-group">
            <div className="script-rail-head">
              <span>共创对话</span>
              <button
                type="button"
                className="script-mini-link"
                disabled={streaming || switchingSession}
                onClick={() => void handleCreateSession()}
              >
                <Plus size={12} />
                <span>新对话</span>
              </button>
            </div>
            <div className="script-rail-list">
              {sessions.map((sess) => (
                <button
                  key={sess.id}
                  type="button"
                  disabled={streaming || switchingSession}
                  className={`script-rail-item ${sess.id === activeSessionId ? 'is-active' : ''}`}
                  onClick={() => void handleSwitchSession(sess)}
                >
                  <span className="script-rail-item-title">{sess.title}</span>
                </button>
              ))}
            </div>
          </div>
        </aside>

        {/* 中栏：大幅作品稿面与四大专项可视化主舞台 */}
        <section className={`script-pane script-center-stage ${mobilePane === 'stage' ? 'is-mobile-active' : ''}`}>
          <div className="script-stage-tabs-bar">
            <div className="script-stage-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={centerTab === 'manuscript'}
                className={centerTab === 'manuscript' ? 'is-active' : ''}
                onClick={() => setCenterTab('manuscript')}
              >
                稿件{isEditingDirty ? ' *' : ''}
              </button>
              {activeTeardownDoc && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={centerTab === 'teardown'}
                  className={centerTab === 'teardown' ? 'is-active' : ''}
                  onClick={() => setCenterTab('teardown')}
                >
                  拉片结果
                </button>
              )}
              {activeScoringDoc && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={centerTab === 'scoring'}
                  className={centerTab === 'scoring' ? 'is-active' : ''}
                  onClick={() => setCenterTab('scoring')}
                >
                  五维评分
                </button>
              )}
              {activeTranslationDoc && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={centerTab === 'translation'}
                  className={centerTab === 'translation' ? 'is-active' : ''}
                  onClick={() => setCenterTab('translation')}
                >
                  双语对照
                </button>
              )}
              <button
                type="button"
                role="tab"
                aria-selected={centerTab === 'bible'}
                className={centerTab === 'bible' ? 'is-active' : ''}
                onClick={() => setCenterTab('bible')}
              >
                设定库 ({confirmedBibleItems.length})
                {proposedBibleItems.length > 0 && <span className="script-tab-dot" title="有待确认的核心设定" />}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={centerTab === 'requirements'}
                className={centerTab === 'requirements' ? 'is-active' : ''}
                onClick={() => setCenterTab('requirements')}
              >
                创作要求 ({requirements.filter((r) => r.active).length})
              </button>
            </div>

            {returnLocateState && centerTab === 'manuscript' && (
              <button
                type="button"
                className="script-return-locate-btn"
                onClick={() => {
                  if (returnLocateState.reportDocId) {
                    setSelectedDocId(returnLocateState.reportDocId);
                  }
                  setCenterTab(returnLocateState.tab);
                  setReturnLocateState(null);
                }}
              >
                <ArrowLeft size={13} />
                <span>返回五维评分</span>
              </button>
            )}
          </div>

          {/* 持久回执横幅：拆分镜写入画布结果 */}
          {canvasSyncReceipt && (
            <div className="script-receipt-banner">
              <span>{canvasSyncReceipt}</span>
              <button type="button" className="script-inline-cta" onClick={onOpenCanvas}>
                <span>查看分镜</span>
                <ArrowUpRight size={13} />
              </button>
            </div>
          )}

          {/* 1. 稿件阅读与绑定式手改视图 */}
          {centerTab === 'manuscript' && (
            <div className="script-manuscript-view">
              {(editingDraft || manuscriptDocForView) && (
                <div className="script-doc-toolbar">
                  <div className="script-doc-selectors">
                    {editingDraft ? (
                      <strong className="script-doc-current-name">
                        正在编辑：《{editingDraft.title}》第 {editingDraft.baseVersion} 版
                        {isEditingDirty ? '（有未保存改动）' : ''}
                      </strong>
                    ) : sameTitleVersions.length > 1 && manuscriptDocForView ? (
                      <select
                        aria-label="选择稿件版本"
                        value={manuscriptDocForView.id}
                        onChange={(e) => {
                          const target = documents.find((d) => d.id === e.target.value);
                          if (target) void handleSelectDocument(target, 'manuscript');
                        }}
                      >
                        {sameTitleVersions.map((v, idx) => (
                          <option key={v.id} value={v.id}>
                            {v.title} · 第 {v.version} 版{idx === 0 ? '（最新）' : ''}
                          </option>
                        ))}
                      </select>
                    ) : manuscriptDocForView ? (
                      <strong className="script-doc-current-name">
                        {manuscriptDocForView.title} · 第 {manuscriptDocForView.version} 版（最新）
                      </strong>
                    ) : null}

                    {manuscriptDocForView && manuscriptDocForView.toc.length > 0 && !editingDraft && (
                      <select
                        aria-label="集场目录快速跳转"
                        defaultValue=""
                        onChange={(e) => {
                          const anchor = e.target.value;
                          if (!anchor) return;
                          setHighlightedAnchorId(anchor);
                          document.getElementById(`script-anchor-${anchor}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                        }}
                      >
                        <option value="">集场目录（{manuscriptDocForView.toc.length}）…</option>
                        {manuscriptDocForView.toc.map((t) => (
                          <option key={t.anchorId} value={t.anchorId}>
                            {t.level === 'scene' ? `　${t.label}` : t.label}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>

                  <div className="script-doc-actions">
                    {!editingDraft && manuscriptDocForView ? (
                      <button
                        type="button"
                        className="script-btn-ghost"
                        disabled={loadingDocBody}
                        onClick={async () => {
                          const loaded = await ensureDocumentLoaded(manuscriptDocForView);
                          const nextDraft: ActiveEditingDraft = {
                            draftUid: `draft-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                            sessionId: activeSessionIdRef.current || null,
                            docId: loaded.id,
                            title: loaded.title,
                            kind: loaded.kind,
                            baseVersion: loaded.version,
                            originalContent: loaded.content,
                            content: loaded.content,
                            rev: 0,
                          };
                          editingDraftRef.current = nextDraft;
                          setEditingDraft(nextDraft);
                        }}
                      >
                        <Edit3 size={13} />
                        <span>改稿</span>
                      </button>
                    ) : editingDraft ? (
                      <>
                        <button
                          type="button"
                          className="script-btn-ice"
                          disabled={savingDoc}
                          onClick={() => void flushEditedDocSave(true)}
                        >
                          <Save size={13} />
                          <span>{savingDoc ? '保存中…' : '保存新版本'}</span>
                        </button>
                        <button
                          type="button"
                          className="script-btn-ghost"
                          disabled={savingDoc}
                          onClick={() => {
                            clearScriptDocDraft(user.id, project.id);
                            editingDraftRef.current = null;
                            setEditingDraft(null);
                          }}
                        >
                          放弃修改
                        </button>
                      </>
                    ) : null}

                    {manuscriptDocForView && (
                      <>
                        <a
                          className="script-btn-ghost"
                          href={`/api/script/documents/${encodeURIComponent(manuscriptDocForView.id)}/docx`}
                          download
                        >
                          <Download size={13} />
                          <span>下载 Word</span>
                        </a>

                        <div className="script-canvas-push-wrap">
                          <button
                            type="button"
                            className="script-btn-ice"
                            disabled={pushingCanvas || preparingCanvasPush !== null || loadingDocBody}
                            onClick={() => void handleToggleCanvasPushPopover('manuscript', manuscriptDocForView)}
                          >
                            <Layers3 size={13} />
                            <span>
                              {pushingCanvas
                                ? '写入中…'
                                : preparingCanvasPush === 'manuscript'
                                  ? '核对画布版本…'
                                  : '拆分镜并写入画布'}
                            </span>
                          </button>
                          {preparedCanvasPush?.source === 'manuscript' && (
                            <div className="script-popover-card">
                              <p>
                                将《{preparedCanvasPush.docTitle}》第 {preparedCanvasPush.docVersion} 版拆为画布分镜节点（目标画布 V
                                {preparedCanvasPush.expectedRevision}）：
                              </p>
                              <div className="script-popover-actions">
                                <button
                                  type="button"
                                  className="script-btn-ice"
                                  onClick={() => void handlePushToCanvas('append')}
                                >
                                  追加到现有画布下方
                                </button>
                                <button
                                  type="button"
                                  className="script-btn-ghost"
                                  onClick={() => void handlePushToCanvas('replace')}
                                >
                                  替换画布现有节点
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                </div>
              )}

              <div className="script-paper-scroll">
                {loadingDocBody ? (
                  <div className="script-stage-placeholder">
                    <Loader2 size={24} className="spin" />
                    <p>正在载入该版本完整正文…</p>
                  </div>
                ) : editingDraft ? (
                  <textarea
                    className="script-doc-editor"
                    value={editingDraft.content}
                    onChange={(e) => {
                      const nextText = e.target.value;
                      setEditingDraft((prev) => {
                        if (!prev) return null;
                        const next = { ...prev, content: nextText, rev: prev.rev + 1 };
                        editingDraftRef.current = next;
                        return next;
                      });
                    }}
                    rows={22}
                    aria-label="编辑稿件正文"
                  />
                ) : streaming && streamingText ? (
                  <div className="script-paper-sheet">
                    <div className="script-live-badge">● 正在实时写入…</div>
                    <pre className="script-streaming-pre">{streamingText}</pre>
                  </div>
                ) : manuscriptDocForView ? (
                  <article className="script-paper-sheet">
                    {renderedBlocks.map((b) => {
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
                                {b.stageDirection ? <em className="script-stage-dir">（{b.stageDirection}）</em> : null}
                                {b.dialogue}
                              </span>
                            </div>
                          ) : (
                            <div>{b.text}</div>
                          )}

                          {isPinned && activeQuoteFix && (
                            <div className="script-pin-inline-fix">
                              <span>修改建议：{activeQuoteFix.fix}</span>
                              <button
                                type="button"
                                className="script-btn-ice"
                                disabled={streaming}
                                onClick={() => {
                                  const writerAgent = inferMainAgentForTask('polish', mainAgent);
                                  setMainAgent(writerAgent);
                                  setTaskType('polish');
                                  void executeTurn({
                                    prompt: `请针对 ${activeQuoteFix.scene} 中的原句「${activeQuoteFix.quote}」，按修改建议（${activeQuoteFix.fix}）定向改写该场对白与动作，保持前后剧情衔接到位并另存为新版稿件。`,
                                    overrideAgent: writerAgent,
                                    overrideTaskType: 'polish',
                                    targetDocId: activeQuoteFix.sourceDocId ?? manuscriptDocForView.id,
                                  });
                                }}
                              >
                                <Wand2 size={12} />
                                <span>改写这句 · 共 5 积分</span>
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </article>
                ) : (
                  <div className="script-stage-placeholder">
                    <BookOpen size={34} strokeWidth={1.3} />
                    <h3>还没有生成的剧本稿件</h3>
                    <p>在右侧「共创」输入你的故事想法，或先上传参考原片视频、小说、剧本原稿（上传不扣分）。</p>
                    <div className="script-placeholder-actions">
                      <button type="button" className="script-btn-ghost" onClick={() => fileInputRef.current?.click()}>
                        <Upload size={14} />
                        <span>上传原片视频 / 小说 / 剧本</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {manuscriptDocForView && !editingDraft && (
                <footer className="script-paper-footer">
                  <span>
                    汉字 {manuscriptDocForView.stats.hanCharacters.toLocaleString()} ｜ 字符{' '}
                    {manuscriptDocForView.stats.netCharacters.toLocaleString()}（不含空格）
                  </span>
                  {manuscriptDocForView.stats.episodes.length > 0 && (
                    <span className="script-ep-stats-inline">
                      {manuscriptDocForView.stats.episodes
                        .slice(0, 5)
                        .map((ep) => `第${ep.episodeNumber}集 ${ep.hanCharacters}汉字`)
                        .join(' · ')}
                    </span>
                  )}
                </footer>
              )}
            </div>
          )}

          {/* 2. 原片视频切镜转写 & 剧本拉片结果视图（跟随所选版本，B10 / B12 / B16） */}
          {centerTab === 'teardown' && activeTeardownDoc && (
            <div className="script-specialist-scroll">
              {teardownReport ? (
                <>
                  <div className="script-teardown-hero">
                    <div>
                      <span className="script-kicker-tag">前 3 秒钩子模型：{teardownReport.hookType || '强悬念开场'}</span>
                      <h3>
                        {activeTeardownDoc.title} · 第 {activeTeardownDoc.version} 版
                      </h3>
                      <p>{teardownReport.goldenThreeSecReview}</p>
                    </div>
                    <div className="script-teardown-metrics">
                      <div>
                        <small>
                          {teardownReport.coverage?.samplingMode === 'uniform_fallback' ? '采样片段' : '镜头总数'}
                        </small>
                        <strong>{teardownReport.shots.length} 段</strong>
                      </div>
                      <div>
                        <small>平均时长</small>
                        <strong>{Number(teardownReport.avgShotDurationSec || 0).toFixed(1)}s</strong>
                      </div>
                    </div>
                  </div>

                  {teardownReport.coverage && (
                    <div className="script-coverage-note">
                      实际分析区间：画面 0–{teardownReport.coverage.analyzedDurationSec.toFixed(1)} 秒 / 原片总长{' '}
                      {teardownReport.coverage.totalDurationSec.toFixed(1)} 秒 ｜{' '}
                      {teardownReport.coverage.samplingMode === 'uniform_fallback'
                        ? '单长镜头均匀节拍采样（非剪辑硬切点）'
                        : '按画面帧差识别硬切'}{' '}
                      ｜{' '}
                      {teardownReport.coverage.audioStatus === 'audible'
                        ? `已提取前 ${teardownReport.coverage.audioAnalyzedSec.toFixed(1)} 秒音轨`
                        : teardownReport.coverage.audioStatus === 'skipped_oversize'
                          ? '视频超过 64 MB 已跳过音轨提取'
                          : teardownReport.coverage.audioStatus === 'silent'
                            ? '未检出有效人声音轨'
                            : '音轨未解码，仅依据画面分析'}
                    </div>
                  )}

                  {teardownReport.shots.length > 0 && (
                    <div className="script-emotion-ruler">
                      <div className="script-ruler-head">
                        <strong>观众情绪变化与爽点节拍（点击柱条定位对应镜头与台词）</strong>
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
                            title={`镜 #${shot.shotNumber} (${shot.timeRange}) · 情绪 ${shot.emotionScore}/5`}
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
                        className={`script-shot-card ${highlightedShotNumber === shot.shotNumber ? 'is-ice-pinned' : ''}`}
                      >
                        {shot.thumbnailDataUrl && (
                          <img src={shot.thumbnailDataUrl} alt={`镜头 ${shot.shotNumber}`} className="script-shot-img" />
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
                      <strong>可复用反转骨架：</strong>
                      <span>{teardownReport.reusableSkeleton || '—'}</span>
                    </div>
                    <div className="script-skeleton-actions">
                      <button
                        type="button"
                        className="script-btn-ice"
                        disabled={streaming}
                        onClick={() => {
                          setMainAgent('coauthor-2-2');
                          setTaskType('coauthor_plan');
                          void executeTurn({
                            prompt: `请基于《${activeTeardownDoc.title}》提取的可复用骨架（${teardownReport.reusableSkeleton}）与开场钩子结构，启动参考剧再创作流程，先给出三个人物、背景与因果路径完全不同的新故事方向供我选择。`,
                            overrideAgent: 'coauthor-2-2',
                            overrideTaskType: 'coauthor_plan',
                          });
                        }}
                      >
                        <Sparkles size={13} />
                        <span>用这段骨架做参考剧再创作 · 共 15 积分</span>
                      </button>

                      <div className="script-canvas-push-wrap">
                        <button
                          type="button"
                          className="script-btn-ghost"
                          disabled={pushingCanvas || preparingCanvasPush !== null}
                          onClick={() => void handleToggleCanvasPushPopover('teardown', activeTeardownDoc)}
                        >
                          <Layers3 size={13} />
                          <span>
                            {pushingCanvas
                              ? '写入中…'
                              : preparingCanvasPush === 'teardown'
                                ? '核对画布版本…'
                                : '拆分镜并写入画布'}
                          </span>
                        </button>
                        {preparedCanvasPush?.source === 'teardown' && (
                          <div className="script-popover-card">
                            <p>
                              将《{preparedCanvasPush.docTitle}》第 {preparedCanvasPush.docVersion} 版拆为画布分镜节点（目标画布 V
                              {preparedCanvasPush.expectedRevision}）：
                            </p>
                            <div className="script-popover-actions">
                              <button
                                type="button"
                                className="script-btn-ice"
                                onClick={() => void handlePushToCanvas('append')}
                              >
                                追加到现有画布下方
                              </button>
                              <button
                                type="button"
                                className="script-btn-ghost"
                                onClick={() => void handlePushToCanvas('replace')}
                              >
                                替换画布现有节点
                              </button>
                            </div>
                          </div>
                        )}
                      </div>

                      <a
                        className="script-btn-ghost"
                        href={`/api/script/documents/${encodeURIComponent(activeTeardownDoc.id)}/docx`}
                        download
                      >
                        <Download size={13} />
                        <span>下载拉片 Word</span>
                      </a>
                    </div>
                  </div>
                </>
              ) : (
                <article className="script-paper-sheet">
                  <pre className="script-streaming-pre">{activeTeardownDoc.content}</pre>
                </article>
              )}
            </div>
          )}

          {/* 3. 五维锚点评分与原句证据定位视图（精确绑定所评原稿版本，匹配失败绝不伪定位，B10） */}
          {centerTab === 'scoring' && activeScoringDoc && (
            <div className="script-specialist-scroll">
              {scoringReport ? (
                <>
                  <div className="script-score-hero">
                    <div className="script-score-circle">
                      <strong>{scoringReport.overallScore}</strong>
                      <small>/ 100</small>
                    </div>
                    <div className="script-score-summary">
                      <span className="script-verdict-pill">
                        {scoringReport.verdict} · 第 {activeScoringDoc.version} 版
                        {scoringSourceDoc ? `（对应《${scoringSourceDoc.title}》V${scoringSourceDoc.version}）` : ''}
                      </span>
                      <h3>一句话梗概：{scoringReport.logline || '—'}</h3>
                      <p>{scoringReport.summary}</p>
                    </div>
                    <a
                      className="script-btn-ghost"
                      href={`/api/script/documents/${encodeURIComponent(activeScoringDoc.id)}/docx`}
                      download
                    >
                      <Download size={13} />
                      <span>下载评分 Word</span>
                    </a>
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
                            <span>{dim.episodeScene ? `【${dim.episodeScene}】` : ''}原句：</span>“{dim.quote}”
                          </blockquote>
                        )}
                        <p className="script-rubric-issue">
                          <strong>问题诊断：</strong>
                          {dim.issue}
                        </p>
                        <p className="script-rubric-fix">
                          <strong>修改建议：</strong>
                          {dim.fixSuggestion}
                        </p>
                        <div className="script-rubric-actions">
                          {Boolean(dim.matchedAnchorId && scoringSourceDoc) && (
                            <button
                              type="button"
                              className="script-btn-ghost"
                              onClick={() => void handleLocateScoreQuote(dim)}
                            >
                              <Eye size={13} />
                              <span>{dim.episodeScene || '回原稿'}｜查看原句（不扣分）</span>
                            </button>
                          )}
                          {scoringSourceDoc && (
                            <button
                              type="button"
                              className="script-btn-ice"
                              disabled={streaming}
                              onClick={() => {
                                const writerAgent = inferMainAgentForTask('polish', mainAgent);
                                setMainAgent(writerAgent);
                                setTaskType('polish');
                                void executeTurn({
                                  prompt: `请按评分诊断中的建议（${dim.fixSuggestion}），针对《${scoringSourceDoc.title}》第 ${scoringSourceDoc.version} 版中 ${dim.episodeScene || '对应场次'} ${dim.quote ? `原句「${dim.quote}」所在段落` : '的问题'}进行改写并保存为新版稿件。`,
                                  overrideAgent: writerAgent,
                                  overrideTaskType: 'polish',
                                  targetDocId: scoringSourceDoc.id,
                                });
                              }}
                            >
                              <Wand2 size={13} />
                              <span>按建议改写 · 共 5 积分</span>
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              ) : (
                <article className="script-paper-sheet">
                  <pre className="script-streaming-pre">{activeScoringDoc.content}</pre>
                </article>
              )}
            </div>
          )}

          {/* 4. 剧本翻译与本土化双语对照视图（跟随当前选中译本版本，B10 / B11） */}
          {centerTab === 'translation' && activeTranslationDoc && (
            <div className="script-specialist-scroll">
              {translationReport ? (
                <>
                  <div className="script-trans-meta-bar">
                    <span>
                      {activeTranslationDoc.title} · 第 {activeTranslationDoc.version} 版
                    </span>
                    <span>目标市场：{translationReport.config.targetMarket || '海外'}</span>
                    <span>角色对白语言：{translationReport.config.dialogueLanguage}</span>
                    <span>画面提示词语言：{translationReport.config.promptLanguage}</span>
                    <a
                      className="script-btn-ghost"
                      href={`/api/script/documents/${encodeURIComponent(activeTranslationDoc.id)}/docx`}
                      download
                    >
                      <Download size={13} />
                      <span>下载译本 Word</span>
                    </a>
                  </div>

                  {translationReport.glossary.length > 0 && (
                    <div className="script-glossary-box">
                      <h4>统一术语与人名锁定表（跨集翻译自动沿用）</h4>
                      <div className="script-glossary-grid">
                        {translationReport.glossary.map((g, idx) => (
                          <div key={idx} className="script-glossary-chip">
                            <strong>
                              {g.sourceTerm} → {g.targetTerm}
                            </strong>
                            <small>
                              [{g.category}] {g.note}
                            </small>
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
                            {line.lipSyncHint && <small>口型与节拍：{line.lipSyncHint}</small>}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <article className="script-paper-sheet">
                      <pre className="script-streaming-pre">{activeTranslationDoc.content}</pre>
                    </article>
                  )}
                </>
              ) : (
                <article className="script-paper-sheet">
                  <pre className="script-streaming-pre">{activeTranslationDoc.content}</pre>
                </article>
              )}
            </div>
          )}

          {/* 5. 防吃书设定库视图（清晰区分新增与变更原设定对比，按同步基线写入我的资产，B09 / B15） */}
          {centerTab === 'bible' && (
            <div className="script-specialist-scroll">
              <div className="script-bible-topbar">
                <div>
                  <strong>权威设定库与分集结尾状态</strong>
                  <p>每轮生成自动对照设定库防前后穿帮；核心人设与关键道具改动须经你确认差异后才替换原设定。</p>
                </div>
                <div className="script-doc-actions">
                  <button type="button" className="script-btn-ghost" onClick={() => setAddingBible((v) => !v)}>
                    <Plus size={13} />
                    <span>手动添加设定</span>
                  </button>
                  <button
                    type="button"
                    className="script-btn-ice"
                    disabled={syncingAssets || confirmedBibleItems.length === 0}
                    onClick={() => void handleSyncToAssets()}
                  >
                    <FolderPlus size={13} />
                    <span>{syncingAssets ? '同步中…' : '保存人物、场景和道具到我的资产'}</span>
                  </button>
                </div>
              </div>

              {assetSyncReceipt && (
                <div className="script-receipt-banner">
                  <span>{assetSyncReceipt}</span>
                  <button type="button" className="script-inline-cta" onClick={onOpenAssets}>
                    <span>查看我的资产</span>
                    <ArrowUpRight size={13} />
                  </button>
                </div>
              )}

              {addingBible && (
                <form className="script-inline-form" onSubmit={handleAddManualBible}>
                  <select value={newBibleCategory} onChange={(e) => setNewBibleCategory(e.target.value as StoryBibleCategory)}>
                    <option value="character">人物设定</option>
                    <option value="scene">核心场景</option>
                    <option value="key_item">关键道具</option>
                    <option value="relationship">人物关系</option>
                    <option value="world_rule">世界观规则</option>
                  </select>
                  <input
                    placeholder="名称（如：林默 / 录音怀表）"
                    value={newBibleName}
                    onChange={(e) => setNewBibleName(e.target.value)}
                    required
                  />
                  <input
                    placeholder="外貌穿搭、性格或场景固定特征…"
                    value={newBibleSummary}
                    onChange={(e) => setNewBibleSummary(e.target.value)}
                    required
                  />
                  <button type="submit" className="script-btn-ice">
                    确认添加
                  </button>
                </form>
              )}

              {proposedBibleItems.length > 0 && (
                <div className="script-bible-section">
                  <h4>待你确认的设定提议（确认前不改写权威设定）</h4>
                  <div className="script-bible-grid">
                    {proposedBibleItems.map((item) => (
                      <div key={item.id} className="script-bible-card is-proposed">
                        <div className="script-bible-card-head">
                          <span className="script-cat-tag">{BIBLE_CATEGORY_LABELS[item.category]}</span>
                          <strong>{item.replacesId ? `拟修改：${item.name}` : `拟添加：${item.name}`}</strong>
                        </div>
                        {item.replacesId ? (
                          <div className="script-proposal-diff">
                            {item.previousSummary && <small>原设定：{item.previousSummary}</small>}
                            <span>拟改为：{item.summary}</span>
                          </div>
                        ) : (
                          <p>{item.summary}</p>
                        )}
                        {item.details && <small>{item.details}</small>}
                        <div className="script-bible-card-actions">
                          <button type="button" className="script-btn-ice" onClick={() => void handleBibleDecision(item.id, 'confirm')}>
                            <Check size={12} />
                            <span>{item.replacesId ? '确认修改' : '确认添加'}</span>
                          </button>
                          <button type="button" className="script-btn-ghost" onClick={() => void handleBibleDecision(item.id, 'reject')}>
                            <span>{item.replacesId ? '保留原设定' : '暂不添加'}</span>
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {(['character', 'scene', 'key_item', 'relationship', 'world_rule', 'timeline'] as const).map((cat) => {
                const list = confirmedBibleItems.filter((b) => b.category === cat);
                if (!list.length) return null;
                return (
                  <div key={cat} className="script-bible-section">
                    <h4>{BIBLE_CATEGORY_LABELS[cat]}</h4>
                    <div className="script-bible-grid">
                      {list.map((item) => (
                        <div key={item.id} className="script-bible-card">
                          <div className="script-bible-card-head">
                            <strong>{item.name}</strong>
                            {item.sourceEpisode && <small>{item.sourceEpisode}</small>}
                          </div>
                          <p>{item.summary}</p>
                          {item.details && <small>{item.details}</small>}
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}

              {confirmedBibleItems.length === 0 && proposedBibleItems.length === 0 && (
                <div className="script-stage-placeholder">
                  <p>共创过程中确定的人物外貌、核心场景、关键道具与每集结尾状态会自动汇总在这里，也可点右上角手动添加。</p>
                </div>
              )}
            </div>
          )}

          {/* 6. 创作要求清单与常驻挂载的独立创作备忘（切换标签不卸载 ProjectNotes，保护失焦保存与冲突处理，B07） */}
          <div
            className="script-specialist-scroll"
            style={{ display: centerTab === 'requirements' ? undefined : 'none' }}
            aria-hidden={centerTab !== 'requirements'}
          >
            <div className="script-req-box">
              <h4>创作要求清单（每轮生成自动附带核对）</h4>
              <form className="script-inline-form" onSubmit={handleAddManualReq}>
                <input
                  placeholder="添加硬性要求，例如：每集 1400 汉字左右、全程现实都市不加奇幻设定…"
                  value={newReqText}
                  onChange={(e) => setNewReqText(e.target.value)}
                />
                <button type="submit" className="script-btn-ice">
                  添加要求
                </button>
              </form>

              {requirements.length === 0 ? (
                <p className="script-rail-empty">你在对话指令里提到的集数、字数、禁止事项会在完成后汇总到这里，也可手动添加。</p>
              ) : (
                <div className="script-req-list">
                  {requirements.map((req) => (
                    <div key={req.id} className={`script-req-item ${req.active ? '' : 'is-disabled'}`}>
                      <div>
                        <strong>{req.ruleText}</strong>
                        {req.sourceQuote && <small>来源：{req.sourceQuote}</small>}
                      </div>
                      <button
                        type="button"
                        className="script-btn-ghost"
                        onClick={async () => {
                          try {
                            const res = await api.updateScriptRequirement(req.id, { active: !req.active });
                            if (mountedRef.current) {
                              setRequirements((prev) => prev.map((r) => (r.id === res.requirement.id ? res.requirement : r)));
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
            </div>

            {notesSlot && (
              <div className="script-legacy-notes-wrap">
                <h4>创作备忘（自由随手记，不自动作为硬性要求）</h4>
                {notesSlot}
              </div>
            )}
          </div>
        </section>

        {/* 右栏：主编剧与叠加手艺、流式共创讨论与明码标价提交舱 */}
        <aside className={`script-pane script-right-chat ${mobilePane === 'chat' ? 'is-mobile-active' : ''}`}>
          <div className="script-capability-bar">
            <div className="script-cap-row">
              <label className="script-cap-select">
                <span>主编剧</span>
                <select
                  value={mainAgent}
                  disabled={streaming}
                  onChange={(e) => void handleSelectMainAgent(e.target.value as MainAgentId)}
                >
                  {MAIN_AGENT_CATALOG.map((ag) => (
                    <option key={ag.id} value={ag.id}>
                      {ag.shortLabel}
                    </option>
                  ))}
                </select>
              </label>

              {!['scoring', 'teardown', 'translate'].includes(mainAgent) && (
                <div className="script-overlay-dropdown">
                  <button
                    type="button"
                    className={`script-overlay-trigger ${skillOverlays.length ? 'has-active' : ''}`}
                    onClick={() => setShowOverlayMenu((v) => !v)}
                  >
                    <span>同时处理{skillOverlays.length ? ` (${skillOverlays.length})` : ''}</span>
                    <ChevronDown size={13} />
                  </button>
                  {showOverlayMenu && (
                    <div className="script-popover-card is-right">
                      <small className="script-popover-hint">可多选，从下一次发送起生效：</small>
                      {SKILL_OVERLAY_CATALOG.map((sk) => {
                        const checked = skillOverlays.includes(sk.id);
                        return (
                          <button
                            key={sk.id}
                            type="button"
                            className={`script-overlay-opt ${checked ? 'is-checked' : ''}`}
                            onClick={() => void handleToggleOverlay(sk.id)}
                          >
                            <div>
                              <strong>{sk.label}</strong>
                              <small>{sk.description}</small>
                            </div>
                            {checked && <Check size={14} />}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {textModels.length > 1 && (
                <select
                  aria-label="选择文本模型"
                  className="script-model-mini-select"
                  value={selectedModelKey}
                  disabled={streaming}
                  onChange={(e) => setSelectedModelKey(e.target.value)}
                >
                  {textModels.map((m) => (
                    <option key={m.key} value={m.key}>
                      {m.label}
                    </option>
                  ))}
                </select>
              )}
            </div>

            {/* 剧本翻译专属四维语言选择器 */}
            {mainAgent === 'translate' && (
              <div className="script-translate-bar">
                <label>
                  <span>发行市场</span>
                  <select
                    value={translationConfig.targetMarket}
                    onChange={(e) => setTranslationConfig((c) => ({ ...c, targetMarket: e.target.value }))}
                  >
                    {TARGET_MARKETS.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>译成语言</span>
                  <select
                    value={translationConfig.dialogueLanguage}
                    onChange={(e) => setTranslationConfig((c) => ({ ...c, dialogueLanguage: e.target.value }))}
                  >
                    {TARGET_LANGUAGES.map((lang) => (
                      <option key={lang} value={lang}>
                        {lang}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>画面提示词</span>
                  <select
                    value={translationConfig.promptLanguage}
                    onChange={(e) => setTranslationConfig((c) => ({ ...c, promptLanguage: e.target.value }))}
                  >
                    <option value="英语">英语</option>
                    <option value="简体中文">简体中文</option>
                  </select>
                </label>
              </div>
            )}
          </div>

          {/* 共创消息流 */}
          <div className="script-chat-feed">
            {messages.length === 0 && !streaming && (
              <div className="script-chat-welcome">
                <strong>{MAIN_AGENT_CATALOG.find((a) => a.id === mainAgent)?.label}</strong>
                <p>{MAIN_AGENT_CATALOG.find((a) => a.id === mainAgent)?.description}</p>
                <small>切换主编剧或上传素材不扣积分；下方按钮会在执行前写清本次积分。</small>
              </div>
            )}

            {messages.map((msg) => (
              <div key={msg.id} className={`script-msg script-msg-${msg.role}`}>
                <div className="script-msg-meta">
                  <strong>
                    {msg.role === 'user' ? '你' : MAIN_AGENT_CATALOG.find((a) => a.id === msg.mainAgent)?.shortLabel || '主编剧'}
                  </strong>
                  {msg.role === 'user' && msg.creditCost > 0 && (
                    <span>{msg.refunded ? `已退回 ${msg.creditCost} 积分` : `✦ ${msg.creditCost}`}</span>
                  )}
                </div>
                <div className="script-msg-body">
                  {msg.content.length > 680 && msg.documentId
                    ? `${msg.content.slice(0, 420)}…\n（完整稿件已写入左侧作品区）`
                    : msg.content}
                </div>

                {msg.documentId && (
                  <button
                    type="button"
                    className="script-doc-jump-chip"
                    onClick={() => {
                      const d = documents.find((x) => x.id === msg.documentId);
                      if (d) void handleSelectDocument(d);
                    }}
                  >
                    <FileText size={13} />
                    <span>在作品区查看对应版本</span>
                    <ChevronRight size={13} />
                  </button>
                )}
              </div>
            ))}

            {/* 实时展示待确认的核心设定卡片（区分新增与修改对比，B09） */}
            {proposedBibleItems.map((prop) => (
              <div key={prop.id} className="script-chat-proposal-card">
                <div className="script-proposal-title">
                  <ShieldAlert size={14} />
                  <span>
                    {prop.replacesId
                      ? `拟修改${BIBLE_CATEGORY_LABELS[prop.category]}：${prop.name}`
                      : `拟添加${BIBLE_CATEGORY_LABELS[prop.category]}：${prop.name}`}
                  </span>
                </div>
                {prop.replacesId ? (
                  <div className="script-proposal-diff">
                    {prop.previousSummary && <small>原设定：{prop.previousSummary}</small>}
                    <span>拟改为：{prop.summary}</span>
                  </div>
                ) : (
                  <p>{prop.summary}</p>
                )}
                {prop.sourceEpisode && <small>关联集场：{prop.sourceEpisode}</small>}
                <div className="script-bible-card-actions">
                  <button type="button" className="script-btn-ice" onClick={() => void handleBibleDecision(prop.id, 'confirm')}>
                    {prop.replacesId ? '确认修改' : '确认添加'}
                  </button>
                  <button type="button" className="script-btn-ghost" onClick={() => void handleBibleDecision(prop.id, 'reject')}>
                    {prop.replacesId ? '保留原设定' : '暂不添加'}
                  </button>
                </div>
              </div>
            ))}

            {(streaming || uploadingMaterial) && (
              <div className="script-stream-status">
                <Loader2 size={15} className="spin" />
                <span>{stageMessage || '正在生成回复，请稍候…'}</span>
                {uploadingMaterial && (
                  <button
                    type="button"
                    className="script-mini-link"
                    onClick={() => uploadAbortRef.current?.abort()}
                  >
                    取消读取
                  </button>
                )}
              </div>
            )}

            {refundNotice && (
              <div className="script-refund-alert" role="alert">
                <span>{refundNotice}</span>
                <button type="button" className="icon-button" aria-label="关闭提示" onClick={() => setRefundNotice('')}>
                  <X size={13} />
                </button>
              </div>
            )}

            {/* 最新回复末尾 1~4 张下一步快捷动作建议卡（自动同步所需主编剧与计费档位，B04） */}
            {!streaming && lastAssistantMsg && lastAssistantMsg.suggestions.length > 0 && (
              <div className="script-suggestions-wrap">
                <small>接下来你可以：</small>
                <div className="script-suggestions-list">
                  {lastAssistantMsg.suggestions.map((sug: NextActionSuggestion, idx: number) => {
                    const matchedAgent = inferMainAgentForTask(sug.taskType, mainAgent);
                    const verifiedCost = resolveScriptTaskCreditCost(sug.taskType);
                    return (
                      <button
                        key={idx}
                        type="button"
                        className={`script-suggest-card ${sug.recommended ? 'is-rec' : ''}`}
                        onClick={() => {
                          setMainAgent(matchedAgent);
                          setTaskType(sug.taskType);
                          void executeTurn({
                            prompt: sug.prompt,
                            overrideAgent: matchedAgent,
                            overrideTaskType: sug.taskType,
                          });
                        }}
                      >
                        <span>
                          {sug.recommended ? '推荐 · ' : ''}
                          {sug.label}
                        </span>
                        <em>✦ {verifiedCost}</em>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div ref={chatEndRef} />
          </div>

          {/* 底部输入与明码标价提交舱 */}
          <div className="script-composer-dock">
            {/* 原片视频切镜就绪确认卡：清晰展示覆盖区间与 15 积分，点下方按钮才真正扣费执行（B05 / B16） */}
            {stagedVideo && (
              <div className="script-staged-video-card">
                <div>
                  <strong>已就绪原片：《{stagedVideo.fileName}》（尚未扣积分）</strong>
                  <small>
                    覆盖 0–{stagedVideo.coverage.analyzedDurationSec}s / 全长 {stagedVideo.coverage.totalDurationSec}s ·{' '}
                    {stagedVideo.coverage.samplingMode === 'uniform_fallback'
                      ? `均匀节拍采样 ${stagedVideo.shots.length} 段`
                      : `切出 ${stagedVideo.shots.length} 镜`}
                    （最多抽样送审 {Math.min(5, stagedVideo.shots.length)} 张关键帧） ·{' '}
                    {stagedVideo.coverage.audioStatus === 'audible'
                      ? `已提取前 ${stagedVideo.coverage.audioAnalyzedSec}s 音轨`
                      : stagedVideo.coverage.audioStatus === 'skipped_oversize'
                        ? '超 64MB 已跳过音轨（仅按画面分析）'
                        : stagedVideo.coverage.audioStatus === 'silent'
                          ? '原片静音（0s 人声，仅按画面分析）'
                          : '音轨解码未成功（0s 音轨，仅依据画面分析）'}
                  </small>
                </div>
                <button
                  type="button"
                  className="icon-button"
                  aria-label="移除待分析视频"
                  onClick={() => {
                    setStagedVideo(null);
                    setTaskType('text_teardown');
                  }}
                >
                  <X size={14} />
                </button>
              </div>
            )}

            {/* 任务规模/档位切换条 */}
            <div className="script-task-tier-row">
              {['gm3-1', 'coauthor-2-2', 'vee-2-1', 'novel-1-2'].includes(mainAgent) && !stagedVideo && (
                <>
                  <button
                    type="button"
                    className={`script-tier-pill ${taskType === 'chat' ? 'is-on' : ''}`}
                    onClick={() => setTaskType('chat')}
                  >
                    单轮讨论/大纲 · 5 积分
                  </button>
                  {mainAgent === 'coauthor-2-2' && (
                    <button
                      type="button"
                      className={`script-tier-pill ${taskType === 'coauthor_plan' ? 'is-on' : ''}`}
                      onClick={() => setTaskType('coauthor_plan')}
                    >
                      共创策划 · 15 积分
                    </button>
                  )}
                  {mainAgent === 'novel-1-2' && (
                    <button
                      type="button"
                      className={`script-tier-pill ${taskType === 'novel_breakdown' ? 'is-on' : ''}`}
                      onClick={() => setTaskType('novel_breakdown')}
                    >
                      拆解原著 · 15 积分
                    </button>
                  )}
                  <button
                    type="button"
                    className={`script-tier-pill ${taskType === 'batch_episodes' ? 'is-on' : ''}`}
                    onClick={() => setTaskType('batch_episodes')}
                  >
                    连写 3 集正文 · 15 积分
                  </button>
                </>
              )}
              {mainAgent === 'translate' && !stagedVideo && (
                <>
                  <button
                    type="button"
                    className={`script-tier-pill ${taskType === 'single_translate' ? 'is-on' : ''}`}
                    onClick={() => setTaskType('single_translate')}
                  >
                    单集翻译 · 5 积分
                  </button>
                  <button
                    type="button"
                    className={`script-tier-pill ${taskType === 'multi_translate' ? 'is-on' : ''}`}
                    onClick={() => setTaskType('multi_translate')}
                  >
                    多集术语翻译 · 15 积分
                  </button>
                </>
              )}
              {mainAgent === 'teardown' && (
                <>
                  <button
                    type="button"
                    className={`script-tier-pill ${!stagedVideo && taskType === 'text_teardown' ? 'is-on' : ''}`}
                    onClick={() => {
                      setStagedVideo(null);
                      setTaskType('text_teardown');
                    }}
                  >
                    文本拉片 · 5 积分
                  </button>
                  <button
                    type="button"
                    className={`script-tier-pill ${stagedVideo || taskType === 'video_teardown' ? 'is-on' : ''}`}
                    onClick={() => {
                      if (!stagedVideo) fileInputRef.current?.click();
                      setTaskType('video_teardown');
                    }}
                  >
                    原片视频拉片 · 15 积分
                  </button>
                </>
              )}
            </div>

            <textarea
              rows={3}
              maxLength={12000}
              disabled={streaming || uploadingMaterial}
              placeholder={
                stagedVideo
                  ? '可补充关注重点（选填），或直接点右下角「视频拉片 · 共 15 积分」开始分析…'
                  : mainAgent === 'teardown'
                    ? '粘贴剧本片段做文本拉片，或先传原片视频准备切镜…'
                    : mainAgent === 'scoring'
                      ? '补充你最关心的评分重点，或直接对当前选中稿件/已勾选原稿发起五维评分…'
                      : mainAgent === 'translate'
                        ? `补充口吻要求，或直接对当前稿件/已勾选原稿译成${translationConfig.dialogueLanguage}…`
                        : '说说你想写的故事、人物设定或本轮修改意见（长原著可指定“第X章”或“尾章”）…'
              }
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  if (canSubmitTurn) {
                    void executeTurn({ prompt: inputText.trim(), consumeStagedVideo: Boolean(stagedVideo) });
                  }
                }
              }}
            />

            <div className="script-composer-foot">
              <div className="script-composer-left-tools">
                <button
                  type="button"
                  className="script-attach-btn"
                  disabled={streaming || uploadingMaterial}
                  onClick={() => fileInputRef.current?.click()}
                  title="上传素材仅作准备不扣分，支持视频（MP4/MOV/WebM）与文稿（TXT/MD/DOCX/SRT/VTT）"
                >
                  <Upload size={14} />
                  <span>{mainAgent === 'teardown' ? '传视频/剧本' : '传原稿'}</span>
                </button>
                <small className="script-precharge-hint">开始前预扣，扣退见「积分明细」</small>
              </div>

              {creditShortfall > 0 ? (
                <button type="button" className="script-shortfall-btn" onClick={onOpenCredits}>
                  <Coins size={13} />
                  <span>还差 {creditShortfall} 积分｜查看积分</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="script-submit-btn"
                  disabled={!canSubmitTurn}
                  onClick={() => void executeTurn({ prompt: inputText.trim(), consumeStagedVideo: Boolean(stagedVideo) })}
                >
                  <Send size={13} />
                  <span>{currentActionButtonLabel}</span>
                </button>
              )}
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
