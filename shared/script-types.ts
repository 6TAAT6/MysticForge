export type MainAgentId = 'gm3-1' | 'coauthor-2-2' | 'vee-2-1' | 'novel-1-2' | 'teardown' | 'scoring' | 'translate';
export type SkillOverlayId = 'humanize' | 'content-compliance' | 'outline-script';
export type ScriptTaskType =
  | 'chat' | 'polish' | 'text_teardown' | 'single_translate'
  | 'video_teardown' | 'deep_scoring' | 'novel_breakdown' | 'multi_translate' | 'batch_episodes' | 'coauthor_plan';

export interface MainAgentMeta {
  id: MainAgentId;
  label: string;
  shortLabel: string;
  description: string;
  defaultTaskType: ScriptTaskType;
  isSpecialist: boolean;
}

export interface SkillOverlayMeta {
  id: SkillOverlayId;
  label: string;
  description: string;
}

export const MAIN_AGENT_CATALOG: readonly MainAgentMeta[] = [
  {
    id: 'gm3-1', label: '全流程编剧', shortLabel: '全流程编剧',
    description: '构思人物大纲，逐集创作分场剧本。',
    defaultTaskType: 'chat', isSpecialist: false,
  },
  {
    id: 'coauthor-2-2', label: '参考剧再创作', shortLabel: '参考剧再创作',
    description: '提炼参考剧骨架，衍生全新故事与分集正文。',
    defaultTaskType: 'coauthor_plan', isSpecialist: false,
  },
  {
    id: 'vee-2-1', label: '海外付费短剧', shortLabel: '海外短剧',
    description: '竖屏黄金开场、高密冲突与集尾悬念。',
    defaultTaskType: 'chat', isSpecialist: false,
  },
  {
    id: 'novel-1-2', label: '小说转剧本', shortLabel: '小说改编',
    description: '拆解原著章节与分集细纲，改编标准剧本。',
    defaultTaskType: 'novel_breakdown', isSpecialist: true,
  },
  {
    id: 'teardown', label: '剧本拉片', shortLabel: '拉片',
    description: '拆解开场钩子、情绪节奏与付费卡点。',
    defaultTaskType: 'text_teardown', isSpecialist: true,
  },
  {
    id: 'scoring', label: '剧本评分', shortLabel: '评分',
    description: '五维诊断打分，定位问题原句并给出改法。',
    defaultTaskType: 'deep_scoring', isSpecialist: true,
  },
  {
    id: 'translate', label: '剧本翻译', shortLabel: '翻译',
    description: '统一术语人名，多语种本土化对白对照。',
    defaultTaskType: 'single_translate', isSpecialist: true,
  },
];

export const SKILL_OVERLAY_CATALOG: readonly SkillOverlayMeta[] = [
  { id: 'humanize', label: '去除机器腔', description: '用具体动作和人物自己的口吻替换套话。' },
  { id: 'content-compliance', label: '内容合规', description: '定位风险原句，给出保留戏剧效果的改法。' },
  { id: 'outline-script', label: '大纲转剧本', description: '按定稿大纲逐场扩写动作与台词。' },
];

export function resolveScriptTaskCreditCost(taskType: ScriptTaskType): 5 | 15 {
  switch (taskType) {
    case 'chat':
    case 'polish':
    case 'text_teardown':
    case 'single_translate':
      return 5;
    case 'video_teardown':
    case 'deep_scoring':
    case 'novel_breakdown':
    case 'multi_translate':
    case 'batch_episodes':
    case 'coauthor_plan':
      return 15;
  }
}

/**
 * 点击下一步动作建议卡或切换任务类型时，自动对齐所需的主编剧身份，避免以评分/拉片高价跑普通对话规则。
 */
export function inferMainAgentForTask(taskType: ScriptTaskType, currentAgent: MainAgentId): MainAgentId {
  switch (taskType) {
    case 'deep_scoring':
      return 'scoring';
    case 'video_teardown':
    case 'text_teardown':
      return 'teardown';
    case 'single_translate':
    case 'multi_translate':
      return 'translate';
    case 'novel_breakdown':
      return 'novel-1-2';
    case 'coauthor_plan':
      return 'coauthor-2-2';
    case 'batch_episodes':
      return ['gm3-1', 'coauthor-2-2', 'vee-2-1', 'novel-1-2'].includes(currentAgent) ? currentAgent : 'gm3-1';
    case 'polish':
    case 'chat':
      return ['scoring', 'teardown', 'translate'].includes(currentAgent) ? 'gm3-1' : currentAgent;
  }
}

