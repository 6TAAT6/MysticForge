/**
 * 多渠道模型协议适配与连通检测模块
 * 支持：OpenAI 兼容、本地/局域网 ComfyUI、火山方舟、Google Gemini、Anthropic Claude、魔搭 ModelScope、RunningHub
 */
import { randomInt } from 'node:crypto';
import { AppError } from './db.ts';

export const PROVIDER_PROTOCOLS = [
  'openai',
  'comfyui',
  'volcengine',
  'gemini',
  'anthropic',
  'modelscope',
  'runninghub',
] as const;

export type ProviderProtocol = (typeof PROVIDER_PROTOCOLS)[number];
export type ChannelKind = 'text' | 'image' | 'video';

export interface AdapterChannel {
  id: number;
  providerId: string;
  providerName: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey: string;
  modelName: string;
  requestModelKey: string;
  displayLabel: string;
  kind: ChannelKind;
}

export interface ProviderTestInput {
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey: string;
}

export interface ProviderTestResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  models?: string[];
  systemInfo?: string;
}

type Body = Record<string, unknown>;

const MAX_COMFY_IMAGE_BYTES = 32 * 1024 * 1024;
const POLL_MAX_ATTEMPTS = 90;

const OPENAI_ENDPOINTS: Record<ChannelKind, string> = {
  text: 'chat/completions',
  image: 'images/generations',
  video: 'videos/generations',
};

function isObject(value: unknown): value is Body {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function cleanBase(url: string): string {
  return url.replace(/\/+$/, '');
}

function sanitizeSecret(text: string, secret: string): string {
  if (!secret || !text) return text;
  return text.replaceAll(secret, '********');
}

function upstreamFailure(message = '模型接口未返回可用结果，请检查渠道配置或稍后重试'): AppError {
  return new AppError(502, message);
}

async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    throw signal.reason ?? new AppError(502, '模型请求已取消');
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new AppError(502, '模型请求已取消'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function readJsonResponse(response: Response, secret: string, label: string): Promise<Body> {
  if (!response.ok) {
    await response.body?.cancel();
    throw new AppError(502, `${label}请求失败（HTTP ${response.status}），请检查渠道、密钥和额度`);
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw upstreamFailure(`${label}返回了非 JSON 响应`);
  }
  if (!isObject(data)) throw upstreamFailure(`${label}返回格式异常`);
  if (data.error) {
    const errMsg = isObject(data.error) ? asString(data.error.message) : asString(data.error);
    throw upstreamFailure(errMsg ? sanitizeSecret(errMsg, secret) : `${label}返回错误`);
  }
  return data;
}

function parseDataUrl(input: string): { mime: string; bytes: Buffer; ext: string } | null {
  const match = /^data:((?:image|audio)\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(input.trim());
  if (!match) return null;
  const mime = match[1].toLowerCase();
  const ext = mime.includes('png')
    ? 'png'
    : mime.includes('webp')
      ? 'webp'
      : mime.includes('wav')
        ? 'wav'
        : mime.includes('mp3') || mime.includes('mpeg')
          ? 'mp3'
          : 'jpg';
  return {
    mime,
    bytes: Buffer.from(match[2].replace(/\s+/g, ''), 'base64'),
    ext,
  };
}

function resolveComfyDimensions(payload: Body): { width: number; height: number } {
  const rawSize = asString(payload.size);
  const sizeMatch = /^(\d{3,4})x(\d{3,4})$/i.exec(rawSize);
  if (sizeMatch) {
    const w = Math.max(256, Math.min(2048, Math.round(Number(sizeMatch[1]) / 64) * 64));
    const h = Math.max(256, Math.min(2048, Math.round(Number(sizeMatch[2]) / 64) * 64));
    return { width: w, height: h };
  }
  const ratio = asString(payload.aspect_ratio);
  switch (ratio) {
    case '16:9':
      return { width: 1024, height: 576 };
    case '9:16':
      return { width: 576, height: 1024 };
    case '4:3':
      return { width: 1024, height: 768 };
    case '3:4':
      return { width: 768, height: 1024 };
    case '3:2':
      return { width: 1024, height: 688 };
    case '2:3':
      return { width: 688, height: 1024 };
    default:
      return { width: 1024, height: 1024 };
  }
}

function comfyHeaders(apiKey: string, extra?: Record<string, string>): Record<string, string> {
  return {
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    ...(extra ?? {}),
  };
}

function buildComfyWorkflow(
  ckptName: string,
  payload: Body,
  uploadedImageName: string | null,
): Record<string, unknown> {
  if (isObject(payload.comfyWorkflow)) {
    return payload.comfyWorkflow;
  }
  const promptText = asString(payload.prompt) || 'masterpiece, cinematic lighting, ultra detailed';
  const negativeText =
    asString(payload.negative_prompt) ||
    'lowres, blurry, bad anatomy, worst quality, watermark, signature, text';
  const rawSeed = Number(payload.seed);
  const seed = Number.isSafeInteger(rawSeed) && rawSeed >= 0 ? rawSeed : randomInt(1, 2_147_483_647);
  const { width, height } = resolveComfyDimensions(payload);

  const graph: Record<string, unknown> = {
    '1': {
      class_type: 'CheckpointLoaderSimple',
      inputs: { ckpt_name: ckptName },
    },
    '2': {
      class_type: 'CLIPTextEncode',
      inputs: { text: promptText, clip: ['1', 1] },
    },
    '3': {
      class_type: 'CLIPTextEncode',
      inputs: { text: negativeText, clip: ['1', 1] },
    },
    '5': {
      class_type: 'KSampler',
      inputs: {
        seed,
        steps: 24,
        cfg: 7,
        sampler_name: 'euler',
        scheduler: 'normal',
        denoise: uploadedImageName ? 0.68 : 1,
        model: ['1', 0],
        positive: ['2', 0],
        negative: ['3', 0],
        latent_image: ['4', 0],
      },
    },
    '6': {
      class_type: 'VAEDecode',
      inputs: { samples: ['5', 0], vae: ['1', 2] },
    },
    '7': {
      class_type: 'SaveImage',
      inputs: { filename_prefix: 'mysticforge', images: ['6', 0] },
    },
  };

  if (uploadedImageName) {
    graph['8'] = {
      class_type: 'LoadImage',
      inputs: { image: uploadedImageName },
    };
    graph['4'] = {
      class_type: 'VAEEncode',
      inputs: { pixels: ['8', 0], vae: ['1', 2] },
    };
  } else {
    graph['4'] = {
      class_type: 'EmptyLatentImage',
      inputs: { width, height, batch_size: 1 },
    };
  }
  return graph;
}

function extractComfyOutputFiles(entry: Body): Array<{ filename: string; subfolder: string; type: string }> {
  const outputs = isObject(entry.outputs) ? entry.outputs : {};
  const files: Array<{ filename: string; subfolder: string; type: string }> = [];
  for (const nodeOut of Object.values(outputs)) {
    if (!isObject(nodeOut)) continue;
    for (const field of ['images', 'gifs', 'videos']) {
      const list = nodeOut[field];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!isObject(item)) continue;
        const filename = asString(item.filename);
        if (!filename) continue;
        files.push({
          filename,
          subfolder: asString(item.subfolder),
          type: asString(item.type) || 'output',
        });
      }
    }
  }
  return files;
}

async function invokeOpenAI(
  channel: AdapterChannel,
  payload: Body,
  signal: AbortSignal,
  send: typeof fetch,
): Promise<Body> {
  const base = cleanBase(channel.baseUrl);
  const url = base + (base.endsWith('/v1') ? '/' : '/v1/') + OPENAI_ENDPOINTS[channel.kind];
  const response = await send(url, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: { Authorization: 'Bearer ' + channel.apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, model: channel.modelName }),
  });
  signal.throwIfAborted();
  return readJsonResponse(response, channel.apiKey, '模型接口');
}

