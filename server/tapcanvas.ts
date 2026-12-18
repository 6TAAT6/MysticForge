import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { createReadStream, createWriteStream, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { copyFile, open, readFile, writeFile } from 'node:fs/promises';
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { splitManuscriptIntoChapters } from '../shared/script-manuscript-core.ts';
import { defaultCanvasDocument, type AssetCategory, type UserProfile } from '../shared/types.ts';
import { applyCreditChange, InsufficientCreditsError, MAX_CREDIT_DELTA } from './credits.ts';
import { AppError, getUser, runInTransaction } from './db.ts';
import type { Drain } from './drain.ts';
import {
  invokeChannelUpstream,
  PROVIDER_PROTOCOLS,
  type ProviderProtocol,
  testProviderConnection,
} from './providers-adapter.ts';
import { safeFile } from './version.ts';
import { handleWorkspace } from './workspace.ts';

type Body = Record<string, unknown>;
const iso = () => new Date().toISOString();
const object = (value: unknown): value is Body => !!value && typeof value === 'object' && !Array.isArray(value);

function string(value: unknown, fallback = ''): string {
  if (value == null) return fallback;
  if (typeof value !== 'string') throw new AppError(400, '参数须为文字');
  return value.trim() || fallback;
}

function required(value: unknown, label: string): string {
  const result = string(value);
  if (!result) throw new AppError(400, '请填写' + label);
  return result;
}

function choice<T extends string>(value: unknown, options: readonly T[], label: string): T {
  const entry = options.find(option => value === option);
  if (!entry) throw new AppError(400, label + '无效');
  return entry;
}

function requirePositiveRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new AppError(400, '请提供有效的当前画布版本号');
  }
  return value;
}

// 主站项目只有毫秒级更新时间，画布接口统一输出 ISO 时间；保留原始 canvas_json 不覆写。
type Project = {
  id: string;
  name: string;
  kind: string;
  description: string;
  canvas_json: string;
  updated_at: number;
};

function project(db: DatabaseSync, userId: string, id: string): Project {
  const row = db
    .prepare('SELECT id, name, kind, description, canvas_json, updated_at FROM projects WHERE id=? AND user_id=? AND deleted_at IS NULL')
    .get(id, userId) as Project | undefined;
  if (!row) throw new AppError(404, '项目不存在');
  return row;
}

function projectDto(row: Project, user: UserProfile) {
  const updatedAt = new Date(row.updated_at).toISOString();
  return {
    id: row.id,
    name: row.name,
    createdAt: updatedAt,
    updatedAt,
    owner: user.id,
    ownerName: user.nickname,
    projectKind: 'creative',
    access: 'owner',
  };
}

const defaultViewport = { x: 0, y: 0, zoom: 1 };

function createProject(db: DatabaseSync, userId: string, name = '未命名项目') {
  const id = randomUUID();
  db.prepare("INSERT INTO projects(id,user_id,name,kind,style,description,canvas_json,updated_at) VALUES(?,?,?,'canvas','真人','',?,?)")
    .run(id, userId, name, JSON.stringify({ nodes: [], viewport: defaultViewport }), Date.now());
  return project(db, userId, id);
}

// 画布项目列表仅返回画布类型或已存在画布流的项目，避免混入纯剧本项目；若空则自动建默认画布项目。
function projects(db: DatabaseSync, userId: string) {
  const rows = db
    .prepare(
      `SELECT p.id, p.name, p.kind, p.description, p.canvas_json, p.updated_at
       FROM projects p
       WHERE p.user_id=? AND p.deleted_at IS NULL
         AND (p.kind='canvas' OR EXISTS (SELECT 1 FROM canvas_flows f WHERE f.project_id=p.id AND f.user_id=p.user_id))
       ORDER BY p.updated_at DESC, p.rowid DESC`,
    )
    .all(userId) as Project[];
  return rows.length ? rows : [createProject(db, userId)];
}

function page<T>(rows: T[], query: URLSearchParams) {
  if (!query.has('limit')) return rows;
  const limit = Number(query.get('limit'));
  return { items: Number.isSafeInteger(limit) && limit > 0 ? rows.slice(0, limit) : rows, nextCursor: null };
}

type FlowData = Body & { nodes: Body[]; edges: unknown[] };
type Flow = {
  id: string;
  name: string;
  ownerType: string;
  ownerId: string;
  data: FlowData;
  createdAt: string;
  updatedAt: string;
  canvasRevision: number;
};
type StoredFlow = Omit<Flow, 'data'> & { projectId: string; dataJson: string };

const flowSelect = [
  'SELECT f.id, f.name, f.project_id AS projectId, f.owner_type AS ownerType, f.owner_id AS ownerId,',
  'f.created_at AS createdAt, f.updated_at AS updatedAt, f.canvas_revision AS canvasRevision, f.data_json AS dataJson',
  'FROM canvas_flows f JOIN projects p ON f.project_id=p.id AND f.user_id=p.user_id',
  'WHERE f.user_id=? AND p.deleted_at IS NULL',
].join(' ');

function flowDto({ projectId: _projectId, dataJson, ...fields }: StoredFlow): Flow {
  return { ...fields, data: JSON.parse(dataJson) };
}

function getFlow(db: DatabaseSync, userId: string, id: string) {
  const row = db.prepare(flowSelect + ' AND f.id=?').get(userId, id) as StoredFlow | undefined;
  if (!row) throw new AppError(404, '画布不存在');
  return row;
}

function ownerTypeOf(value: unknown) {
  return choice(string(value, 'project'), ['project', 'chapter', 'shot'], '画布归属类型');
}

function legacyNodeKind(rawType: unknown): string {
  if (rawType === 'visual' || rawType === 'image') return 'image';
  if (rawType === 'video') return 'video';
  return 'text';
}

const defaultSeedCanvasJson = JSON.stringify(defaultCanvasDocument());

// 首次从主站 projects.canvas_json 迁移到 canvas_flows：完整保留历史标题、正文、坐标与视口，不覆盖源字段。
function buildInitialFlowData(source: Project): FlowData {
  let vp = { ...defaultViewport };
  const migratedNodes: Body[] = [];
  const rawCanvasJson = source.canvas_json?.trim() || '';
  const isUntouchedFactorySeed = rawCanvasJson === defaultSeedCanvasJson;
  if (rawCanvasJson && !isUntouchedFactorySeed) {
    try {
      const parsed = JSON.parse(rawCanvasJson) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        const rawVp = parsed.viewport as Record<string, unknown> | undefined;
        if (
          rawVp &&
          typeof rawVp.x === 'number' && Number.isFinite(rawVp.x) &&
          typeof rawVp.y === 'number' && Number.isFinite(rawVp.y) &&
          typeof rawVp.zoom === 'number' && Number.isFinite(rawVp.zoom) && rawVp.zoom > 0
        ) {
          vp = { x: rawVp.x, y: rawVp.y, zoom: rawVp.zoom };
        }
        if (Array.isArray(parsed.nodes)) {
          for (let i = 0; i < parsed.nodes.length; i += 1) {
            const raw = parsed.nodes[i];
            if (!object(raw)) continue;
            // 若已是 React Flow 节点结构直接保留
            if (object(raw.position) && object(raw.data) && typeof raw.id === 'string') {
              migratedNodes.push(raw);
              continue;
            }
            const title = typeof raw.title === 'string' ? raw.title.trim() : '';
            const content = typeof raw.content === 'string' ? raw.content : '';
            const x = typeof raw.x === 'number' && Number.isFinite(raw.x) ? raw.x : 80 + i * 380;
            const y = typeof raw.y === 'number' && Number.isFinite(raw.y) ? raw.y : 80;
            migratedNodes.push({
              id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : randomUUID(),
              type: 'taskNode',
              position: { x, y },
              data: {
                kind: legacyNodeKind(raw.type),
                label: title || source.name || `节点 ${i + 1}`,
                prompt: content,
                legacyType: typeof raw.type === 'string' ? raw.type : undefined,
                nodeWidth: 360,
              },
            });
          }
        }
      }
    } catch {
      // 源文档损坏时回退项目简介而不覆盖原始 canvas_json
    }
  }
  if (migratedNodes.length === 0 && source.description.trim()) {
    migratedNodes.push({
      id: randomUUID(),
      type: 'taskNode',
      position: { x: 80, y: 80 },
      data: { kind: 'text', label: source.name, prompt: source.description, nodeWidth: 360 },
    });
  }
  return { nodes: migratedNodes, edges: [], viewport: vp };
}

function listFlows(db: DatabaseSync, userId: string, query: URLSearchParams) {
  const type = ownerTypeOf(query.get('ownerType'));
  const owner = query.get('ownerId') || query.get('projectId');
  const projectId = query.get('projectId') || (type === 'project' ? owner : null);
  const target = projectId ? project(db, userId, projectId) : undefined;
  if (type === 'project' && target && owner !== target.id) throw new AppError(404, '项目不存在');
  const rows = db
    .prepare(flowSelect + ' AND f.owner_type=? AND (? IS NULL OR f.owner_id=?) AND (? IS NULL OR f.project_id=?) ORDER BY f.updated_at DESC,f.rowid DESC')
    .all(userId, type, owner, owner, projectId, projectId) as StoredFlow[];
  if (rows.length || (!target && type !== 'project')) return rows.map(flowDto);
  const source = target ?? projects(db, userId)[0];
  const initialData = buildInitialFlowData(source);
  const flow = saveFlow(
    db,
    userId,
    {
      projectId: source.id,
      ownerType: type,
      ownerId: owner ?? source.id,
      name: source.name,
      data: initialData,
    },
    true,
  );
  // 含迁移旧稿或项目简介的首份内容立即留档，避免后续编辑导致原始迁移文档不可回溯
  if (initialData.nodes.length > 0) {
    snapshot(db, userId, flow, flow.name + '（初始版本）');
  }
  return [flow];
}