export interface TurnContractValidationInput {
  mainAgent: MainAgentId;
  taskType: ScriptTaskType;
  hasVideoPayload?: boolean;
  hasVideoShots: boolean;
  hasTranslationLanguage: boolean;
  isMultiEpisodeContent?: boolean;
  expectedCreditCost?: number;
}

export interface TurnContractValidationResult {
  ok: boolean;
  error?: string;
  status?: number;
  mainAgent: MainAgentId;
  taskType: ScriptTaskType;
  creditCost: 5 | 15;
}

const GENERAL_WRITER_AGENTS = new Set<MainAgentId>(['gm3-1', 'coauthor-2-2', 'vee-2-1', 'novel-1-2']);

/**
 * 前后端唯一的任务 × 主编剧 × 素材 × 积分档位双向权威校验器。
 */
export function validateScriptTurnContract(input: TurnContractValidationInput): TurnContractValidationResult {
  const {
    mainAgent,
    taskType,
    hasVideoPayload,
    hasVideoShots,
    hasTranslationLanguage,
    isMultiEpisodeContent,
    expectedCreditCost,
  } = input;
  const creditCost = resolveScriptTaskCreditCost(taskType);

  if (hasVideoPayload && !hasVideoShots) {
    return {
      ok: false,
      status: 400,
      error: '视频拉片素材缺少有效的镜头采样时间段或画面证据，请重新选择有效视频（未扣积分）',
      mainAgent: 'teardown',
      taskType: 'video_teardown',
      creditCost: 15,
    };
  }
  if ((hasVideoShots || hasVideoPayload) && (taskType !== 'video_teardown' || mainAgent !== 'teardown')) {
    return {
      ok: false,
      status: 400,
      error: '携带原片视频切镜素材时，必须搭配拉片智能体并使用视频拉片模式（未扣积分）',
      mainAgent: 'teardown',
      taskType: 'video_teardown',
      creditCost: 15,
    };
  }
  if (taskType === 'video_teardown' && !hasVideoShots) {
    return {
      ok: false,
      status: 400,
      error: '视频拉片任务缺少已切分的有效镜头画面，请先选择视频文件（未扣积分）',
      mainAgent: 'teardown',
      taskType,
      creditCost,
    };
  }
  if ((taskType === 'text_teardown' || taskType === 'video_teardown') && mainAgent !== 'teardown') {
    return {
      ok: false,
      status: 400,
      error: '拉片任务必须搭配「剧本与视频拉片」智能体执行（未扣积分）',
      mainAgent: 'teardown',
      taskType,
      creditCost,
    };
  }
  if (mainAgent === 'teardown' && !['text_teardown', 'video_teardown'].includes(taskType)) {
    return {
      ok: false,
      status: 400,
      error: '拉片模式仅支持文本拉片或视频拉片',
      mainAgent,
      taskType: hasVideoShots ? 'video_teardown' : 'text_teardown',
      creditCost: hasVideoShots ? 15 : 5,
    };
  }
  if (mainAgent === 'scoring' && taskType !== 'deep_scoring') {
    return {
      ok: false,
      status: 400,
      error: '剧本深度评分任务类型不匹配；如需局部改写请切换为编剧润色',
      mainAgent,
      taskType: 'deep_scoring',
      creditCost: 15,
    };
  }
  if (taskType === 'deep_scoring' && mainAgent !== 'scoring') {
    return {
      ok: false,
      status: 400,
      error: '深度评分任务必须搭配「剧本深度评分」智能体执行',
      mainAgent: 'scoring',
      taskType,
      creditCost: 15,
    };
  }
  if (mainAgent === 'translate') {
    if (!['single_translate', 'multi_translate'].includes(taskType)) {
      return {
        ok: false,
        status: 400,
        error: '剧本翻译仅支持单集翻译或多集术语翻译',
        mainAgent,
        taskType: 'single_translate',
        creditCost: 5,
      };
    }
    if (!hasTranslationLanguage) {
      return {
        ok: false,
        status: 400,
        error: '请选择译入的目标对白语言',
        mainAgent,
        taskType,
        creditCost,
      };
    }
    if (taskType === 'single_translate' && isMultiEpisodeContent) {
      return {
        ok: false,
        status: 409,
        error: '检测到待译内容包含多集或较长篇幅，已切换为多集术语翻译模式，请确认后继续',
        mainAgent,
        taskType: 'multi_translate',
        creditCost: 15,
      };
    }
  }
  if (['single_translate', 'multi_translate'].includes(taskType) && mainAgent !== 'translate') {
    return {
      ok: false,
      status: 400,
      error: '翻译任务必须搭配「剧本翻译与本土化」智能体执行',
      mainAgent: 'translate',
      taskType,
      creditCost,
    };
  }
  if (taskType === 'novel_breakdown' && mainAgent !== 'novel-1-2') {
    return {
      ok: false,
      status: 400,
      error: '原著拆解任务必须搭配「小说改编」智能体执行',
      mainAgent: 'novel-1-2',
      taskType,
      creditCost: 15,
    };
  }
  if (taskType === 'coauthor_plan' && mainAgent !== 'coauthor-2-2') {
    return {
      ok: false,
      status: 400,
      error: '共创策划任务必须搭配「爆款共创」智能体执行',
      mainAgent: 'coauthor-2-2',
      taskType,
      creditCost: 15,
    };
  }
  if (['chat', 'polish', 'batch_episodes'].includes(taskType) && !GENERAL_WRITER_AGENTS.has(mainAgent)) {
    return {
      ok: false,
      status: 400,
      error: '编剧共创、局部改写与连写分集任务须选择编剧类主智能体执行',
      mainAgent: 'gm3-1',
      taskType,
      creditCost,
    };
  }
  if (expectedCreditCost !== undefined && expectedCreditCost !== creditCost) {
    return {
      ok: false,
      status: 409,
      error: '任务处理规格已更新，请重新提交',
      mainAgent,
      taskType,
      creditCost,
    };
  }

  return { ok: true, mainAgent, taskType, creditCost };
}

