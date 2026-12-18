import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { TeardownShotAnalysis } from '../shared/script-types.ts';
import type { UserProfile, UserRole } from '../shared/types.ts';
import { AppError, runInTransaction } from './db.ts';
import { analyzeScriptManuscript } from './script-manuscript.ts';

/**
 * BeefTV v2.11.2 后端桥接层：
 * - BeefTV 以单人本地工作区模式（CANVAS_LOCAL_MODE=true）运行在服务器回环，授权内部账号共享该工作区；
 * - 与网关共用统一启用前提（后端地址、网关 BeefTV 端口、内部会话桥接密钥与授权角色）；
 * - 通过跨进程项目租约（写前续租与影响行数校验）+ 绑定稿件摘要的持久化操作键 + 严格上游版本递增校验，
 *   防止并发双写、换稿错复、丢包重放、未决恢复分裂与静默覆盖。
 */

export const BEEFTV_APP_PREFIX = '/beeftv/app';

const VALID_ROLES = new Set<UserRole>(['admin', 'member']);
const SCENE_HEADING_RE = /^(\d+)\s*[-－]\s*(\d+)(?:\s*场)?\s+(.+)$/u;
const BEEFTV_TIMEOUT_MS = 15_000;
const PROJECT_LEASE_TTL_MS = 45_000;
const ENSURE_LEASE_WAIT_MS = 4_000;
const ENSURE_LEASE_POLL_MS = 60;

export interface BeeftvLinkRecord {
  projectId: string;
  userId: string;
  beeftvCanvasId: string;
  beeftvTitle: string;
  lastPushedAt: number | null;
  pendingOpId: string | null;
  pendingOpCanvasId: string | null;
  pendingOpFlowId: string | null;
  pendingOpFlowRev: number | null;
  pendingOpMode: 'append' | 'replace' | null;
  pendingOpFingerprint: string | null;
  updatedAt: number;
}

export interface BeeftvBridgeOptions {
  backendUrl?: string;
  allowedRoles?: string;
  gatewayPort?: number;
  bridgeSecret?: string;
  fetchImpl?: typeof fetch;
}

interface ParsedShotRow {
  shotNumber: number;
  durationSeconds: number;
  label: string;
  sceneHeader: string;
  plotDescription: string;
  dialogue: string;
  shotSize: string;
  emotion: string;
  imageGenerationPrompt: string;
  videoMotionPrompt: string;
  matchedAssetIds: string[];
}

type FetchCanvasOutcome =
  | { kind: 'found'; project: Record<string, unknown>; revision: number }
  | { kind: 'not_found' }
  | { kind: 'deleted' };

type PutCanvasOutcome =
  | { kind: 'ok'; revision: number }
  | { kind: 'conflict'; msg: string }
  | { kind: 'deleted'; msg: string }
  | { kind: 'ambiguous'; status: number; msg: string; definitelyRejected?: boolean };

export function parseBeeftvAllowedRoles(raw = process.env.MYSTIC_BEEFTV_ALLOWED_ROLES): Set<UserRole> {
  const roles = new Set<UserRole>();
  if (typeof raw === 'string' && raw.trim()) {
    for (const part of raw.split(',')) {
      const normalized = part.trim().toLowerCase() as UserRole;
      if (VALID_ROLES.has(normalized)) roles.add(normalized);
    }
  }
  if (roles.size === 0) roles.add('admin');
  return roles;
}

export function isBeeftvUserAuthorized(
  user: Pick<UserProfile, 'role'> | null | undefined,
  allowedRolesRaw?: string,
): boolean {
  if (!user) return false;
  return parseBeeftvAllowedRoles(allowedRolesRaw).has(user.role);
}