function snapshot(db: DatabaseSync, userId: string, flow: Flow, name = flow.name) {
  const id = randomUUID();
  const createdAt = iso();
  db.prepare('INSERT INTO canvas_flow_versions(id,flow_id,user_id,name,data_json,canvas_revision,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(id, flow.id, userId, name, JSON.stringify(flow.data), flow.canvasRevision, createdAt);
  db.prepare('DELETE FROM canvas_flow_versions WHERE rowid IN (SELECT rowid FROM canvas_flow_versions WHERE flow_id=? AND user_id=? ORDER BY created_at DESC,rowid DESC LIMIT -1 OFFSET 30)')
    .run(flow.id, userId);
  return { id, name, createdAt, canvasRevision: flow.canvasRevision };
}

// 由调用方持有 BEGIN IMMEDIATE：严格校验版本号、只更新 canvas_flows 与项目时间戳，不覆盖主站 projects.canvas_json。
function saveFlow(db: DatabaseSync, userId: string, body: Body, initial = false, allowedLeaseOwner?: string): Flow {
  const id = string(body.id);
  const old = id ? getFlow(db, userId, id) : undefined;
  const current = old && flowDto(old);
  if (current) {
    const expectedRevision = requirePositiveRevision(body.expectedRevision);
    if (expectedRevision !== current.canvasRevision) {
      throw new AppError(409, '画布已在其他标签页更新', { code: 'flow_revision_conflict', flow: current });
    }
  }
  const ownerType = ownerTypeOf(body.ownerType ?? old?.ownerType);
  const projectId = string(body.projectId, old?.projectId || (ownerType === 'project' ? string(body.ownerId) : ''));
  const target = projectId ? project(db, userId, projectId) : projects(db, userId)[0];
  const ownerId = string(body.ownerId, old?.ownerId ?? target.id);
  if ((ownerType === 'project' && ownerId !== target.id) || (old && old.projectId !== target.id)) {
    throw new AppError(404, '项目不存在');
  }
  if (!initial) {
    // 若该项目正由 BeefTV 桥接持有跨进程同步租约，禁止外部并发修改/回滚内置画布流导致双端版本分叉（B01）
    const activeLease = db
      .prepare('SELECT lease_owner, lease_expires_at FROM project_beeftv_links WHERE project_id = ?')
      .get(target.id) as { lease_owner?: string | null; lease_expires_at?: number | null } | undefined;
    if (
      activeLease?.lease_owner &&
      Number(activeLease.lease_expires_at ?? 0) > Date.now() &&
      activeLease.lease_owner !== allowedLeaseOwner
    ) {
      throw new AppError(409, '该项目正在同步分镜到 BeefTV 画布，请稍候完成后再保存或回滚', {
        code: 'beeftv_sync_in_progress',
      });
    }
  }
  const value = body.data;
  if (!object(value) || !Array.isArray(value.nodes) || !value.nodes.every(object) || !Array.isArray(value.edges)) {
    throw new AppError(400, '请提供画布的节点和连线列表');
  }
  const data = { viewport: defaultViewport, ...value, nodes: value.nodes, edges: value.edges };
  const updatedAt = iso();
  const flow: Flow = {
    id: old?.id ?? randomUUID(),
    name: string(body.name, old?.name ?? target.name),
    ownerType,
    ownerId,
    data,
    createdAt: old?.createdAt ?? updatedAt,
    updatedAt,
    canvasRevision: (old?.canvasRevision ?? 0) + 1,
  };
  if (old) {
    db.prepare('UPDATE canvas_flows SET name=?,owner_type=?,owner_id=?,data_json=?,canvas_revision=?,updated_at=? WHERE id=? AND user_id=?')
      .run(flow.name, ownerType, ownerId, JSON.stringify(data), flow.canvasRevision, updatedAt, flow.id, userId);
  } else {
    db.prepare('INSERT INTO canvas_flows(id,user_id,project_id,name,owner_type,owner_id,data_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(flow.id, userId, target.id, flow.name, ownerType, ownerId, JSON.stringify(data), updatedAt, updatedAt);
  }
  if (initial) return flow;
  // 只刷新项目更新时间，绝不把 projects.canvas_json 覆盖成空白占位结构
  db.prepare('UPDATE projects SET updated_at=MAX(updated_at+1,?) WHERE id=? AND user_id=?')
    .run(Date.now(), target.id, userId);
  const latest = db
    .prepare('SELECT created_at FROM canvas_flow_versions WHERE flow_id=? AND user_id=? ORDER BY created_at DESC LIMIT 1')
    .get(flow.id, userId);
  if (current?.data.nodes.length !== data.nodes.length || Date.now() - Date.parse(String(latest?.created_at ?? flow.createdAt)) > 60_000) {
    snapshot(db, userId, flow);
  }
  return flow;
}

/**
 * 确保指定项目已初始化画布流（含旧版 projects.canvas_json 无损迁移与初始快照），供剧本工作台打开画布或写入分镜前调用。
 */
export function ensureProjectCanvasFlow(db: DatabaseSync, userId: string, projectId: string): Flow {
  return runInTransaction(db, () => {
    const query = new URLSearchParams({
      ownerType: 'project',
      ownerId: projectId,
      projectId,
    });
    const flows = listFlows(db, userId, query);
    if (!flows.length) throw new AppError(404, '项目画布初始化失败');
    return flows[0];
  });
}

/**
 * 将剧本或拉片拆解出的分镜节点安全写入项目画布流：
 * - 先走 ensureProjectCanvasFlow 无损迁移旧版 canvas_json；
 * - 支持 expectedRevision 乐观并发校验（冲突 409，绝不静默覆盖其他标签页修改）；
 * - 写入前调用 snapshot() 留存备份（严格遵守 30 份快照上限）；
 * - append 模式完整保留 viewport、sceneCreationProgress 等原有顶层扩展字段。
 */
export function writeScriptShotsToCanvasFlow(
  db: DatabaseSync,
  userId: string,
  projectId: string,
  options: {
    mode: 'replace' | 'append';
    expectedFlowId?: string;
    expectedRevision: number;
    nodes: Body[];
    edges: unknown[];
    backupName?: string;
    allowedLeaseOwner?: string;
  },
): { flowId: string; canvasRevision: number; nodeCount: number } {
  return runInTransaction(db, () => {
    const current = ensureProjectCanvasFlow(db, userId, projectId);
    if (options.expectedFlowId && options.expectedFlowId !== current.id) {
      throw new AppError(409, '当前项目画布流已发生变更，请重新确认后再写入分镜', {
        code: 'flow_revision_conflict',
        flow: current,
      });
    }
    const expected = requirePositiveRevision(options.expectedRevision);
    if (expected !== current.canvasRevision) {
      throw new AppError(409, '画布已在其他标签页更新，请先确认最新画布后再写入分镜', {
        code: 'flow_revision_conflict',
        flow: current,
      });
    }

    snapshot(db, userId, current, options.backupName || `写入剧本分镜前备份 V${current.canvasRevision}`);

    let nextData: FlowData;
    if (options.mode === 'append') {
      const prevNodes = Array.isArray(current.data.nodes) ? current.data.nodes : [];
      const prevEdges = Array.isArray(current.data.edges) ? current.data.edges : [];
      let maxY = 0;
      for (const n of prevNodes) {
        const pos = object(n.position) ? n.position : {};
        const y = Number(pos.y);
        if (Number.isFinite(y) && y > maxY) maxY = y;
      }
      const yOffset = prevNodes.length ? maxY + 680 : 0;
      const suffix = `-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`;
      const idSet = new Set(options.nodes.map((n) => String(n.id ?? '')));
      const shiftedNodes = options.nodes.map((n) => {
        const pos = object(n.position) ? n.position : { x: 0, y: 0 };
        const parentId = typeof n.parentId === 'string' && idSet.has(n.parentId) ? n.parentId + suffix : n.parentId;
        return {
          ...n,
          id: String(n.id) + suffix,
          ...(parentId !== undefined ? { parentId } : {}),
          position: { x: Number(pos.x || 0), y: Number(pos.y || 0) + yOffset },
        };
      });
      const shiftedEdges = options.edges.map((rawEdge) => {
        const e = object(rawEdge) ? rawEdge : {};
        return {
          ...e,
          id: String(e.id ?? randomUUID()) + suffix,
          source: String(e.source ?? '') + suffix,
          target: String(e.target ?? '') + suffix,
        };
      });
      nextData = {
        ...current.data,
        viewport: object(current.data.viewport) ? current.data.viewport : defaultViewport,
        nodes: [...prevNodes, ...shiftedNodes],
        edges: [...prevEdges, ...shiftedEdges],
      };
    } else {
      nextData = {
        ...current.data,
        viewport: object(current.data.viewport) ? current.data.viewport : defaultViewport,
        nodes: options.nodes,
        edges: options.edges,
      };
    }

    const saved = saveFlow(
      db,
      userId,
      {
        id: current.id,
        projectId,
        ownerType: 'project',
        ownerId: projectId,
        name: current.name,
        expectedRevision: current.canvasRevision,
        data: nextData,
      },
      false,
      options.allowedLeaseOwner,
    );

    return {
      flowId: saved.id,
      canvasRevision: saved.canvasRevision,
      nodeCount: saved.data.nodes.length,
    };
  });
}

function flowRoute(db: DatabaseSync, userId: string, route: string, body: Body, query: URLSearchParams) {
  if (route === 'GET /flows') return listFlows(db, userId, query);
  if (route === 'POST /flows') {
    const { data: _data, ...receipt } = saveFlow(db, userId, body);
    return { ...receipt, dataAdjusted: false };
  }
  const match = /^(GET|POST) \/flows\/([^/]+)(?:\/(versions|rollback)(?:\/([^/]+)\/rollback)?)?$/.exec(route);
  if (!match) throw new AppError(404, '接口不存在');
  const [, method, id, action, versionId] = match;
  const flow = flowDto(getFlow(db, userId, id));
  if (method === 'GET' && !action) return flow;
  if (action === 'versions' && !versionId) {
    if (method === 'POST') {
      const expectedRevision = requirePositiveRevision(body.expectedRevision);
      if (expectedRevision !== flow.canvasRevision) {
        throw new AppError(409, '画布已在其他标签页更新，请刷新后再创建快照', {
          code: 'flow_revision_conflict',
          flow,
        });
      }
      return snapshot(db, userId, flow, string(body.name, flow.name));
    }
    return page(
      db
        .prepare('SELECT id,name,created_at AS createdAt,canvas_revision AS canvasRevision FROM canvas_flow_versions WHERE flow_id=? AND user_id=? ORDER BY created_at DESC,rowid DESC')
        .all(id, userId),
      query,
    );
  }
  if (method === 'POST' && (versionId || action === 'rollback')) {
    const expectedRevision = requirePositiveRevision(body.expectedRevision);
    if (expectedRevision !== flow.canvasRevision) {
      throw new AppError(409, '画布已在其他标签页更新，请刷新后再回滚', {
        code: 'flow_revision_conflict',
        flow,
      });
    }
    const row = db
      .prepare('SELECT data_json FROM canvas_flow_versions WHERE flow_id=? AND user_id=? AND id=?')
      .get(id, userId, versionId || required(body.versionId, '版本编号'));
    if (!row) throw new AppError(404, '画布版本不存在');
    // 回滚前先保留当前状态快照，防止误操作丢稿
    snapshot(db, userId, flow, flow.name + '（回滚前备份）');
    return saveFlow(db, userId, { id, data: JSON.parse(String(row.data_json)), expectedRevision });
  }
  throw new AppError(404, '接口不存在');
}

const kinds = ['text', 'image', 'video'] as const;
type Kind = (typeof kinds)[number];
const protocols = PROVIDER_PROTOCOLS;
type Model = {
  id: number;
  providerId: string;
  modelName: string;
  requestModelKey: string;
  displayLabel: string;
  kind: Kind;
  creditCost: number;
  enabled: number;
  updatedAt: string;
};
type Channel = Model & { providerName: string; protocol: ProviderProtocol; baseUrl: string; apiKey: string };
const modelFields = [
  'm.id, m.provider_id AS providerId, m.model_name AS modelName, m.request_model_key AS requestModelKey,',
  'm.display_label AS displayLabel, m.kind, m.credit_cost AS creditCost, m.enabled, m.updated_at AS updatedAt',
].join(' ');
const enabledChannels = ' FROM ai_models m JOIN ai_providers p ON p.id=m.provider_id WHERE m.enabled=1 AND p.enabled=1';

const recommendations: [Kind, string, string][] = [
  ['text', 'gpt-4o-mini', 'GPT-4o mini'],
  ['text', 'gpt-4.1', 'GPT-4.1'],
  ['image', 'gpt-image-1', 'GPT Image 1'],
  ['image', 'dall-e-3', 'DALL·E 3'],
  ['video', 'sora-2', 'Sora 2'],
  ['video', 'sora-2-pro', 'Sora 2 Pro'],
];

function catalog(db: DatabaseSync, query: URLSearchParams) {
  const rawKind = query.get('kind');
  if (rawKind === 'audio') return [];
  const kind = query.has('kind') ? choice(rawKind, kinds, '模型类型') : null;
  const configured = !!db.prepare('SELECT 1 FROM ai_models LIMIT 1').get();
  const models = configured
    ? (db
        .prepare('SELECT ' + modelFields + ', p.name AS providerName,p.protocol' + enabledChannels + ' ORDER BY m.id')
        .all() as (Model & { providerName: string; protocol: string })[])
    : recommendations.map(([itemKind, modelName, displayLabel], index) => ({
        id: index + 1,
        providerId: 'unconfigured',
        providerName: '待管理员配置渠道',
        protocol: 'openai',
        kind: itemKind,
        modelName,
        requestModelKey: modelName,
        displayLabel,
        creditCost: 0,
        updatedAt: '1970-01-01T00:00:00Z',
      }));
  return models
    .filter(model => !kind || model.kind === kind)
    .map(model => {
      const { id, modelName, requestModelKey, displayLabel, providerName, protocol, providerId, creditCost } = model;
      const updatedTime = Math.floor(Date.parse(model.updatedAt) / 1000);
      return {
        id,
        modelName,
        requestModelKey,
        routingAliases: [modelName, requestModelKey],
        displayLabel,
        description: providerName,
        icon: null,
        tags: [protocol],
        vendorId: null,
        endpoints: [],
        runtimeEndpoints: [],
        kind: model.kind,
        enabled: true,
        syncOfficial: false,
        nameRule: 0,
        createdTime: updatedTime,
        updatedTime,
        meta: { providerId, protocol, ...(!configured ? { configured: false } : {}) },
        pricing: { cost: creditCost, enabled: creditCost > 0, specCosts: [] },
      };
    });
}

function enabledFlag(value: unknown, fallback = 1) {
  if (value === undefined) return fallback;
  if (value !== true && value !== false && value !== 1 && value !== 0) throw new AppError(400, '启用状态无效');
  return Number(value);
}

function providers(db: DatabaseSync) {
  return db
    .prepare('SELECT id,name,protocol,base_url AS baseUrl,enabled,updated_at AS updatedAt,length(api_key)>0 AS hasApiKey FROM ai_providers ORDER BY rowid')
    .all()
    .map(row => ({
      ...row,
      id: row.id,
      enabled: !!row.enabled,
      hasApiKey: !!row.hasApiKey,
      maskedApiKey: row.hasApiKey ? '********' : '',
    }));
}

function adminModels(db: DatabaseSync) {
  return (db.prepare('SELECT ' + modelFields + ' FROM ai_models m ORDER BY m.id').all() as Model[]).map(row => ({
    ...row,
    enabled: !!row.enabled,
  }));
}

function saveProvider(db: DatabaseSync, body: Body) {
  const id = string(body.id, randomUUID());
  if (!/^[\w-]+$/.test(id)) throw new AppError(400, '渠道编号无效');
  const name = required(body.name, '渠道名称');
  const protocol = choice(body.protocol, protocols, '渠道协议');
  const baseUrl = required(body.baseUrl, '渠道地址');
  const url = URL.parse(baseUrl);
  if (!url || !/^https?:\/\//i.test(baseUrl) || url.username || url.password || url.search || url.hash || /[\s\\]/.test(baseUrl)) {
    throw new AppError(400, '请填写有效的 HTTP 或 HTTPS 渠道地址，不要包含凭据、查询参数或片段');
  }
  const normalizedBaseUrl = url.href.replace(/\/+$/, '');
  const incomingKey = string(body.apiKey);
  const old = db
    .prepare('SELECT base_url, protocol, enabled, length(api_key)>0 AS hasApiKey FROM ai_providers WHERE id=?')
    .get(id) as { base_url: string; protocol: string; enabled: number; hasApiKey: number } | undefined;
  const endpointChanged = Boolean(old && (old.base_url !== normalizedBaseUrl || old.protocol !== protocol));
  // 若目标渠道地址或协议变化，禁止沿用旧密钥发往新地址；切换至本地免密钥 ComfyUI 时自动清空旧密钥
  if (old && old.hasApiKey && !incomingKey && endpointChanged && protocol !== 'comfyui') {
    throw new AppError(400, '修改渠道地址或协议时必须重新填写 API 密钥，防止旧密钥发送至新地址');
  }
  const shouldClearKey = protocol === 'comfyui' && !incomingKey && (endpointChanged || body.clearApiKey === true);
  db.prepare([
    'INSERT INTO ai_providers(id,name,protocol,base_url,api_key,enabled,updated_at) VALUES(?,?,?,?,?,?,?)',
    'ON CONFLICT(id) DO UPDATE SET name=excluded.name,protocol=excluded.protocol,base_url=excluded.base_url,',
    shouldClearKey
      ? "api_key='',enabled=excluded.enabled,updated_at=excluded.updated_at"
      : "api_key=COALESCE(NULLIF(excluded.api_key,''),ai_providers.api_key),enabled=excluded.enabled,updated_at=excluded.updated_at",
  ].join(' ')).run(id, name, protocol, normalizedBaseUrl, incomingKey, enabledFlag(body.enabled, Number(old?.enabled ?? 1)), iso());
  return providers(db).find(provider => provider.id === id)!;
}

function saveModel(db: DatabaseSync, body: Body) {
  const id = body.id == null ? null : Number(body.id);
  if (id !== null && (!Number.isSafeInteger(id) || id <= 0)) throw new AppError(400, '模型编号无效');
  const old = id ? db.prepare('SELECT enabled,credit_cost FROM ai_models WHERE id=?').get(id) : undefined;
  if (id && !old) throw new AppError(404, '模型不存在');
  const provider = required(body.providerId, '渠道编号');
  if (!db.prepare('SELECT 1 FROM ai_providers WHERE id=?').get(provider)) throw new AppError(404, '渠道不存在');
  const model = required(body.modelName, '上游模型名');
  const key = string(body.requestModelKey, model);
  const label = required(body.displayLabel, '模型显示名称');
  const kind = choice(body.kind, kinds, '模型类型');
  const cost = body.creditCost ?? old?.credit_cost ?? 0;
  if (typeof cost !== 'number' || !Number.isSafeInteger(cost) || cost < 0 || cost > MAX_CREDIT_DELTA) {
    throw new AppError(400, '模型积分须为允许范围内的非负整数');
  }
  if (db.prepare('SELECT 1 FROM ai_models WHERE request_model_key=? AND kind=? AND id<>?').get(key, kind, id ?? 0)) {
    throw new AppError(409, '此类型已使用该模型请求标识');
  }
  const values = [provider, model, key, label, kind, cost, enabledFlag(body.enabled, Number(old?.enabled ?? 1)), iso()];
  const result = id
    ? db
        .prepare('UPDATE ai_models SET provider_id=?,model_name=?,request_model_key=?,display_label=?,kind=?,credit_cost=?,enabled=?,updated_at=? WHERE id=?')
        .run(...values, id)
    : db
        .prepare('INSERT INTO ai_models(provider_id,model_name,request_model_key,display_label,kind,credit_cost,enabled,updated_at) VALUES(?,?,?,?,?,?,?,?)')
        .run(...values);
  return adminModels(db).find(item => item.id === (id ?? Number(result.lastInsertRowid)))!;
}

function adminRoute(db: DatabaseSync, route: string, body: Body) {
  if (route === 'GET /admin/providers') return { providers: providers(db), models: adminModels(db) };
  if (route === 'POST /admin/providers') return saveProvider(db, body);
  if (route === 'POST /admin/models') return saveModel(db, body);
  const match = /^DELETE \/admin\/(providers|models)\/([^/]+)$/.exec(route);
  if (!match) throw new AppError(404, '接口不存在');
  const sql = match[1] === 'providers' ? 'DELETE FROM ai_providers WHERE id=?' : 'DELETE FROM ai_models WHERE id=?';
  if (!db.prepare(sql).run(match[2]).changes) throw new AppError(404, '模型或渠道不存在');
  return { ok: true };
}

const maxBytes = 100 * 1024 * 1024;
const formats = new Map(Object.entries({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  txt: 'text/plain',
  md: 'text/markdown',
  json: 'application/json',
}));
const textMimes = new Set(['text/plain', 'text/markdown', 'application/json']);
const mimeAliases = new Map(Object.entries({
  'image/jpg': 'image/jpeg',
  'audio/mp3': 'audio/mpeg',
  'audio/x-wav': 'audio/wav',
  'audio/x-m4a': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  'application/ogg': 'audio/ogg',
}));
const mimeOnly = (value: string) => value.split(';')[0].trim().toLowerCase();
const mediaKind = (mime: string) => (mime === 'application/json' ? 'text' : mime.split('/')[0]);
const mediaUrl = (id: string) => '/api/tapcanvas/media/' + id;
const tooLarge = () => new AppError(413, '文件超过 100 MB');
const unsupported = () => new AppError(415, '不支持的文件类型或文件内容与格式不匹配');

type Upload = {
  mime: string;
  filename?: string;
  name?: string;
  projectId?: string;
  source?: 'upload' | 'generation';
  prompt?: string;
  vendor?: string;
  modelKey?: string;
  taskKind?: string;
  ownerNodeId?: string;
};
type Media = {
  id: string;
  user_id: string;
  project_id: string | null;
  name: string;
  mime_type: string;
  size_bytes: number;
  storage_key: string;
  created_at: string;
  updated_at: string;
  meta_json: string;
};

function detectMime(head: Buffer) {
  if (head.length < 4) return undefined;
  const bytes = head.toString('latin1', 0, Math.min(head.length, 16));
  if (head.length >= 8 && bytes.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (head.length >= 3 && bytes.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (head.length >= 6 && /^GIF8[79]a/.test(bytes)) return 'image/gif';
  if (head.length >= 12 && bytes.startsWith('RIFF') && bytes.slice(8, 12) === 'WEBP') return 'image/webp';
  if (head.length >= 12 && bytes.startsWith('RIFF') && bytes.slice(8, 12) === 'WAVE') return 'audio/wav';
  if (head.length >= 4 && bytes.startsWith('OggS')) return 'audio/ogg';
  if (head.length >= 3 && (bytes.startsWith('ID3') || (head[0] === 255 && (head[1] & 224) === 224))) return 'audio/mpeg';
  if (head.length >= 4 && bytes.startsWith('\x1a\x45\xdf\xa3')) return 'video/webm';
  if (head.length >= 12 && bytes.slice(4, 8) === 'ftyp') {
    const brand = bytes.slice(8, 12);
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (brand === 'qt  ') return 'video/quicktime';
    if (brand === 'M4A ') return 'audio/mp4';
    return 'video/mp4';
  }
  return undefined;
}

// 严格按文件头魔数校验所有二进制媒体（图片/视频/音频），禁止纯文本伪装或损坏字节通过校验。
function format(info: Upload, head: Buffer, requireBinarySignature = false) {
  const name = info.filename || info.name || '';
  if (/[/\\\x00-\x1f]/.test(name) || /\.(?:svgz?|x?html?|m?js|cjs)$/i.test(info.name || name)) throw unsupported();
  let ext = path.extname(name).slice(1).toLowerCase();
  const detected = detectMime(head);
  let mime = mimeAliases.get(info.mime) || info.mime;
  if (mime === 'application/octet-stream' || !mime) mime = detected || formats.get(ext) || '';
  if (!ext) ext = [...formats].find(([, type]) => type === mime)?.[0] || '';
  if (!formats.has(ext) || formats.get(ext) !== mime) throw unsupported();
  if (textMimes.has(mime)) {
    if (requireBinarySignature) throw unsupported();
    if (detected) throw unsupported();
  } else {
    if (!detected || detected !== mime) throw unsupported();
  }
  if (/<(?:!doctype\s+html|html|head|body|script|svg|iframe|object|embed)\b/i.test(head.toString('utf8'))) {
    throw unsupported();
  }
  return { mime, ext };
}

// 分块保留未决分隔符，不缓存整个文件。字段可以出现在文件之后。
async function* multipart(req: IncomingMessage, boundary: string, info: Upload) {
  const invalid = () => new AppError(400, '上传表单格式错误，请提供一个 file 文件');
  if (!boundary || boundary.length > 70 || /[\r\n]/.test(boundary)) throw invalid();
  const marker = Buffer.from('\r\n--' + boundary);
  let pending: Buffer = Buffer.from('\r\n');
  let state: 'boundary' | 'header' | 'body' | 'end' = 'boundary';
  let field = '';
  let foundFile = false;
  let total = 0;
  const values = new Map<string, string>();
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    total += chunk.length;
    if (total > maxBytes + 65536) throw tooLarge();
    if (state === 'end') continue;
    pending = Buffer.concat([pending, chunk]);
    while (true) {
      if (state === 'boundary') {
        if (pending.length < marker.length + 2) break;
        if (!pending.subarray(0, marker.length).equals(marker)) throw invalid();
        const suffix = pending.toString('latin1', marker.length, marker.length + 2);
        pending = pending.subarray(marker.length + 2);
        if (suffix === '--') {
          state = 'end';
          break;
        }
        if (suffix !== '\r\n') throw invalid();
        state = 'header';
      }
      if (state === 'header') {
        const end = pending.indexOf('\r\n\r\n');
        if (end > 8192 || (end < 0 && pending.length > 8192)) throw invalid();
        if (end < 0) break;
        const headers = pending.toString('utf8', 0, end);
        const disposition = /^content-disposition:\s*form-data;([^\r\n]+)/im.exec(headers)?.[1] || '';
        field = /(?:^|;)\s*name="([^"]+)"/i.exec(disposition)?.[1] || '';
        if (!field) throw invalid();
        if (field === 'file') {
          if (foundFile) throw invalid();
          foundFile = true;
          info.filename = /(?:^|;)\s*filename="([^"]*)"/i.exec(disposition)?.[1];
          info.mime = mimeOnly(/^content-type:[ \t]*([^\r\n]+)/im.exec(headers)?.[1] || 'application/octet-stream');
        }
        pending = pending.subarray(end + 4);
        state = 'body';
      }
      let index = pending.indexOf(marker);
      while (index >= 0) {
        if (pending.length < index + marker.length + 2) {
          index = -1;
          break;
        }
        const suffix = pending.toString('latin1', index + marker.length, index + marker.length + 2);
        if (suffix === '--' || suffix === '\r\n') break;
        index = pending.indexOf(marker, index + 1);
      }
      if (field !== 'file') {
        if ((index < 0 ? pending.length : index) > 16_384) throw invalid();
        if (index < 0) break;
        values.set(field, pending.toString('utf8', 0, index).trim());
      } else {
        const count = index < 0 ? pending.length - marker.length - 1 : index;
        if (count > 0) {
          yield pending.subarray(0, count);
          pending = pending.subarray(count);
        }
        if (index < 0) break;
        index = 0;
      }
      pending = pending.subarray(index);
      state = 'boundary';
    }
  }
  if (state !== 'end' || !foundFile) throw invalid();
  info.name = values.get('name') || info.name;
  info.projectId = values.get('projectId') || info.projectId;
  info.prompt = values.get('prompt') || info.prompt;
  info.vendor = values.get('vendor') || info.vendor;
  info.modelKey = values.get('modelKey') || info.modelKey;
  info.taskKind = values.get('taskKind') || info.taskKind;
  info.ownerNodeId = values.get('ownerNodeId') || values.get('nodeId') || info.ownerNodeId;
}