export type ScriptDocumentKind = 'script' | 'outline' | 'analysis' | 'teardown' | 'scoring' | 'translation';

export interface EpisodeCharStat {
  episodeNumber: number;
  title: string;
  hanCharacters: number;
  netCharacters: number;
  sceneCount: number;
}

export interface ScriptTextStats {
  hanCharacters: number;
  netCharacters: number;
  lineCount: number;
  episodeCount: number;
  sceneCount: number;
  episodes: EpisodeCharStat[];
}

export interface ScriptTocItem {
  anchorId: string;
  level: 'episode' | 'scene' | 'section';
  label: string;
  episodeNumber?: number;
  sceneCode?: string;
  lineIndex: number;
}

export type ScriptBlockKind =
  | 'episode_heading' | 'scene_heading' | 'cast_line' | 'action' | 'dialogue' | 'section_heading' | 'paragraph';

export interface ScriptLineBlock {
  anchorId: string;
  lineIndex: number;
  kind: ScriptBlockKind;
  text: string;
  speaker?: string;
  stageDirection?: string;
  dialogue?: string;
  sceneCode?: string;
  episodeNumber?: number;
}

export type StoryBibleCategory = 'world_rule' | 'character' | 'relationship' | 'key_item' | 'scene' | 'timeline';

// 核心设定的新增与改动均需用户确认。
export const CORE_BIBLE_CATEGORIES: readonly StoryBibleCategory[] = ['world_rule', 'character', 'relationship', 'key_item'];
export type StoryBibleStatus = 'proposed' | 'confirmed' | 'rejected';

export interface StoryBibleItem {
  id: string;
  projectId: string;
  category: StoryBibleCategory;
  name: string;
  summary: string;
  details: string;
  status: StoryBibleStatus;
  sourceEpisode?: string;
  replacesId?: string | null;
  previousSummary?: string | null;
  syncedAssetId?: string | null;
  updatedAt: number;
}

export interface RequirementItem {
  id: string;
  projectId: string;
  ruleText: string;
  sourceQuote: string;
  active: boolean;
  updatedAt: number;
}

export interface NextActionSuggestion {
  label: string;
  prompt: string;
  taskType: ScriptTaskType;
  creditCost: 5 | 15;
  recommended?: boolean;
}

export interface VideoShotFrameInput {
  shotNumber: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  thumbnailDataUrl?: string;
  motionScore?: number;
  hsvScore?: number;
  transitionType?: import('./four-tools-types.ts').ShotTransitionKind;
  speakerHint?: string;
  transcript?: string;
}

