/**
 * 玄机万构前端 API 客户端：
 * - 统一封装 JSON 请求、错误处理与 409 并发冲突响应；
 * - 每次响应自动读取 X-App-Build-Id 响应头并通知版本上下文，实时感知服务端新版本发布；
 * - 受保护接口返回 401 时广播会话失效通知，防止退出/换号后页面残留旧数据。
 */
import type {
  AdminUserSummary,
  AppVersionInfo,
  AssetCategory,
  AssetRecord,
  CanvasDocument,
  CreditLedgerItem,
  CreditsOverview,
  ProjectKind,
  ProjectRecord,
  UserProfile,
} from '../../shared/types';
import type {
  MainAgentId,
  RequirementItem,
  ScriptDocumentKind,
  ScriptDocumentRecord,
  ScriptMaterialItem,
  ScriptMessageRecord,
  ScriptSessionRecord,
  ScriptTaskType,
  SkillOverlayId,
  StoryBibleCategory,
  StoryBibleItem,
  TranslationConfig,
  VideoCoverageMeta,
  VideoShotFrameInput,
} from '../../shared/script-types';

type BuildIdListener = (buildId: string) => void;
const buildIdListeners = new Set<BuildIdListener>();

type UnauthorizedListener = (reqEpoch: number) => void;
const unauthorizedListeners = new Set<UnauthorizedListener>();

let apiAuthEpoch = 0;

export function getApiAuthEpoch(): number {
  return apiAuthEpoch;
}

export function advanceApiAuthEpoch(): number {
  apiAuthEpoch += 1;
  return apiAuthEpoch;
}

export function subscribeServerBuildId(listener: BuildIdListener): () => void {
  buildIdListeners.add(listener);
  return () => {
    buildIdListeners.delete(listener);
  };
}

export function subscribeUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

function notifyServerBuildId(resp: Response): void {
  const buildId = resp.headers.get('X-App-Build-Id')?.trim();
  if (!buildId) return;
  for (const listener of buildIdListeners) {
    listener(buildId);
  }
}

function notifyUnauthorized(reqEpoch: number): void {
  // 丢弃旧会话代次迟到的 401，绝不误退当前已切换的新账号
  if (reqEpoch !== apiAuthEpoch) return;
  for (const listener of unauthorizedListeners) {
    listener(reqEpoch);
  }
}

export class ApiError extends Error {
  status: number;
  latest?: unknown;

  constructor(message: string, status: number, latest?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.latest = latest;
  }
}

async function requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const reqEpoch = apiAuthEpoch;
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const resp = await fetch(url, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...init,
    headers,
  });
  notifyServerBuildId(resp);

  const rawText = await resp.text();
  let parsed: Record<string, unknown> = {};
  if (rawText) {
    try {
      parsed = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
  }

  if (!resp.ok) {
    if (resp.status === 401 && !url.startsWith('/api/auth/')) {
      notifyUnauthorized(reqEpoch);
    }
    const message =
      typeof parsed.error === 'string' && parsed.error.trim()
        ? parsed.error.trim()
        : `请求失败（${resp.status}）`;
    throw new ApiError(message, resp.status, parsed.latest);
  }

  return parsed as unknown as T;
}