async function invokeComfyUI(
  channel: AdapterChannel,
  payload: Body,
  signal: AbortSignal,
  send: typeof fetch,
): Promise<Body> {
  if (channel.kind === 'text') {
    throw new AppError(400, '本地 ComfyUI 渠道仅用于图像或视频工作流生成，文本对话请选用大模型渠道');
  }
  const base = cleanBase(channel.baseUrl);
  let uploadedName: string | null = null;

  // 若有参考原图（data URL），先上传到 ComfyUI /upload/image 供图生图工作流加载
  const rawImage = asString(payload.image);
  if (rawImage) {
    const parsed = parseDataUrl(rawImage);
    if (parsed) {
      const form = new FormData();
      const blob = new Blob([new Uint8Array(parsed.bytes)], { type: parsed.mime });
      form.append('image', blob, `ref_${Date.now()}.${parsed.ext}`);
      form.append('overwrite', 'true');
      const uploadRes = await send(`${base}/upload/image`, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: comfyHeaders(channel.apiKey),
        body: form,
      });
      signal.throwIfAborted();
      const uploadData = await readJsonResponse(uploadRes, channel.apiKey, 'ComfyUI 参考图上传');
      uploadedName = asString(uploadData.name) || asString(uploadData.filename) || null;
    }
  }

  const workflow = buildComfyWorkflow(channel.modelName, payload, uploadedName);
  const submitRes = await send(`${base}/prompt`, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: comfyHeaders(channel.apiKey, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      prompt: workflow,
      client_id: `mysticforge_${channel.providerId}`,
    }),
  });
  signal.throwIfAborted();
  const submitData = await readJsonResponse(submitRes, channel.apiKey, 'ComfyUI 提交任务');
  const promptId = asString(submitData.prompt_id);
  if (!promptId) throw upstreamFailure('ComfyUI 未返回任务编号 prompt_id');

  // 轮询 ComfyUI /history/:prompt_id 获取生成结果，并在适配器内同源拉取 /view 转 base64 返回，不放松云端 SSRF 边界
  let files: Array<{ filename: string; subfolder: string; type: string }> = [];
  for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      await sleep(attempt < 5 ? 350 : 1200, signal);
    }
    const histRes = await send(`${base}/history/${encodeURIComponent(promptId)}`, {
      method: 'GET',
      redirect: 'error',
      signal,
      headers: comfyHeaders(channel.apiKey),
    });
    signal.throwIfAborted();
    if (!histRes.ok) {
      await histRes.body?.cancel();
      continue;
    }
    const histData = await histRes.json();
    if (!isObject(histData)) continue;
    const entry = isObject(histData[promptId]) ? (histData[promptId] as Body) : null;
    if (!entry) continue;
    const status = isObject(entry.status) ? (entry.status as Body) : null;
    if (status && asString(status.status_str) === 'error') {
      throw upstreamFailure('ComfyUI 工作流执行失败，请检查模型文件名或节点参数');
    }
    files = extractComfyOutputFiles(entry);
    if (files.length > 0) break;
    if (status && status.completed === true) break;
  }

  if (!files.length) {
    throw upstreamFailure('ComfyUI 未产出结果文件或等待超时，请检查本地显卡队列');
  }

  const dataItems: Array<{ b64_json: string }> = [];
  for (const file of files) {
    const query = new URLSearchParams({
      filename: file.filename,
      subfolder: file.subfolder,
      type: file.type,
    });
    const viewRes = await send(`${base}/view?${query.toString()}`, {
      method: 'GET',
      redirect: 'error',
      signal,
      headers: comfyHeaders(channel.apiKey),
    });
    signal.throwIfAborted();
    if (!viewRes.ok) {
      await viewRes.body?.cancel();
      throw upstreamFailure(`从 ComfyUI 获取生成文件失败（HTTP ${viewRes.status}）`);
    }
    const buffer = Buffer.from(await viewRes.arrayBuffer());
    if (!buffer.length || buffer.length > MAX_COMFY_IMAGE_BYTES) {
      throw upstreamFailure('ComfyUI 返回的文件为空或超过 32 MB 限制');
    }
    dataItems.push({ b64_json: buffer.toString('base64') });
  }

  return { data: dataItems };
}

async function invokeVolcengine(
  channel: AdapterChannel,
  payload: Body,
  signal: AbortSignal,
  send: typeof fetch,
): Promise<Body> {
  const base = cleanBase(channel.baseUrl);
  const apiPrefix = base.endsWith('/api/v3') ? base : `${base}/api/v3`;
  const headers = {
    Authorization: `Bearer ${channel.apiKey}`,
    'Content-Type': 'application/json',
  };

  if (channel.kind === 'text') {
    const res = await send(`${apiPrefix}/chat/completions`, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers,
      body: JSON.stringify({ ...payload, model: channel.modelName }),
    });
    signal.throwIfAborted();
    return readJsonResponse(res, channel.apiKey, '火山方舟文本接口');
  }

  if (channel.kind === 'image') {
    const res = await send(`${apiPrefix}/images/generations`, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers,
      body: JSON.stringify({
        model: channel.modelName,
        prompt: asString(payload.prompt),
        ...(payload.size ? { size: payload.size } : {}),
        ...(payload.image ? { image: payload.image } : {}),
        response_format: 'url',
      }),
    });
    signal.throwIfAborted();
    return readJsonResponse(res, channel.apiKey, '火山方舟生图接口');
  }

  // 视频生成：提交异步任务后轮询状态取 video_url
  const content: Array<Record<string, unknown>> = [];
  const promptText = asString(payload.prompt);
  if (promptText) content.push({ type: 'text', text: promptText });
  const frameUrl = asString(payload.first_frame_image) || asString(payload.image);
  if (frameUrl) {
    content.push({ type: 'image_url', image_url: { url: frameUrl } });
  }
  const createRes = await send(`${apiPrefix}/contents/generations/tasks`, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers,
    body: JSON.stringify({
      model: channel.modelName,
      content,
    }),
  });
  signal.throwIfAborted();
  const created = await readJsonResponse(createRes, channel.apiKey, '火山方舟视频接口');
  const taskId = asString(created.id);
  if (!taskId) throw upstreamFailure('火山方舟未返回视频任务编号');

  for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(attempt < 4 ? 400 : 1500, signal);
    const pollRes = await send(`${apiPrefix}/contents/generations/tasks/${encodeURIComponent(taskId)}`, {
      method: 'GET',
      redirect: 'error',
      signal,
      headers: { Authorization: `Bearer ${channel.apiKey}` },
    });
    signal.throwIfAborted();
    const statusData = await readJsonResponse(pollRes, channel.apiKey, '火山方舟视频轮询');
    const state = asString(statusData.status).toLowerCase();
    if (state === 'succeeded' || state === 'completed') {
      const taskContent = isObject(statusData.content) ? statusData.content : {};
      const videoUrl = asString(taskContent.video_url) || asString(statusData.video_url);
      if (!videoUrl) throw upstreamFailure('火山方舟视频任务已完成但未返回视频地址');
      return { data: [{ video_url: videoUrl }] };
    }
    if (state === 'failed' || state === 'cancelled' || state === 'expired') {
      throw upstreamFailure('火山方舟视频生成失败，请调整提示词或素材后重试');
    }
  }
  throw upstreamFailure('火山方舟视频生成超时');
}