const PNG_IEND = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
const ISO_BOX_TYPES = new Set(['moov', 'mdat', 'free', 'wide', 'meta', 'skip', 'uuid', 'pdin', 'styp', 'moof', 'sidx']);

// 深度校验模型生成的二进制媒体最小有效容器结构，拒绝仅有魔数头部或截断损坏的伪造文件。
async function verifyMediaStructure(mime: string, filePath: string, size: number, head: Buffer) {
  const fh = await open(filePath, 'r');
  try {
    const readSlice = async (offset: number, length: number) => {
      const clamped = Math.max(0, Math.min(length, size - offset));
      const buf = Buffer.alloc(clamped);
      if (clamped === 0) return buf;
      const { bytesRead } = await fh.read(buf, 0, clamped, offset);
      return buf.subarray(0, bytesRead);
    };

    if (mime === 'image/png') {
      if (size < 57 || head.length < 33) throw unsupported();
      if (head.readUInt32BE(8) !== 13 || head.toString('latin1', 12, 16) !== 'IHDR') throw unsupported();
      const width = head.readUInt32BE(16);
      const height = head.readUInt32BE(20);
      if (!width || !height || width > 32768 || height > 32768) throw unsupported();
      const tail = await readSlice(size - 12, 12);
      if (!tail.equals(PNG_IEND)) throw unsupported();
      const probe = size <= 65536 ? await readSlice(0, size) : head;
      if (!probe.includes(Buffer.from('IDAT'))) throw unsupported();
      return;
    }

    if (mime === 'image/jpeg') {
      if (size < 100 || head.length < 20) throw unsupported();
      const tail = await readSlice(size - 2, 2);
      if (tail[0] !== 0xff || tail[1] !== 0xd9) throw unsupported();
      const probe = size <= 65536 ? await readSlice(0, size) : head;
      let hasSofOrSos = false;
      for (let i = 2; i < probe.length - 1; i++) {
        if (probe[i] === 0xff && (probe[i + 1] === 0xda || (probe[i + 1] >= 0xc0 && probe[i + 1] <= 0xc3))) {
          hasSofOrSos = true;
          break;
        }
      }
      if (!hasSofOrSos) throw unsupported();
      return;
    }

    if (mime === 'image/gif') {
      if (size < 26 || head.length < 14) throw unsupported();
      const width = head.readUInt16LE(6);
      const height = head.readUInt16LE(8);
      if (!width || !height) throw unsupported();
      const tail = await readSlice(size - 1, 1);
      if (tail[0] !== 0x3b) throw unsupported();
      const probe = size <= 65536 ? await readSlice(13, size - 14) : head.subarray(13);
      if (!probe.includes(0x2c)) throw unsupported();
      return;
    }

    if (mime === 'image/webp') {
      if (size < 28 || head.length < 20) throw unsupported();
      if (head.readUInt32LE(4) + 8 !== size) throw unsupported();
      const chunk = head.toString('latin1', 12, 16);
      if (chunk !== 'VP8 ' && chunk !== 'VP8L' && chunk !== 'VP8X') throw unsupported();
      return;
    }

    if (mime === 'image/avif' || mime === 'video/mp4' || mime === 'video/quicktime') {
      if (size < 32 || head.length < 16) throw unsupported();
      const ftypSize = head.readUInt32BE(0);
      if (ftypSize < 16 || ftypSize >= size - 7) throw unsupported();
      const nextHeader = await readSlice(ftypSize, 8);
      if (nextHeader.length < 8) throw unsupported();
      const nextSize = nextHeader.readUInt32BE(0);
      const nextType = nextHeader.toString('latin1', 4, 8);
      if (!ISO_BOX_TYPES.has(nextType)) throw unsupported();
      if (nextSize !== 0 && nextSize !== 1 && (nextSize < 8 || ftypSize + nextSize > size)) throw unsupported();
      return;
    }

    if (mime === 'video/webm') {
      if (size < 32 || head.length < 16) throw unsupported();
      const hasDocType = head.includes(Buffer.from('webm')) || head.includes(Buffer.from([0x18, 0x53, 0x80, 0x67]));
      if (!hasDocType) throw unsupported();
    }
  } finally {
    await fh.close();
  }
}

