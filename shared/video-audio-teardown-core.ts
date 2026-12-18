import type {
  AlignedShotTranscript, AudioVadClusteringResult, AudioVadOptions, DetectedSceneShot,
  RgbaThumbnailFrame, SceneDetectOptions, SceneDetectResult, ShotTransitionKind,
  SpeechVadSegment, SubtitleCue,
} from './four-tools-types.ts';

const round1 = (n: number) => Math.round(n * 10) / 10;

function median(values: number[]): number {
  if (!values.length) return 0;
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
}

// 只保留相邻三帧的像素特征。不同尺寸的缩略图先映射到同一采样网格。
function describeFrame(frame: RgbaThumbnailFrame, width: number, height: number) {
  const pixels = new Float32Array(width * height * 5);
  let lumaSum = 0;
  let edgeSum = 0;
  for (let y = 0; y < height; y++) {
    const row = Math.floor(y * frame.height / height) * frame.width;
    for (let x = 0; x < width; x++) {
      const offset = (row + Math.floor(x * frame.width / width)) * 4;
      const r = frame.rgba[offset];
      const g = frame.rgba[offset + 1];
      const b = frame.rgba[offset + 2];
      const v = Math.max(r, g, b);
      const chroma = v - Math.min(r, g, b);
      const hue = !chroma ? 0 : v === r ? (g - b) / chroma : v === g ? (b - r) / chroma + 2 : (r - g) / chroma + 4;
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      const p = (y * width + x) * 5;
      const dx = x ? Math.abs(luma - pixels[p - 5 + 3]) : 0;
      const dy = y ? Math.abs(luma - pixels[p - width * 5 + 3]) : 0;
      pixels[p] = (hue + 6) % 6;
      pixels[p + 1] = v ? chroma / v : 0;
      pixels[p + 2] = v;
      pixels[p + 3] = luma;
      pixels[p + 4] = (dx + dy) / 2;
      lumaSum += luma;
      edgeSum += pixels[p + 4];
    }
  }
  return { pixels, lumaMean: lumaSum / (width * height), sharpness: edgeSum / (width * height) };
}

function frameDelta(a: Float32Array, b: Float32Array) {
  let motion = 0;
  let score = 0;
  for (let p = 0; p < a.length; p += 5) {
    const peak = Math.max(a[p + 2], b[p + 2]);
    const dh = Math.abs(a[p] - b[p]);
    // 色相为环形，接近灰色时降低色相权重。暗部适度放大明度差，同时压制近黑色噪声。
    const hue = Math.min(dh, 6 - dh) / 3 * Math.min(a[p + 1], b[p + 1]);
    const saturation = Math.abs(a[p + 1] - b[p + 1]);
    const value = Math.abs(a[p + 2] - b[p + 2]) / (92 + 0.64 * peak);
    const edge = Math.abs(a[p + 4] - b[p + 4]) / 255;
    score += Math.min(1, value + Math.min(1, peak / 40) * (0.65 * hue + 0.45 * saturation) + 0.25 * edge);
    motion += Math.abs(a[p + 3] - b[p + 3]);
  }
  return { hsvScore: round1(score * 500 / a.length), motionScore: round1(motion * 5 / a.length) };
}

interface FrameStats {
  timeSec: number;
  lumaMean: number;
  sharpness: number;
  hsvScore: number;
  motionScore: number;
  flash: boolean;
  inFade: boolean;
  fadeStart: boolean;
}

function inspectFrames(frames: RgbaThumbnailFrame[], black: number): FrameStats[] {
  const stats: FrameStats[] = [];
  let previous: Float32Array | undefined;
  let beforePrevious: Float32Array | undefined;
  for (const frame of frames) {
    const { pixels, lumaMean, sharpness } = describeFrame(frame, frames[0].width, frames[0].height);
    let delta = previous ? frameDelta(previous, pixels) : { hsvScore: 0, motionScore: 0 };
    const last = stats.at(-1);
    if (beforePrevious && last && last.lumaMean > black && last.hsvScore >= 11 && delta.hsvScore >= 11) {
      const across = frameDelta(beforePrevious, pixels);
      if (across.hsvScore <= 4) {
        // 闪光帧和回落边都不能制造切点，后续比较接回闪光前的画面。
        last.flash = true;
        last.hsvScore = 0;
        delta = across;
      }
    }
    stats.push({ timeSec: frame.timeSec, lumaMean, sharpness, ...delta, flash: false, inFade: false, fadeStart: false });
    beforePrevious = previous;
    previous = pixels;
  }
  return stats;
}

