/**
 * 浏览器原生原片视频切镜头（PySceneDetect 风格 HSV + 暗场自适应 + 黑场渐隐转场检测）、
 * 关键帧最佳曝光缩略图提取、单声道 WAV 音轨提取与 FunClip 风格 VAD 声纹说话人聚类及 SRT/VTT 字幕解析。
 * 零外部依赖，兼容 MP4 / MOV / WebM 短剧参考视频，在不依赖服务器安装 ffmpeg 的前提下完成高精度分镜与声纹抽取。
 */

import type { ShotTransitionKind, SpeechVadSegment, RgbaThumbnailFrame } from '../../shared/four-tools-types.ts';
import type { VideoCoverageMeta } from '../../shared/script-types.ts';
import {
  alignSubtitlesAndVadToShots,
  analyzeMonoPcmVadAndSpeakers,
  detectVideoScenesPyStyle,
  parseSubtitleText,
} from '../../shared/video-audio-teardown-core.ts';

export interface ExtractedVideoShot {
  shotNumber: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  thumbnailDataUrl: string;
  motionScore: number;
  hsvScore: number;
  transitionType: ShotTransitionKind;
  speakerHint?: string;
}

export interface SubtitleCueItem {
  startSec: number;
  endSec: number;
  speaker?: string;
  text: string;
}

export interface VideoPreprocessResult {
  fileName: string;
  durationSec: number;
  width: number;
  height: number;
  shots: ExtractedVideoShot[];
  wavBase64: string | null;
  hasAudibleTrack: boolean;
  vadSegments: SpeechVadSegment[];
  speakerCount: number;
  coverage: VideoCoverageMeta;
}

export interface VideoPreprocessProgress {
  message: string;
  detectedShots?: number;
  percent: number;
}

const MAX_ANALYZE_DURATION_SEC = 300;
const MAX_SHOTS = 36;
const MIN_SHOT_GAP_SEC = 0.75;
const MAX_AUDIO_DECODE_BYTES = 96 * 1024 * 1024;
const MAX_AUDIO_DURATION_SEC = 180;
const TARGET_AUDIO_SAMPLE_RATE = 12000;

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * 解析 SRT 或 WebVTT 字幕文件，返回带起止秒数与说话人的台词片段列表。
 */
export function parseSubtitleCues(rawText: string): SubtitleCueItem[] {
  return parseSubtitleText(rawText).map((c) => ({
    startSec: round1(c.startSec),
    endSec: round1(c.endSec),
    ...(c.speaker ? { speaker: c.speaker } : {}),
    text: c.text,
  }));
}

function seekVideo(video: HTMLVideoElement, timeSec: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const target = Math.max(0, Math.min(timeSec, Math.max(0, video.duration - 0.05)));
    if (Math.abs(video.currentTime - target) < 0.02 && video.readyState >= 2) {
      resolve();
      return;
    }
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }, 2500);
    const onSeeked = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('视频帧读取失败，请确认视频编码格式受浏览器支持（推荐 MP4 H.264）'));
    };
    const cleanup = () => {
      window.clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
    };
    video.addEventListener('seeked', onSeeked, { once: true });
    video.addEventListener('error', onError, { once: true });
    video.currentTime = target;
  });
}

function encodeMonoWavBase64(samples: Float32Array, sampleRate: number): { base64: string; hasAudible: boolean } {
  let peak = 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const abs = Math.abs(samples[i]);
    if (abs > peak) peak = abs;
    sumSq += samples[i] * samples[i];
  }
  const rms = samples.length > 0 ? Math.sqrt(sumSq / samples.length) : 0;
  if (rms < 0.0015 || peak < 0.01) {
    return { base64: '', hasAudible: false };
  }

  const gain = peak > 0.05 && peak < 0.85 ? Math.min(2.2, 0.88 / peak) : 1;
  const numSamples = samples.length;
  const dataBytes = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i] * gain));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return { base64: window.btoa(binary), hasAudible: true };
}