async function stageMedia(
  dir: string,
  userId: string,
  source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  info: Upload,
  signal?: AbortSignal,
  requireBinarySignature = false,
): Promise<Media> {
  mkdirSync(dir, { recursive: true });
  const id = randomUUID();
  const temp = path.join(dir, id + '.part');
  let size = 0;
  let head: Buffer = Buffer.alloc(0);
  async function* limited() {
    for await (const chunk of source) {
      size += chunk.length;
      if (size > maxBytes) throw tooLarge();
      if (head.length < 4096) head = Buffer.concat([head, chunk.subarray(0, 4096 - head.length)]);
      yield chunk;
    }
  }
  try {
    await pipeline(limited(), createWriteStream(temp, { flags: 'wx', mode: 0o600 }), { signal });
    if (!size) throw new AppError(400, '不能上传空文件');
    const { mime, ext } = format(info, head, requireBinarySignature);
    if (requireBinarySignature) {
      await verifyMediaStructure(mime, temp, size, head);
    }
    const key = id + '.' + ext;
    renameSync(temp, path.join(dir, key));
    const now = iso();
    const meta: Record<string, unknown> = {
      source: info.source ?? 'upload',
      mediaKind: mediaKind(mime),
      originalName: info.filename || info.name || key,
      size,
      ...(info.prompt ? { prompt: info.prompt } : {}),
      ...(info.vendor ? { vendor: info.vendor } : {}),
      ...(info.modelKey ? { modelKey: info.modelKey } : {}),
      ...(info.taskKind ? { taskKind: info.taskKind } : {}),
      ...(info.ownerNodeId ? { ownerNodeId: info.ownerNodeId, nodeId: info.ownerNodeId } : {}),
    };
    return {
      id,
      user_id: userId,
      project_id: info.projectId || null,
      name: info.name || info.filename || key,
      mime_type: mime,
      size_bytes: size,
      storage_key: key,
      created_at: now,
      updated_at: now,
      meta_json: JSON.stringify(meta),
    };
  } finally {
    rmSync(temp, { force: true });
  }
}

function insertMedia(db: DatabaseSync, row: Media) {
  db.prepare('INSERT INTO canvas_media(id,user_id,project_id,name,mime_type,size_bytes,storage_key,meta_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(
      row.id,
      row.user_id,
      row.project_id,
      row.name,
      row.mime_type,
      row.size_bytes,
      row.storage_key,
      row.meta_json,
      row.created_at,
      row.updated_at,
    );
}

function persistMedia(db: DatabaseSync, dir: string, row: Media, workspaceAsset?: Body) {
  try {
    runInTransaction(db, () => {
      if (row.project_id) project(db, row.user_id, row.project_id);
      insertMedia(db, row);
      if (workspaceAsset) handleWorkspace(db, row.user_id, 'POST', '/api/assets', workspaceAsset);
    });
    return assetDto(row);
  } catch (error) {
    rmSync(path.join(dir, row.storage_key), { force: true });
    throw error;
  }
}

