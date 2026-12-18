import type { BookChapterSlice } from './script-manuscript-core.ts';

/** 剧本拉片的切镜、声线分段与字幕对齐。 */
export type ShotTransitionKind = 'hard_cut' | 'fade' | 'uniform';

export interface RgbaThumbnailFrame {
  timeSec: number;
  width: number;
  height: number;
  rgba: Uint8ClampedArray | Uint8Array;
}

export interface DetectedSceneShot {
  shotNumber: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  captureSec: number;
  motionScore: number;
  hsvScore: number;
  lumaMean: number;
  transitionType: ShotTransitionKind;
}

export interface SceneDetectOptions {
  maxShots?: number;
  minShotGapSec?: number;
  contentThreshold?: number;
  adaptiveRatio?: number;
  fadeLumaThreshold?: number;
}

export interface SceneDetectResult {
  shots: DetectedSceneShot[];
  samplingMode: 'scene_cut' | 'uniform_fallback';
  hardCutCount: number;
  fadeCount: number;
}

export interface SpeechVadSegment {
  segmentIndex: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  speakerTag: string;
  pitchHz: number;
  energyRms: number;
}

export interface AudioVadOptions {
  minSpeechSec?: number;
  mergeGapSec?: number;
  maxSpeakers?: number;
}

export interface AudioVadClusteringResult {
  hasAudibleSpeech: boolean;
  speakerCount: number;
  speechRatio: number;
  segments: SpeechVadSegment[];
}

export interface SubtitleCue {
  index: number;
  startSec: number;
  endSec: number;
  speaker?: string;
  text: string;
}

export interface AlignedShotTranscript {
  shotNumber: number;
  speakerHint?: string;
  transcript: string;
  source: 'subtitle' | 'vad_asr' | 'vad_only' | 'empty';
}

/** 剧本评分的题材量表与文本体检。 */
export type ScoringGenreTrack =
  | 'auto'
  | 'female_romance'
  | 'male_counterattack'
  | 'suspense_mystery'
  | 'urban_family'
  | 'overseas_vertical';

export interface SlopHitItem {
  phrase: string;
  category: '机器套话' | '空泛情绪' | '网文陈词';
  lineIndex: number;
  anchorId: string;
  episodeScene: string;
  snippet: string;
}

export interface PacingAlertItem {
  kind: 'long_dialogue' | 'missing_action_run' | 'weak_episode_ending';
  anchorId: string;
  episodeScene: string;
  detail: string;
}

export interface DramaticHealthMetrics {
  totalDialogues: number;
  totalActions: number;
  actionToDialogueRatio: number;
  estimatedDurationSec: number;
  maxDialogueChars: number;
  slopHits: SlopHitItem[];
  pacingAlerts: PacingAlertItem[];
  healthScore100: number;
}

/** 小说转剧本的原文章节与分批改编建议。 */
export interface NovelChapterPlanItem {
  batchIndex: number;
  startChapter: number;
  endChapter: number;
  titleRange: string;
  totalChars: number;
  suggestedEpisodes: number;
}

export interface NovelAdaptationPlan {
  chapters: BookChapterSlice[];
  batches: NovelChapterPlanItem[];
  isAutoSegmented: boolean;
}

/** 剧本翻译的术语锁定与口型时长评估。 */
export interface GlossaryLockEntry {
  sourceTerm: string;
  targetTerm: string;
  category: '人名' | '称谓' | '专有名词' | '口头禅';
  note?: string;
  locked?: boolean;
}

export interface LineFitAssessment {
  ratio: number;
  maxRecommendedChars: number;
  status: 'fit' | 'slightly_long' | 'overlong';
  hint: string;
}