async function extractCompressedAudioAndVad(
  file: File,
  signal?: AbortSignal,
): Promise<{
  base64: string | null;
  hasAudible: boolean;
  audioAnalyzedSec: number;
  audioStatus: VideoCoverageMeta['audioStatus'];
  vadSegments: SpeechVadSegment[];
  speakerCount: number;
}> {
  signal?.throwIfAborted();
  if (file.size > MAX_AUDIO_DECODE_BYTES) {
    return {
      base64: null,
      hasAudible: false,
      audioAnalyzedSec: 0,
      audioStatus: 'skipped_oversize',
      vadSegments: [],
      speakerCount: 0,
    };
  }
  const AudioCtx =
    window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    return {
      base64: null,
      hasAudible: false,
      audioAnalyzedSec: 0,
      audioStatus: 'decode_failed',
      vadSegments: [],
      speakerCount: 0,
    };
  }

  const ctx = new AudioCtx();
  try {
    const rawBuf = await file.arrayBuffer();
    signal?.throwIfAborted();
    const decoded = await ctx.decodeAudioData(rawBuf.slice(0));
    signal?.throwIfAborted();
    const clipSec = Math.min(decoded.duration, MAX_AUDIO_DURATION_SEC);
    const frameCount = Math.max(1, Math.floor(clipSec * TARGET_AUDIO_SAMPLE_RATE));
    const offline = new OfflineAudioContext(1, frameCount, TARGET_AUDIO_SAMPLE_RATE);
    const src = offline.createBufferSource();
    src.buffer = decoded;
    src.connect(offline.destination);
    src.start(0);
    const rendered = await offline.startRendering();
    signal?.throwIfAborted();
    const channelData = rendered.getChannelData(0);
    const { base64, hasAudible } = encodeMonoWavBase64(channelData, TARGET_AUDIO_SAMPLE_RATE);
    const vad = hasAudible
      ? analyzeMonoPcmVadAndSpeakers(channelData, TARGET_AUDIO_SAMPLE_RATE, { maxSpeakers: 3 })
      : { hasAudibleSpeech: false, speakerCount: 0, speechRatio: 0, segments: [] };
    return {
      base64: hasAudible ? base64 : null,
      hasAudible,
      audioAnalyzedSec: round1(clipSec),
      audioStatus: hasAudible ? 'audible' : 'silent',
      vadSegments: vad.segments,
      speakerCount: vad.speakerCount,
    };
  } catch (err) {
    if (signal?.aborted) throw err;
    return {
      base64: null,
      hasAudible: false,
      audioAnalyzedSec: 0,
      audioStatus: 'decode_failed',
      vadSegments: [],
      speakerCount: 0,
    };
  } finally {
    void ctx.close().catch(() => {});
  }
}

/**
 * 从用户选择的原片视频中自动切分镜头（HSV + 暗场自适应 + 黑场渐隐转场）、
 * 抓取避开黑场的代表帧缩略图，并提取单声道 WAV 音轨与声纹说话人区间（支持 AbortSignal 随时中止）。
 */