export function getBeeftvBackendBaseUrl(override?: string): string {
  const raw = (override ?? process.env.MYSTIC_BEEFTV_BACKEND_URL ?? '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return raw.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function isBeeftvCanvasEnabledForUser(
  user: Pick<UserProfile, 'role'> | null | undefined,
  options?: Pick<BeeftvBridgeOptions, 'backendUrl' | 'allowedRoles' | 'gatewayPort' | 'bridgeSecret'>,
): boolean {
  if (!getBeeftvBackendBaseUrl(options?.backendUrl)) return false;
  if (!isBeeftvUserAuthorized(user, options?.allowedRoles)) return false;

  // 应用与网关共用启用前提：必须同时配置了有效的网关转发端口与内部桥接凭据，缺任一项一律保留内置画布（B05）
  const effectivePort =
    options?.gatewayPort !== undefined ? options.gatewayPort : Number(process.env.MYSTIC_BEEFTV_PORT || 0);
  if (!Number.isInteger(effectivePort) || effectivePort <= 0 || effectivePort > 65535) {
    return false;
  }
  const effectiveSecret =
    options?.bridgeSecret !== undefined
      ? options.bridgeSecret.trim()
      : (process.env.MYSTIC_CANVAS_BRIDGE_SECRET || '').trim();
  if (!effectiveSecret) {
    return false;
  }
  return true;
}

function readLinkRow(db: DatabaseSync, userId: string, projectId: string): BeeftvLinkRecord | null {
  const row = db
    .prepare(
      `SELECT project_id, user_id, beeftv_canvas_id, beeftv_title, last_pushed_at,
              pending_op_id, pending_op_canvas_id, pending_op_flow_id, pending_op_flow_rev,
              pending_op_mode, pending_op_fingerprint, updated_at
       FROM project_beeftv_links
       WHERE project_id = ? AND user_id = ?`,
    )
    .get(projectId, userId) as Record<string, unknown> | undefined;
  if (!row) return null;
  const modeRaw = typeof row.pending_op_mode === 'string' ? row.pending_op_mode : '';
  return {
    projectId: String(row.project_id),
    userId: String(row.user_id),
    beeftvCanvasId: typeof row.beeftv_canvas_id === 'string' ? row.beeftv_canvas_id.trim() : '',
    beeftvTitle: String(row.beeftv_title ?? ''),
    lastPushedAt: row.last_pushed_at === null || row.last_pushed_at === undefined ? null : Number(row.last_pushed_at),
    pendingOpId: typeof row.pending_op_id === 'string' && row.pending_op_id.trim() ? row.pending_op_id.trim() : null,
    pendingOpCanvasId:
      typeof row.pending_op_canvas_id === 'string' && row.pending_op_canvas_id.trim()
        ? row.pending_op_canvas_id.trim()
        : null,
    pendingOpFlowId:
      typeof row.pending_op_flow_id === 'string' && row.pending_op_flow_id.trim()
        ? row.pending_op_flow_id.trim()
        : null,
    pendingOpFlowRev:
      row.pending_op_flow_rev === null || row.pending_op_flow_rev === undefined ? null : Number(row.pending_op_flow_rev),
    pendingOpMode: modeRaw === 'append' || modeRaw === 'replace' ? modeRaw : null,
    pendingOpFingerprint:
      typeof row.pending_op_fingerprint === 'string' && row.pending_op_fingerprint.trim()
        ? row.pending_op_fingerprint.trim()
        : null,
    updatedAt: Number(row.updated_at ?? 0),
  };
}

export function getProjectBeeftvLink(
  db: DatabaseSync,
  userId: string,
  projectId: string,
): BeeftvLinkRecord | null {
  const record = readLinkRow(db, userId, projectId);
  if (!record || !record.beeftvCanvasId) return null;
  return record;
}

function tryAcquireProjectBeeftvLease(
  db: DatabaseSync,
  projectId: string,
  userId: string,
): string | null {
  const owner = randomUUID();
  const now = Date.now();
  const expiresAt = now + PROJECT_LEASE_TTL_MS;
  return runInTransaction(db, () => {
    const existing = db
      .prepare('SELECT user_id, lease_owner, lease_expires_at FROM project_beeftv_links WHERE project_id = ?')
      .get(projectId) as { user_id?: string; lease_owner?: string | null; lease_expires_at?: number | null } | undefined;
    if (!existing) {
      db.prepare(
        `INSERT INTO project_beeftv_links (
          project_id, user_id, beeftv_canvas_id, beeftv_title, lease_owner, lease_expires_at, updated_at
        ) VALUES (?, ?, '', '', ?, ?, ?)`,
      ).run(projectId, userId, owner, expiresAt, now);
      return owner;
    }
    if (existing.user_id && existing.user_id !== userId) {
      return null;
    }
    if (existing.lease_owner && Number(existing.lease_expires_at ?? 0) > now) {
      return null;
    }
    const res = db
      .prepare(
        `UPDATE project_beeftv_links
         SET lease_owner = ?, lease_expires_at = ?, updated_at = ?
         WHERE project_id = ? AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`,
      )
      .run(owner, expiresAt, now, projectId, now);
    return res.changes === 1 ? owner : null;
  });
}

function renewProjectBeeftvLeaseOrThrow(db: DatabaseSync, projectId: string, leaseOwner: string): void {
  const now = Date.now();
  const nextExpires = now + PROJECT_LEASE_TTL_MS;
  const res = db
    .prepare(
      `UPDATE project_beeftv_links
       SET lease_expires_at = ?, updated_at = ?
       WHERE project_id = ? AND lease_owner = ? AND lease_expires_at > ?`,
    )
    .run(nextExpires, now, projectId, leaseOwner, now);
  if (res.changes !== 1) {
    throw new AppError(409, '画布同步锁已过期或被其他操作接管，请重新确认后再试');
  }
}

function releaseProjectBeeftvLease(db: DatabaseSync, projectId: string, leaseOwner: string): void {
  try {
    runInTransaction(db, () => {
      db.prepare(
        `UPDATE project_beeftv_links
         SET lease_owner = NULL, lease_expires_at = NULL
         WHERE project_id = ? AND lease_owner = ?`,
      ).run(projectId, leaseOwner);
      db.prepare(
        `DELETE FROM project_beeftv_links
         WHERE project_id = ? AND beeftv_canvas_id = '' AND pending_op_id IS NULL AND lease_owner IS NULL`,
      ).run(projectId);
    });
  } catch {
    // 忽略关闭期间清理异常
  }
}

function persistPendingOpOrThrow(
  db: DatabaseSync,
  projectId: string,
  leaseOwner: string,
  op: {
    opId: string;
    canvasId: string;
    flowId?: string;
    flowRev: number;
    mode: 'append' | 'replace';
    fingerprint: string;
  },
): void {
  const now = Date.now();
  const nextExpires = now + PROJECT_LEASE_TTL_MS;
  const res = db
    .prepare(
      `UPDATE project_beeftv_links
       SET pending_op_id = ?, pending_op_canvas_id = ?, pending_op_flow_id = ?,
           pending_op_flow_rev = ?, pending_op_mode = ?, pending_op_fingerprint = ?,
           lease_expires_at = ?, updated_at = ?
       WHERE project_id = ? AND lease_owner = ? AND lease_expires_at > ?`,
    )
    .run(
      op.opId,
      op.canvasId,
      op.flowId ?? null,
      op.flowRev,
      op.mode,
      op.fingerprint,
      nextExpires,
      now,
      projectId,
      leaseOwner,
      now,
    );
  if (res.changes !== 1) {
    throw new AppError(409, '画布同步锁已失效，未能登记待同步操作，请重试');
  }
}

function clearPendingOpIfOwned(db: DatabaseSync, projectId: string, leaseOwner: string): void {
  db.prepare(
    `UPDATE project_beeftv_links
     SET pending_op_id = NULL, pending_op_canvas_id = NULL, pending_op_flow_id = NULL,
         pending_op_flow_rev = NULL, pending_op_mode = NULL, pending_op_fingerprint = NULL, updated_at = ?
     WHERE project_id = ? AND lease_owner = ?`,
  ).run(Date.now(), projectId, leaseOwner);
}

function commitLinkWithLeaseOrThrow(
  db: DatabaseSync,
  record: {
    projectId: string;
    userId: string;
    leaseOwner: string;
    beeftvCanvasId: string;
    beeftvTitle: string;
    lastPushedAt?: number | null;
    clearPending?: boolean;
  },
): void {
  const now = Date.now();
  const res = db
    .prepare(
      `UPDATE project_beeftv_links
       SET user_id = ?,
           beeftv_canvas_id = ?,
           beeftv_title = ?,
           last_pushed_at = COALESCE(?, last_pushed_at),
           pending_op_id = CASE WHEN ? = 1 THEN NULL ELSE pending_op_id END,
           pending_op_canvas_id = CASE WHEN ? = 1 THEN NULL ELSE pending_op_canvas_id END,
           pending_op_flow_id = CASE WHEN ? = 1 THEN NULL ELSE pending_op_flow_id END,
           pending_op_flow_rev = CASE WHEN ? = 1 THEN NULL ELSE pending_op_flow_rev END,
           pending_op_mode = CASE WHEN ? = 1 THEN NULL ELSE pending_op_mode END,
           pending_op_fingerprint = CASE WHEN ? = 1 THEN NULL ELSE pending_op_fingerprint END,
           updated_at = ?
       WHERE project_id = ? AND lease_owner = ? AND lease_expires_at > ?`,
    )
    .run(
      record.userId,
      record.beeftvCanvasId,
      record.beeftvTitle,
      record.lastPushedAt ?? null,
      record.clearPending ? 1 : 0,
      record.clearPending ? 1 : 0,
      record.clearPending ? 1 : 0,
      record.clearPending ? 1 : 0,
      record.clearPending ? 1 : 0,
      record.clearPending ? 1 : 0,
      now,
      record.projectId,
      record.leaseOwner,
      now,
    );
  if (res.changes !== 1) {
    throw new AppError(409, '画布同步锁已失效，未能提交关联状态，请刷新后重试');
  }
}

function computePushFingerprint(input: {
  docId: string;
  docVersion: number;
  docTitle: string;
  mode: 'append' | 'replace';
  flowId?: string;
  expectedFlowRevision: number;
  manuscript?: string;
  shots?: TeardownShotAnalysis[];
}): string {
  const contentDigest = createHash('sha256')
    .update(input.shots?.length ? JSON.stringify(input.shots) : (input.manuscript ?? ''))
    .digest('hex');
  return createHash('sha256')
    .update(
      JSON.stringify({
        docId: input.docId,
        docVersion: input.docVersion,
        docTitle: input.docTitle,
        mode: input.mode,
        flowId: input.flowId ?? '',
        expectedFlowRevision: input.expectedFlowRevision,
        contentDigest,
      }),
    )
    .digest('hex');
}

function defaultBeeftvCanvasId(projectId: string): string {
  const clean = projectId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48);
  return `mf-${clean || randomUUID().slice(0, 12)}`;
}