export const api = {
  getVersion(): Promise<AppVersionInfo> {
    return requestJson<AppVersionInfo>('/api/version', { method: 'GET' });
  },

  getMe(): Promise<{
    user: UserProfile | null;
    smsEnabled?: boolean;
    beeftvEnabled?: boolean;
    beeftvBasePath?: string;
  }> {
    return requestJson<{
      user: UserProfile | null;
      smsEnabled?: boolean;
      beeftvEnabled?: boolean;
      beeftvBasePath?: string;
    }>('/api/auth/me', { method: 'GET' });
  },

  sendSmsCode(phone: string): Promise<{
    ok: boolean;
    cooldownSeconds: number;
    demoMode: boolean;
    demoCode?: string;
  }> {
    return requestJson('/api/auth/sms-code', {
      method: 'POST',
      body: JSON.stringify({ phone }),
    });
  },

  loginWithSms(payload: {
    phone: string;
    code: string;
    agreedTerms: boolean;
  }): Promise<{
    user: UserProfile;
    isNewUser: boolean;
    welcomeCredits: number;
    beeftvEnabled?: boolean;
    beeftvBasePath?: string;
  }> {
    return requestJson('/api/auth/login-sms', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  registerWithPassword(payload: {
    phone: string;
    password: string;
    nickname?: string;
    agreedTerms: boolean;
  }): Promise<{
    user: UserProfile;
    welcomeCredits: number;
    beeftvEnabled?: boolean;
    beeftvBasePath?: string;
  }> {
    return requestJson('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  loginWithPassword(payload: {
    phone: string;
    password: string;
  }): Promise<{
    user: UserProfile;
    beeftvEnabled?: boolean;
    beeftvBasePath?: string;
  }> {
    return requestJson('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  logout(): Promise<{ ok: boolean }> {
    return requestJson('/api/auth/logout', { method: 'POST' });
  },

  getCredits(): Promise<CreditsOverview> {
    return requestJson('/api/credits', { method: 'GET' });
  },

  checkinCredits(): Promise<{
    awarded: number;
    balance: number;
    alreadyCheckedIn: boolean;
    entry?: CreditLedgerItem;
  }> {
    return requestJson('/api/credits/checkin', { method: 'POST' });
  },

  getAdminUsers(): Promise<{ users: AdminUserSummary[] }> {
    return requestJson('/api/admin/users', { method: 'GET' });
  },

  adminCreateUser(payload: {
    phone: string;
    password: string;
    nickname?: string;
    role?: 'admin' | 'member';
    initialCredits?: number;
  }): Promise<{ user: AdminUserSummary }> {
    return requestJson('/api/admin/users', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  adminUpdateUser(
    id: string,
    payload: {
      nickname?: string;
      role?: 'admin' | 'member';
      password?: string;
    },
  ): Promise<{ user: AdminUserSummary }> {
    return requestJson(`/api/admin/users/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  getAdminUserLedger(id: string): Promise<{ user: AdminUserSummary; ledger: CreditLedgerItem[] }> {
    return requestJson(`/api/admin/users/${encodeURIComponent(id)}/ledger`, { method: 'GET' });
  },

  adminAdjustCredits(payload: {
    targetPhone: string;
    delta: number;
    note: string;
    idempotencyKey: string;
  }): Promise<{
    targetUser: { id: string; maskedPhone: string; nickname: string; credits: number };
    entry: CreditLedgerItem;
  }> {
    return requestJson('/api/credits/admin-adjust', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  listProjects(): Promise<{ projects: ProjectRecord[] }> {
    return requestJson('/api/projects', { method: 'GET' });
  },

  createProject(payload: {
    name: string;
    kind?: ProjectKind;
    style?: string;
    description?: string;
    canvasData?: CanvasDocument;
  }): Promise<{ project: ProjectRecord }> {
    return requestJson('/api/projects', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  updateProject(
    id: string,
    payload: {
      name?: string;
      style?: string;
      description?: string;
      canvasData?: CanvasDocument;
      expectedUpdatedAt?: number;
      force?: boolean;
    },
  ): Promise<{ project: ProjectRecord }> {
    return requestJson(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  trashProject(id: string, expectedUpdatedAt?: number): Promise<{ project: ProjectRecord }> {
    return requestJson(`/api/projects/${encodeURIComponent(id)}/trash`, {
      method: 'POST',
      body: JSON.stringify(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
    });
  },

  restoreProject(id: string, expectedUpdatedAt?: number): Promise<{ project: ProjectRecord }> {
    return requestJson(`/api/projects/${encodeURIComponent(id)}/restore`, {
      method: 'POST',
      body: JSON.stringify(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
    });
  },

  deleteProject(id: string, expectedUpdatedAt: number): Promise<{ ok: boolean }> {
    return requestJson(
      `/api/projects/${encodeURIComponent(id)}?expectedUpdatedAt=${encodeURIComponent(String(expectedUpdatedAt))}`,
      { method: 'DELETE' },
    );
  },

  listAssets(): Promise<{ assets: AssetRecord[] }> {
    return requestJson('/api/assets', { method: 'GET' });
  },

  createAsset(payload: {
    name: string;
    category: AssetCategory;
    description?: string;
    preview?: string;
  }): Promise<{ asset: AssetRecord }> {
    return requestJson('/api/assets', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  updateAsset(
    id: string,
    payload: {
      name?: string;
      category?: AssetCategory;
      description?: string;
      preview?: string;
      expectedUpdatedAt?: number;
      force?: boolean;
    },
  ): Promise<{ asset: AssetRecord }> {
    return requestJson(`/api/assets/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  trashAsset(id: string, expectedUpdatedAt?: number): Promise<{ asset: AssetRecord }> {
    return requestJson(`/api/assets/${encodeURIComponent(id)}/trash`, {
      method: 'POST',
      body: JSON.stringify(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
    });
  },

  restoreAsset(id: string, expectedUpdatedAt?: number): Promise<{ asset: AssetRecord }> {
    return requestJson(`/api/assets/${encodeURIComponent(id)}/restore`, {
      method: 'POST',
      body: JSON.stringify(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
    });
  },

  deleteAsset(id: string, expectedUpdatedAt: number): Promise<{ ok: boolean }> {
    return requestJson(
      `/api/assets/${encodeURIComponent(id)}?expectedUpdatedAt=${encodeURIComponent(String(expectedUpdatedAt))}`,
      { method: 'DELETE' },
    );
  },

  listAdminAiProviders(): Promise<{
    providers: Array<{
      id: string;
      name: string;
      protocol: 'openai' | 'comfyui' | 'volcengine' | 'gemini' | 'anthropic' | 'modelscope' | 'runninghub';
      baseUrl: string;
      hasApiKey: boolean;
      maskedApiKey: string;
      enabled: boolean;
      updatedAt: string;
    }>;
    models: Array<{
      id: number;
      providerId: string;
      modelName: string;
      requestModelKey: string;
      displayLabel: string;
      kind: 'text' | 'image' | 'video';
      creditCost: number;
      enabled: boolean;
      updatedAt: string;
    }>;
  }> {
    return requestJson('/api/tapcanvas/admin/providers', { method: 'GET' });
  },

  upsertAdminAiProvider(payload: {
    id?: string;
    name: string;
    protocol: 'openai' | 'comfyui' | 'volcengine' | 'gemini' | 'anthropic' | 'modelscope' | 'runninghub';
    baseUrl: string;
    apiKey?: string;
    enabled?: boolean;
  }): Promise<{
    id: string;
    name: string;
    protocol: 'openai' | 'comfyui' | 'volcengine' | 'gemini' | 'anthropic' | 'modelscope' | 'runninghub';
    baseUrl: string;
    hasApiKey: boolean;
    maskedApiKey: string;
    enabled: boolean;
    updatedAt: string;
  }> {
    return requestJson('/api/tapcanvas/admin/providers', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  testAdminAiProvider(id: string): Promise<{
    ok: boolean;
    latencyMs: number;
    message: string;
    models?: string[];
    systemInfo?: string;
  }> {
    return requestJson(`/api/tapcanvas/admin/providers/${encodeURIComponent(id)}/test`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  deleteAdminAiProvider(id: string): Promise<{ ok: boolean }> {
    return requestJson(`/api/tapcanvas/admin/providers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  upsertAdminAiModel(payload: {
    id?: number;
    providerId: string;
    modelName: string;
    requestModelKey?: string;
    displayLabel: string;
    kind: 'text' | 'image' | 'video';
    creditCost?: number;
    enabled?: boolean;
  }): Promise<{
    id: number;
    providerId: string;
    modelName: string;
    requestModelKey: string;
    displayLabel: string;
    kind: 'text' | 'image' | 'video';
    creditCost: number;
    enabled: boolean;
    updatedAt: string;
  }> {
    return requestJson('/api/tapcanvas/admin/models', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  deleteAdminAiModel(id: number): Promise<{ ok: boolean }> {
    return requestJson(`/api/tapcanvas/admin/models/${encodeURIComponent(String(id))}`, {
      method: 'DELETE',
    });
  },

  getScriptWorkspace(projectId: string): Promise<{
    sessions: ScriptSessionRecord[];
    activeSessionId: string;
    messages: ScriptMessageRecord[];
    documents: ScriptDocumentRecord[];
    materials: ScriptMaterialItem[];
    bible: StoryBibleItem[];
    requirements: RequirementItem[];
    textModels: Array<{ key: string; label: string; providerName: string; protocol: string }>;
    project: ProjectRecord;
  }> {
    return requestJson(`/api/script/projects/${encodeURIComponent(projectId)}/workspace`, { method: 'GET' });
  },

  getScriptDocument(documentId: string): Promise<{ document: ScriptDocumentRecord }> {
    return requestJson(`/api/script/documents/${encodeURIComponent(documentId)}`, { method: 'GET' });
  },

  getScriptTaskStatus(clientTaskKey: string): Promise<{
    found: boolean;
    status?: 'running' | 'succeeded' | 'failed' | 'refund_pending';
    creditCost?: number;
    refunded?: boolean;
    refundPending?: boolean;
    errorMessage?: string | null;
    assistantMessage?: ScriptMessageRecord | null;
    document?: ScriptDocumentRecord | null;
    sourceDocument?: ScriptDocumentRecord | null;
    bible?: StoryBibleItem[];
    project?: ProjectRecord | null;
    credits: number;
  }> {
    return requestJson(`/api/script/tasks/${encodeURIComponent(clientTaskKey)}`, { method: 'GET' });
  },

  ensureProjectCanvas(projectId: string): Promise<{
    flowId: string;
    canvasRevision: number;
    beeftvCanvasId?: string;
    beeftvRevision?: number;
    project: ProjectRecord;
  }> {
    return requestJson(`/api/script/projects/${encodeURIComponent(projectId)}/ensure-canvas`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  createScriptSession(
    projectId: string,
    payload: { title?: string; mainAgent?: MainAgentId; skillOverlays?: SkillOverlayId[] },
  ): Promise<{ session: ScriptSessionRecord }> {
    return requestJson(`/api/script/projects/${encodeURIComponent(projectId)}/sessions`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  updateScriptSession(
    sessionId: string,
    payload: { title?: string; mainAgent?: MainAgentId; skillOverlays?: SkillOverlayId[] },
  ): Promise<{ session: ScriptSessionRecord }> {
    return requestJson(`/api/script/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  getScriptSessionMessages(sessionId: string): Promise<{
    session: ScriptSessionRecord;
    messages: ScriptMessageRecord[];
  }> {
    return requestJson(`/api/script/sessions/${encodeURIComponent(sessionId)}/messages`, { method: 'GET' });
  },

  parseScriptDocx(docxBase64: string): Promise<{ textContent: string; charCount: number }> {
    return requestJson('/api/script/parse-docx', {
      method: 'POST',
      body: JSON.stringify({ docxBase64 }),
    });
  },

  uploadScriptMaterial(
    projectId: string,
    payload: {
      name: string;
      mimeType?: string;
      kind?: 'document' | 'video' | 'subtitle';
      textContent?: string;
      docxBase64?: string;
      meta?: Record<string, unknown>;
    },
  ): Promise<{ material: ScriptMaterialItem }> {
    return requestJson(`/api/script/projects/${encodeURIComponent(projectId)}/materials`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  saveScriptDocument(
    projectId: string,
    payload: { title: string; kind: ScriptDocumentKind; content: string; sessionId?: string | null },
  ): Promise<{ document: ScriptDocumentRecord; project: ProjectRecord }> {
    return requestJson(`/api/script/projects/${encodeURIComponent(projectId)}/documents`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  decideStoryBible(
    bibleId: string,
    decision: 'confirm' | 'reject',
  ): Promise<{ item: StoryBibleItem; bible?: StoryBibleItem[] }> {
    return requestJson(`/api/script/bible/${encodeURIComponent(bibleId)}/decision`, {
      method: 'POST',
      body: JSON.stringify({ decision }),
    });
  },

  createStoryBible(
    projectId: string,
    payload: { category: StoryBibleCategory; name: string; summary: string; details?: string; sourceEpisode?: string },
  ): Promise<{ item: StoryBibleItem; bible?: StoryBibleItem[] }> {
    return requestJson(`/api/script/projects/${encodeURIComponent(projectId)}/bible`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  createScriptRequirement(
    projectId: string,
    payload: { ruleText: string; sourceQuote?: string },
  ): Promise<{ requirement: RequirementItem }> {
    return requestJson(`/api/script/projects/${encodeURIComponent(projectId)}/requirements`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  updateScriptRequirement(
    reqId: string,
    payload: { active?: boolean; ruleText?: string },
  ): Promise<{ requirement: RequirementItem }> {
    return requestJson(`/api/script/requirements/${encodeURIComponent(reqId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  syncScriptAssets(
    projectId: string,
    options?: {
      forceOverwrite?: boolean;
      bibleIds?: string[];
      confirmProposed?: boolean;
      expectedUpdatedAtById?: Record<string, number>;
    },
  ): Promise<{
    total: number;
    protectedCount?: number;
    counts: { character: number; scene: number; prop: number };
    summaryText: string;
    assets: AssetRecord[];
    bible: StoryBibleItem[];
    project: ProjectRecord;
  }> {
    return requestJson(`/api/script/projects/${encodeURIComponent(projectId)}/sync-assets`, {
      method: 'POST',
      body: JSON.stringify(options ?? {}),
    });
  },

  pushScriptToCanvas(
    projectId: string,
    payload: {
      documentId?: string;
      mode: 'replace' | 'append';
      flowId?: string;
      expectedRevision: number;
      expectedBeeftvCanvasId?: string;
      expectedBeeftvRevision?: number;
    },
  ): Promise<{
    flowId: string;
    canvasRevision: number;
    shotCount: number;
    nodeCount: number;
    beeftvCanvasId?: string;
    beeftvRevision?: number;
    beeftvSynced?: boolean;
    version: number;
    title: string;
    summaryText: string;
    project: ProjectRecord;
  }> {
    return requestJson(`/api/script/projects/${encodeURIComponent(projectId)}/push-to-canvas`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
};

export class StreamDisconnectedError extends Error {
  readonly afterMeta: boolean;
  readonly clientTaskKey: string;

  constructor(message: string, afterMeta: boolean, clientTaskKey: string) {
    super(message);
    this.name = 'StreamDisconnectedError';
    this.afterMeta = afterMeta;
    this.clientTaskKey = clientTaskKey;
  }
}

export interface StreamScriptTurnPayload {
  prompt: string;
  taskType: ScriptTaskType;
  expectedCreditCost?: number;
  isAutoPrompt?: boolean;
  mainAgent?: MainAgentId;
  skillOverlays?: SkillOverlayId[];
  modelKey?: string;
  materialIds?: string[];
  targetDocumentId?: string;
  chapterWindow?: { startChapter?: number; endChapter?: number; startOffset?: number };
  scoringGenreTrack?: import('../../shared/four-tools-types').ScoringGenreTrack;
  preferredSaveTitle?: string;
  preferredSaveKind?: ScriptDocumentKind;
  carryBibleIds?: string[];
  sourceSignature?: string;
  translationConfig?: TranslationConfig;
  videoPayload?: {
    shots: VideoShotFrameInput[];
    wavBase64?: string | null;
    durationSec?: number;
    coverage?: VideoCoverageMeta;
    vadSegments?: import('../../shared/four-tools-types').SpeechVadSegment[];
    pairedSubtitleText?: string;
  };
  idempotencyKey: string;
}

export interface StreamScriptCallbacks {
  onMeta?: (data: {
    taskId?: string;
    clientTaskKey?: string;
    replayed?: boolean;
    userMessageId: string;
    creditCost: number;
    credits: number;
    modelLabel: string;
  }) => void;
  onStage?: (data: { message: string }) => void;
  onDelta?: (text: string) => void;
  onDone?: (data: {
    replayed?: boolean;
    assistantMessage: ScriptMessageRecord | null;
    document: ScriptDocumentRecord | null;
    sourceDocument?: ScriptDocumentRecord | null;
    chapterCoverage?: {
      startChapter: number;
      endChapter: number;
      totalChapters: number;
      isAutoSegmented: boolean;
      nextChapter?: number | null;
      nextOffset?: number;
    };
    bible: StoryBibleItem[];
    requirements: RequirementItem[];
    project?: ProjectRecord;
    credits: number;
  }) => void | Promise<void>;
  onError?: (data: {
    error: string;
    refundedCredits?: number;
    refundPending?: boolean;
    credits?: number;
  }) => void;
}

export async function streamScriptSessionTurn(
  sessionId: string,
  payload: StreamScriptTurnPayload,
  callbacks: StreamScriptCallbacks,
  signal?: AbortSignal,
): Promise<void> {
  const reqEpoch = apiAuthEpoch;
  let resp: Response;
  try {
    resp = await fetch(`/api/script/sessions/${encodeURIComponent(sessionId)}/stream`, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(payload),
      signal,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new StreamDisconnectedError(
      err instanceof Error && err.message ? err.message : '网络连接异常中断，正在核对任务状态',
      false,
      payload.idempotencyKey,
    );
  }
  notifyServerBuildId(resp);

  if (!resp.ok) {
    if (resp.status === 401) notifyUnauthorized(reqEpoch);
    const raw = await resp.text().catch(() => '');
    let errMsg = `请求失败（${resp.status}）`;
    let errDetails: unknown;
    try {
      const parsed = JSON.parse(raw) as { error?: string };
      errDetails = parsed;
      if (parsed.error) errMsg = parsed.error;
    } catch {
      // 保留默认状态提示
    }
    throw new ApiError(errMsg, resp.status, errDetails);
  }

  if (!resp.body) throw new ApiError('服务未返回流式响应', 502);
  const reader = resp.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let carryCr = false;
  let sawMeta = false;
  let terminalEvents = 0;
  let pendingDone: Parameters<NonNullable<StreamScriptCallbacks['onDone']>>[0] | null = null;
  let pendingError: Parameters<NonNullable<StreamScriptCallbacks['onError']>>[0] | null = null;

  const normalizeSseChunk = (rawChunk: string, isFinal: boolean): string => {
    let text = carryCr ? `\r${rawChunk}` : rawChunk;
    carryCr = false;
    if (!isFinal && text.endsWith('\r')) {
      carryCr = true;
      text = text.slice(0, -1);
    }
    return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  };

  const dispatchBlock = (rawBlock: string) => {
    const lines = rawBlock.split('\n');
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
    } catch {
      throw new StreamDisconnectedError('流式事件数据包损坏，正在核对任务状态', sawMeta, payload.idempotencyKey);
    }
    if (terminalEvents > 0 && (eventName === 'done' || eventName === 'error' || eventName === 'meta' || eventName === 'delta')) {
      throw new StreamDisconnectedError('收到冲突的流式终态事件，正在核对任务结算状态', sawMeta, payload.idempotencyKey);
    }
    if (eventName === 'meta') {
      sawMeta = true;
      callbacks.onMeta?.(parsed as Parameters<NonNullable<StreamScriptCallbacks['onMeta']>>[0]);
    } else if (eventName === 'stage' && typeof parsed.message === 'string') {
      callbacks.onStage?.({ message: parsed.message });
    } else if (eventName === 'delta' && typeof parsed.text === 'string') {
      callbacks.onDelta?.(parsed.text);
    } else if (eventName === 'done') {
      terminalEvents += 1;
      pendingDone = parsed as Parameters<NonNullable<StreamScriptCallbacks['onDone']>>[0];
    } else if (eventName === 'error') {
      terminalEvents += 1;
      pendingError = {
        error: typeof parsed.error === 'string' ? parsed.error : '生成中断',
        refundedCredits: typeof parsed.refundedCredits === 'number' ? parsed.refundedCredits : undefined,
        refundPending: parsed.refundPending === true,
        credits: typeof parsed.credits === 'number' ? parsed.credits : undefined,
      };
    }
  };

  try {
    while (true) {
      let readResult: ReadableStreamReadResult<Uint8Array>;
      try {
        readResult = await reader.read();
      } catch (err) {
        if (signal?.aborted) throw err;
        throw new StreamDisconnectedError(
          err instanceof Error && err.message ? err.message : '流式连接在传输期间异常断开',
          sawMeta,
          payload.idempotencyKey,
        );
      }
      const { value, done } = readResult;
      if (done) break;
      buffer += normalizeSseChunk(decoder.decode(value, { stream: true }), false);
      let sepIdx = buffer.indexOf('\n\n');
      while (sepIdx !== -1) {
        const block = buffer.slice(0, sepIdx);
        buffer = buffer.slice(sepIdx + 2);
        dispatchBlock(block);
        sepIdx = buffer.indexOf('\n\n');
      }
    }
    buffer += normalizeSseChunk(decoder.decode(), true);
    if (buffer.trim()) dispatchBlock(buffer);
    if (terminalEvents !== 1) {
      throw new StreamDisconnectedError(
        sawMeta ? '流式连接在收到完成或退分回执前中断' : '流式响应未完整结束',
        sawMeta,
        payload.idempotencyKey,
      );
    }
    if (pendingDone) {
      await callbacks.onDone?.(pendingDone);
    } else if (pendingError) {
      callbacks.onError?.(pendingError);
    }
  } finally {
    reader.releaseLock();
  }
}