function parseMeta(raw: string): Body {
  try {
    const parsed = JSON.parse(raw);
    return object(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function assetDto(row: Media) {
  const mKind = mediaKind(row.mime_type);
  const meta = parseMeta(row.meta_json);
  const url = mediaUrl(row.id);
  const sourceKind =
    meta.source === 'generation' ? 'generation' : meta.source === 'upload' ? 'upload' : mKind;
  return {
    id: row.id,
    name: row.name,
    userId: row.user_id,
    projectId: row.project_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    data: {
      kind: sourceKind,
      type: mKind,
      url,
      ...(mKind === 'image' ? { imageUrl: url } : {}),
      ...(mKind === 'video' ? { videoUrl: url } : {}),
      ...(mKind === 'audio' ? { audioUrl: url } : {}),
      mimeType: row.mime_type,
      sizeBytes: row.size_bytes,
      size: row.size_bytes,
      originalName: typeof meta.originalName === 'string' ? meta.originalName : row.name,
      ...(typeof meta.prompt === 'string' ? { prompt: meta.prompt } : {}),
      ...(typeof meta.vendor === 'string' ? { vendor: meta.vendor } : {}),
      ...(typeof meta.modelKey === 'string' ? { modelKey: meta.modelKey } : {}),
      ...(typeof meta.taskKind === 'string' ? { taskKind: meta.taskKind } : {}),
      ...(typeof meta.ownerNodeId === 'string'
        ? { ownerNodeId: meta.ownerNodeId, nodeId: meta.ownerNodeId }
        : typeof meta.nodeId === 'string'
          ? { ownerNodeId: meta.nodeId, nodeId: meta.nodeId }
          : {}),
    },
  };
}

async function uploadMedia(db: DatabaseSync, dir: string, req: IncomingMessage, query: URLSearchParams, userId: string) {
  const type = req.headers['content-type'] || 'application/octet-stream';
  const info: Upload = {
    mime: mimeOnly(type),
    filename: string(req.headers['x-file-name']),
    name: string(query.get('name')),
    projectId: string(query.get('projectId')),
    ownerNodeId: string(query.get('ownerNodeId') || query.get('nodeId')),
    source: 'upload',
  };
  const form = info.mime === 'multipart/form-data';
  try {
    if (Number(req.headers['content-length']) > maxBytes + (form ? 65536 : 0)) throw tooLarge();
    const boundary = /;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(type);
    const input = form
      ? multipart(req, boundary?.[1] || boundary?.[2] || '', info)
      : req.iterator({ destroyOnReturn: false });
    return persistMedia(db, dir, await stageMedia(dir, userId, input, info));
  } catch (error) {
    req.resume();
    throw error;
  }
}

function getMedia(db: DatabaseSync, userId: string, id: string, status = 404) {
  const row = db.prepare('SELECT * FROM canvas_media WHERE id=? AND user_id=?').get(id, userId) as Media | undefined;
  if (!row) throw new AppError(status, '媒体不存在或无权访问');
  return row;
}

function localMediaId(url: string) {
  const id = /^\/api\/tapcanvas\/media\/([\w-]+)$/.exec(url)?.[1];
  if (!id) throw new AppError(400, '仅支持本站个人媒体');
  return id;
}

function mediaFile(dir: string, row: Media) {
  if (path.basename(row.storage_key) !== row.storage_key) throw new AppError(403, '媒体路径无效');
  const file = safeFile(dir, row.storage_key);
  if (!file || path.basename(file) !== row.storage_key) throw new AppError(404, '媒体文件不存在');
  return file;
}

function rangeOf(value: string, size: number, res: ServerResponse) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (match && (match[1] || match[2])) {
    const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    if (start <= end && start < size) return { start, end };
  }
  res.setHeader('Content-Range', 'bytes */' + size);
  throw new AppError(416, '请求范围无效');
}

async function streamMedia(
  db: DatabaseSync,
  dir: string,
  req: IncomingMessage,
  res: ServerResponse,
  drain: Drain,
  route: string,
  query: URLSearchParams,
  userId: string,
) {
  const download = route === 'GET /public/asset-download';
  const url = query.get('url');
  const id = download
    ? url != null
      ? localMediaId(url)
      : required(query.get('assetId'), '媒体编号')
    : route.slice('GET /media/'.length);
  const row = getMedia(db, userId, id, download ? 403 : 404);
  const file = mediaFile(dir, row);
  const size = statSync(file).size;
  res.setHeader('Accept-Ranges', 'bytes');
  const range = req.headers.range ? rangeOf(req.headers.range, size, res) : undefined;
  if (range) {
    res.statusCode = 206;
    res.setHeader('Content-Range', 'bytes ' + range.start + '-' + range.end + '/' + size);
  }
  if (download) {
    res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(Buffer.from(row.name).toString()));
  }
  // 个人私有媒体禁止跨会话复用浏览器缓存，杜绝同浏览器换号读取上一账号缓存字节
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Vary', 'Cookie');
  res.setHeader('Content-Type', row.mime_type);
  res.setHeader('Content-Length', range ? range.end - range.start + 1 : size);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  drain.track(res, true);
  await pipeline(createReadStream(file, range), res);
}

function materialDto(row: Media) {
  const media = assetDto(row);
  const meta = parseMeta(row.meta_json);
  const kind = (typeof meta.kind === 'string' && meta.kind) || media.data.type;
  const nestedData = object(meta.data) ? meta.data : {};
  const data: Body = { ...nestedData, url: media.data.url };
  if (media.data.type === 'image') data.imageUrl = media.data.url;
  if (media.data.type === 'video') data.videoUrl = media.data.url;
  const latestVersion = {
    id: row.id,
    projectId: row.project_id,
    assetId: row.id,
    version: 1,
    data,
    note: typeof meta.note === 'string' ? meta.note : null,
    createdAt: media.createdAt,
  };
  return {
    id: row.id,
    name: media.name,
    projectId: media.projectId,
    scope: 'personal',
    kind,
    ...(typeof meta.folderId === 'string' ? { folderId: meta.folderId } : {}),
    ...(typeof meta.favorite === 'boolean' ? { favorite: meta.favorite } : {}),
    currentVersion: 1,
    latestVersion,
    createdAt: media.createdAt,
    updatedAt: media.updatedAt,
  };
}

function listAssets(db: DatabaseSync, userId: string, query: URLSearchParams, materials: boolean) {
  const projectId = query.get('projectId') || null;
  if (projectId) project(db, userId, projectId);
  const rows = db
    .prepare('SELECT * FROM canvas_media WHERE user_id=? AND (? IS NULL OR project_id=?) ORDER BY updated_at DESC,rowid DESC')
    .all(userId, projectId, projectId) as Media[];
  const kind = query.get('kind');
  if (materials) return rows.map(materialDto).filter(item => !kind || item.kind === kind);
  const items = rows
    .map(assetDto)
    .filter(item => !kind || item.data.kind === kind || item.data.type === kind);
  return { items, cursor: null };
}

const categories = new Map<string, AssetCategory>([
  ['character', '人设'],
  ['ensemble', '人设'],
  ['scene', '场景'],
  ['prop', '道具'],
  ['pose', '站位'],
  ['voice', '音频'],
]);

async function saveMaterial(db: DatabaseSync, dir: string, userId: string, body: Body) {
  const data = object(body.initialData) ? body.initialData : object(body.data) ? body.data : {};
  const url = string(data.imageUrl ?? data.url ?? data.videoUrl ?? data.audioUrl ?? body.url);
  const assetId = url ? localMediaId(url) : string(body.assetId ?? data.assetId);
  const projectId = string(body.projectId);
  if (projectId) project(db, userId, projectId);
  const name = string(body.name, '未命名素材');
  const kind = string(body.kind);
  const note = string(body.note);
  const category = categories.get(kind);
  let preview: string | undefined;
  const description = string(data.description ?? data.content, note);
  let row: Media;
  if (assetId) {
    const original = getMedia(db, userId, assetId);
    const id = randomUUID();
    const key = id + path.extname(original.storage_key);
    const source = mediaFile(dir, original);
    if (category && original.size_bytes <= 1024 * 1024 && ['image/png', 'image/jpeg', 'image/webp'].includes(original.mime_type)) {
      preview = 'data:' + original.mime_type + ';base64,' + (await readFile(source, 'base64'));
    }
    await copyFile(source, path.join(dir, key));
    row = { ...original, id, project_id: projectId || null, name, storage_key: key, created_at: iso(), updated_at: iso() };
  } else {
    const text = required(data.content ?? data.text, '素材内容或本站媒体地址');
    row = await stageMedia(dir, userId, [Buffer.from(text)], { name, filename: 'material.txt', mime: 'text/plain', projectId });
  }
  row.meta_json = JSON.stringify({
    ...parseMeta(row.meta_json),
    kind: kind || mediaKind(row.mime_type),
    note,
    data,
  });
  persistMedia(db, dir, row, category ? { name, category, description, preview } : undefined);
  const asset = materialDto(row);
  return { asset, version: asset.latestVersion };
}

// 原地更新素材名称、分类、收藏、文本内容与备注，保持媒体 ID 与 URL 不变，绝不破坏已有画布或快照引用。
async function updateMaterial(db: DatabaseSync, dir: string, userId: string, id: string, body: Body) {
  let textFileToUpdate: { file: string; content: string; bytes: number } | null = null;
  const updated = runInTransaction(db, () => {
    const row = getMedia(db, userId, id);
    const name = string(body.name, row.name);
    const meta = parseMeta(row.meta_json);
    if (typeof body.note === 'string') meta.note = body.note.trim();
    if (typeof body.kind === 'string' && body.kind.trim()) {
      meta.kind = body.kind.trim();
    }
    if (body.folderId === null) {
      delete meta.folderId;
    } else if (typeof body.folderId === 'string' && body.folderId.trim()) {
      meta.folderId = body.folderId.trim();
    }
    if (typeof body.favorite === 'boolean') {
      meta.favorite = body.favorite;
    }
    let nextProjectId = row.project_id;
    if (body.projectId === null) {
      nextProjectId = null;
    } else if (typeof body.projectId === 'string' && body.projectId.trim()) {
      project(db, userId, body.projectId.trim());
      nextProjectId = body.projectId.trim();
    }
    const existingData = object(meta.data) ? meta.data : {};
    const patchData = object(body.data) ? body.data : object(body.initialData) ? body.initialData : null;
    if (patchData) {
      const mergedData: Body = { ...existingData, ...patchData };
      if (typeof patchData.favorite === 'boolean') meta.favorite = patchData.favorite;
      meta.data = mergedData;
      if (row.mime_type === 'text/plain' && typeof mergedData.content === 'string') {
        const buf = Buffer.from(mergedData.content, 'utf8');
        if (buf.length > maxBytes) throw tooLarge();
        textFileToUpdate = { file: mediaFile(dir, row), content: mergedData.content, bytes: buf.length };
      }
    }
    const updatedAt = iso();
    db.prepare('UPDATE canvas_media SET name=?, project_id=?, size_bytes=?, meta_json=?, updated_at=? WHERE id=? AND user_id=?')
      .run(name, nextProjectId, textFileToUpdate ? textFileToUpdate.bytes : row.size_bytes, JSON.stringify(meta), updatedAt, id, userId);
    return materialDto(getMedia(db, userId, id));
  });
  if (textFileToUpdate) {
    const pending = textFileToUpdate as { file: string; content: string; bytes: number };
    await writeFile(pending.file, pending.content, 'utf8');
  }
  return updated;
}

function deleteAsset(db: DatabaseSync, dir: string, userId: string, id: string) {
  return runInTransaction(db, () => {
    const row = getMedia(db, userId, id);
    const file = mediaFile(dir, row);
    db.prepare('DELETE FROM canvas_media WHERE id=? AND user_id=?').run(id, userId);
    rmSync(file, { force: true });
    return { ok: true };
  });
}

const missingProvider = () =>
  new AppError(
    400,
    '尚未配置可用模型渠道，请联系主管理员在右上角「管理后台」接入渠道并配置模型',
    { code: 'model_provider_not_configured' },
  );

// 所有用户（含员工）统一走主管理员配置并启用的平台渠道与积分扣费体系，禁止通过自备密钥绕过平台积分。
function resolveChannel(db: DatabaseSync, kind: Kind, key: string) {
  const channel = db
    .prepare(
      'SELECT ' +
        modelFields +
        ',p.name AS providerName,p.protocol,p.base_url AS baseUrl,p.api_key AS apiKey' +
        enabledChannels +
        " AND m.kind=? AND (?='' OR m.request_model_key=? OR m.model_name=?) AND (p.protocol='comfyui' OR p.api_key<>'')" +
        ' ORDER BY m.request_model_key=? DESC,m.id LIMIT 1',
    )
    .get(kind, key, key, key, key) as Channel | undefined;
  if (!channel) throw missingProvider();
  return channel;
}
type ResolvedChannel = ReturnType<typeof resolveChannel>;

const taskKinds = new Map<string, Kind>([
  ['chat', 'text'],
  ['prompt_refine', 'text'],
  ['image_to_prompt', 'text'],
  ['text_to_image', 'image'],
  ['image_edit', 'image'],
  ['image_remove_bg', 'image'],
  ['image_to_video', 'video'],
  ['text_to_video', 'video'],
  ['video_enhance', 'video'],
  ['video_edit', 'video'],
]);

const upstreamFailure = () => new AppError(502, '模型接口未返回可用结果，请检查渠道配置或稍后重试');
const taskTimeout = 180_000;

const reservedV4 = new BlockList();
const reservedV6 = new BlockList();
for (const subnet of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.168.0.0/16', '198.18.0.0/15',
  '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3', '::/3', '4000::/2', '8000::/1',
  '2001::/32', '2001:db8::/32', '2002::/16',
]) {
  const [address, prefix] = subnet.split('/');
  if (isIP(address) === 6) reservedV6.addSubnet(address, Number(prefix), 'ipv6');
  else reservedV4.addSubnet(address, Number(prefix), 'ipv4');
}

function assertPublic(address: string) {
  const blocked = isIP(address) === 6 ? reservedV6.check(address, 'ipv6') : reservedV4.check(address, 'ipv4');
  if (blocked) throw new AppError(502, '模型返回了不允许的媒体地址');
}

async function fetchOutput(src: string, signal: AbortSignal, mock?: typeof fetch) {
  const url = URL.parse(src);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw upstreamFailure();
  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) throw upstreamFailure();
  if (isIP(hostname)) assertPublic(hostname);
  if (mock) {
    const response = await mock(url.href, { signal, redirect: 'error' });
    if (!response.ok || !response.body) throw upstreamFailure();
    return { mime: response.headers.get('content-type') || '', source: response.body };
  }
  const { address, family } = await lookup(hostname);
  assertPublic(address);
  signal.throwIfAborted();
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    request(url, { signal, agent: false, family, lookup: (_name, _opts, callback) => callback(null, address, family) }, resolve)
      .on('error', reject)
      .end();
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw upstreamFailure();
  }
  const rawMime = response.headers['content-type'];
  return { mime: Array.isArray(rawMime) ? (rawMime[0] || '') : (rawMime || ''), source: response };
}

