/**
 * 浏览器原生原片视频切镜头、关键帧缩略图提取、单声道 WAV 音轨提取与 SRT/VTT 字幕解析工具。
 * 零外部依赖，兼容常见 MP4 / MOV / WebM 短剧参考视频，在不依赖服务器安装 ffmpeg 的前提下完成高精度分镜与音轨抽取。
 */

import type { VideoCoverageMeta, VideoSamplingMode } from '../../shared/script-types';

export interface ExtractedVideoShot {
  shotNumber: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  thumbnailDataUrl: string;
  motionScore: number;
}

export interface SubtitleCueItem {
  startSec: number;
  endSec: number;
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
  coverage: VideoCoverageMeta;
}

export interface VideoPreprocessProgress {
  message: string;
  detectedShots?: number;
  percent: number;
}

const MAX_ANALYZE_DURATION_SEC = 150;
const MAX_SHOTS = 24;
const MIN_SHOT_GAP_SEC = 1.1;
const MAX_AUDIO_DECODE_BYTES = 64 * 1024 * 1024;
const MAX_AUDIO_DURATION_SEC = 110;
const TARGET_AUDIO_SAMPLE_RATE = 12000;

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * 解析 SRT 或 WebVTT 字幕文件，返回带起止秒数的台词片段列表。
 */
export function parseSubtitleCues(rawText: string): SubtitleCueItem[] {
  const normalized = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.split(/\n{2,}/);
  const cues: SubtitleCueItem[] = [];
  const timeRe = /(?:(\d{1,2}):)?(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(?:(\d{1,2}):)?(\d{2}):(\d{2})[,.](\d{1,3})/;

  const toSec = (h: string | undefined, m: string, s: string, ms: string) => {
    const hours = h ? Number(h) : 0;
    const millis = Number(ms.padEnd(3, '0').slice(0, 3));
    return round1(hours * 3600 + Number(m) * 60 + Number(s) + millis / 1000);
  };

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length || lines[0] === 'WEBVTT') continue;
    let timeLineIdx = -1;
    let match: RegExpExecArray | null = null;
    for (let i = 0; i < Math.min(lines.length, 3); i++) {
      const m = timeRe.exec(lines[i]);
      if (m) {
        timeLineIdx = i;
        match = m;
        break;
      }
    }
    if (timeLineIdx === -1 || !match) continue;
    const text = lines
      .slice(timeLineIdx + 1)
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .trim();
    if (!text) continue;
    const startSec = toSec(match[1], match[2], match[3], match[4]);
    const endSec = Math.max(startSec + 0.4, toSec(match[5], match[6], match[7], match[8]));
    cues.push({ startSec, endSec, text });
  }
  return cues;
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

function computeFrameDiff(prev: Uint8ClampedArray, curr: Uint8ClampedArray): number {
  let diffSum = 0;
  const pixels = curr.length / 4;
  for (let i = 0; i < curr.length; i += 4) {
    const dr = Math.abs(curr[i] - prev[i]);
    const dg = Math.abs(curr[i + 1] - prev[i + 1]);
    const db = Math.abs(curr[i + 2] - prev[i + 2]);
    diffSum += dr * 0.3 + dg * 0.59 + db * 0.11;
  }
  return pixels > 0 ? diffSum / pixels : 0;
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
  view.setUint32(16, 16, true); // PCM
  view.setUint16(20, 1, true); // Linear PCM
  view.setUint16(22, 1, true); // Mono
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

async function extractCompressedAudioWav(
  file: File,
  signal?: AbortSignal,
): Promise<{
  base64: string | null;
  hasAudible: boolean;
  audioAnalyzedSec: number;
  audioStatus: VideoCoverageMeta['audioStatus'];
}> {
  signal?.throwIfAborted();
  if (file.size > MAX_AUDIO_DECODE_BYTES) {
    return { base64: null, hasAudible: false, audioAnalyzedSec: 0, audioStatus: 'skipped_oversize' };
  }
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return { base64: null, hasAudible: false, audioAnalyzedSec: 0, audioStatus: 'decode_failed' };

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
    return {
      base64: hasAudible ? base64 : null,
      hasAudible,
      audioAnalyzedSec: round1(clipSec),
      audioStatus: hasAudible ? 'audible' : 'silent',
    };
  } catch (err) {
    if (signal?.aborted) throw err;
    return { base64: null, hasAudible: false, audioAnalyzedSec: 0, audioStatus: 'decode_failed' };
  } finally {
    void ctx.close().catch(() => {});
  }
}