function markFades(stats: FrameStats[], black: number) {
  const recovery = Math.max(28, black + 1);
  for (let i = 0; i < stats.length; i++) {
    if (stats[i].lumaMean > black || stats[i].flash) continue;
    let rise = i + 1;
    while (rise < stats.length && (stats[rise].lumaMean < recovery || stats[rise].flash)) rise++;
    let start = i;
    while (start > 1 && stats[start - 2].lumaMean > stats[start - 1].lumaMean + 2) start--;
    if (rise === stats.length) {
      // 片尾只有渐暗时，仅排除下降段，不能屏蔽其后的暗场硬切。
      if (start > 0 && stats[start - 1].lumaMean >= recovery) {
        let bottom = i;
        while (bottom + 1 < stats.length && stats[bottom + 1].lumaMean <= stats[bottom].lumaMean) bottom++;
        for (let j = start; j <= bottom; j++) stats[j].inFade = true;
      }
      break;
    }
    // 将连贯的渐暗和渐亮斜坡归为同一次转场，避免在黑场入口和出口重复硬切。
    let end = rise;
    while (end + 1 < stats.length && stats[end + 1].lumaMean > stats[end].lumaMean + 2) end++;
    for (let j = start; j <= end; j++) stats[j].inFade = true;
    stats[rise].fadeStart = true;
    i = end;
  }
}

function isAdaptiveCut(stats: FrameStats[], i: number, ratio: number) {
  if (stats[i].hsvScore < 11) return false;
  const nearby: number[] = [];
  for (let j = Math.max(1, i - 3); j <= Math.min(stats.length - 1, i + 3); j++) {
    if (j !== i && !stats[j].flash && !stats[j].inFade) nearby.push(stats[j].hsvScore);
  }
  return stats[i].hsvScore / Math.max(1, median(nearby)) >= ratio;
}

function representativeFrame(stats: FrameStats[], start: number, end: number, black: number) {
  const middle = (start + end) / 2;
  let best: FrameStats | undefined;
  let bestScore = -Infinity;
  for (const frame of stats) {
    if (frame.timeSec < start || frame.flash) continue;
    if (frame.timeSec >= end) break;
    const distance = Math.abs(frame.timeSec - middle) / (end - start);
    const exposurePenalty = frame.lumaMean <= black || frame.lumaMean >= 248 ? 4 : 0;
    const score = Math.min(1, frame.sharpness / 32) - exposurePenalty - distance - Math.min(1, frame.motionScore / 120);
    if (score > bestScore) {
      best = frame;
      bestScore = score;
    }
  }
  let captureSec = best?.timeSec ?? middle;
  if (captureSec === start) {
    // 仅起始帧曝光正常时，小幅向内取样，不能跳回可能已经全黑的镜头中点。
    const next = stats.find(frame => frame.timeSec > start)?.timeSec ?? end;
    captureSec += Math.min(next - start, end - start) / 2;
  }
  return { captureSec, lumaMean: round1(best?.lumaMean ?? 0) };
}