function freshBeeftvCanvasId(projectId: string): string {
  const clean = projectId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 36);
  const nonce = randomUUID().replace(/-/g, '').slice(0, 8);
  return `mf-${clean || 'proj'}-${nonce}`;
}

function newBatchOperationId(): string {
  return `mfop-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function hasBatchMarker(project: Record<string, unknown>, batchKey: string): boolean {
  if (!batchKey || !Array.isArray(project.nodes)) return false;
  const targetId = `${batchKey}-storyboard`;
  return project.nodes.some((node) => {
    const rec = asRecord(node);
    return rec?.id === targetId;
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function estimateShotDurationSeconds(timeRange?: string): number {
  if (!timeRange) return 5;
  const match = /(\d+):(\d+(?:\.\d+)?)\s*[-~～至]\s*(\d+):(\d+(?:\.\d+)?)/.exec(timeRange);
  if (!match) return 5;
  const start = Number(match[1]) * 60 + Number(match[2]);
  const end = Number(match[3]) * 60 + Number(match[4]);
  const diff = Math.round(end - start);
  return Number.isFinite(diff) && diff >= 1 && diff <= 60 ? diff : 5;
}

function parseStoryboardUnits(input: {
  manuscript?: string;
  shots?: TeardownShotAnalysis[];
  assets?: Array<{ id: string; name: string; category: string; description: string }>;
}): {
  rows: ParsedShotRow[];
  matchedAssets: Array<{ id: string; name: string; category: string; description: string }>;
} {
  const validAssets = (input.assets ?? []).filter(
    (item) => ['人设', '场景', '道具'].includes(item.category) && item.name.trim().length > 0,
  );
  const usedAssets = new Map<string, { id: string; name: string; category: string; description: string }>();

  const matchAssetsForText = (text: string) => {
    const matched = validAssets.filter((asset) => text.includes(asset.name));
    for (const asset of matched) {
      if (!usedAssets.has(asset.id)) usedAssets.set(asset.id, asset);
    }
    return matched;
  };

  if (input.shots?.length) {
    const rows: ParsedShotRow[] = input.shots.map((shot, idx) => {
      const combined = [shot.shotScale, shot.visualAction, shot.dialogue, shot.hookOrBeat].filter(Boolean).join('\n');
      const matched = matchAssetsForText(combined);
      const consistency = matched.length
        ? matched.map((a) => `${a.name}（${a.description}）`).join('、')
        : '保持人物妆造、服装与场景陈设前后一致';
      return {
        shotNumber: idx + 1,
        durationSeconds: estimateShotDurationSeconds(shot.timeRange),
        label: `${shot.timeRange} · ${shot.shotScale}`.trim(),
        sceneHeader: shot.timeRange || `镜头 ${idx + 1}`,
        plotDescription: [shot.shotScale, shot.visualAction].filter(Boolean).join('：'),
        dialogue: shot.dialogue || '',
        shotSize: shot.shotScale || '',
        emotion: `${shot.emotionScore}分 · ${shot.hookOrBeat}`.trim(),
        imageGenerationPrompt: [
          `景别与画面：${shot.shotScale || '中景'}，${shot.visualAction}`,
          `角色与场景一致：${consistency}`,
          shot.hookOrBeat ? `情绪与看点：${shot.hookOrBeat}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
        videoMotionPrompt: [
          shot.visualAction,
          shot.dialogue ? `台词：${shot.dialogue}` : '',
          shot.hookOrBeat ? `节奏重点：${shot.hookOrBeat}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
        matchedAssetIds: matched.map((a) => a.id),
      };
    });
    return { rows, matchedAssets: Array.from(usedAssets.values()) };
  }

  const { blocks } = analyzeScriptManuscript(input.manuscript ?? '');
  const hasScenes = blocks.some((block) => block.kind === 'scene_heading');
  const rawUnits: Array<{ sceneHeader: string; actionLines: string[]; dialogueLines: string[]; castLine: string }> = [];
  let scene = '';
  let cast = '';
  let actions: string[] = [];
  let dialogues: string[] = [];

  const flush = () => {
    if (actions.length || dialogues.length || scene) {
      rawUnits.push({
        sceneHeader: scene || '动作与对白',
        actionLines: [...actions],
        dialogueLines: [...dialogues],
        castLine: cast,
      });
    }
    actions = [];
    dialogues = [];
  };

  for (const block of blocks) {
    const text = block.text.trim();
    if (!text) continue;
    if (block.kind === 'episode_heading' || block.kind === 'scene_heading') {
      flush();
      cast = '';
      const header = SCENE_HEADING_RE.exec(text);
      scene = header ? `${block.sceneCode}场 ${header[3].replace(/\s+/gu, ' ')}` : '';
    } else if (block.kind === 'cast_line') {
      cast = text;
    } else if (block.kind === 'dialogue') {
      dialogues.push(text);
    } else if (block.kind === 'action' || (block.kind === 'paragraph' && (!hasScenes || scene || actions.length || dialogues.length))) {
      if (!scene && block.kind === 'action') flush();
      actions.push(text);
    }
  }
  flush();

  const rows: ParsedShotRow[] = rawUnits.map((unit, idx) => {
    const fullText = [unit.sceneHeader, unit.castLine, ...unit.actionLines, ...unit.dialogueLines].filter(Boolean).join('\n');
    const matched = matchAssetsForText(fullText);
    const consistency = matched.length
      ? matched.map((a) => `${a.name}（${a.description}）`).join('、')
      : '保持人物穿着、道具位置与场景陈设连贯';
    const plotText = [unit.sceneHeader, unit.castLine, ...unit.actionLines].filter(Boolean).join('\n');
    const dialogueText = unit.dialogueLines.join('\n');
    return {
      shotNumber: idx + 1,
      durationSeconds: 5,
      label: unit.sceneHeader,
      sceneHeader: unit.sceneHeader,
      plotDescription: plotText,
      dialogue: dialogueText,
      shotSize: '',
      emotion: '',
      imageGenerationPrompt: [
        `场景与构图：${unit.sceneHeader}`,
        `人物与场景一致：${consistency}`,
        unit.actionLines.length ? `核心画面：${unit.actionLines.join(' ')}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      videoMotionPrompt: [
        unit.actionLines.join(' '),
        dialogueText ? `对白：${dialogueText}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      matchedAssetIds: matched.map((a) => a.id),
    };
  });

  return { rows, matchedAssets: Array.from(usedAssets.values()) };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function createEmptyBeeftvProject(canvasId: string, title: string, nowIso: string): Record<string, unknown> {
  return {
    id: canvasId,
    revision: 0,
    workspaceProjectId: canvasId,
    title: title.trim() || '玄机万构剧本项目',
    createdAt: nowIso,
    updatedAt: nowIso,
    nodes: [],
    connections: [],
    chatSessions: [],
    activeChatId: null,
    appearance: { mode: 'follow' },
    backgroundMode: 'dots',
    showImageInfo: false,
    viewport: { x: 0, y: 0, k: 1 },
    directorScenes: [],
  };
}

export function buildBeeftvCanvasDocument(
  existingDoc: Record<string, unknown> | null,
  input: {
    canvasId: string;
    projectTitle: string;
    docTitle: string;
    mode: 'append' | 'replace';
    batchKey?: string;
    manuscript?: string;
    shots?: TeardownShotAnalysis[];
    assets?: Array<{ id: string; name: string; category: string; description: string }>;
  },
): { project: Record<string, unknown>; shotCount: number; nodeCount: number; batchKey: string; baseRevision: number } {
  const nowIso = new Date().toISOString();
  const base = existingDoc
    ? { ...existingDoc }
    : createEmptyBeeftvProject(input.canvasId, input.projectTitle, nowIso);

  const existingNodes = Array.isArray(base.nodes) ? (base.nodes as Array<Record<string, unknown>>) : [];
  const existingConnections = Array.isArray(base.connections) ? (base.connections as Array<Record<string, unknown>>) : [];
  const { rows, matchedAssets } = parseStoryboardUnits({
    manuscript: input.manuscript,
    shots: input.shots,
    assets: input.assets,
  });

  if (rows.length === 0) {
    throw new AppError(400, '未在当前稿件中识别到可写入画布的场景、动作或镜头');
  }

  let offsetY = 80;
  if (input.mode === 'append' && existingNodes.length > 0) {
    let maxBottom = 0;
    for (const node of existingNodes) {
      const pos = asRecord(node.position);
      const y = typeof pos?.y === 'number' && Number.isFinite(pos.y) ? pos.y : 0;
      const h = typeof node.height === 'number' && Number.isFinite(node.height) ? node.height : 360;
      if (y + h > maxBottom) maxBottom = y + h;
    }
    offsetY = maxBottom + 160;
  }

  const batchKey = input.batchKey || newBatchOperationId();
  const newNodes: Array<Record<string, unknown>> = [];
  const newConnections: Array<Record<string, unknown>> = [];

  const overviewNodeId = `${batchKey}-overview`;
  const overviewContent =
    (input.manuscript?.trim() ||
      rows.map((row) => `#${row.shotNumber} ${row.label}\n${row.plotDescription}\n${row.dialogue}`).join('\n\n'))
      .slice(0, 12_000);

  newNodes.push({
    id: overviewNodeId,
    type: 'text',
    title: input.docTitle || input.projectTitle,
    createdAt: nowIso,
    updatedAt: nowIso,
    position: { x: 80, y: offsetY },
    width: 380,
    height: 360,
    metadata: {
      content: overviewContent,
      status: 'idle',
      fontSize: 14,
    },
  });

  const referenceNodeIds: string[] = [];
  matchedAssets.forEach((asset, idx) => {
    const assetNodeId = `${batchKey}-asset-${idx + 1}`;
    referenceNodeIds.push(assetNodeId);
    newNodes.push({
      id: assetNodeId,
      type: 'text',
      title: `${asset.category} · ${asset.name}`,
      createdAt: nowIso,
      updatedAt: nowIso,
      position: { x: 80, y: offsetY + 420 + idx * 320 },
      width: 380,
      height: 280,
      metadata: {
        content: asset.description || asset.name,
        status: 'idle',
        fontSize: 14,
      },
    });
  });

  const storyboardNodeId = `${batchKey}-storyboard`;
  const storyboardRows = rows.map((row) => ({
    id: `${batchKey}-shot-${row.shotNumber}`,
    shotNumber: row.shotNumber,
    durationSeconds: row.durationSeconds,
    plotDescription: row.plotDescription,
    dialogue: row.dialogue,
    characters: [],
    narrativeIntent: '',
    viewerPOV: '',
    performanceBlocking: '',
    shotSize: row.shotSize,
    emotion: row.emotion,
    lightingAndAtmosphere: '',
    audioEffects: '',
    camera: '',
    motion: '',
    timeBeats: '',
    imageGenerationPrompt: row.imageGenerationPrompt,
    videoMotionPrompt: row.videoMotionPrompt,
    mustHave: [],
    optionalDetails: [],
    continuityOut: '',
    negativePrompt: '',
    assetBindings: [],
    status: 'idle',
  }));

  newNodes.push({
    id: storyboardNodeId,
    type: 'script',
    title: `${input.docTitle || input.projectTitle} · 分镜表`,
    createdAt: nowIso,
    updatedAt: nowIso,
    position: { x: 540, y: offsetY },
    width: 960,
    height: Math.min(1800, Math.max(380, 140 + storyboardRows.length * 108)),
    metadata: {
      status: 'idle',
      workflowKind: 'script',
      storyboard: {
        rows: storyboardRows,
        visibleColumns: ['shotNumber', 'durationSeconds', 'videoMotionPrompt', 'dialogue', 'assets'],
        referenceNodeIds,
      },
    },
  });

  newConnections.push({
    id: `${batchKey}-conn-overview`,
    fromNodeId: overviewNodeId,
    toNodeId: storyboardNodeId,
  });

  referenceNodeIds.forEach((refId, idx) => {
    newConnections.push({
      id: `${batchKey}-conn-ref-${idx + 1}`,
      fromNodeId: refId,
      toNodeId: storyboardNodeId,
      relation: 'storyboard-asset-reference',
    });
  });

  const finalNodes = input.mode === 'append' ? [...existingNodes, ...newNodes] : newNodes;
  const finalConnections = input.mode === 'append' ? [...existingConnections, ...newConnections] : newConnections;

  const baseRevision =
    existingDoc && typeof base.revision === 'number' && Number.isSafeInteger(base.revision) && base.revision >= 1
      ? base.revision
      : 0;

  const project: Record<string, unknown> = {
    ...base,
    id: input.canvasId,
    workspaceProjectId: typeof base.workspaceProjectId === 'string' && base.workspaceProjectId ? base.workspaceProjectId : input.canvasId,
    title: (typeof base.title === 'string' && base.title.trim()) || input.projectTitle.trim() || '玄机万构剧本项目',
    revision: baseRevision,
    createdAt: typeof base.createdAt === 'string' && base.createdAt ? base.createdAt : nowIso,
    updatedAt: nowIso,
    nodes: finalNodes,
    connections: finalConnections,
    chatSessions: Array.isArray(base.chatSessions) ? base.chatSessions : [],
    activeChatId: base.activeChatId ?? null,
    appearance: asRecord(base.appearance) ?? { mode: 'follow' },
    backgroundMode: typeof base.backgroundMode === 'string' && base.backgroundMode ? base.backgroundMode : 'dots',
    showImageInfo: Boolean(base.showImageInfo),
    viewport: asRecord(base.viewport) ?? { x: 0, y: 0, k: 1 },
    directorScenes: Array.isArray(base.directorScenes) ? base.directorScenes : [],
  };

  return {
    project,
    shotCount: rows.length,
    nodeCount: finalNodes.length,
    batchKey,
    baseRevision,
  };
}

interface StrictJsonResponse {
  status: number;
  isJson: boolean;
  envelope: Record<string, unknown> | null;
  rawMsg: string;
}

async function beeftvRequestStrict(
  baseUrl: string,
  method: 'GET' | 'PUT',
  apiPath: string,
  body?: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<StrictJsonResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BEEFTV_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${baseUrl}${apiPath}`, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    });
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    const text = await res.text();
    const isJsonHeader = contentType.includes('application/json') || contentType.includes('+json');
    let envelope: Record<string, unknown> | null = null;
    if (text && isJsonHeader) {
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          envelope = parsed as Record<string, unknown>;
        }
      } catch {
        envelope = null;
      }
    }
    const rawMsg =
      typeof envelope?.msg === 'string' && envelope.msg.trim()
        ? envelope.msg.trim()
        : !isJsonHeader
          ? '上游返回非 JSON 响应'
          : `HTTP ${res.status}`;
    return { status: res.status, isJson: Boolean(envelope), envelope, rawMsg };
  } catch (error) {
    const detail = error instanceof Error && error.name === 'AbortError' ? '连接超时' : '连接失败';
    throw new AppError(502, `BeefTV 无限画布服务暂不可用（${detail}），请稍后重试`);
  } finally {
    clearTimeout(timer);
  }
}

function envelopeCode(envelope: Record<string, unknown> | null): number | null {
  return typeof envelope?.code === 'number' && Number.isInteger(envelope.code) ? envelope.code : null;
}

async function fetchBeeftvCanvas(
  baseUrl: string,
  canvasId: string,
  fetchImpl: typeof fetch,
): Promise<FetchCanvasOutcome> {
  const res = await beeftvRequestStrict(
    baseUrl,
    'GET',
    `/api/canvas-projects/${encodeURIComponent(canvasId)}`,
    undefined,
    fetchImpl,
  );
  const code = envelopeCode(res.envelope);
  if (res.status === 410 || code === 410) return { kind: 'deleted' };
  if (res.status === 404 || code === 404) return { kind: 'not_found' };
  if (res.status !== 200 || !res.isJson || code !== 0) {
    throw new AppError(502, `读取 BeefTV 画布状态失败：${res.rawMsg}`);
  }
  const data = asRecord(res.envelope?.data);
  const project = asRecord(data?.project);
  if (!project) {
    throw new AppError(502, '读取 BeefTV 画布状态失败：响应缺少画布数据');
  }
  if (project.id !== canvasId) {
    throw new AppError(502, '读取 BeefTV 画布状态失败：返回的画布标识不匹配');
  }
  // 原版已落库文档版本必为正整数（>=1），0 仅作为新建基线（B04）
  const rev = project.revision;
  if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1) {
    throw new AppError(502, '读取 BeefTV 画布状态失败：返回的画布版本号无效');
  }
  if (!Array.isArray(project.nodes) || !Array.isArray(project.connections)) {
    throw new AppError(502, '读取 BeefTV 画布状态失败：画布节点或连线结构不完整');
  }
  return { kind: 'found', project, revision: rev };
}

async function putBeeftvCanvas(
  baseUrl: string,
  canvasId: string,
  projectPayload: Record<string, unknown>,
  expectedMinRevision: number,
  fetchImpl: typeof fetch,
): Promise<PutCanvasOutcome> {
  let res: StrictJsonResponse;
  try {
    res = await beeftvRequestStrict(
      baseUrl,
      'PUT',
      `/api/canvas-projects/${encodeURIComponent(canvasId)}`,
      { project: projectPayload },
      fetchImpl,
    );
  } catch (error) {
    return {
      kind: 'ambiguous',
      status: 502,
      msg: error instanceof Error ? error.message : '网络中断',
    };
  }
  const code = envelopeCode(res.envelope);
  if (res.status === 410 || code === 410) {
    return { kind: 'deleted', msg: res.rawMsg };
  }
  if (res.status === 409 || code === 409) {
    return { kind: 'conflict', msg: res.rawMsg };
  }
  if (res.status >= 400 && res.status < 500) {
    return { kind: 'ambiguous', status: res.status, msg: res.rawMsg, definitelyRejected: true };
  }
  if (res.status >= 200 && res.status < 300 && res.isJson && code === 0) {
    const data = asRecord(res.envelope?.data);
    const projectSummary = asRecord(data?.project);
    const summaryId = projectSummary?.id;
    const summaryRev = projectSummary?.revision;
    // 严格核对上游版本单调递增（>= expectedMinRevision），绝不把未推进的旧版本回执当同步成功（B04）
    if (
      projectSummary &&
      summaryId === canvasId &&
      typeof summaryRev === 'number' &&
      Number.isSafeInteger(summaryRev) &&
      summaryRev >= expectedMinRevision
    ) {
      return { kind: 'ok', revision: summaryRev };
    }
    return { kind: 'ambiguous', status: res.status, msg: '上游回执版本号未按预期递增' };
  }
  return { kind: 'ambiguous', status: res.status, msg: res.rawMsg };
}

export async function ensureBeeftvCanvasForProject(
  db: DatabaseSync,
  user: Pick<UserProfile, 'id' | 'role'>,
  project: { id: string; name: string },
  options: BeeftvBridgeOptions & { assertStillAuthorized?: () => void } = {},
): Promise<{ beeftvCanvasId: string; beeftvRevision: number }> {
  const baseUrl = getBeeftvBackendBaseUrl(options.backendUrl);
  if (!baseUrl || !isBeeftvCanvasEnabledForUser(user, options)) {
    throw new AppError(403, '当前账号未启用 BeefTV 无限画布桥接');
  }
  const fetchImpl = options.fetchImpl ?? fetch;

  // 跨进程租约协调：并发首次打开时仅由获胜方建画布，其余请求短暂等待并复用同一画布 ID
  let leaseOwner = tryAcquireProjectBeeftvLease(db, project.id, user.id);
  const deadline = Date.now() + ENSURE_LEASE_WAIT_MS;
  while (!leaseOwner && Date.now() < deadline) {
    await sleep(ENSURE_LEASE_POLL_MS);
    options.assertStillAuthorized?.();
    const readyLink = getProjectBeeftvLink(db, user.id, project.id);
    if (readyLink) {
      const existing = await fetchBeeftvCanvas(baseUrl, readyLink.beeftvCanvasId, fetchImpl);
      options.assertStillAuthorized?.();
      if (existing.kind === 'found') {
        return { beeftvCanvasId: readyLink.beeftvCanvasId, beeftvRevision: existing.revision };
      }
    }
    leaseOwner = tryAcquireProjectBeeftvLease(db, project.id, user.id);
  }
  if (!leaseOwner) {
    throw new AppError(409, '该项目正在初始化 BeefTV 画布，请稍后重试');
  }

  try {
    const linkRow = readLinkRow(db, user.id, project.id);

    // B02：若存在未决恢复生成的候选画布 ID，先核查候选画布是否已在上游落地并收编，避免再建第二张画布
    if (linkRow?.pendingOpCanvasId && linkRow.pendingOpCanvasId !== linkRow.beeftvCanvasId) {
      const pendingProbe = await fetchBeeftvCanvas(baseUrl, linkRow.pendingOpCanvasId, fetchImpl);
      options.assertStillAuthorized?.();
      if (pendingProbe.kind === 'found') {
        commitLinkWithLeaseOrThrow(db, {
          projectId: project.id,
          userId: user.id,
          leaseOwner,
          beeftvCanvasId: linkRow.pendingOpCanvasId,
          beeftvTitle: String(pendingProbe.project.title || project.name),
          clearPending: false,
        });
        return { beeftvCanvasId: linkRow.pendingOpCanvasId, beeftvRevision: pendingProbe.revision };
      }
    }

    let canvasId = linkRow?.beeftvCanvasId || defaultBeeftvCanvasId(project.id);
    const existing = await fetchBeeftvCanvas(baseUrl, canvasId, fetchImpl);
    options.assertStillAuthorized?.();
    if (existing.kind === 'found') {
      commitLinkWithLeaseOrThrow(db, {
        projectId: project.id,
        userId: user.id,
        leaseOwner,
        beeftvCanvasId: canvasId,
        beeftvTitle: String(existing.project.title || project.name),
      });
      return { beeftvCanvasId: canvasId, beeftvRevision: existing.revision };
    }
    if (existing.kind === 'deleted') {
      canvasId = freshBeeftvCanvasId(project.id);
    }

    const nowIso = new Date().toISOString();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      options.assertStillAuthorized?.();
      renewProjectBeeftvLeaseOrThrow(db, project.id, leaseOwner);
      const putRes = await putBeeftvCanvas(
        baseUrl,
        canvasId,
        createEmptyBeeftvProject(canvasId, project.name, nowIso),
        1,
        fetchImpl,
      );
      options.assertStillAuthorized?.();
      if (putRes.kind === 'ok') {
        commitLinkWithLeaseOrThrow(db, {
          projectId: project.id,
          userId: user.id,
          leaseOwner,
          beeftvCanvasId: canvasId,
          beeftvTitle: project.name,
        });
        return { beeftvCanvasId: canvasId, beeftvRevision: putRes.revision };
      }
      if (putRes.kind === 'conflict') {
        // 原版 BeefTV v2.11.2 中，已删除墓碑的创建返回 409 且重读仍 404；并发新建则返回 409 且重读 200（B02）
        const reread = await fetchBeeftvCanvas(baseUrl, canvasId, fetchImpl);
        options.assertStillAuthorized?.();
        if (reread.kind === 'found') {
          commitLinkWithLeaseOrThrow(db, {
            projectId: project.id,
            userId: user.id,
            leaseOwner,
            beeftvCanvasId: canvasId,
            beeftvTitle: String(reread.project.title || project.name),
          });
          return { beeftvCanvasId: canvasId, beeftvRevision: reread.revision };
        }
        if ((reread.kind === 'deleted' || reread.kind === 'not_found') && attempt === 0) {
          canvasId = freshBeeftvCanvasId(project.id);
          continue;
        }
        throw new AppError(409, `初始化 BeefTV 画布冲突：${putRes.msg}`);
      }
      if (putRes.kind === 'deleted' && attempt === 0) {
        canvasId = freshBeeftvCanvasId(project.id);
        continue;
      }
      if (putRes.kind === 'ambiguous' && !putRes.definitelyRejected) {
        const readback = await fetchBeeftvCanvas(baseUrl, canvasId, fetchImpl).catch(() => null);
        options.assertStillAuthorized?.();
        if (readback?.kind === 'found') {
          commitLinkWithLeaseOrThrow(db, {
            projectId: project.id,
            userId: user.id,
            leaseOwner,
            beeftvCanvasId: canvasId,
            beeftvTitle: String(readback.project.title || project.name),
          });
          return { beeftvCanvasId: canvasId, beeftvRevision: readback.revision };
        }
      }
      throw new AppError(502, `初始化 BeefTV 画布失败：${putRes.msg}`);
    }

    throw new AppError(502, '初始化 BeefTV 画布失败，请稍后重试');
  } finally {
    releaseProjectBeeftvLease(db, project.id, leaseOwner);
  }
}

export async function pushScriptToBeeftvCanvas<TLocalCommit>(
  db: DatabaseSync,
  user: Pick<UserProfile, 'id' | 'role'>,
  project: { id: string; name: string },
  input: {
    docId: string;
    docVersion: number;
    docTitle: string;
    mode: 'append' | 'replace';
    expectedFlowId?: string;
    expectedFlowRevision: number;
    expectedBeeftvCanvasId?: string;
    expectedBeeftvRevision?: number;
    manuscript?: string;
    shots?: TeardownShotAnalysis[];
    assets?: Array<{ id: string; name: string; category: string; description: string }>;
    assertStillAuthorized?: () => void;
    assertLocalFlowReady: () => void;
    commitLocalFlow: (leaseOwner?: string) => TLocalCommit;
  },
  options: BeeftvBridgeOptions = {},
): Promise<{
  beeftvCanvasId: string;
  beeftvRevision: number;
  shotCount: number;
  nodeCount: number;
  localCommit: TLocalCommit;
}> {
  const baseUrl = getBeeftvBackendBaseUrl(options.backendUrl);
  if (!baseUrl || !isBeeftvCanvasEnabledForUser(user, options)) {
    throw new AppError(403, '当前账号未启用 BeefTV 无限画布桥接');
  }
  const fetchImpl = options.fetchImpl ?? fetch;

  // 提前解析校验稿件是否包含可写镜头，避免无镜头时抢占租约
  const previewUnits = parseStoryboardUnits({
    manuscript: input.manuscript,
    shots: input.shots,
    assets: input.assets,
  });
  if (previewUnits.rows.length === 0) {
    throw new AppError(400, '未在当前稿件中识别到可写入画布的场景、动作或镜头');
  }

  const leaseOwner = tryAcquireProjectBeeftvLease(db, project.id, user.id);
  if (!leaseOwner) {
    throw new AppError(409, '该项目正在向 BeefTV 画布同步分镜，请稍候完成后重试');
  }

  try {
    input.assertStillAuthorized?.();
    // 持有项目级租约后再校验本地流版本基线，杜绝并发绕过预检
    input.assertLocalFlowReady();

    const payloadFingerprint = computePushFingerprint({
      docId: input.docId,
      docVersion: input.docVersion,
      docTitle: input.docTitle,
      mode: input.mode,
      flowId: input.expectedFlowId,
      expectedFlowRevision: input.expectedFlowRevision,
      manuscript: input.manuscript,
      shots: input.shots,
    });

    const finalizeAtomically = (
      committedCanvasId: string,
      committedTitle: string,
      committedRevision: number,
      nodeCount: number,
    ) => {
      input.assertStillAuthorized?.();
      const localCommit = runInTransaction(db, () => {
        const result = input.commitLocalFlow(leaseOwner);
        commitLinkWithLeaseOrThrow(db, {
          projectId: project.id,
          userId: user.id,
          leaseOwner,
          beeftvCanvasId: committedCanvasId,
          beeftvTitle: committedTitle,
          lastPushedAt: Date.now(),
          clearPending: true,
        });
        return result;
      });
      return {
        beeftvCanvasId: committedCanvasId,
        beeftvRevision: committedRevision,
        shotCount: previewUnits.rows.length,
        nodeCount,
        localCommit,
      };
    };

    let linkRow = readLinkRow(db, user.id, project.id);

    // B01/B02/B03：优先查清任何遗留 pending_op，禁止换稿复用或直接覆盖未决操作
    if (linkRow?.pendingOpId) {
      const pendingTargetId = linkRow.pendingOpCanvasId || linkRow.beeftvCanvasId || defaultBeeftvCanvasId(project.id);
      const pendingProbe = await fetchBeeftvCanvas(baseUrl, pendingTargetId, fetchImpl);
      input.assertStillAuthorized?.();

      if (pendingProbe.kind === 'found' && hasBatchMarker(pendingProbe.project, linkRow.pendingOpId)) {
        const samePayload =
          linkRow.pendingOpFingerprint === payloadFingerprint &&
          linkRow.pendingOpFlowRev === input.expectedFlowRevision &&
          linkRow.pendingOpMode === input.mode;
        if (samePayload) {
          const existingNodeCount = Array.isArray(pendingProbe.project.nodes) ? pendingProbe.project.nodes.length : 0;
          return finalizeAtomically(
            pendingTargetId,
            String(pendingProbe.project.title || project.name),
            pendingProbe.revision,
            existingNodeCount,
          );
        }
        // 上一轮不同稿件的写入已在上游落盘：收编画布关联并清理未决标记，提示用户先刷新确认最新画布再推新稿（严禁错把甲稿当乙稿成功！）
        commitLinkWithLeaseOrThrow(db, {
          projectId: project.id,
          userId: user.id,
          leaseOwner,
          beeftvCanvasId: pendingTargetId,
          beeftvTitle: String(pendingProbe.project.title || project.name),
          clearPending: true,
        });
        throw new AppError(409, '上一轮未完成确认的分镜已落盘到 BeefTV 画布，请先刷新确认最新状态后再推送当前稿件');
      }

      // 查明上一轮未决操作并未落盘（若为恢复期间新建的画布则仍可收编）：安全清掉旧 pendingOp 后按新请求走完整校验
      if (pendingProbe.kind === 'found' && !linkRow.beeftvCanvasId) {
        commitLinkWithLeaseOrThrow(db, {
          projectId: project.id,
          userId: user.id,
          leaseOwner,
          beeftvCanvasId: pendingTargetId,
          beeftvTitle: String(pendingProbe.project.title || project.name),
          clearPending: true,
        });
      } else {
        clearPendingOpIfOwned(db, project.id, leaseOwner);
      }
      linkRow = readLinkRow(db, user.id, project.id);
    }

    const batchKey = newBatchOperationId();
    let canvasId = linkRow?.beeftvCanvasId || defaultBeeftvCanvasId(project.id);

    // B03：凡真正执行 replace PUT，必须存在属于当前项目的有效关联且与确认 ID/版本完全一致
    if (input.mode === 'replace') {
      if (
        !input.expectedBeeftvCanvasId ||
        typeof input.expectedBeeftvRevision !== 'number' ||
        !Number.isSafeInteger(input.expectedBeeftvRevision) ||
        input.expectedBeeftvRevision < 1
      ) {
        throw new AppError(400, '替换 BeefTV 画布前请先确认当前关联画布与版本（expectedBeeftvCanvasId / expectedBeeftvRevision）');
      }
      if (!linkRow?.beeftvCanvasId || linkRow.beeftvCanvasId !== input.expectedBeeftvCanvasId) {
        throw new AppError(409, '当前项目尚未关联该 BeefTV 画布或关联已变更，请重新确认后再替换');
      }
      canvasId = linkRow.beeftvCanvasId;
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      input.assertStillAuthorized?.();
      const existing = await fetchBeeftvCanvas(baseUrl, canvasId, fetchImpl);
      input.assertStillAuthorized?.();

      if (existing.kind === 'found' && hasBatchMarker(existing.project, batchKey)) {
        const existingNodeCount = Array.isArray(existing.project.nodes) ? existing.project.nodes.length : 0;
        return finalizeAtomically(
          canvasId,
          String(existing.project.title || project.name),
          existing.revision,
          existingNodeCount,
        );
      }

      if (existing.kind === 'deleted') {
        if (input.mode === 'replace') {
          clearPendingOpIfOwned(db, project.id, leaseOwner);
          throw new AppError(409, '原关联的 BeefTV 画布已被删除，请重新确认后再替换');
        }
        canvasId = freshBeeftvCanvasId(project.id);
      }

      if (input.mode === 'replace') {
        if (existing.kind !== 'found') {
          throw new AppError(409, '目标 BeefTV 画布不存在或已被删除，请重新确认后再替换');
        }
        if (existing.revision !== input.expectedBeeftvRevision) {
          throw new AppError(
            409,
            `BeefTV 画布已有新编辑（当前版本 V${existing.revision}），已取消替换以防覆盖，请重新确认`,
          );
        }
      }

      const existingDoc = existing.kind === 'found' ? existing.project : null;
      const built = buildBeeftvCanvasDocument(existingDoc, {
        canvasId,
        projectTitle: project.name,
        docTitle: input.docTitle,
        mode: input.mode,
        batchKey,
        manuscript: input.manuscript,
        shots: input.shots,
        assets: input.assets,
      });

      // 发出 PUT 前续租并持久化绑定稿件摘要的操作键（校验租约仍有效）
      persistPendingOpOrThrow(db, project.id, leaseOwner, {
        opId: batchKey,
        canvasId,
        flowId: input.expectedFlowId,
        flowRev: input.expectedFlowRevision,
        mode: input.mode,
        fingerprint: payloadFingerprint,
      });

      const expectedMinRevision = built.baseRevision + 1;
      const putRes = await putBeeftvCanvas(baseUrl, canvasId, built.project, expectedMinRevision, fetchImpl);
      input.assertStillAuthorized?.();

      if (putRes.kind === 'ok') {
        return finalizeAtomically(
          canvasId,
          String(built.project.title || project.name),
          putRes.revision,
          built.nodeCount,
        );
      }

      if (putRes.kind === 'deleted') {
        if (input.mode === 'replace') {
          clearPendingOpIfOwned(db, project.id, leaseOwner);
          throw new AppError(409, '目标 BeefTV 画布已被删除，已取消替换，请重新确认');
        }
        if (attempt === 0) {
          canvasId = freshBeeftvCanvasId(project.id);
          continue;
        }
        clearPendingOpIfOwned(db, project.id, leaseOwner);
        throw new AppError(502, `写入 BeefTV 画布失败：${putRes.msg}`);
      }

      if (putRes.kind === 'conflict') {
        if (input.mode === 'replace') {
          // 替换绝不在 409 后自动重试覆盖
          clearPendingOpIfOwned(db, project.id, leaseOwner);
          throw new AppError(409, 'BeefTV 画布刚被其他窗口修改，已取消替换以防覆盖，请重新确认');
        }
        // B02：原版新建命中删除墓碑时 GET=404 -> PUT(rev=0)=409 -> 重读 GET 仍为 404/410
        if (!existingDoc && attempt === 0) {
          const probe = await fetchBeeftvCanvas(baseUrl, canvasId, fetchImpl);
          input.assertStillAuthorized?.();
          if (probe.kind === 'not_found' || probe.kind === 'deleted') {
            canvasId = freshBeeftvCanvasId(project.id);
            continue;
          }
          // 否则为并发新建已存在，下一轮重读无损合并追加
          continue;
        }
        if (attempt === 0) {
          continue;
        }
        clearPendingOpIfOwned(db, project.id, leaseOwner);
        throw new AppError(409, 'BeefTV 画布存在并发修改，请稍后重试追加分镜');
      }

      // 回包不确定（丢包 / 超时 / 非 JSON 响应 / 版本未递增 / 5xx）：先查回验证本批次是否已落盘
      if (!putRes.definitelyRejected) {
        const readback = await fetchBeeftvCanvas(baseUrl, canvasId, fetchImpl).catch(() => null);
        input.assertStillAuthorized?.();
        if (readback?.kind === 'found' && hasBatchMarker(readback.project, batchKey)) {
          const readbackCount = Array.isArray(readback.project.nodes) ? readback.project.nodes.length : built.nodeCount;
          return finalizeAtomically(
            canvasId,
            String(readback.project.title || project.name),
            readback.revision,
            readbackCount,
          );
        }
        if (readback?.kind === 'found' || readback?.kind === 'not_found') {
          // 明确查回未落盘，安全清除 pendingOp；若查回本身网络失败则保留 pendingOp 供重试前查清
          clearPendingOpIfOwned(db, project.id, leaseOwner);
        }
      } else {
        clearPendingOpIfOwned(db, project.id, leaseOwner);
      }
      throw new AppError(502, `写入 BeefTV 画布失败：${putRes.msg}`);
    }

    throw new AppError(409, 'BeefTV 画布存在并发修改，请重试');
  } finally {
    releaseProjectBeeftvLease(db, project.id, leaseOwner);
  }
}