/**
 * 从用户选择的原片视频中自动切分镜头、抓取关键帧缩略图并提取单声道 WAV 音轨（支持 AbortSignal 随时中止）。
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
    const stepSec = analyzeSpan <= 45 ? 0.45 : analyzeSpan <= 90 ? 0.65 : 0.9;

    const sampleCanvas = document.createElement('canvas');
    sampleCanvas.width = 64;
    sampleCanvas.height = 36;
    const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });
    if (!sampleCtx) throw new Error('当前浏览器不支持画布采样');

    const cutPoints: Array<{ timeSec: number; motionScore: number }> = [{ timeSec: 0, motionScore: 0 }];
    let prevPixels: Uint8ClampedArray | null = null;
    let lastCutSec = 0;

    onProgress?.({ message: '正在扫描画面切镜', percent: 8 });

    for (let t = 0; t <= analyzeSpan; t += stepSec) {
      signal?.throwIfAborted();
      await seekVideo(video, t);
      signal?.throwIfAborted();
      sampleCtx.drawImage(video, 0, 0, sampleCanvas.width, sampleCanvas.height);
      const frame = sampleCtx.getImageData(0, 0, sampleCanvas.width, sampleCanvas.height).data;
      if (prevPixels) {
        const diff = computeFrameDiff(prevPixels, frame);
        // 亮度平均差超过 24 视为镜头切换
        if (diff >= 24 && t - lastCutSec >= MIN_SHOT_GAP_SEC && cutPoints.length < MAX_SHOTS) {
          cutPoints.push({ timeSec: round1(t), motionScore: round1(diff) });
          lastCutSec = t;
          onProgress?.({
            message: `正在分镜，已识别 ${cutPoints.length} 个镜头`,
            detectedShots: cutPoints.length,
            percent: Math.min(62, Math.round((t / analyzeSpan) * 58) + 8),
          });
        }
      }
      prevPixels = new Uint8ClampedArray(frame);
    }

    // 若原片为单长镜头/无显著硬切，按均匀节拍抽取代表采样点，并如实标记为 uniform_fallback（不冒充真实切镜数）
    let samplingMode: VideoSamplingMode = 'scene_cut';
    if (cutPoints.length === 1 && analyzeSpan > 4) {
      samplingMode = 'uniform_fallback';
      const autoMarks = [0, Math.min(3, analyzeSpan * 0.25), analyzeSpan * 0.55, Math.max(analyzeSpan - 2, analyzeSpan * 0.85)];
      cutPoints.length = 0;
      for (const mk of autoMarks) {
        const t = round1(mk);
        if (!cutPoints.some((c) => Math.abs(c.timeSec - t) < 0.8)) {
          cutPoints.push({ timeSec: t, motionScore: 12 });
        }
      }
    }

    // 为每个镜头截取关键帧高清缩略图
    const thumbCanvas = document.createElement('canvas');
    const isPortrait = height > width;
    thumbCanvas.width = isPortrait ? 180 : 280;
    thumbCanvas.height = Math.max(100, Math.round((thumbCanvas.width * height) / Math.max(1, width)));
    const thumbCtx = thumbCanvas.getContext('2d');
    if (!thumbCtx) throw new Error('无法初始化镜头缩略图画布');

    const shots: ExtractedVideoShot[] = [];
    for (let i = 0; i < cutPoints.length; i++) {
      signal?.throwIfAborted();
      const startSec = cutPoints[i].timeSec;
      const endSec = i + 1 < cutPoints.length ? cutPoints[i + 1].timeSec : round1(analyzeSpan);
      const durationSec = Math.max(0.4, round1(endSec - startSec));
      const captureSec = i === 0 ? Math.min(0.25, startSec + durationSec * 0.3) : startSec + Math.min(1.2, durationSec * 0.4);
      await seekVideo(video, captureSec);
      signal?.throwIfAborted();
      thumbCtx.drawImage(video, 0, 0, thumbCanvas.width, thumbCanvas.height);
      const thumbnailDataUrl = thumbCanvas.toDataURL('image/jpeg', 0.72);
      shots.push({
        shotNumber: i + 1,
        startSec,
        endSec,
        durationSec,
        thumbnailDataUrl,
        motionScore: cutPoints[i].motionScore,
      });
    }

    onProgress?.({
      message: '正在提取音轨准备转写台词',
      detectedShots: shots.length,
      percent: 76,
    });

    const audio = await extractCompressedAudioWav(file, signal);
    const coverage: VideoCoverageMeta = {
      totalDurationSec: round1(totalDuration),
      analyzedDurationSec: round1(analyzeSpan),
      audioAnalyzedSec: audio.audioAnalyzedSec,
      audioStatus: audio.audioStatus,
      samplingMode,
    };

    onProgress?.({
      message:
        samplingMode === 'uniform_fallback'
          ? `未检出明显硬切，已均匀抽取 ${shots.length} 个采样段`
          : `已识别 ${shots.length} 个硬切镜头`,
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
      coverage,
    };
  } finally {
    video.pause();
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(objectUrl);
  }
}