export interface TeardownShotAnalysis {
  shotNumber: number;
  timeRange: string;
  startSec: number;
  endSec: number;
  shotScale: string;
  visualAction: string;
  dialogue: string;
  hookOrBeat: string;
  emotionScore: number;
  transitionType?: import('./four-tools-types.ts').ShotTransitionKind;
  speakerHint?: string;
  thumbnailDataUrl?: string;
}

export type VideoAudioCoverageStatus = 'audible' | 'silent' | 'skipped_oversize' | 'decode_failed';
export type VideoSamplingMode = 'scene_cut' | 'uniform_fallback';

export interface VideoCoverageMeta {
  totalDurationSec: number;
  analyzedDurationSec: number;
  audioAnalyzedSec: number;
  audioStatus: VideoAudioCoverageStatus;
  samplingMode: VideoSamplingMode;
  hardCutCount?: number;
  fadeCount?: number;
  speakerCount?: number;
  pairedSubtitleCount?: number;
}

export interface TeardownReport {
  hookType: string;
  goldenThreeSecReview: string;
  avgShotDurationSec: number;
  payoffCliffhanger: string;
  reusableSkeleton: string;
  shots: TeardownShotAnalysis[];
  coverage?: VideoCoverageMeta;
}

export interface ScoringDimensionItem {
  dimension: string;
  score: number;
  maxScore: 5;
  anchorSummary: string;
  episodeScene: string;
  quote: string;
  issue: string;
  fixSuggestion: string;
  matchedAnchorId?: string | null;
}

export interface ScoringReport {
  overallScore: number;
  verdict: '推荐推进' | '修改后可用' | '建议重构';
  logline: string;
  summary: string;
  dimensions: ScoringDimensionItem[];
  genreTrack?: import('./four-tools-types.ts').ScoringGenreTrack;
  detectedGenre?: string;
  healthMetrics?: import('./four-tools-types.ts').DramaticHealthMetrics;
}

export interface VisualAssetLockItem {
  name: string;
  assetCategory: '人设' | '场景' | '道具';
  visualAppearance: string;
  consistencyAnchor: string;
  sourceRef: string;
}

export interface TranslationConfig {
  targetMarket: string;
  scriptLanguage: string;
  dialogueLanguage: string;
  promptLanguage: string;
  customGlossary?: import('./four-tools-types.ts').GlossaryLockEntry[];
}

export interface TranslationGlossaryItem {
  sourceTerm: string;
  targetTerm: string;
  category: '人名' | '称谓' | '专有名词' | '口头禅';
  note: string;
}

export interface TranslationLinePair {
  anchorId: string;
  speaker?: string;
  sourceText: string;
  literalDraft?: string;
  localizedText: string;
  lipSyncHint?: string;
  startSec?: number;
  endSec?: number;
}

export interface TranslationReport {
  config: TranslationConfig;
  glossary: TranslationGlossaryItem[];
  lines: TranslationLinePair[];
  culturalNotes: string[];
  hasMatchedTimeline?: boolean;
}

export interface ScriptMaterialItem {
  id: string;
  projectId: string;
  name: string;
  mimeType: string;
  kind: 'document' | 'video' | 'subtitle';
  charCount: number;
  textPreview: string;
  metaJson?: string;
  createdAt: number;
}

export interface ScriptDocumentRecord {
  id: string;
  projectId: string;
  sessionId: string | null;
  title: string;
  kind: ScriptDocumentKind;
  version: number;
  content: string;
  contentLoaded?: boolean;
  stats: ScriptTextStats;
  toc: ScriptTocItem[];
  structuredJson?: string | null;
  createdAt: number;
}

export interface ScriptSessionRecord {
  id: string;
  projectId: string;
  title: string;
  mainAgent: MainAgentId;
  skillOverlays: SkillOverlayId[];
  updatedAt: number;
  createdAt: number;
}

export interface ScriptMessageRecord {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  content: string;
  mainAgent: MainAgentId;
  skillOverlays: SkillOverlayId[];
  documentId?: string | null;
  suggestions: NextActionSuggestion[];
  proposals: Array<Omit<StoryBibleItem, 'id' | 'projectId' | 'updatedAt'>>;
  creditCost: number;
  refunded?: boolean;
  createdAt: number;
}