async function stageOutput(
  dir: string,
  userId: string,
  projectId: string,
  kind: Kind,
  item: Body,
  meta: { prompt: string; modelKey: string; taskKind: string; ownerNodeId?: string },
  signal: AbortSignal,
  mock?: typeof fetch,
) {
  const url = string(item.url ?? item.video_url ?? item.image_url);
  const encoded = string(item.b64_json);
  const baseInfo: Upload = {
    projectId,
    mime: '',
    source: 'generation',
    vendor,
    prompt: meta.prompt,
    modelKey: meta.modelKey,
    taskKind: meta.taskKind,
    ownerNodeId: meta.ownerNodeId,
  };
  if (encoded) {
    if (encoded.length > Math.ceil(maxBytes / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw upstreamFailure();
    const bytes = Buffer.from(encoded, 'base64');
    if (!bytes.length) throw upstreamFailure();
    const detected = detectMime(bytes);
    if (!detected || mediaKind(detected) !== kind) throw upstreamFailure();
    return stageMedia(dir, userId, [bytes], { ...baseInfo, mime: detected }, signal, true);
  }
  if (!url) throw upstreamFailure();
  const output = await fetchOutput(url, signal, mock);
  const mime = mimeOnly(output.mime);
  return stageMedia(dir, userId, output.source, { ...baseInfo, mime }, signal, true);
}

async function resolveImageRef(db: DatabaseSync, dir: string, userId: string, raw: string, sizeCounter: { bytes: number }) {
  const trimmed = raw.trim();
  if (!trimmed) throw new AppError(400, '参考图地址无效');
  if (/^data:image\/(png|jpeg|webp|gif|avif);base64,/i.test(trimmed)) {
    return trimmed;
  }
  let id = '';
  if (trimmed.startsWith('/api/tapcanvas/media/')) {
    id = localMediaId(trimmed);
  } else if (/^https?:\/\//i.test(trimmed)) {
    const parsed = URL.parse(trimmed);
    if (!parsed || parsed.username || parsed.password) throw new AppError(400, '参考图地址无效');
    if (parsed.pathname.startsWith('/api/tapcanvas/media/')) {
      // 同源或任意完整 URL 指向本站私有媒体路径时，必须强制走当前用户归属校验
      id = localMediaId(parsed.pathname);
    } else {
      const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
      if (host === 'localhost' || host.endsWith('.localhost')) throw new AppError(400, '不允许使用本机地址作为参考图');
      if (isIP(host)) assertPublic(host);
      return trimmed;
    }
  } else if (/^[\w-]+$/.test(trimmed)) {
    id = trimmed;
  }
  if (!id) throw new AppError(400, '参考图仅支持本站个人媒体或有效图片链接');
  const row = getMedia(db, userId, id);
  if (mediaKind(row.mime_type) !== 'image') throw new AppError(400, '参考素材须为图片');
  sizeCounter.bytes += row.size_bytes;
  if (sizeCounter.bytes > maxBytes) throw tooLarge();
  return 'data:' + row.mime_type + ';base64,' + (await readFile(mediaFile(dir, row), 'base64'));
}

type ResolvedMediaInputs = {
  referenceImages: string[];
  firstFrame?: string;
  lastFrame?: string;
  mask?: string;
};

// 完整提取并校验所有前端参考图、首尾帧、assetInputs 与蒙版，扣费前先验证归属与存在性。
async function resolveMediaInputs(
  db: DatabaseSync,
  dir: string,
  userId: string,
  request: Body,
  extras: Body,
  taskKind: string,
): Promise<ResolvedMediaInputs> {
  const counter = { bytes: 0 };
  const references: string[] = [];

  if (extras.referenceImages != null) {
    if (!Array.isArray(extras.referenceImages)) throw new AppError(400, '参考图须为列表');
    for (const item of extras.referenceImages) {
      const url = required(object(item) ? (item.url ?? item.assetId) : item, '参考图');
      references.push(await resolveImageRef(db, dir, userId, url, counter));
    }
  }
  if (Array.isArray(request.referenceImages)) {
    for (const item of request.referenceImages) {
      const url = required(object(item) ? (item.url ?? item.assetId) : item, '参考图');
      references.push(await resolveImageRef(db, dir, userId, url, counter));
    }
  }
  let firstFrame: string | undefined;
  let lastFrame: string | undefined;
  let mask: string | undefined;

  const rawFirst = string(extras.firstFrameUrl ?? extras.firstFrameAssetId ?? request.firstFrameUrl);
  if (rawFirst) firstFrame = await resolveImageRef(db, dir, userId, rawFirst, counter);

  const rawLast = string(extras.lastFrameUrl ?? extras.lastFrameAssetId ?? request.lastFrameUrl);
  if (rawLast) lastFrame = await resolveImageRef(db, dir, userId, rawLast, counter);

  if (Array.isArray(extras.assetInputs)) {
    for (const entry of extras.assetInputs) {
      if (!object(entry)) continue;
      const role = string(entry.role).toLowerCase();
      const ref = string(entry.url ?? entry.assetId);
      if (!ref) continue;
      const resolved = await resolveImageRef(db, dir, userId, ref, counter);
      if (role === 'first_frame' || role === 'firstframe') firstFrame = firstFrame ?? resolved;
      else if (role === 'last_frame' || role === 'lastframe') lastFrame = lastFrame ?? resolved;
      else if (role === 'mask') mask = mask ?? resolved;
      else references.push(resolved);
    }
  }

  const rawMask = string(extras.maskUrl ?? extras.maskData ?? extras.mask);
  if (rawMask) mask = await resolveImageRef(db, dir, userId, rawMask, counter);

  if ((taskKind === 'image_edit' || taskKind === 'image_remove_bg') && !references.length && !firstFrame) {
    throw new AppError(400, '图像编辑或抠图任务必须提供有效的参考原图');
  }
  if (taskKind === 'image_to_video' && !firstFrame && !references.length) {
    throw new AppError(400, '图生视频任务必须提供首帧图或参考图');
  }

  return { referenceImages: references, firstFrame, lastFrame, mask };
}

function resolveProjectContext(db: DatabaseSync, userId: string, body: Body, request: Body, extras: Body): {
  projectId: string;
  ownerNodeId?: string;
} {
  const genCtx = object(extras.generationContext) ? extras.generationContext : {};
  const candidates = [
    string(request.projectId),
    string(extras.projectId),
    string(body.projectId),
    string(genCtx.projectId),
  ].filter(Boolean);
  const unique = [...new Set(candidates)];
  if (unique.length > 1) {
    throw new AppError(400, '请求中的项目归属参数不一致');
  }
  let projectId = unique[0] ?? '';
  if (projectId) project(db, userId, projectId);
  const flowId = string(genCtx.flowId ?? extras.flowId ?? request.flowId ?? body.flowId);
  if (flowId) {
    const flowRow = getFlow(db, userId, flowId);
    if (projectId && flowRow.projectId !== projectId) {
      throw new AppError(400, '请求中的画布与项目归属不一致');
    }
    if (!projectId) projectId = flowRow.projectId;
  }
  const ownerNodeId =
    string(
      genCtx.ownerNodeId ??
      genCtx.nodeId ??
      extras.ownerNodeId ??
      extras.nodeId ??
      request.ownerNodeId ??
      request.nodeId,
    ) || undefined;
  return { projectId, ownerNodeId };
}

function parseAspectRatio(raw: unknown): string | undefined {
  const value = string(raw);
  if (!value) return undefined;
  if (!/^\d{1,2}:\d{1,2}$/.test(value)) {
    throw new AppError(400, '画幅比例格式无效，例如 16:9 或 9:16');
  }
  const [w, h] = value.split(':').map(Number);
  if (!w || !h) throw new AppError(400, '画幅比例数值须大于 0');
  return value;
}

function parseResolution(raw: unknown, allowTier = true): string | undefined {
  const value = string(raw);
  if (!value) return undefined;
  const pattern = allowTier
    ? /^(360p|480p|540p|720p|1080p|1k|2k|4k|\d{2,4}x\d{2,4})$/i
    : /^\d{2,4}x\d{2,4}$/i;
  if (!pattern.test(value)) {
    throw new AppError(400, '分辨率或尺寸参数格式无效');
  }
  return value;
}

function taskPayload(request: Body, extras: Body, body: Body, kind: Kind, inputs: ResolvedMediaInputs) {
  const prompt = string(request.prompt ?? body.prompt);
  if (kind === 'text') {
    const systemPrompt = string(request.systemPrompt ?? extras.systemPrompt ?? body.systemPrompt);
    const messages: unknown[] = [];
    if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
    const history = Array.isArray(request.messages)
      ? request.messages
      : Array.isArray(body.messages)
        ? body.messages
        : [];
    for (const item of history.slice(-16)) {
      if (!object(item)) continue;
      const role = string(item.role);
      const contentText = string(item.content);
      if ((role === 'user' || role === 'assistant') && contentText) {
        messages.push({ role, content: contentText });
      }
    }
    if (prompt || inputs.referenceImages.length || !messages.some(item => object(item) && item.role === 'user')) {
      const content = inputs.referenceImages.length
        ? [{ type: 'text', text: prompt }, ...inputs.referenceImages.map(url => ({ type: 'image_url', image_url: { url } }))]
        : prompt;
      messages.push({ role: 'user', content });
    }
    return { messages, stream: false };
  }
  if (kind === 'video') {
    const rawDuration = extras.durationSeconds ?? extras.duration ?? request.duration;
    let duration: number | undefined;
    if (rawDuration !== undefined && rawDuration !== null && rawDuration !== '') {
      const parsed = typeof rawDuration === 'number' ? rawDuration : Number(rawDuration);
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > 60) {
        throw new AppError(400, '视频时长须在 1 到 60 秒之间');
      }
      duration = parsed;
    }
    const aspectRatio = parseAspectRatio(extras.aspectRatio ?? extras.aspect_ratio ?? request.aspectRatio);
    const resolution = parseResolution(extras.resolution ?? extras.videoResolution, true);
    const size = parseResolution(extras.size ?? request.size, false);
    const primaryFrame = inputs.firstFrame || inputs.referenceImages[0];
    return {
      prompt,
      ...(duration != null ? { duration } : {}),
      ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
      ...(resolution ? { resolution } : {}),
      ...(size ? { size } : {}),
      ...(primaryFrame ? { image: primaryFrame } : {}),
      ...(inputs.firstFrame ? { first_frame_image: inputs.firstFrame } : {}),
      ...(inputs.lastFrame ? { last_frame_image: inputs.lastFrame } : {}),
      ...(inputs.referenceImages.length ? { reference_images: inputs.referenceImages } : {}),
    };
  }
  const size =
    parseResolution(extras.size ?? extras.imageSize, true) ||
    (Number.isSafeInteger(request.width) && Number.isSafeInteger(request.height) && Number(request.width) > 0 && Number(request.height) > 0
      ? String(request.width) + 'x' + String(request.height)
      : undefined);
  const resolution = parseResolution(extras.resolution ?? extras.imageResolution, true);
  const aspectRatio = parseAspectRatio(extras.aspectRatio ?? extras.aspect_ratio ?? request.aspectRatio);
  const primaryImage = inputs.firstFrame || inputs.referenceImages[0];
  return {
    prompt,
    ...(size ? { size } : {}),
    ...(resolution ? { resolution } : {}),
    ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
    ...(request.seed != null ? { seed: request.seed } : {}),
    ...(request.negativePrompt ? { negative_prompt: request.negativePrompt } : {}),
    ...(primaryImage ? { image: primaryImage } : {}),
    ...(inputs.mask ? { mask: inputs.mask } : {}),
    ...(inputs.referenceImages.length ? { reference_images: inputs.referenceImages } : {}),
  };
}

type Task = { id: string; userId: string; kind: string; cost: number; modelKey: string; prompt: string; ownerNodeId?: string };
const vendor = 'mysticforge';

function beginTask(
  db: DatabaseSync,
  task: Task,
  channel: ResolvedChannel,
  projectId: string,
  clientTaskKey: string | null,
): { created: boolean; receipt: Body } {
  const { id, userId, kind, cost, prompt } = task;
  try {
    return runInTransaction(db, () => {
      if (projectId) project(db, userId, projectId);
      // 按用户 + 稳定客户端操作号幂等去重，504 或重试绝不重复创建任务和重复扣分
      if (clientTaskKey) {
        const existing = db
          .prepare('SELECT id FROM canvas_tasks WHERE user_id=? AND client_task_key=?')
          .get(userId, clientTaskKey) as { id: string } | undefined;
        if (existing) {
          return { created: false, receipt: taskResult(db, userId, existing.id) };
        }
      }
      const creditsBalance = cost
        ? applyCreditChange(db, {
            userId,
            delta: -cost,
            bizType: 'consume',
            idempotencyKey: 'canvas_task:' + id,
            refId: id,
            note: '画布生成 · ' + channel.displayLabel,
          }).balance
        : getUser(db, userId).credits;
      const now = iso();
      db.prepare(
        "INSERT INTO canvas_tasks(id,user_id,project_id,client_task_key,kind,model_key,prompt,status,credit_cost,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'running',?,?,?)",
      ).run(id, userId, projectId || null, clientTaskKey, kind, channel.requestModelKey, prompt, cost, now, now);
      return {
        created: true,
        receipt: {
          vendor,
          creditsBalance,
          result: { id, kind, status: 'running', assets: [], raw: { creditsBalance } },
        },
      };
    });
  } catch (error) {
    if (error instanceof InsufficientCreditsError) throw new AppError(402, '积分不足，本次生成需要 ' + cost + ' 积分');
    throw error;
  }
}

function failTask(db: DatabaseSync, task: Task, message: string) {
  const { id, userId, cost } = task;
  try {
    runInTransaction(db, () => {
      const failed = db
        .prepare("UPDATE canvas_tasks SET status='failed',error_message=?,updated_at=? WHERE id=? AND user_id=? AND status IN ('queued','running')")
        .run(message, iso(), id, userId);
      if (failed.changes && cost) {
        applyCreditChange(db, {
          userId,
          delta: cost,
          bizType: 'refund',
          idempotencyKey: 'refund:canvas_task:' + id,
          refId: id,
          note: '画布任务失败退还积分',
        });
      }
    });
  } catch {
    console.error('画布任务结算失败，将在超时检查时重试', id);
  }
}

function taskResult(db: DatabaseSync, userId: string, id: string) {
  const row = db
    .prepare('SELECT id,kind,status,result_json,error_message FROM canvas_tasks WHERE id=? AND user_id=?')
    .get(id, userId);
  if (!row) throw new AppError(404, '任务不存在');
  const creditsBalance = getUser(db, userId).credits;
  const result = row.result_json
    ? JSON.parse(String(row.result_json))
    : {
        id,
        kind: row.kind,
        status: row.status,
        assets: [],
        ...(row.error_message ? { error: row.error_message } : {}),
        raw: { creditsBalance, ...(row.error_message ? { error: row.error_message, message: row.error_message } : {}) },
      };
  if (result && typeof result === 'object' && object(result.raw)) {
    result.raw = { ...result.raw, creditsBalance };
  }
  return { vendor, result, creditsBalance };
}

function pendingTasks(db: DatabaseSync, userId: string) {
  return db
    .prepare("SELECT id,kind,status,created_at FROM canvas_tasks WHERE user_id=? AND status IN ('queued','running') AND created_at>=? ORDER BY updated_at DESC")
    .all(userId, new Date(Date.now() - 30 * 60_000).toISOString())
    .map(row => ({
      taskId: row.id,
      taskKind: row.kind,
      status: row.status,
      assets: [],
      vendor,
      timestamp: Date.parse(String(row.created_at)),
    }));
}

function createTasks(db: DatabaseSync, dir: string, upstreamFetch?: typeof fetch) {
  const active = new Map<string, { task: Task; controller: AbortController }>();

  function recover() {
    try {
      const stale = db
        .prepare("SELECT id,user_id AS userId,kind,credit_cost AS cost,model_key AS modelKey,prompt FROM canvas_tasks WHERE status IN ('running','queued') AND created_at<?")
        .all(new Date(Date.now() - taskTimeout - 30_000).toISOString()) as Task[];
      for (const task of stale) failTask(db, task, '任务执行超时或服务中断，请重新生成');
    } catch {
      console.error('画布遗留任务查询失败，将在下次检查时重试');
    }
  }
  recover();
  const sweep = setInterval(recover, 60_000).unref();

  async function execute(
    task: Task,
    channel: ResolvedChannel,
    projectId: string,
    payload: Body,
    mode: 'async' | 'sync-text' | 'llm-proxy' | 'agents-chat',
  ) {
    const { id, userId, kind } = task;
    const entry = active.get(id);
    if (!entry) return;
    const timeout = AbortSignal.timeout(taskTimeout);
    const signal = AbortSignal.any([entry.controller.signal, timeout]);
    const expire = () => {
      if (active.delete(id)) failTask(db, task, '模型请求超过 180 秒，请稍后重试');
    };
    timeout.addEventListener('abort', expire, { once: true });
    const staged: Media[] = [];
    try {
      signal.throwIfAborted();
      const output = await invokeChannelUpstream(channel, payload, signal, upstreamFetch ?? fetch);
      signal.throwIfAborted();
      const raw: Body = {};
      if (channel.kind === 'text') {
        const first = Array.isArray(output.choices) ? output.choices[0] : null;
        const text = first?.message?.content ?? first?.text ?? output.text;
        if (typeof text !== 'string' || !text.trim()) throw upstreamFailure();
        raw.text = channel.apiKey ? text.replaceAll(channel.apiKey, '********') : text;
      } else {
        const items = Array.isArray(output.data) ? output.data : [object(output.data) ? output.data : output];
        if (!items.length) throw upstreamFailure();
        for (const item of items) {
          if (!object(item)) throw upstreamFailure();
          const row = await stageOutput(
            dir,
            userId,
            projectId,
            channel.kind,
            item,
            { prompt: task.prompt, modelKey: task.modelKey, taskKind: kind, ownerNodeId: task.ownerNodeId },
            signal,
            upstreamFetch,
          );
          staged.push(row);
          signal.throwIfAborted();
          if (mediaKind(row.mime_type) !== channel.kind) throw upstreamFailure();
        }
      }
      const assets = staged.map(row => ({ type: channel.kind, url: mediaUrl(row.id), assetId: row.id, assetName: row.name }));
      let creditsBalance = 0;
      runInTransaction(db, () => {
        creditsBalance = getUser(db, userId).credits;
        const result = { id, kind, status: 'succeeded', assets, raw: { ...raw, creditsBalance } };
        const update = db
          .prepare("UPDATE canvas_tasks SET status='succeeded',result_json=?,updated_at=? WHERE id=? AND user_id=? AND status='running'")
          .run(JSON.stringify(result), iso(), id, userId);
        if (!update.changes) throw upstreamFailure();
        for (const row of staged) insertMedia(db, row);
      });
      if (mode === 'llm-proxy') {
        return {
          id,
          object: 'chat.completion',
          model: channel.modelName,
          creditsBalance,
          choices: [{ index: 0, message: { role: 'assistant', content: raw.text }, finish_reason: 'stop' }],
        };
      }
      if (mode === 'agents-chat') {
        return {
          vendor,
          text: String(raw.text || ''),
          assets: [],
          creditsBalance,
          result: { id, kind, status: 'succeeded', assets: [], raw: { ...raw, creditsBalance } },
        };
      }
      if (mode === 'sync-text') {
        return {
          vendor,
          creditsBalance,
          result: { id, kind, status: 'succeeded', assets: [], raw: { ...raw, creditsBalance } },
        };
      }
    } catch (error) {
      const message =
        signal.aborted || (error instanceof Error && error.name === 'TimeoutError')
          ? '模型请求超时或服务中断，请稍后重试'
          : error instanceof AppError
            ? error.message
            : '模型请求失败，请检查渠道配置或稍后重试';
      if (active.has(id)) failTask(db, task, message);
      for (const row of staged) rmSync(path.join(dir, row.storage_key), { force: true });
      if (mode !== 'async') throw new AppError(502, message);
    } finally {
      timeout.removeEventListener('abort', expire);
      active.delete(id);
    }
  }

  async function start(userId: string, body: Body, req: IncomingMessage, route: string) {
    const isProxy = route === 'POST /agents/llm/v1/chat/completions';
    const isAgentsChat = route === 'POST /public/agents/chat';
    if ((isProxy || isAgentsChat) && (body.stream === true || (object(body.request) && body.request.stream === true))) {
      throw new AppError(400, '当前版本暂不支持流式对话，请使用同步对话模式', { code: 'stream_not_supported' });
    }
    const request = !isProxy && !isAgentsChat && object(body.request) ? body.request : body;
    const extras = object(request.extras) ? request.extras : {};
    const { projectId, ownerNodeId } = resolveProjectContext(db, userId, body, request, extras);
    const kind = isProxy || isAgentsChat ? 'chat' : string(request.kind, route === 'POST /public/draw' ? 'text_to_image' : '');
    const category = taskKinds.get(kind);
    if (!category) throw new AppError(400, '不支持该生成任务类型');
    const key = string(extras.modelKey) || string(extras.modelAlias ?? request.modelAlias ?? request.modelKey ?? request.model);
    const channel = resolveChannel(db, category, key);
    if (isProxy && (!Array.isArray(request.messages) || !request.messages.length)) {
      throw new AppError(400, '请提供对话消息');
    }
    const inputs = isProxy ? { referenceImages: [] } : await resolveMediaInputs(db, dir, userId, request, extras, kind);
    const payload = isProxy
      ? { messages: request.messages, temperature: request.temperature, max_tokens: request.max_tokens, stream: false }
      : taskPayload(request, extras, body, channel.kind, inputs);
    const clientTaskKey =
      string(req.headers['x-idempotency-key']) ||
      string(body.idempotencyKey ?? body.clientPendingId ?? request.idempotencyKey ?? request.clientPendingId ?? extras.idempotencyKey) ||
      null;
    const task: Task = {
      id: randomUUID(),
      userId,
      kind,
      cost: channel.creditCost,
      modelKey: channel.requestModelKey,
      prompt: string(request.prompt ?? body.prompt),
      ownerNodeId,
    };
    const { created, receipt } = beginTask(db, task, channel, projectId, clientTaskKey);
    if (!created) return receipt;
    active.set(task.id, { task, controller: new AbortController() });

    const syncMode = isProxy
      ? 'llm-proxy'
      : isAgentsChat
        ? 'agents-chat'
        : category === 'text'
          ? 'sync-text'
          : 'async';
    if (syncMode !== 'async') {
      const done = await execute(task, channel, projectId, payload, syncMode);
      if (!done) throw upstreamFailure();
      return done;
    }
    setImmediate(() => {
      void execute(task, channel, projectId, payload, 'async').catch(() => {
        console.error('画布任务清理失败', task.id);
      });
    });
    return receipt;
  }

  function close() {
    clearInterval(sweep);
    for (const { task, controller } of active.values()) {
      controller.abort();
      failTask(db, task, '服务切换中断了本次生成，请重试');
    }
    active.clear();
  }
  return { start, close };
}

export function createTapCanvas(db: DatabaseSync, dataDir: string, upstreamFetch?: typeof fetch) {
  const dir = path.join(dataDir, 'canvas-media');
  const tasks = createTasks(db, dir, upstreamFetch);
  async function handle(route: string, query: URLSearchParams, user: UserProfile, body: Body, req: IncomingMessage) {
    const userId = user.id;
    switch (route) {
      case 'GET /auth/session':
        return {
          authenticated: true,
          user: { sub: userId, login: user.phone, name: user.nickname, phone: user.phone, role: user.role, hasPassword: true },
        };
      case 'GET /teams/me':
      case 'GET /teams': {
        const team = {
          id: 'personal:' + userId,
          name: user.nickname + '的工作空间',
          credits: user.credits,
          creditsFrozen: 0,
          creditsAvailable: user.credits,
          maxMembers: 1,
          memberCount: 1,
          personal: true,
          createdAt: user.createdAt,
          updatedAt: iso(),
        };
        return route === 'GET /teams' ? [team] : { team, role: 'owner' };
      }
      case 'GET /projects':
        return runInTransaction(db, () => page(projects(db, userId).map(row => projectDto(row, user)), query));
      case 'GET /projects/public':
        return [];
      case 'POST /projects':
        return runInTransaction(db, () => {
          const id = string(body.id);
          const name = required(body.name, '项目名称');
          if (!id || !db.prepare('SELECT 1 FROM projects WHERE id=?').get(id)) {
            return projectDto(createProject(db, userId, name), user);
          }
          const result = db
            .prepare('UPDATE projects SET name=?,updated_at=MAX(updated_at+1,?) WHERE id=? AND user_id=? AND deleted_at IS NULL')
            .run(name, Date.now(), id, userId);
          if (!result.changes) throw new AppError(404, '项目不存在');
          return projectDto(project(db, userId, id), user);
        });
      case 'GET /new-api-models':
        return catalog(db, query);
      case 'GET /assets':
      case 'GET /materials/assets':
        return listAssets(db, userId, query, route === 'GET /materials/assets');
      case 'GET /materials/folders':
        return [];
      case 'POST /materials/folders':
        throw new AppError(400, '当前版本暂不支持新建自定义目录，请使用素材分类筛选');
      case 'POST /materials/assets':
        return saveMaterial(db, dir, userId, body);
      case 'POST /public/tasks':
      case 'POST /public/draw':
      case 'POST /public/agents/chat':
      case 'POST /agents/llm/v1/chat/completions':
        return tasks.start(userId, body, req, route);
      case 'POST /public/tasks/result':
        return taskResult(db, userId, required(body.taskId, '任务编号'));
      case 'GET /tasks/pending':
        return pendingTasks(db, userId);
      case 'POST /activity/ping':
        return { ok: true };
      case 'GET /account/notifications':
      case 'GET /tasks/inbox':
        return { items: [], unreadCount: 0 };
      case 'GET /ai/prompt-samples':
        return { samples: [] };
      case 'GET /ai/node-presets':
        return { items: [] };
      case 'GET /agents/capability-bay':
        return { skills: [], workflows: [], builtIns: [] };
      case 'GET /users/me/generation-prefs':
      case 'PUT /users/me/generation-prefs':
        return {};
      case 'GET /director-personas':
      case 'GET /executions':
        return [];
      case 'GET /assets/books': {
        const scopedProjectId = string(query.get('projectId')) || null;
        if (scopedProjectId) project(db, userId, scopedProjectId);
        const docs = db
          .prepare(
            `SELECT d.id, d.project_id AS projectId, d.title, d.kind, d.version, d.content, d.created_at AS createdAt
             FROM script_documents d
             JOIN projects p ON p.id = d.project_id AND p.user_id = d.user_id
             WHERE d.user_id = ? AND p.deleted_at IS NULL AND d.kind IN ('script', 'outline')
               AND (? IS NULL OR d.project_id = ?)
             ORDER BY d.created_at DESC, d.rowid DESC LIMIT 50`,
          )
          .all(userId, scopedProjectId, scopedProjectId) as Array<Record<string, unknown>>;
        return docs.map((d) => {
          const title = `${String(d.title)}（V${Number(d.version || 1)}）`;
          const chapters = splitManuscriptIntoChapters(String(d.content ?? ''), title);
          return {
            bookId: String(d.id),
            id: String(d.id),
            projectId: String(d.projectId),
            title,
            kind: String(d.kind),
            chapterCount: chapters.length,
            updatedAt: new Date(Number(d.createdAt || Date.now())).toISOString(),
          };
        });
      }
      case 'GET /assets/books/upload/jobs/latest':
      case 'GET /assets/books/reconfirm/jobs/latest':
        return { job: null };
      case 'GET /executions/history':
        return { items: [], nextCursor: null };
      case 'GET /executions/metrics':
        return { total: 0, succeeded: 0, failed: 0, running: 0, avgDurationMs: 0 };
      case 'POST /executions/run':
        throw new AppError(400, '当前版本请在画布节点上直接点击运行');
      case 'GET /assets/character-library/characters': {
        const scopedProjectId = string(query.get('projectId')) || null;
        if (scopedProjectId) project(db, userId, scopedProjectId);
        const rawChars = db
          .prepare(
            `SELECT b.id, b.project_id AS projectId, p.style AS projectStyle, b.name, b.summary, b.details,
                    b.synced_asset_id AS assetId, b.updated_at AS updatedAt, a.preview AS assetPreview
             FROM script_story_bible b
             JOIN projects p ON p.id = b.project_id AND p.user_id = b.user_id
             LEFT JOIN assets a ON a.id = b.synced_asset_id AND a.user_id = b.user_id AND a.deleted_at IS NULL
             WHERE b.user_id = ? AND p.deleted_at IS NULL AND b.category = 'character' AND b.status = 'confirmed'
               AND (? IS NULL OR b.project_id = ?)
             ORDER BY b.updated_at DESC, b.rowid DESC LIMIT 500`,
          )
          .all(userId, scopedProjectId, scopedProjectId) as Array<Record<string, unknown>>;

        const mappedAll = rawChars.map((c, idx) => {
          const summary = String(c.summary || '');
          const details = String(c.details || summary);
          const preview = typeof c.assetPreview === 'string' ? c.assetPreview : '';
          const ts = new Date(Number(c.updatedAt || Date.now())).toISOString();
          return {
            id: String(c.id),
            name: String(c.name),
            projectId: String(c.projectId),
            character_id: String(c.id),
            group_number: String(idx + 1),
            era: '',
            cultural_region: '',
            genre: String(c.projectStyle || ''),
            time_period: '',
            appearance_background: summary,
            scene: '',
            gender: '',
            age_group: '',
            species: '人类',
            physique: '',
            height_level: '',
            skin_color: '',
            hair_length: '',
            hair_color: '',
            temperament: '',
            outfit: details,
            distinctive_features: details,
            identity_hint: summary,
            full_body_image_url: preview,
            three_view_image_url: '',
            expression_image_url: '',
            closeup_image_url: preview,
            filter_worldview: '',
            filter_theme: '',
            filter_scene: '',
            summary,
            appearance: details,
            assetId: c.assetId ? String(c.assetId) : null,
            imported_at: ts,
            updated_at: ts,
            updatedAt: ts,
          };
        });

        const keyword = string(query.get('q')).toLowerCase();
        const filterValues = (paramName: string): string[] =>
          query
            .getAll(paramName)
            .flatMap((v) => v.split(','))
            .map((v) => v.trim().toLowerCase())
            .filter(Boolean);
        const filterChecks: Array<[keyof (typeof mappedAll)[number], string[]]> = [
          ['filter_worldview', filterValues('filter_worldview')],
          ['filter_theme', filterValues('filter_theme')],
          ['gender', filterValues('gender')],
          ['age_group', filterValues('age_group')],
          ['species', filterValues('species')],
          ['physique', filterValues('physique')],
          ['height_level', filterValues('height_level')],
          ['skin_color', filterValues('skin_color')],
          ['hair_length', filterValues('hair_length')],
          ['hair_color', filterValues('hair_color')],
          ['temperament', filterValues('temperament')],
        ];

        const filtered = mappedAll.filter((item) => {
          if (keyword) {
            const hay = `${item.name}\n${item.summary}\n${item.appearance}\n${item.genre}`.toLowerCase();
            if (!hay.includes(keyword)) return false;
          }
          for (const [field, allowed] of filterChecks) {
            if (allowed.length > 0 && !allowed.includes(String(item[field] ?? '').toLowerCase())) {
              return false;
            }
          }
          return true;
        });

        const rawLimit = Number(query.get('limit') ?? query.get('pageSize') ?? 100);
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, Math.trunc(rawLimit)) : 100;
        const rawPage = Number(query.get('page') ?? 0);
        const rawOffset = query.has('offset')
          ? Number(query.get('offset'))
          : rawPage > 0
            ? (Math.trunc(rawPage) - 1) * limit
            : 0;
        const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.trunc(rawOffset) : 0;
        const sliced = filtered.slice(offset, offset + limit);

        return {
          characters: sliced,
          total: filtered.length,
          ...(rawPage > 0 ? { page: Math.trunc(rawPage), pageSize: limit } : {}),
          syncState: rawChars.length
            ? {
                totalCharacters: rawChars.length,
                importedCharacters: rawChars.length,
                lastSyncedAt: new Date(Number(rawChars[0].updatedAt || Date.now())).toISOString(),
              }
            : null,
        };
      }
    }
    const bookSubRoute = /^GET \/assets\/books\/([^/]+)\/(index|chapter|storyboard\/history)$/.exec(route);
    if (bookSubRoute) {
      const bookId = decodeURIComponent(bookSubRoute[1]);
      const subAction = bookSubRoute[2];
      const scopedProjectId = string(query.get('projectId')) || null;
      if (scopedProjectId) project(db, userId, scopedProjectId);
      const docRow = db
        .prepare(
          `SELECT d.id, d.project_id AS projectId, d.title, d.kind, d.version, d.content, d.created_at AS createdAt
           FROM script_documents d
           JOIN projects p ON p.id = d.project_id AND p.user_id = d.user_id
           WHERE d.id = ? AND d.user_id = ? AND p.deleted_at IS NULL AND d.kind IN ('script', 'outline')
             AND (? IS NULL OR d.project_id = ?)`,
        )
        .get(bookId, userId, scopedProjectId, scopedProjectId) as Record<string, unknown> | undefined;
      if (!docRow) throw new AppError(404, '书稿不存在或不属于当前项目');
      const docProjectId = String(docRow.projectId);
      const title = `${String(docRow.title)}（V${Number(docRow.version || 1)}）`;
      const updatedAt = new Date(Number(docRow.createdAt || Date.now())).toISOString();
      const chapters = splitManuscriptIntoChapters(String(docRow.content ?? ''), title);

      if (subAction === 'storyboard/history') {
        return { ok: true, bookId, progress: null, total: 0, items: [] };
      }

      const bibleRows = db
        .prepare(
          `SELECT category, name, summary, details FROM script_story_bible
           WHERE user_id = ? AND project_id = ? AND status = 'confirmed'
             AND category IN ('character', 'key_item', 'scene')
           ORDER BY updated_at DESC`,
        )
        .all(userId, docProjectId) as Array<{ category: string; name: string; summary: string; details: string }>;
      const characters = bibleRows
        .filter((r) => r.category === 'character')
        .map((r) => ({ name: r.name, description: [r.summary, r.details].filter(Boolean).join('；') }));
      const props = bibleRows
        .filter((r) => r.category === 'key_item')
        .map((r) => ({ name: r.name, description: [r.summary, r.details].filter(Boolean).join('；') }));
      const scenes = bibleRows
        .filter((r) => r.category === 'scene')
        .map((r) => ({ name: r.name, description: [r.summary, r.details].filter(Boolean).join('；') }));

      if (subAction === 'chapter') {
        const chapterNo = Math.max(1, Math.trunc(Number(query.get('chapter') || 1)));
        const found = chapters.find((ch) => ch.chapter === chapterNo);
        if (!found) throw new AppError(404, '章节不存在');
        return {
          bookId,
          projectId: docProjectId,
          chapter: found.chapter,
          title: found.title,
          content: found.content,
          startLine: found.startLine,
          endLine: found.endLine,
          summary: found.summary,
          characters,
          props,
          scenes,
          locations: scenes,
        };
      }

      return {
        bookId,
        projectId: docProjectId,
        title,
        chapterCount: chapters.length,
        updatedAt,
        rawPath: `script://${bookId}`,
        assets: {
          characters,
          props,
          scenes,
          locations: scenes,
          roleCards: [],
          visualRefs: [],
        },
        chapters: chapters.map((ch) => ({
          chapter: ch.chapter,
          title: ch.title,
          startLine: ch.startLine,
          endLine: ch.endLine,
          startOffset: ch.startOffset,
          endOffset: ch.endOffset,
          length: ch.length,
          summary: ch.summary,
          characters,
          props,
          scenes,
          locations: scenes,
        })),
      };
    }
    if (/^(GET|POST) \/flows(\/|$)/.test(route)) return runInTransaction(db, () => flowRoute(db, userId, route, body, query));
    const testMatch = /^POST \/admin\/providers\/([^/]+)\/test$/.exec(route);
    if (testMatch) {
      const row = db
        .prepare('SELECT protocol, base_url AS baseUrl, api_key AS apiKey FROM ai_providers WHERE id=?')
        .get(testMatch[1]) as { protocol: ProviderProtocol; baseUrl: string; apiKey: string } | undefined;
      if (!row) throw new AppError(404, '渠道不存在');
      const signal = AbortSignal.timeout(15_000);
      return testProviderConnection(row, signal, upstreamFetch ?? fetch);
    }
    if (/^[A-Z]+ \/admin\//.test(route)) return runInTransaction(db, () => adminRoute(db, route, body));
    if (/^GET \/teams\/[^/]+\/materials\/assets$/.test(route)) return [];
    const materialItem = /^(PUT|DELETE) \/materials\/assets\/([^/]+)$/.exec(route);
    if (materialItem) {
      if (materialItem[1] === 'PUT') return updateMaterial(db, dir, userId, materialItem[2], body);
      return deleteAsset(db, dir, userId, materialItem[2]);
    }
    const asset = /^DELETE \/assets\/([^/]+)$/.exec(route);
    if (asset) return deleteAsset(db, dir, userId, asset[1]);
    const item = /^(GET|POST) \/projects\/([^/]+)(?:\/(director-persona|cover-meta))?$/.exec(route);
    if (item) {
      const row = project(db, userId, item[2]);
      if (item[1] === 'GET' && !item[3]) return projectDto(row, user);
      if (item[1] === 'GET' && item[3] === 'director-persona') return { persona: null };
      if (item[1] === 'POST' && item[3] === 'cover-meta') return { ok: true };
    }
    throw new AppError(404, '接口不存在');
  }

  return {
    handle,
    close: tasks.close,
    upload: (req: IncomingMessage, query: URLSearchParams, userId: string) => uploadMedia(db, dir, req, query, userId),
    stream: (req: IncomingMessage, res: ServerResponse, drain: Drain, route: string, query: URLSearchParams, userId: string) =>
      streamMedia(db, dir, req, res, drain, route, query, userId),
  };
}