export function detectVideoScenesPyStyle(
  frames: readonly RgbaThumbnailFrame[], totalDurationSec: number, options: SceneDetectOptions = {},
): SceneDetectResult {
  if (!Number.isFinite(totalDurationSec) || totalDurationSec <= 0) {
    return { shots: [], samplingMode: 'uniform_fallback', hardCutCount: 0, fadeCount: 0 };
  }
  const maxShots = Math.max(1, Math.floor(options.maxShots ?? 36));
  const gap = Math.max(0, options.minShotGapSec ?? 0.75);
  const black = options.fadeLumaThreshold ?? 15;
  const sorted = frames.filter(f => f.timeSec >= 0 && f.timeSec <= totalDurationSec
    && Number.isInteger(f.width) && f.width > 0 && Number.isInteger(f.height) && f.height > 0
    && f.rgba.length >= f.width * f.height * 4).sort((a, b) => a.timeSec - b.timeSec);
  const stats = inspectFrames(sorted, black);
  markFades(stats, black);
  const cuts: { startSec: number; transitionType: ShotTransitionKind; frame?: FrameStats }[] = [
    { startSec: 0, transitionType: 'uniform' },
  ];
  for (let i = 1; i < stats.length && cuts.length < maxShots; i++) {
    const frame = stats[i];
    const startSec = frame.timeSec;
    const previous = cuts[cuts.length - 1].startSec;
    if (frame.flash || startSec <= previous || startSec >= totalDurationSec
      || startSec - previous < gap || totalDurationSec - startSec < gap) continue;
    if (frame.fadeStart) {
      cuts.push({ startSec, transitionType: 'fade', frame });
    } else if (!frame.inFade && (frame.hsvScore >= (options.contentThreshold ?? 21)
      || isAdaptiveCut(stats, i, options.adaptiveRatio ?? 2.4))) {
      cuts.push({ startSec, transitionType: 'hard_cut', frame });
    }
  }
  const fallback = cuts.length === 1 && totalDurationSec > 4;
  if (fallback) {
    const count = Math.min(4, maxShots, Math.max(1, Math.floor(totalDurationSec / gap)));
    for (let i = 1; i < count; i++) cuts.push({ startSec: totalDurationSec * i / count, transitionType: 'uniform' });
  }
  const shots = cuts.map(({ startSec, transitionType, frame }, index): DetectedSceneShot => {
    const endSec = cuts[index + 1]?.startSec ?? totalDurationSec;
    return {
      shotNumber: index + 1, startSec, endSec, durationSec: endSec - startSec, transitionType,
      ...representativeFrame(stats, startSec, endSec, black),
      motionScore: frame?.motionScore ?? 0, hsvScore: frame?.hsvScore ?? 0,
    };
  });
  return {
    shots, samplingMode: fallback ? 'uniform_fallback' : 'scene_cut',
    hardCutCount: shots.filter(s => s.transitionType === 'hard_cut').length,
    fadeCount: shots.filter(s => s.transitionType === 'fade').length,
  };
}

interface AudioWindow {
  start: number;
  end: number;
  rms: number;
  zcr: number;
  roughness: number;
}

function acousticWindows(samples: Float32Array, rate: number) {
  const length = Math.max(1, Math.round(rate * 0.03));
  const step = Math.max(1, Math.round(rate * 0.015));
  const windows: AudioWindow[] = [];
  for (let start = 0; start < samples.length; start += step) {
    const end = Math.min(start + length, samples.length);
    let sum = 0;
    let power = 0;
    let high = 0;
    let changes = 0;
    for (let i = start; i < end; i++) {
      const value = samples[i];
      sum += value;
      power += value * value;
      if (i === start) continue;
      high += (value - samples[i - 1]) ** 2;
      if ((value >= 0) !== (samples[i - 1] >= 0)) changes++;
    }
    const size = end - start;
    const energy = Math.max(0, power - sum * sum / size);
    windows.push({
      start, end, rms: Math.sqrt(energy / size), zcr: changes / size,
      roughness: energy ? Math.sqrt(high / energy) : 0,
    });
    if (end === samples.length) break;
  }
  return windows;
}

