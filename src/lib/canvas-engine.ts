import type { ProjectRecord } from '../../shared/types';

export type CanvasEngineKind = 'beeftv' | 'tapcanvas';

export interface BeeftvSyncDecisionInput {
  cleanBasePath: string;
  targetCanvasId?: string;
  navDocNonce: number;
  navTargetCanvasId?: string;
  confirmedReady: boolean;
  confirmedDocNonce: number;
  confirmedRoute: string;
  confirmedCanvasId?: string;
  actualPathname?: string;
  pendingVersion: number;
  lastSyncedVersion: number;
}

export type BeeftvSyncDecision =
  | { kind: 'noop' }
  | { kind: 'post_sync'; canvasId: string; version: number }
  | { kind: 'navigate'; canvasId: string };

/**
 * 单一来源的画布引擎选择规则：
 * - 未获得服务端授权或缺少下发路径时，始终走内置画布；
 * - 通用 /canvas 入口在已授权时打开 BeefTV；
 * - 指定具体项目时，仅当该项目已有关联的 beeftvCanvasId 才打开 BeefTV，旧项目与未关联项目继续按项目打开内置画布。
 */
export function resolveCanvasEngine(input: {
  beeftvEnabled?: boolean;
  beeftvBasePath?: string;
  project?: Pick<ProjectRecord, 'id' | 'beeftvCanvasId'>;
}): CanvasEngineKind {
  const cleanBase = (input.beeftvBasePath ?? '').trim();
  if (!input.beeftvEnabled || !cleanBase) return 'tapcanvas';
  if (!input.project) return 'beeftv';
  return input.project.beeftvCanvasId ? 'beeftv' : 'tapcanvas';
}

export function buildBeeftvCanvasUrl(basePath: string, canvasId?: string, reloadNonce = 0): string {
  const cleanBase = basePath.trim().replace(/\/+$/, '');
  if (!cleanBase) return '';
  const pathname = canvasId
    ? `${cleanBase}/canvas/${encodeURIComponent(canvasId)}`
    : `${cleanBase}/canvas`;
  return reloadNonce > 0 ? `${pathname}?_r=${reloadNonce}` : pathname;
}

/**
 * 手动刷新目标判定：优先保持子层已确认的实际画布（含用户在 BeefTV 内部从 A 切到 B 或退回列表）。
 */
export function resolveBeeftvReloadTarget(input: {
  confirmedReady: boolean;
  confirmedDocNonce: number;
  navDocNonce: number;
  confirmedCanvasId?: string;
  navTargetCanvasId?: string;
  fallbackProjectCanvasId?: string;
}): string | undefined {
  if (input.confirmedReady && input.confirmedDocNonce === input.navDocNonce) {
    return input.confirmedCanvasId;
  }
  return input.navTargetCanvasId ?? input.fallbackProjectCanvasId;
}

/**
 * 显式打开目标画布 / 消费待同步版本的单一判定器：
 * - 只有当子层上下文（route + canvasId + docNonce）与实际 pathname 同时确认命中目标画布时，才发 workspace-sync；
 * - 若当前处于列表页、另一画布或实际路径偏离目标，则发起一次干净导航，绝不提前消费待同步版本。
 */
export function decideBeeftvSyncAction(input: BeeftvSyncDecisionInput): BeeftvSyncDecision {
  const { targetCanvasId, cleanBasePath } = input;
  if (!targetCanvasId || !cleanBasePath.trim()) return { kind: 'noop' };

  const expectedPath = buildBeeftvCanvasUrl(cleanBasePath, targetCanvasId, 0);
  const actualPath = (input.actualPathname ?? '').trim();
  const isSameDoc = input.confirmedReady && input.confirmedDocNonce === input.navDocNonce;
  const isConfirmedOnTarget =
    isSameDoc &&
    input.confirmedCanvasId === targetCanvasId &&
    input.confirmedRoute.startsWith('/canvas/') &&
    (!actualPath || actualPath === expectedPath);

  if (isConfirmedOnTarget) {
    if (input.pendingVersion > input.lastSyncedVersion) {
      return { kind: 'post_sync', canvasId: targetCanvasId, version: input.pendingVersion };
    }
    return { kind: 'noop' };
  }

  const pathDiverged = Boolean(actualPath && actualPath !== expectedPath);
  const contextDiverged = isSameDoc && (input.confirmedCanvasId !== targetCanvasId || !input.confirmedRoute.startsWith('/canvas/'));
  const targetChanged = input.navTargetCanvasId !== targetCanvasId;

  if (targetChanged || contextDiverged || pathDiverged) {
    return { kind: 'navigate', canvasId: targetCanvasId };
  }
  return { kind: 'noop' };
}