function toGeminiParts(content: unknown): Array<Record<string, unknown>> {
  if (typeof content === 'string') return [{ text: content }];
  if (!Array.isArray(content)) return [];
  const parts: Array<Record<string, unknown>> = [];
  for (const item of content) {
    if (!isObject(item)) continue;
    if (item.type === 'text' && typeof item.text === 'string') {
      parts.push({ text: item.text });
    } else if ((item.type === 'image_url' && isObject(item.image_url)) || (item.type === 'audio_url' && isObject(item.audio_url))) {
      const holder = item.type === 'audio_url' ? (item.audio_url as Body) : (item.image_url as Body);
      const url = asString(holder.url);
      const parsed = parseDataUrl(url);
      if (parsed) {
        parts.push({
          inlineData: {
            mimeType: parsed.mime,
            data: parsed.bytes.toString('base64'),
          },
        });
      }
    }
  }
  return parts;
}

async function invokeGemini(
  channel: AdapterChannel,
  payload: Body,
  signal: AbortSignal,
  send: typeof fetch,
): Promise<Body> {
  if (channel.kind === 'video') {
    throw new AppError(400, 'Gemini 协议当前支持文本对话与图像生成，视频生成请选用 OpenAI / 火山方舟 / RunningHub 渠道');
  }
  const base = cleanBase(channel.baseUrl);
  const root = base.endsWith('/v1beta') ? base : `${base}/v1beta`;
  const url = `${root}/models/${encodeURIComponent(channel.modelName)}:generateContent`;

  let systemInstruction: Record<string, unknown> | undefined;
  const contents: Array<Record<string, unknown>> = [];

  if (channel.kind === 'text') {
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    for (const msg of messages) {
      if (!isObject(msg)) continue;
      const role = asString(msg.role);
      const parts = toGeminiParts(msg.content);
      if (!parts.length) continue;
      if (role === 'system') {
        systemInstruction = { parts };
      } else {
        contents.push({
          role: role === 'assistant' ? 'model' : 'user',
          parts,
        });
      }
    }
  } else {
    const parts: Array<Record<string, unknown>> = [{ text: asString(payload.prompt) }];
    const rawImg = asString(payload.image);
    const parsed = rawImg ? parseDataUrl(rawImg) : null;
    if (parsed) {
      parts.push({
        inlineData: {
          mimeType: parsed.mime,
          data: parsed.bytes.toString('base64'),
        },
      });
    }
    contents.push({ role: 'user', parts });
  }

  const reqBody: Body = {
    contents,
    ...(systemInstruction ? { systemInstruction } : {}),
    ...(channel.kind === 'image' ? { generationConfig: { responseModalities: ['IMAGE', 'TEXT'] } } : {}),
  };

  const res = await send(url, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': channel.apiKey,
    },
    body: JSON.stringify(reqBody),
  });
  signal.throwIfAborted();
  const data = await readJsonResponse(res, channel.apiKey, 'Gemini 接口');
  const candidates = Array.isArray(data.candidates) ? data.candidates : [];
  const first = isObject(candidates[0]) ? candidates[0] : null;
  const content = first && isObject(first.content) ? first.content : null;
  const parts = content && Array.isArray(content.parts) ? content.parts : [];

  if (channel.kind === 'text') {
    const text = parts
      .map(part => (isObject(part) && typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim();
    if (!text) throw upstreamFailure('Gemini 未返回有效文本内容');
    return { text };
  }

  const images: Array<{ b64_json: string }> = [];
  for (const part of parts) {
    if (!isObject(part)) continue;
    const inline = isObject(part.inlineData)
      ? part.inlineData
      : isObject(part.inline_data)
        ? part.inline_data
        : null;
    const b64 = inline ? asString(inline.data) : '';
    if (b64) images.push({ b64_json: b64 });
  }
  if (!images.length) throw upstreamFailure('Gemini 未返回图像数据，请确认所选模型支持生图');
  return { data: images };
}

async function invokeAnthropic(
  channel: AdapterChannel,
  payload: Body,
  signal: AbortSignal,
  send: typeof fetch,
): Promise<Body> {
  if (channel.kind !== 'text') {
    throw new AppError(400, 'Anthropic Claude 渠道仅支持文本对话与剧本/提示词生成');
  }
  const base = cleanBase(channel.baseUrl);
  const url = base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`;
  const rawMessages = Array.isArray(payload.messages) ? payload.messages : [];
  const systemParts: string[] = [];
  const messages: Array<Record<string, unknown>> = [];

  for (const msg of rawMessages) {
    if (!isObject(msg)) continue;
    const role = asString(msg.role);
    if (role === 'system') {
      if (typeof msg.content === 'string' && msg.content.trim()) systemParts.push(msg.content.trim());
      continue;
    }
    const targetRole = role === 'assistant' ? 'assistant' : 'user';
    if (typeof msg.content === 'string') {
      messages.push({ role: targetRole, content: msg.content });
    } else if (Array.isArray(msg.content)) {
      const blocks: Array<Record<string, unknown>> = [];
      for (const item of msg.content) {
        if (!isObject(item)) continue;
        if (item.type === 'text' && typeof item.text === 'string') {
          blocks.push({ type: 'text', text: item.text });
        } else if (item.type === 'image_url' && isObject(item.image_url)) {
          const parsed = parseDataUrl(asString(item.image_url.url));
          if (parsed) {
            blocks.push({
              type: 'image',
              source: {
                type: 'base64',
                media_type: parsed.mime,
                data: parsed.bytes.toString('base64'),
              },
            });
          }
        }
      }
      if (blocks.length) messages.push({ role: targetRole, content: blocks });
    }
  }

  const maxTokens = typeof payload.max_tokens === 'number' && payload.max_tokens > 0 ? payload.max_tokens : 4096;
  const res = await send(url, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': channel.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: channel.modelName,
      max_tokens: maxTokens,
      ...(systemParts.length ? { system: systemParts.join('\n\n') } : {}),
      messages,
    }),
  });
  signal.throwIfAborted();
  const data = await readJsonResponse(res, channel.apiKey, 'Anthropic 接口');
  const contentBlocks = Array.isArray(data.content) ? data.content : [];
  const text = contentBlocks
    .map(block => (isObject(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
  if (!text) throw upstreamFailure('Anthropic 未返回有效文本内容');
  return { text };
}

async function invokeModelScope(
  channel: AdapterChannel,
  payload: Body,
  signal: AbortSignal,
  send: typeof fetch,
): Promise<Body> {
  if (channel.kind === 'text') {
    return invokeOpenAI(channel, payload, signal, send);
  }
  if (channel.kind === 'video') {
    return invokeOpenAI(channel, payload, signal, send);
  }
  const base = cleanBase(channel.baseUrl);
  const root = base.endsWith('/v1') ? base : `${base}/v1`;
  const res = await send(`${root}/images/generations`, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: {
      Authorization: `Bearer ${channel.apiKey}`,
      'Content-Type': 'application/json',
      'X-ModelScope-Async-Mode': 'true',
    },
    body: JSON.stringify({
      model: channel.modelName,
      prompt: asString(payload.prompt),
      ...(payload.size ? { size: payload.size } : {}),
      ...(payload.negative_prompt ? { negative_prompt: payload.negative_prompt } : {}),
    }),
  });
  signal.throwIfAborted();
  const created = await readJsonResponse(res, channel.apiKey, '魔搭生图接口');
  if (Array.isArray(created.data) && created.data.length) return created;
  if (Array.isArray(created.images) && created.images.length) {
    return {
      data: created.images
        .map(item => (isObject(item) ? asString(item.url) : asString(item)))
        .filter(Boolean)
        .map(url => ({ url })),
    };
  }
  const taskId = asString(created.task_id);
  if (!taskId) throw upstreamFailure('魔搭接口未返回图像或任务编号');

  for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(attempt < 4 ? 400 : 1200, signal);
    const pollRes = await send(`${root}/tasks/${encodeURIComponent(taskId)}`, {
      method: 'GET',
      redirect: 'error',
      signal,
      headers: {
        Authorization: `Bearer ${channel.apiKey}`,
        'X-ModelScope-Task-Type': 'image_generation',
      },
    });
    signal.throwIfAborted();
    const pollData = await readJsonResponse(pollRes, channel.apiKey, '魔搭任务轮询');
    const state = asString(pollData.task_status).toUpperCase();
    if (state === 'SUCCEED' || state === 'SUCCEEDED') {
      const outputImages = Array.isArray(pollData.output_images) ? pollData.output_images : [];
      const urls = outputImages.map(item => asString(item)).filter(Boolean);
      if (!urls.length) throw upstreamFailure('魔搭任务完成但未返回图像地址');
      return { data: urls.map(url => ({ url })) };
    }
    if (state === 'FAILED' || state === 'CANCELED') {
      throw upstreamFailure('魔搭图像生成任务失败');
    }
  }
  throw upstreamFailure('魔搭图像生成超时');
}

async function invokeRunningHub(
  channel: AdapterChannel,
  payload: Body,
  signal: AbortSignal,
  send: typeof fetch,
): Promise<Body> {
  if (channel.kind === 'text') {
    throw new AppError(400, 'RunningHub 渠道用于云端 ComfyUI 图像/视频工作流，文本对话请选用大模型渠道');
  }
  const base = cleanBase(channel.baseUrl);
  const nodeInfoList = Array.isArray(payload.nodeInfoList) ? payload.nodeInfoList : [];
  const createRes = await send(`${base}/task/openapi/create`, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      apiKey: channel.apiKey,
      workflowId: channel.modelName,
      ...(nodeInfoList.length ? { nodeInfoList } : {}),
      ...(asString(payload.prompt) ? { prompt: asString(payload.prompt) } : {}),
    }),
  });
  signal.throwIfAborted();
  const created = await readJsonResponse(createRes, channel.apiKey, 'RunningHub 提交任务');
  const createdCode = created.code;
  if (createdCode !== undefined && Number(createdCode) !== 0) {
    throw upstreamFailure(sanitizeSecret(asString(created.msg) || 'RunningHub 任务提交失败', channel.apiKey));
  }
  const taskData = isObject(created.data) ? created.data : created;
  const taskId = asString(taskData.taskId);
  if (!taskId) throw upstreamFailure('RunningHub 未返回 taskId');

  for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(attempt < 4 ? 500 : 1500, signal);
    const outRes = await send(`${base}/task/openapi/outputs`, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: channel.apiKey, taskId }),
    });
    signal.throwIfAborted();
    const outData = await readJsonResponse(outRes, channel.apiKey, 'RunningHub 查询结果');
    const code = Number(outData.code ?? 0);
    // 804 / 813 表示排队或运行中
    if (code === 804 || code === 813) continue;
    if (code !== 0) {
      throw upstreamFailure(sanitizeSecret(asString(outData.msg) || 'RunningHub 工作流执行失败', channel.apiKey));
    }
    const list = Array.isArray(outData.data) ? outData.data : [];
    const urls = list
      .map(item => (isObject(item) ? asString(item.fileUrl) || asString(item.url) : ''))
      .filter(Boolean);
    if (urls.length) {
      return {
        data: urls.map(url => (channel.kind === 'video' ? { video_url: url } : { url })),
      };
    }
  }
  throw upstreamFailure('RunningHub 工作流执行超时');
}

export async function invokeChannelUpstream(
  channel: AdapterChannel,
  payload: Body,
  signal: AbortSignal,
  send: typeof fetch,
): Promise<Body> {
  switch (channel.protocol) {
    case 'openai':
      return invokeOpenAI(channel, payload, signal, send);
    case 'comfyui':
      return invokeComfyUI(channel, payload, signal, send);
    case 'volcengine':
      return invokeVolcengine(channel, payload, signal, send);
    case 'gemini':
      return invokeGemini(channel, payload, signal, send);
    case 'anthropic':
      return invokeAnthropic(channel, payload, signal, send);
    case 'modelscope':
      return invokeModelScope(channel, payload, signal, send);
    case 'runninghub':
      return invokeRunningHub(channel, payload, signal, send);
    default:
      throw new AppError(400, '不支持的渠道协议');
  }
}

export interface AudioTranscriptSegment {
  startSec: number;
  endSec: number;
  text: string;
}

export interface AudioTranscriptResult {
  text: string;
  segments: AudioTranscriptSegment[];
  hasTimestamps: boolean;
  source: 'whisper' | 'gemini_audio' | 'chat_audio' | 'unsupported';
}

interface SseConsumeResult {
  isSingleJsonPacket: boolean;
  sawDoneMarker: boolean;
  eventCount: number;
}

async function consumeSseDataEvents(
  response: Response,
  secret: string,
  label: string,
  onData: (rawData: string) => void,
  signal: AbortSignal,
): Promise<SseConsumeResult> {
  if (!response.ok) {
    await response.body?.cancel();
    throw new AppError(502, `${label}流式请求失败（HTTP ${response.status}），请检查渠道、密钥和额度`);
  }
  if (!response.body) {
    throw upstreamFailure(`${label}未返回流式数据体`);
  }
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('application/json') && !contentType.includes('event-stream')) {
    const jsonText = await response.text();
    onData(jsonText);
    return { isSingleJsonPacket: true, sawDoneMarker: true, eventCount: 1 };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let carryCr = false;
  let sawDoneMarker = false;
  let eventCount = 0;

  const normalizeChunk = (rawChunk: string, isFinal: boolean): string => {
    let text = carryCr ? `\r${rawChunk}` : rawChunk;
    carryCr = false;
    if (!isFinal && text.endsWith('\r')) {
      carryCr = true;
      text = text.slice(0, -1);
    }
    return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  };

  const processEventFrame = (frame: string) => {
    const lines = frame.split('\n');
    const dataParts: string[] = [];
    for (const line of lines) {
      if (line.startsWith('data:')) {
        dataParts.push(line.slice(5).trimStart());
      }
    }
    if (!dataParts.length) return;
    const payload = dataParts.join('\n').trim();
    if (!payload) return;
    if (payload === '[DONE]') {
      sawDoneMarker = true;
      return;
    }
    eventCount++;
    onData(payload);
  };

  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      buffer += normalizeChunk(decoder.decode(value, { stream: true }), false);
      let sepIdx = buffer.indexOf('\n\n');
      while (sepIdx !== -1) {
        const frame = buffer.slice(0, sepIdx);
        buffer = buffer.slice(sepIdx + 2);
        processEventFrame(frame);
        sepIdx = buffer.indexOf('\n\n');
      }
    }
    buffer += normalizeChunk(decoder.decode(), true);
    if (buffer.trim()) {
      for (const frame of buffer.split('\n\n')) {
        if (frame.trim()) processEventFrame(frame);
      }
    }
    return { isSingleJsonPacket: false, sawDoneMarker, eventCount };
  } catch (err) {
    if (err instanceof AppError) throw err;
    const msg = err instanceof Error ? err.message : '流式连接中断';
    throw new AppError(502, `${label}流式读取中断：${sanitizeSecret(msg, secret)}`);
  } finally {
    reader.releaseLock();
  }
}

/**
 * 多协议统一文本流式生成：支持 OpenAI 兼容、火山方舟、Google Gemini、Anthropic Claude、魔搭 ModelScope。
 * 严格核对各协议完成终止标志（finish_reason / finishReason / message_stop），防止半截断流、长度截断或坏帧被当成成功扣费。
 */
export async function streamTextChannelUpstream(
  channel: AdapterChannel,
  payload: Body,
  onDelta: (chunk: string) => void,
  signal: AbortSignal,
  send: typeof fetch,
): Promise<{ text: string }> {
  if (channel.kind !== 'text') {
    throw new AppError(400, '该渠道不是文本大模型，无法用于剧本对话生成');
  }
  let fullText = '';
  const pushDelta = (piece: string) => {
    if (!piece) return;
    fullText += piece;
    onDelta(piece);
  };

  if (channel.protocol === 'openai' || channel.protocol === 'volcengine' || channel.protocol === 'modelscope') {
    const base = cleanBase(channel.baseUrl);
    const url =
      channel.protocol === 'volcengine'
        ? `${base.endsWith('/api/v3') ? base : `${base}/api/v3`}/chat/completions`
        : `${base}${base.endsWith('/v1') ? '/' : '/v1/'}chat/completions`;
    const res = await send(url, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        Authorization: `Bearer ${channel.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({ ...payload, model: channel.modelName, stream: true }),
    });
    signal.throwIfAborted();
    let lastFinishReason = '';
    const sse = await consumeSseDataEvents(res, channel.apiKey, channel.displayLabel || '文本模型', raw => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw upstreamFailure('上游模型返回了损坏的流式 JSON 数据帧');
      }
      if (!isObject(parsed)) throw upstreamFailure('上游流式数据帧格式异常');
      if (parsed.error) {
        const errMsg = isObject(parsed.error) ? asString(parsed.error.message) : asString(parsed.error);
        throw upstreamFailure(errMsg ? sanitizeSecret(errMsg, channel.apiKey) : '模型流式返回错误');
      }
      const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
      const first = isObject(choices[0]) ? choices[0] : null;
      if (!first) return;
      if (typeof first.finish_reason === 'string' && first.finish_reason) {
        lastFinishReason = first.finish_reason.toLowerCase();
      }
      const deltaObj = isObject(first.delta) ? first.delta : null;
      const msgObj = isObject(first.message) ? first.message : null;
      if ((deltaObj && asString(deltaObj.refusal)) || (msgObj && asString(msgObj.refusal))) {
        throw upstreamFailure('上游模型拒绝生成本次请求内容');
      }
      if (deltaObj && typeof deltaObj.content === 'string') {
        pushDelta(deltaObj.content);
      } else if (msgObj && typeof msgObj.content === 'string') {
        pushDelta(msgObj.content);
      }
    }, signal);

    if (lastFinishReason === 'length' || lastFinishReason === 'max_tokens') {
      throw upstreamFailure('模型输出达到长度上限被截断，未保存半截内容');
    }
    if (lastFinishReason === 'content_filter') {
      throw upstreamFailure('触发上游渠道内容安全过滤被中断');
    }
    if (!lastFinishReason) {
      throw upstreamFailure('上游模型未返回完成结束原因（finish_reason），判定为半截响应');
    }
    if (lastFinishReason !== 'stop') {
      throw upstreamFailure(`上游模型未正常结束输出（原因：${lastFinishReason}）`);
    }
    if (!sse.isSingleJsonPacket && !sse.sawDoneMarker) {
      throw upstreamFailure('上游流式连接缺少 [DONE] 终止标志');
    }
    if (!fullText.trim()) throw upstreamFailure('文本模型未返回有效内容');
    return { text: fullText };
  }

  if (channel.protocol === 'gemini') {
    const base = cleanBase(channel.baseUrl);
    const root = base.endsWith('/v1beta') ? base : `${base}/v1beta`;
    const url = `${root}/models/${encodeURIComponent(channel.modelName)}:streamGenerateContent?alt=sse`;
    let systemInstruction: Record<string, unknown> | undefined;
    const contents: Array<Record<string, unknown>> = [];
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    for (const msg of messages) {
      if (!isObject(msg)) continue;
      const role = asString(msg.role);
      const parts = toGeminiParts(msg.content);
      if (!parts.length) continue;
      if (role === 'system') {
        systemInstruction = { parts };
      } else {
        contents.push({ role: role === 'assistant' ? 'model' : 'user', parts });
      }
    }
    const res = await send(url, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'x-goog-api-key': channel.apiKey,
      },
      body: JSON.stringify({
        contents,
        ...(systemInstruction ? { systemInstruction } : {}),
      }),
    });
    signal.throwIfAborted();
    let lastFinishReason = '';
    await consumeSseDataEvents(res, channel.apiKey, 'Gemini 文本模型', raw => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw upstreamFailure('Gemini 返回了损坏的流式 JSON 数据帧');
      }
      const packets = Array.isArray(parsed) ? parsed : [parsed];
      for (const pkt of packets) {
        if (!isObject(pkt)) throw upstreamFailure('Gemini 流式数据帧格式异常');
        if (pkt.error) {
          const errMsg = isObject(pkt.error) ? asString(pkt.error.message) : asString(pkt.error);
          throw upstreamFailure(errMsg ? sanitizeSecret(errMsg, channel.apiKey) : 'Gemini 流式返回错误');
        }
        if (isObject(pkt.promptFeedback) && asString(pkt.promptFeedback.blockReason)) {
          throw upstreamFailure('Gemini 安全策略拦截了该请求');
        }
        const candidates = Array.isArray(pkt.candidates) ? pkt.candidates : [];
        const first = isObject(candidates[0]) ? candidates[0] : null;
        if (first && typeof first.finishReason === 'string' && first.finishReason) {
          lastFinishReason = first.finishReason.toUpperCase();
        }
        const content = first && isObject(first.content) ? first.content : null;
        const parts = content && Array.isArray(content.parts) ? content.parts : [];
        for (const part of parts) {
          if (isObject(part) && typeof part.text === 'string') {
            pushDelta(part.text);
          }
        }
      }
    }, signal);

    if (!lastFinishReason) {
      throw upstreamFailure('Gemini 流式连接在返回完成标志前中断');
    }
    if (lastFinishReason !== 'STOP') {
      throw upstreamFailure(`Gemini 未正常完成生成（原因：${lastFinishReason}）`);
    }
    if (!fullText.trim()) throw upstreamFailure('Gemini 未返回有效文本内容');
    return { text: fullText };
  }

  if (channel.protocol === 'anthropic') {
    const base = cleanBase(channel.baseUrl);
    const url = base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`;
    const rawMessages = Array.isArray(payload.messages) ? payload.messages : [];
    const systemParts: string[] = [];
    const messages: Array<Record<string, unknown>> = [];
    for (const msg of rawMessages) {
      if (!isObject(msg)) continue;
      const role = asString(msg.role);
      if (role === 'system') {
        if (typeof msg.content === 'string' && msg.content.trim()) systemParts.push(msg.content.trim());
        continue;
      }
      const targetRole = role === 'assistant' ? 'assistant' : 'user';
      if (typeof msg.content === 'string') {
        messages.push({ role: targetRole, content: msg.content });
      } else if (Array.isArray(msg.content)) {
        const blocks: Array<Record<string, unknown>> = [];
        for (const item of msg.content) {
          if (!isObject(item)) continue;
          if (item.type === 'text' && typeof item.text === 'string') {
            blocks.push({ type: 'text', text: item.text });
          } else if (item.type === 'image_url' && isObject(item.image_url)) {
            const parsed = parseDataUrl(asString(item.image_url.url));
            if (parsed && parsed.mime.startsWith('image/')) {
              blocks.push({
                type: 'image',
                source: { type: 'base64', media_type: parsed.mime, data: parsed.bytes.toString('base64') },
              });
            }
          }
        }
        if (blocks.length) messages.push({ role: targetRole, content: blocks });
      }
    }
    const maxTokens = typeof payload.max_tokens === 'number' && payload.max_tokens > 0 ? payload.max_tokens : 8192;
    const res = await send(url, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'x-api-key': channel.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: channel.modelName,
        max_tokens: maxTokens,
        stream: true,
        ...(systemParts.length ? { system: systemParts.join('\n\n') } : {}),
        messages,
      }),
    });
    signal.throwIfAborted();
    let stopReason = '';
    let sawMessageStop = false;
    const sse = await consumeSseDataEvents(res, channel.apiKey, 'Anthropic 文本模型', raw => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw upstreamFailure('Anthropic 返回了损坏的流式 JSON 数据帧');
      }
      if (!isObject(parsed)) throw upstreamFailure('Anthropic 流式数据帧格式异常');
      if (parsed.type === 'error' || parsed.error) {
        const errObj = isObject(parsed.error) ? parsed.error : parsed;
        throw upstreamFailure(sanitizeSecret(asString(errObj.message) || 'Anthropic 流式返回错误', channel.apiKey));
      }
      if (parsed.type === 'message_stop') {
        sawMessageStop = true;
      }
      if (parsed.type === 'message_delta' && isObject(parsed.delta) && typeof parsed.delta.stop_reason === 'string') {
        stopReason = parsed.delta.stop_reason;
      }
      if (typeof parsed.stop_reason === 'string') {
        stopReason = parsed.stop_reason;
      }
      if (parsed.type === 'content_block_delta' && isObject(parsed.delta) && typeof parsed.delta.text === 'string') {
        pushDelta(parsed.delta.text);
      } else if (Array.isArray(parsed.content)) {
        for (const block of parsed.content) {
          if (isObject(block) && block.type === 'text' && typeof block.text === 'string') {
            pushDelta(block.text);
          }
        }
      }
    }, signal);

    if (stopReason === 'max_tokens' || stopReason === 'refusal') {
      throw upstreamFailure(`Anthropic 未能完整输出（原因：${stopReason}）`);
    }
    if (!stopReason) {
      throw upstreamFailure('Anthropic 未返回正常结束原因（stop_reason）');
    }
    if (stopReason !== 'end_turn') {
      throw upstreamFailure(`Anthropic 生成中断（原因：${stopReason}）`);
    }
    if (!sse.isSingleJsonPacket && !sawMessageStop) {
      throw upstreamFailure('Anthropic 流式连接在 message_stop 前异常截断');
    }
    if (!fullText.trim()) throw upstreamFailure('Anthropic 未返回有效文本内容');
    return { text: fullText };
  }

  throw new AppError(400, '当前模型渠道协议暂不支持流式剧本对话，请选用 OpenAI / 火山方舟 / Gemini / Anthropic / 魔搭渠道');
}

function parseJsonAudioSegments(rawText: string, fallbackDuration = 0): {
  segments: AudioTranscriptSegment[];
  hasTimestamps: boolean;
  plainText: string;
} {
  const cleaned = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  if (!cleaned) return { segments: [], hasTimestamps: false, plainText: '' };
  try {
    const parsed = JSON.parse(cleaned) as unknown;
    const isValidContainer = Array.isArray(parsed) || (isObject(parsed) && Array.isArray(parsed.segments));
    if (isValidContainer) {
      const list = Array.isArray(parsed) ? parsed : ((parsed as Body).segments as unknown[]);
      const segments: AudioTranscriptSegment[] = [];
      for (const item of list) {
        if (!isObject(item)) continue;
        const text = asString(item.text);
        if (!text) continue;
        const rawStart = Number(item.startSec ?? item.start);
        const rawEnd = Number(item.endSec ?? item.end);
        if (!Number.isFinite(rawStart)) continue;
        const startSec = Math.max(0, rawStart);
        const endSec = Number.isFinite(rawEnd) && rawEnd > startSec ? rawEnd : Math.max(startSec + 1.2, Math.min(startSec + 3, fallbackDuration || startSec + 2));
        segments.push({ startSec: Math.round(startSec * 10) / 10, endSec: Math.round(endSec * 10) / 10, text });
      }
      // 合法空数组（无台词）直接返回空，绝不把 '{"segments":[]}' 原串当成伪台词！
      return {
        segments,
        hasTimestamps: segments.length > 0,
        plainText: segments.map(s => s.text).join('\n'),
      };
    }
  } catch {
    // 非 JSON 则作为无时间码纯文本处理，绝不伪造单条全时长片段分发给每个镜头
  }
  return { segments: [], hasTimestamps: false, plainText: cleaned };
}

/**
 * 原片音轨语音转文字与时间码提取：
 * - 严格区分有效空台词、带时间码逐句片段与无时间码整段文本，禁止把整段无时码文字冒充逐镜转写。
 */
export async function transcribeAudioChannelUpstream(
  channel: AdapterChannel,
  input: { wavBytes: Buffer; durationSec?: number },
  signal: AbortSignal,
  send: typeof fetch,
): Promise<AudioTranscriptResult> {
  if (!input.wavBytes.length) {
    return { text: '', segments: [], hasTimestamps: false, source: 'unsupported' };
  }
  const duration = input.durationSec && input.durationSec > 0 ? input.durationSec : 0;

  if (channel.protocol === 'gemini') {
    const dataUrl = `data:audio/wav;base64,${input.wavBytes.toString('base64')}`;
    const res = await invokeGemini(
      channel,
      {
        messages: [
          {
            role: 'user',
            content: [
              { type: 'audio_url', audio_url: { url: dataUrl } },
              {
                type: 'text',
                text: '请逐句准确转写这段影视短剧音频中的真实人声台词或旁白，不要编造音频中没有的内容；若无台词返回 {"segments":[]}。严格只输出 JSON：{"segments":[{"startSec":0.0,"endSec":2.8,"text":"原片台词"}]}',
              },
            ],
          },
        ],
      },
      signal,
      send,
    );
    const raw = asString(res.text);
    const parsed = parseJsonAudioSegments(raw, duration);
    return {
      text: parsed.plainText,
      segments: parsed.segments,
      hasTimestamps: parsed.hasTimestamps,
      source: 'gemini_audio',
    };
  }

  if (channel.protocol === 'openai' || channel.protocol === 'volcengine' || channel.protocol === 'modelscope') {
    const base = cleanBase(channel.baseUrl);
    const root =
      channel.protocol === 'volcengine'
        ? (base.endsWith('/api/v3') ? base : `${base}/api/v3`)
        : (base.endsWith('/v1') ? base : `${base}/v1`);

    try {
      const form = new FormData();
      const blob = new Blob([new Uint8Array(input.wavBytes)], { type: 'audio/wav' });
      form.append('file', blob, 'teardown_audio.wav');
      const whisperModel = /whisper|asr|sensevoice|paraformer|transcribe/i.test(channel.modelName)
        ? channel.modelName
        : 'whisper-1';
      form.append('model', whisperModel);
      form.append('response_format', 'verbose_json');
      const whisperRes = await send(`${root}/audio/transcriptions`, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: { Authorization: `Bearer ${channel.apiKey}` },
        body: form,
      });
      signal.throwIfAborted();
      if (whisperRes.ok) {
        const data = await whisperRes.json().catch(() => null);
        if (isObject(data)) {
          const rawSegs = Array.isArray(data.segments) ? data.segments : [];
          const segments: AudioTranscriptSegment[] = [];
          for (const seg of rawSegs) {
            if (!isObject(seg)) continue;
            const text = asString(seg.text);
            if (!text) continue;
            const s = Number(seg.start);
            const e = Number(seg.end);
            if (!Number.isFinite(s)) continue;
            const startSec = Math.max(0, s);
            const endSec = Number.isFinite(e) && e > startSec ? e : startSec + 2;
            segments.push({ startSec: Math.round(startSec * 10) / 10, endSec: Math.round(endSec * 10) / 10, text });
          }
          const full = segments.length ? segments.map(s => s.text).join('\n') : asString(data.text);
          return {
            text: full,
            segments,
            hasTimestamps: segments.length > 0,
            source: 'whisper',
          };
        }
      } else {
        await whisperRes.body?.cancel();
      }
    } catch {
      signal.throwIfAborted();
    }

    try {
      const chatRes = await send(`${root}/chat/completions`, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
          Authorization: `Bearer ${channel.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: channel.modelName,
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'input_audio',
                  input_audio: { data: input.wavBytes.toString('base64'), format: 'wav' },
                },
                {
                  type: 'text',
                  text: '逐句准确转写音频中的真实人声台词，严格只输出 JSON：{"segments":[{"startSec":0.0,"endSec":2.5,"text":"台词"}]}；无台词输出 {"segments":[]}。',
                },
              ],
            },
          ],
        }),
      });
      signal.throwIfAborted();
      if (chatRes.ok) {
        const data = await chatRes.json().catch(() => null);
        const choices = isObject(data) && Array.isArray(data.choices) ? data.choices : [];
        const first = isObject(choices[0]) ? choices[0] : null;
        const msg = first && isObject(first.message) ? first.message : null;
        const raw = msg ? asString(msg.content) : '';
        if (raw) {
          const parsed = parseJsonAudioSegments(raw, duration);
          return {
            text: parsed.plainText,
            segments: parsed.segments,
            hasTimestamps: parsed.hasTimestamps,
            source: 'chat_audio',
          };
        }
      } else {
        await chatRes.body?.cancel();
      }
    } catch {
      signal.throwIfAborted();
    }
  }

  return { text: '', segments: [], hasTimestamps: false, source: 'unsupported' };
}