// 在固定长度的重叠区间计算归一化自相关，优先最早的强峰，避免把周期的整数倍当作基频。
function pitchAt(samples: Float32Array, rate: number, window: AudioWindow) {
  const stride = Math.max(1, Math.floor(rate / 10000));
  const hz = rate / stride;
  const n = Math.floor((window.end - window.start) / stride);
  const minLag = Math.ceil(hz / 380);
  const maxLag = Math.min(Math.floor(hz / 75), Math.floor(n / 2));
  if (maxLag < minLag) return 0;
  const wave = new Float32Array(n);
  let mean = 0;
  for (let i = 0; i < n; i++) mean += samples[window.start + i * stride] / n;
  for (let i = 0; i < n; i++) wave[i] = samples[window.start + i * stride] - mean;
  const correlations = new Float32Array(maxLag + 1);
  let best = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let xy = 0;
    let xx = 0;
    let yy = 0;
    for (let j = 0; j < n - maxLag; j++) {
      const x = wave[j];
      const y = wave[j + lag];
      xy += x * y;
      xx += x * x;
      yy += y * y;
    }
    correlations[lag] = xy / (Math.sqrt(xx * yy) || 1);
    best = Math.max(best, correlations[lag]);
  }
  for (let lag = minLag; lag <= maxLag; lag++) {
    if (correlations[lag] >= Math.max(0.45, best * 0.92)
      && correlations[lag] >= correlations[lag - 1] && correlations[lag] >= (correlations[lag + 1] ?? 0)) {
      return hz / lag;
    }
  }
  return 0;
}

interface Voice {
  pitch: number;
  tone: number;
  count: number;
}

function matchVoice(voices: Voice[], pitch: number, tone: number, limit: number) {
  let nearest = 0;
  let distance = Infinity;
  for (const [i, voice] of voices.entries()) {
    const pitchGap = pitch && voice.pitch ? Math.log(pitch / voice.pitch) / Math.log(1.18) : 0;
    const toneGap = (tone - voice.tone) / 0.35;
    const d = Math.hypot(pitchGap, toneGap);
    if (d < distance) {
      nearest = i;
      distance = d;
    }
  }
  if (distance > 1 && voices.length < limit) {
    voices.push({ pitch, tone, count: 1 });
    return voices.length - 1;
  }
  const voice = voices[nearest];
  voice.count++;
  if (pitch) voice.pitch = voice.pitch ? voice.pitch + (pitch - voice.pitch) / voice.count : pitch;
  voice.tone += (tone - voice.tone) / voice.count;
  return nearest;
}

export function analyzeMonoPcmVadAndSpeakers(
  samples: Float32Array, sampleRate: number, options: AudioVadOptions = {},
): AudioVadClusteringResult {
  const empty = { hasAudibleSpeech: false, speakerCount: 0, speechRatio: 0, segments: [] };
  if (!samples.length || !Number.isFinite(sampleRate) || sampleRate <= 0) return empty;
  const windows = acousticWindows(samples, sampleRate);
  const energies = windows.map(w => w.rms).sort((a, b) => a - b);
  const noise = energies[Math.floor(energies.length * 0.2)];
  // 连续发声或静音不足两成时，底噪分位数可能落在人声中，不能用它把整段人声过滤掉。
  const threshold = Math.max(0.003, Math.min(noise * 2.4, energies[Math.floor(energies.length * 0.9)] * 0.3));
  const gap = Math.round(Math.max(0, options.mergeGapSec ?? 0.28) * sampleRate);
  const minimum = Math.round(Math.max(0, options.minSpeechSec ?? 0.32) * sampleRate);
  const limit = Math.max(1, Math.floor(options.maxSpeakers ?? 3));
  const groups: { start: number; end: number; group: AudioWindow[] }[] = [];
  for (const w of windows) {
    if (w.rms < threshold || w.zcr >= 0.42 || w.roughness >= 1.25) continue;
    // 重叠窗可能覆盖两侧静音，先在窗内找到越过能量门限的采样点，再按实际停顿合并。
    let { start, end } = w;
    while (start < end && Math.abs(samples[start]) < threshold) start++;
    while (end > start && Math.abs(samples[end - 1]) < threshold) end--;
    if (start === end) continue;
    if (start > w.start) start--;
    const last = groups.at(-1);
    if (last && (start <= last.end || start - last.end < gap)) {
      last.end = Math.max(last.end, end);
      last.group.push(w);
    } else {
      groups.push({ start, end, group: [w] });
    }
  }
  const voices: Voice[] = [];
  const segments: SpeechVadSegment[] = [];
  let activeSamples = 0;
  for (const { start, end, group } of groups) {
    if (end - start < minimum) continue;
    // 每段均匀选取最多十五个活动窗，避免长对白的自相关计算随时长无界增长。
    const pitches: number[] = [];
    const count = Math.min(15, group.length);
    for (let i = 0; i < count; i++) {
      const window = group[Math.floor((i + 0.5) * group.length / count)];
      const pitch = pitchAt(samples, sampleRate, window);
      if (pitch) pitches.push(pitch);
    }
    const pitchHz = round1(median(pitches));
    const tone = median(group.map(w => Math.min(1, (w.zcr + w.roughness / Math.PI) * sampleRate / 6000)));
    const speaker = matchVoice(voices, pitchHz, tone, limit);
    const rms = Math.sqrt(group.reduce((sum, w) => sum + w.rms ** 2, 0) / group.length);
    segments.push({
      segmentIndex: segments.length + 1,
      startSec: start / sampleRate, endSec: end / sampleRate, durationSec: (end - start) / sampleRate,
      speakerTag: '说话人 ' + String.fromCharCode(65 + speaker), pitchHz, energyRms: Math.round(rms * 10000) / 10000,
    });
    activeSamples += end - start;
  }
  if (!segments.length) return empty;
  return { hasAudibleSpeech: true, speakerCount: voices.length, speechRatio: activeSamples / samples.length, segments };
}

