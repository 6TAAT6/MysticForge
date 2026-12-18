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

  getMe(): Promise<{ user: UserProfile | null; smsEnabled?: boolean }> {
    return requestJson<{ user: UserProfile | null; smsEnabled?: boolean }>('/api/auth/me', { method: 'GET' });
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
  }): Promise<{ user: UserProfile; isNewUser: boolean; welcomeCredits: number }> {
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
  }): Promise<{ user: UserProfile; welcomeCredits: number }> {
    return requestJson('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  loginWithPassword(payload: {
    phone: string;
    password: string;
  }): Promise<{ user: UserProfile }> {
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
};
