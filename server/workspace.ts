import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  ASSET_CATEGORIES, defaultCanvasDocument, type AssetCategory, type AssetRecord,
  type CanvasDocument, type ProjectKind, type ProjectRecord,
} from '../shared/types.ts';
import { applyCreditChange } from './credits.ts';
import { AppError, runInTransaction } from './db.ts';
import { getProjectBeeftvLink } from './beeftv-bridge.ts';

type Collection = 'projects' | 'assets';
type Body = Record<string, unknown>;
const kinds: readonly ProjectKind[] = ['canvas', 'studio', 'audio'];
const nodeTypes: readonly CanvasDocument['nodes'][number]['type'][] = ['idea', 'script', 'visual', 'audio'];
const MAX_IMAGE_BYTES = 1024 * 1024;

function text(value: unknown, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string') throw new AppError(400, '请填写有效的文字');
  return value;
}

function nameOf(value: unknown, fallback = '') {
  const name = text(value, fallback).trim();
  if (!name) throw new AppError(400, '请填写名称');
  return name;
}

function choice<T extends string>(values: readonly T[], value: unknown, message: string): T {
  const found = values.find(item => item === value);
  if (!found) throw new AppError(400, message);
  return found;
}

function isObject(value: unknown): value is Body {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function requireExpectedUpdatedAt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new AppError(400, `${label}缺少有效的版本基线`);
  }
  return value;
}

function canvas(value: unknown): CanvasDocument {
  if (!isObject(value) || !isObject(value.viewport) || !Array.isArray(value.nodes)) {
    throw new AppError(400, '画布须包含视口和节点列表');
  }
  const { x, y, zoom } = value.viewport;
  if (![x, y, zoom].every(Number.isFinite) || Number(zoom) <= 0 ||
      !value.nodes.every(node => isObject(node) && typeof node.id === 'string' &&
        nodeTypes.some(type => node.type === type) && typeof node.title === 'string' &&
        typeof node.content === 'string' && Number.isFinite(node.x) && Number.isFinite(node.y))) {
    throw new AppError(400, '画布视口或节点格式错误');
  }
  return value as unknown as CanvasDocument;
}

function matchesImageType(type: string, data: Buffer): boolean {
  if (data.length < 12) return false;
  const header = data.toString('latin1', 0, 12);
  switch (type) {
    case 'png': return data.length >= 24 && header.startsWith('\x89PNG\r\n\x1a\n');
    case 'jpeg': return header.startsWith('\xff\xd8\xff') && data[data.length - 2] === 0xff && data[data.length - 1] === 0xd9;
    case 'webp': return header.startsWith('RIFF') && header.slice(8) === 'WEBP';
    default: return false;
  }
}

function previewOf(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string') {
    throw new AppError(400, '预览图须为不超过 1 MB 的 PNG、JPG 或 WebP 图片');
  }
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (match) {
    const data = Buffer.from(match[2], 'base64');
    if (data.length <= MAX_IMAGE_BYTES && matchesImageType(match[1], data) && data.toString('base64') === match[2]) {
      return value;
    }
  }
  throw new AppError(400, '请使用不超过 1 MB 的完整 PNG、JPEG 或 WebP 图片');
}