export async function preprocessVideoForTeardown(
  file: File,
  onProgress?: (progress: VideoPreprocessProgress) => void,
  signal?: AbortSignal,
): Promise<VideoPreprocessResult> {
  signal?.throwIfAborted();
  const objectUrl = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.preload = 'auto';
  video.muted = true;
  video.playsInline = true;
  video.src = objectUrl;

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('视频加载超时，请换用常规 MP4 视频后重试')), 12000);
      const onAbort = () => {
        window.clearTimeout(timer);
        reject(signal?.reason ?? new DOMException('已取消视频处理', 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      video.onloadedmetadata = () => {
        window.clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      video.onerror = () => {
        window.clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(new Error('无法读取该视频文件，请确认是有效的 MP4、MOV 或 WebM 视频'));
      };
    });

    const totalDuration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    if (totalDuration < 0.5) {
      throw new Error('视频时长过短，无法进行分镜拉片');
    }
    const width = video.videoWidth || 720;
    const height = video.videoHeight || 1280;
    const analyzeSpan = Math.min(totalDuration, MAX_ANALYZE_DURATION_SEC);
    const stepSec = analyzeSpan <= 50 ? 0.35 : analyzeSpan <= 120 ? 0.5 : analyzeSpan <= 210 ? 0.7 : 0.9;

    const sampleCanvas = document.createElement('canvas');
    sampleCanvas.width = 64;
    sampleCanvas.height = 36;
    const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });
    if (!sampleCtx) throw new Error('当前浏览器不支持画布采样');

    const sampledFrames: RgbaThumbnailFrame[] = [];
    onProgress?.({ message: '正在扫描画面色彩与转场切点…', percent: 8 });

    for (let t = 0; t <= analyzeSpan; t += stepSec) {
      signal?.throwIfAborted();
      const timeSec = round1(t);
      await seekVideo(video, timeSec);
      signal?.throwIfAborted();
      sampleCtx.drawImage(video, 0, 0, sampleCanvas.width, sampleCanvas.height);
      const img = sampleCtx.getImageData(0, 0, sampleCanvas.width, sampleCanvas.height);
      sampledFrames.push({
        timeSec,
        width: sampleCanvas.width,
        height: sampleCanvas.height,
        rgba: new Uint8ClampedArray(img.data),
      });
      const pct = Math.min(56, Math.round((t / Math.max(0.5, analyzeSpan)) * 48) + 8);
      if (sampledFrames.length % 8 === 0) {
        onProgress?.({ message: `正在扫描画面切点（${Math.round(t)}s / ${Math.round(analyzeSpan)}s）`, percent: pct });
      }
    }

    const sceneDetect = detectVideoScenesPyStyle(sampledFrames, round1(analyzeSpan), {
      maxShots: MAX_SHOTS,
      minShotGapSec: MIN_SHOT_GAP_SEC,
    });

    onProgress?.({
      message: `已识别 ${sceneDetect.shots.length} 个镜头，正在提取清晰代表帧…`,
      detectedShots: sceneDetect.shots.length,
      percent: 60,
    });

    const thumbCanvas = document.createElement('canvas');
    const isPortrait = height > width;
    thumbCanvas.width = isPortrait ? 180 : 280;
    thumbCanvas.height = Math.max(100, Math.round((thumbCanvas.width * height) / Math.max(1, width)));
    const thumbCtx = thumbCanvas.getContext('2d');
    if (!thumbCtx) throw new Error('无法初始化镜头缩略图画布');

    const rawShots: ExtractedVideoShot[] = [];
    for (let i = 0; i < sceneDetect.shots.length; i++) {
      signal?.throwIfAborted();
      const detected = sceneDetect.shots[i];
      await seekVideo(video, detected.captureSec);
      signal?.throwIfAborted();
      thumbCtx.drawImage(video, 0, 0, thumbCanvas.width, thumbCanvas.height);
      rawShots.push({
        shotNumber: detected.shotNumber,
        startSec: round1(detected.startSec),
        endSec: round1(detected.endSec),
        durationSec: Math.max(0.3, round1(detected.durationSec)),
        thumbnailDataUrl: thumbCanvas.toDataURL('image/jpeg', 0.66),
        motionScore: detected.motionScore,
        hsvScore: detected.hsvScore,
        transitionType: detected.transitionType,
      });
      onProgress?.({
        message: `正在抓取代表帧（${i + 1} / ${sceneDetect.shots.length}）`,
        detectedShots: sceneDetect.shots.length,
        percent: 60 + Math.round(((i + 1) / Math.max(1, sceneDetect.shots.length)) * 22),
      });
    }

    onProgress?.({ message: '正在分析人声区间与说话人声纹…', detectedShots: rawShots.length, percent: 86 });
    const audio = await extractCompressedAudioAndVad(file, signal);

    // 将声纹说话人标签预先对齐到对应镜头
    const vadAligned = alignSubtitlesAndVadToShots(rawShots, { vadSegments: audio.vadSegments });
    const byShot = new Map(vadAligned.map((a) => [a.shotNumber, a]));
    const shots: ExtractedVideoShot[] = rawShots.map((s) => {
      const aligned = byShot.get(s.shotNumber);
      return {
        ...s,
        ...(aligned?.speakerHint ? { speakerHint: aligned.speakerHint } : {}),
      };
    });

    onProgress?.({
      message: `已完成 ${shots.length} 镜切分${audio.speakerCount > 0 ? ` · 检出 ${audio.speakerCount} 位说话人` : ''}`,
      detectedShots: shots.length,
      percent: 100,
    });

    return {
      fileName: file.name,
      durationSec: round1(totalDuration),
      width,
      height,
      shots,
      wavBase64: audio.base64,
      hasAudibleTrack: audio.hasAudible,
      vadSegments: audio.vadSegments,
      speakerCount: audio.speakerCount,
      coverage: {
        totalDurationSec: round1(totalDuration),
        analyzedDurationSec: round1(analyzeSpan),
        audioAnalyzedSec: audio.audioAnalyzedSec,
        audioStatus: audio.audioStatus,
        samplingMode: sceneDetect.samplingMode,
        hardCutCount: sceneDetect.hardCutCount,
        fadeCount: sceneDetect.fadeCount,
        speakerCount: audio.speakerCount,
      },
    };
  } finally {
    video.pause();
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(objectUrl);
  }
}