export async function testProviderConnection(
  input: ProviderTestInput,
  signal: AbortSignal,
  send: typeof fetch,
): Promise<ProviderTestResult> {
  const startedAt = Date.now();
  const base = cleanBase(input.baseUrl);
  try {
    if (input.protocol === 'comfyui') {
      const statsRes = await send(`${base}/system_stats`, {
        method: 'GET',
        redirect: 'error',
        signal,
        headers: comfyHeaders(input.apiKey),
      });
      if (!statsRes.ok) {
        await statsRes.body?.cancel();
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          message: `连接本地 ComfyUI 失败（HTTP ${statsRes.status}），请确认服务已启动且地址正确`,
        };
      }
      const stats = await statsRes.json().catch(() => ({}));
      let systemInfo = 'ComfyUI 服务在线';
      if (isObject(stats)) {
        const devices = Array.isArray(stats.devices) ? stats.devices : [];
        const firstDevice = isObject(devices[0]) ? devices[0] : null;
        const devName = firstDevice ? asString(firstDevice.name) : '';
        const vramTotal = firstDevice && typeof firstDevice.vram_total === 'number'
          ? `${(firstDevice.vram_total / (1024 ** 3)).toFixed(1)} GB 显存`
          : '';
        const sys = isObject(stats.system) ? stats.system : null;
        const ver = sys ? asString(sys.comfyui_version) : '';
        const parts = [ver ? `ComfyUI ${ver}` : 'ComfyUI', devName, vramTotal].filter(Boolean);
        if (parts.length) systemInfo = parts.join(' · ');
      }

      // 顺便拉取已安装的本地 Checkpoint 模型清单，方便管理员一键选用
      let models: string[] = [];
      try {
        const ckptRes = await send(`${base}/object_info/CheckpointLoaderSimple`, {
          method: 'GET',
          redirect: 'error',
          signal,
          headers: comfyHeaders(input.apiKey),
        });
        if (ckptRes.ok) {
          const ckptData = await ckptRes.json().catch(() => null);
          if (isObject(ckptData) && isObject(ckptData.CheckpointLoaderSimple)) {
            const loader = ckptData.CheckpointLoaderSimple;
            const reqInput = isObject(loader.input) && isObject(loader.input.required) ? loader.input.required : null;
            const ckptEntry = reqInput && Array.isArray(reqInput.ckpt_name) ? reqInput.ckpt_name[0] : null;
            if (Array.isArray(ckptEntry)) {
              models = ckptEntry.map(item => asString(item)).filter(Boolean).slice(0, 40);
            }
          }
        } else {
          await ckptRes.body?.cancel();
        }
      } catch {
        // 模型列表探测失败不影响连通性判定
      }

      return {
        ok: true,
        latencyMs: Date.now() - startedAt,
        message: models.length
          ? `连接成功，已发现 ${models.length} 个本地模型`
          : '连接成功，但暂未在 CheckpointLoaderSimple 发现本地大模型文件',
        models,
        systemInfo,
      };
    }

    if (input.protocol === 'gemini') {
      const root = base.endsWith('/v1beta') ? base : `${base}/v1beta`;
      const res = await send(`${root}/models`, {
        method: 'GET',
        redirect: 'error',
        signal,
        headers: { 'x-goog-api-key': input.apiKey },
      });
      if (!res.ok) {
        await res.body?.cancel();
        return { ok: false, latencyMs: Date.now() - startedAt, message: `Gemini 鉴权或连通失败（HTTP ${res.status}）` };
      }
      const data = await res.json().catch(() => ({}));
      const list = isObject(data) && Array.isArray(data.models)
        ? data.models
            .map(m => (isObject(m) ? asString(m.name).replace(/^models\//, '') : ''))
            .filter(Boolean)
            .slice(0, 30)
        : [];
      return { ok: true, latencyMs: Date.now() - startedAt, message: 'Gemini 渠道连通正常', models: list };
    }

    if (input.protocol === 'anthropic') {
      const root = base.endsWith('/v1') ? base : `${base}/v1`;
      const res = await send(`${root}/models`, {
        method: 'GET',
        redirect: 'error',
        signal,
        headers: {
          'x-api-key': input.apiKey,
          'anthropic-version': '2023-06-01',
        },
      });
      if (!res.ok) {
        await res.body?.cancel();
        return { ok: false, latencyMs: Date.now() - startedAt, message: `Anthropic 鉴权或连通失败（HTTP ${res.status}）` };
      }
      const data = await res.json().catch(() => ({}));
      const list = isObject(data) && Array.isArray(data.data)
        ? data.data.map(m => (isObject(m) ? asString(m.id) : '')).filter(Boolean).slice(0, 30)
        : [];
      return { ok: true, latencyMs: Date.now() - startedAt, message: 'Anthropic 渠道连通正常', models: list };
    }

    if (input.protocol === 'runninghub') {
      const res = await send(`${base}/uc/openapi/accountStatus`, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apikey: input.apiKey }),
      });
      if (!res.ok) {
        await res.body?.cancel();
        return { ok: false, latencyMs: Date.now() - startedAt, message: `RunningHub 连接失败（HTTP ${res.status}）` };
      }
      const data = await res.json().catch(() => ({}));
      if (isObject(data) && data.code !== undefined && Number(data.code) !== 0) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          message: sanitizeSecret(asString(data.msg) || 'RunningHub 密钥校验失败', input.apiKey),
        };
      }
      return { ok: true, latencyMs: Date.now() - startedAt, message: 'RunningHub 云端工作流渠道连通正常' };
    }

    // OpenAI / 火山方舟 / 魔搭 通用探测
    const modelsUrl =
      input.protocol === 'volcengine'
        ? (base.endsWith('/api/v3') ? `${base}/models` : `${base}/api/v3/models`)
        : base.endsWith('/v1')
          ? `${base}/models`
          : `${base}/v1/models`;
    const res = await send(modelsUrl, {
      method: 'GET',
      redirect: 'error',
      signal,
      headers: input.apiKey ? { Authorization: `Bearer ${input.apiKey}` } : {},
    });
    if (!res.ok) {
      await res.body?.cancel();
      return { ok: false, latencyMs: Date.now() - startedAt, message: `渠道连通失败（HTTP ${res.status}），请检查地址和密钥` };
    }
    const data = await res.json().catch(() => ({}));
    const list = isObject(data) && Array.isArray(data.data)
      ? data.data.map(m => (isObject(m) ? asString(m.id) : '')).filter(Boolean).slice(0, 30)
      : [];
    return {
      ok: true,
      latencyMs: Date.now() - startedAt,
      message: list.length ? `渠道连通正常，返回 ${list.length} 个可用模型` : '渠道连通正常',
      models: list,
    };
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : '网络请求异常';
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      message: `连接失败：${sanitizeSecret(rawMsg, input.apiKey)}`,
    };
  }
}