function readFlowNodeCount(db: DatabaseSync, userId: string, projectId: string): number | undefined {
  const row = db
    .prepare(
      `SELECT data_json FROM canvas_flows
       WHERE user_id = ? AND project_id = ? AND owner_type = 'project'
       ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
    )
    .get(userId, projectId) as { data_json?: string } | undefined;
  if (!row?.data_json) return undefined;
  try {
    const parsed = JSON.parse(row.data_json) as { nodes?: unknown };
    return Array.isArray(parsed.nodes) ? parsed.nodes.length : 0;
  } catch {
    return undefined;
  }
}

function parseRow(
  db: DatabaseSync,
  table: Collection,
  userId: string,
  row: Record<string, unknown>,
  includeBeeftvLink = false,
): AssetRecord | ProjectRecord {
  const common = {
    id: String(row.id), name: String(row.name), description: String(row.description),
    updatedAt: Number(row.updated_at), deletedAt: row.deleted_at === null ? null : Number(row.deleted_at),
  };
  if (table === 'projects') {
    const canvasData = JSON.parse(String(row.canvas_json)) as CanvasDocument;
    const flowCount = readFlowNodeCount(db, userId, common.id);
    const beeftvLink = includeBeeftvLink ? getProjectBeeftvLink(db, userId, common.id) : null;
    return {
      ...common,
      kind: row.kind as ProjectKind,
      style: String(row.style),
      canvasData,
      ...(flowCount !== undefined ? { canvasNodeCount: flowCount } : {}),
      ...(beeftvLink ? { beeftvCanvasId: beeftvLink.beeftvCanvasId } : {}),
    };
  }
  return { ...common, category: row.category as AssetCategory, ...(row.preview ? { preview: String(row.preview) } : {}) };
}

function create(db: DatabaseSync, table: Collection, userId: string, body: Body) {
  const id = randomUUID();
  const name = nameOf(body.name);
  const description = text(body.description, '');
  const now = Date.now();
  if (table === 'projects') {
    const kind = choice(kinds, body.kind === undefined ? 'canvas' : body.kind, '项目类型无效');
    const data = body.canvasData === undefined ? defaultCanvasDocument() : canvas(body.canvasData);
    db.prepare(`INSERT INTO projects (id, user_id, name, kind, style, description, canvas_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, userId, name, kind, text(body.style, ''), description, JSON.stringify(data), now);
  } else {
    const category = choice(ASSET_CATEGORIES, body.category, '请选择有效的资产分类');
    db.prepare(`INSERT INTO assets (id, user_id, name, category, description, preview, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, userId, name, category, description, previewOf(body.preview), now);
  }
  return id;
}

function patch(db: DatabaseSync, userId: string, record: ProjectRecord | AssetRecord, body: Body, now: number) {
  if (record.deletedAt !== null) {
    throw new AppError(409, '该记录已移入回收站，请先恢复后再编辑', { latest: record });
  }
  if (body.force !== true) {
    const expected = requireExpectedUpdatedAt(body.expectedUpdatedAt, '编辑操作');
    if (expected !== record.updatedAt) {
      throw new AppError(409, '内容已在其他位置更新，请先核对最新版本', { latest: record });
    }
  }
  const name = nameOf(body.name, record.name);
  const description = text(body.description, record.description);
  if ('canvasData' in record) {
    const data = body.canvasData === undefined ? record.canvasData : canvas(body.canvasData);
    db.prepare(`UPDATE projects SET name = ?, style = ?, description = ?, canvas_json = ?, updated_at = ?
      WHERE id = ? AND user_id = ?`)
      .run(name, text(body.style, record.style), description, JSON.stringify(data), now, record.id, userId);
  } else {
    const category = body.category === undefined ? record.category : choice(ASSET_CATEGORIES, body.category, '资产分类无效');
    const preview = body.preview === undefined ? record.preview ?? null : previewOf(body.preview);
    db.prepare(`UPDATE assets SET name = ?, category = ?, description = ?, preview = ?, updated_at = ?
      WHERE id = ? AND user_id = ?`).run(name, category, description, preview, now, record.id, userId);
  }
}

export function getProjectRecord(
  db: DatabaseSync,
  userId: string,
  projectId: string,
  options?: { includeBeeftvLink?: boolean },
): ProjectRecord {
  const row = db
    .prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?')
    .get(projectId, userId) as Record<string, unknown> | undefined;
  if (!row) throw new AppError(404, '项目不存在');
  return parseRow(db, 'projects', userId, row, Boolean(options?.includeBeeftvLink)) as ProjectRecord;
}

export function listAssetRecords(db: DatabaseSync, userId: string): AssetRecord[] {
  const rows = db
    .prepare('SELECT * FROM assets WHERE user_id = ? ORDER BY updated_at DESC, rowid DESC')
    .all(userId) as Array<Record<string, unknown>>;
  return rows.map((row) => parseRow(db, 'assets', userId, row) as AssetRecord);
}

export function handleWorkspace(
  db: DatabaseSync,
  userId: string,
  method: string,
  pathname: string,
  body: Body,
  searchParams?: URLSearchParams,
  options?: { includeBeeftvLink?: boolean },
) {
  const includeBeeftvLink = Boolean(options?.includeBeeftvLink);
  const match = /^\/api\/(projects|assets)(?:\/([^/]+)(?:\/(trash|restore))?)?$/.exec(pathname);
  if (!match) throw new AppError(404, '接口不存在');
  const table = match[1] as Collection;
  const key = table === 'projects' ? 'project' : 'asset';
  const [, , id, action] = match;
  if (!id && method === 'GET') {
    const rows = db.prepare(`SELECT * FROM ${table} WHERE user_id = ? ORDER BY updated_at DESC, rowid DESC`).all(userId);
    return { body: { [table]: rows.map(row => parseRow(db, table, userId, row, includeBeeftvLink)) } };
  }
  const read = (rowId: string) => {
    const row = db.prepare(`SELECT * FROM ${table} WHERE id = ? AND user_id = ?`).get(rowId, userId);
    if (!row) throw new AppError(404, table === 'projects' ? '项目不存在' : '资产不存在');
    return parseRow(db, table, userId, row, includeBeeftvLink);
  };
  return runInTransaction(db, () => {
    if (!id && method === 'POST') return { status: 201, body: { [key]: read(create(db, table, userId, body)) } };
    if (!id) throw new AppError(405, '不支持该操作');
    const current = read(id);
    const now = Math.max(Date.now(), current.updatedAt + 1);
    if (method === 'POST' && action) {
      if (action === 'trash' && current.deletedAt !== null) {
        throw new AppError(409, '该记录已在回收站中', { latest: current });
      }
      if (action === 'restore' && current.deletedAt === null) {
        throw new AppError(409, '该记录已处于正常状态', { latest: current });
      }
      if (body.expectedUpdatedAt !== undefined) {
        const expected = requireExpectedUpdatedAt(body.expectedUpdatedAt, action === 'trash' ? '移入回收站' : '恢复');
        if (expected !== current.updatedAt) {
          throw new AppError(409, '记录状态已变化，请刷新后重试', { latest: current });
        }
      }
      db.prepare(`UPDATE ${table} SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?`)
        .run(action === 'trash' ? now : null, now, id, userId);
    } else if (method === 'DELETE' && !action) {
      if (current.deletedAt === null) {
        throw new AppError(409, '记录已恢复或不在回收站中，不能永久删除', { latest: current });
      }
      const queryExpected = searchParams?.get('expectedUpdatedAt');
      const rawExpected = body.expectedUpdatedAt !== undefined
        ? body.expectedUpdatedAt
        : queryExpected !== null && queryExpected !== undefined && /^\d+$/.test(queryExpected)
          ? Number(queryExpected)
          : undefined;
      const expected = requireExpectedUpdatedAt(rawExpected, '永久删除');
      if (expected !== current.updatedAt) {
        throw new AppError(409, '该记录状态已发生变化，请核对最新回收站列表后再删除', { latest: current });
      }
      if (table === 'projects') {
        // 永久删除剧本项目前：若有在途运行中的剧本任务则 409 拦截防级联删任务漏退分；若有待退补偿任务则先在同一写事务内退齐积分再删（B02）
        const activeRunning = db
          .prepare("SELECT id FROM script_tasks WHERE project_id = ? AND user_id = ? AND status = 'running' LIMIT 1")
          .get(id, userId);
        if (activeRunning) {
          throw new AppError(
            409,
            '该项目仍有正在收尾结算中的剧本生成任务，请等待任务完成退分后再永久删除',
            { latest: current },
          );
        }
        const pendingRefunds = db
          .prepare(
            "SELECT id, credit_cost, user_message_id FROM script_tasks WHERE project_id = ? AND user_id = ? AND status = 'refund_pending'",
          )
          .all(id, userId) as Array<{ id: string; credit_cost: number; user_message_id: string }>;
        for (const task of pendingRefunds) {
          if (task.credit_cost > 0) {
            applyCreditChange(db, {
              userId,
              delta: task.credit_cost,
              bizType: 'refund',
              idempotencyKey: `script:refund:${task.id}`,
              refId: id,
              note: '删除项目前自动结清待退剧本积分',
            });
          }
          db.prepare("UPDATE script_tasks SET status = 'failed', updated_at = ? WHERE id = ?").run(Date.now(), task.id);
          db.prepare('UPDATE script_messages SET refunded = 1 WHERE id = ?').run(task.user_message_id);
        }
      }
      db.prepare(`DELETE FROM ${table} WHERE id = ? AND user_id = ?`).run(id, userId);
      return { body: { ok: true } };
    } else if (method === 'PATCH' && !action) {
      patch(db, userId, current, body, now);
    } else {
      throw new AppError(405, '不支持该操作');
    }
    return { body: { [key]: read(id) } };
  });
}