function subtitleSeconds(stamp: string) {
  const match = /^(?:(\d+):)?([0-5]\d):([0-5]\d)[.,](\d{1,3})$/u.exec(stamp);
  if (!match) return NaN;
  return Number(match[1] ?? 0) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4].padEnd(3, '0')) / 1000;
}

export function parseSubtitleText(rawText: string): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  for (const block of rawText.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n').split(/\n[ \t]*\n+/u)) {
    const lines = block.trim().split('\n');
    if (/^(?:NOTE|STYLE|REGION)(?:\s|$)/u.test(lines[0])) continue;
    const timeLine = lines.findIndex(line => line.includes('-->'));
    if (timeLine < 0) continue;
    const times = /^\s*(\S+)\s*-->\s*(\S+)(?:\s|$)/u.exec(lines[timeLine]);
    if (!times) continue;
    const startSec = subtitleSeconds(times[1]);
    const endSec = subtitleSeconds(times[2]);
    if (!(endSec > startSec)) continue;
    const raw = lines.slice(timeLine + 1).join('\n').trim();
    const voice = /^<v(?:\.[^\s>]+)?\s+([^>]+)>/iu.exec(raw);
    let text = raw.replace(/<br\s*\/?>/giu, '\n').replace(/<[^>]+>/gu, '').replace(/&nbsp;/giu, ' ').trim();
    const label = /^(?:\[([^\]\n]{1,24})\]\s*[：:]?|([\p{L}\p{M}·.' -]{1,20})[：:])\s*/u.exec(text);
    const speaker = (label?.[1] ?? label?.[2] ?? voice?.[1])?.trim();
    if (label) text = text.slice(label[0].length).trim();
    if (!text) continue;
    const index = timeLine > 0 && /^\d+$/u.test(lines[timeLine - 1]) ? Number(lines[timeLine - 1]) : cues.length + 1;
    cues.push({ index, startSec, endSec, ...(speaker && { speaker }), text });
  }
  return cues;
}

interface TimeRange {
  startSec: number;
  endSec: number;
}

interface TimedText extends TimeRange {
  text: string;
  speaker?: string;
}

function overlap(a: TimeRange, b: TimeRange) {
  return Math.max(0, Math.min(a.endSec, b.endSec) - Math.max(a.startSec, b.startSec));
}

function assignLines(shots: readonly TimeRange[], lines: readonly TimedText[]) {
  const assigned = shots.map((): TimedText[] => []);
  for (const line of [...lines].sort((a, b) => a.startSec - b.startSec)) {
    if (!line.text.trim()) continue;
    const matches = shots.map((shot, i) => ({ i, seconds: overlap(shot, line) }))
      .filter(m => m.seconds > 0).sort((a, b) => b.seconds - a.seconds);
    if (!matches.length) continue;
    assigned[matches[0].i].push(line);
    // 容忍浮点减法误差，避免恰好 450 毫秒的边界被判短。
    if (matches.length === 2 && matches[1].seconds >= 0.45 - 1e-9) assigned[matches[1].i].push(line);
  }
  return assigned;
}

export function alignSubtitlesAndVadToShots(
  shots: readonly { shotNumber: number; startSec: number; endSec: number }[],
  options: {
    subtitles?: readonly SubtitleCue[];
    asrSegments?: readonly { startSec: number; endSec: number; text: string }[];
    vadSegments?: readonly SpeechVadSegment[];
  },
): AlignedShotTranscript[] {
  const subtitles = assignLines(shots, options.subtitles ?? []);
  const asr = assignLines(shots, options.asrSegments ?? []);
  return shots.map((shot, i) => {
    const { shotNumber } = shot;
    const lines = subtitles[i].length ? subtitles[i] : asr[i];
    let speakerHint: string | undefined;
    let longest = 0;
    for (const line of lines) {
      const seconds = overlap(shot, line);
      if (line.speaker && seconds > longest) {
        longest = seconds;
        speakerHint = line.speaker;
      }
    }
    if (!speakerHint) {
      for (const segment of options.vadSegments ?? []) {
        if (!overlap(segment, shot)) continue;
        const clipped = { startSec: Math.max(segment.startSec, shot.startSec), endSec: Math.min(segment.endSec, shot.endSec) };
        const seconds = lines.length
          ? lines.reduce((sum, line) => sum + overlap(clipped, line), 0)
          : clipped.endSec - clipped.startSec;
        if (seconds > longest) {
          longest = seconds;
          speakerHint = segment.speakerTag;
        }
      }
    }
    return {
      shotNumber, ...(speakerHint && { speakerHint }), transcript: lines.map(line => line.text.trim()).join('\n'),
      source: subtitles[i].length ? 'subtitle' : asr[i].length ? 'vad_asr' : speakerHint ? 'vad_only' : 'empty',
    };
  });
}

function srtTime(ms: number) {
  const two = (value: number) => String(Math.floor(value)).padStart(2, '0');
  return two(ms / 3600000) + ':' + two(ms / 60000 % 60) + ':' + two(ms / 1000 % 60)
    + ',' + String(ms % 1000).padStart(3, '0');
}

export function buildTeardownSrt(
  shots: readonly {
    shotNumber: number; startSec: number; endSec: number; dialogue?: string;
    speakerHint?: string; shotScale?: string; hookOrBeat?: string;
  }[], mode: 'dialogue_only' | 'with_shot_notes' = 'dialogue_only',
): string {
  const entries: string[] = [];
  for (const shot of shots) {
    const start = Math.round(shot.startSec * 1000);
    const end = Math.round(shot.endSec * 1000);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) continue;
    let text = shot.dialogue?.trim() ?? '';
    if (
      /^[（(【\[]?\s*(?:无|无对白|无台词|无对话|静音|待转写|未提取音轨|暂无转写|音轨解码未成功|检出人声.*待转写|[-—…]+)\s*[）)】\]]?$/u.test(
        text,
      )
    ) {
      text = '';
    }
    if (text) {
      const speaker = shot.speakerHint?.trim();
      if (speaker && !text.startsWith(speaker + '：') && !text.startsWith(speaker + ':')) text = speaker + '：' + text;
    } else if (mode === 'with_shot_notes') {
      const notes = [shot.shotScale?.trim(), shot.hookOrBeat?.trim()].filter(Boolean).join(' · ');
      if (notes) text = '【' + notes + '】';
    }
    if (!text) continue;
    const body = text.replace(/\r\n?/gu, '\n').replace(/\n\s*\n/gu, '\n');
    entries.push(String(entries.length + 1) + '\n' + srtTime(start) + ' --> ' + srtTime(end) + '\n' + body);
  }
  return entries.join('\n\n');
}
