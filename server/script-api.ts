/**
 * 剧本智能体核心业务路由与流式执行控制器：
 * - 项目工作台快照、多会话与主智能体/手艺叠加配置；
 * - 原稿（TXT/MD/SRT/VTT/DOCX）与原片视频切镜素材持久化；
 * - 五协议统一 SSE 流式共创、原片音轨语音转写拉片、五维证据定位评分、小说改编视觉锁定与三步术语翻译；
 * - 任务级状态机幂等、单会话并发写轮互斥、预扣与消息同事务原子落库、失败/断流真实退分与待退补偿；
 * - 原生标准 A4 宋体 Word 下载、按同步基线保护手改的资产同步、复用画布迁移与版本保护的分镜写入。
 */
import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import {
  analyzeScriptManuscript,
  locateQuoteAnchorInBlocks,
  splitManuscriptIntoChapters,
} from '../shared/script-manuscript-core.ts';
import {
  alignTranslationLinesWithCues,
  analyzeDramaticHealth,
  combineNormalizedNovelMaterials,
  formatDramaticHealthForPrompt,
  planNovelAdaptationBatches,
} from '../shared/four-tools-intelligence.ts';
import {
  alignSubtitlesAndVadToShots,
  parseSubtitleText,
} from '../shared/video-audio-teardown-core.ts';
import type {
  DramaticHealthMetrics,
  GlossaryLockEntry,
  ScoringGenreTrack,
  ShotTransitionKind,
  SpeechVadSegment,
} from '../shared/four-tools-types.ts';
import {
  CORE_BIBLE_CATEGORIES,
  MAIN_AGENT_CATALOG,
  SKILL_OVERLAY_CATALOG,
  validateScriptTurnContract,
  type MainAgentId,
  type NextActionSuggestion,
  type RequirementItem,
  type ScoringReport,
  type ScriptDocumentKind,
  type ScriptDocumentRecord,
  type ScriptMaterialItem,
  type ScriptMessageRecord,
  type ScriptSessionRecord,
  type ScriptTaskType,
  type SkillOverlayId,
  type StoryBibleCategory,
  type StoryBibleItem,
  type StoryBibleStatus,
  type TeardownReport,
  type TranslationConfig,
  type TranslationGlossaryItem,
  type TranslationReport,
  type VideoCoverageMeta,
  type VideoShotFrameInput,
} from '../shared/script-types.ts';
import type { AssetCategory } from '../shared/types.ts';
import { getSessionUser } from './auth.ts';
import { applyCreditChange } from './credits.ts';
import { AppError, getUser, runInTransaction } from './db.ts';
import type { Drain } from './drain.ts';
import {
  streamTextChannelUpstream,
  transcribeAudioChannelUpstream,
  type AdapterChannel,
  type ProviderProtocol,
} from './providers-adapter.ts';
import { buildManuscriptDocx } from './script-docx.ts';
import {
  buildCanvasFlowFromScript,
  extractDocxPlainText,
} from './script-manuscript.ts';
import {
  buildCreativeCapsule,
  buildSystemPrompt,
  parseAssistantTurnOutput,
  stripStreamingMetaBlock,
} from './script-skills.ts';
import { ensureProjectCanvasFlow, writeScriptShotsToCanvasFlow } from './tapcanvas.ts';
import {
  ensureBeeftvCanvasForProject,
  isBeeftvCanvasEnabledForUser,
  pushScriptToBeeftvCanvas,
  type BeeftvBridgeOptions,
} from './beeftv-bridge.ts';
import { getProjectRecord, listAssetRecords } from './workspace.ts';

type Body = Record<string, unknown>;

const MAX_SCRIPT_BODY_BYTES = 28 * 1024 * 1024;
const STREAM_HARD_TIMEOUT_MS = 210_000;
const MAX_MATERIAL_PROMPT_CHARS = 46_000;
const EAGER_DOCUMENT_CONTENT_LIMIT = 12;

const VALID_MAIN_AGENTS = new Set<MainAgentId>(MAIN_AGENT_CATALOG.map((item) => item.id));
const VALID_OVERLAYS = new Set<SkillOverlayId>(SKILL_OVERLAY_CATALOG.map((item) => item.id));
const VALID_TASK_TYPES = new Set<ScriptTaskType>([
  'chat',
  'polish',
  'text_teardown',
  'single_translate',
  'video_teardown',
  'deep_scoring',
  'novel_breakdown',
  'multi_translate',
  'batch_episodes',
  'coauthor_plan',
]);
const VALID_DOC_KINDS = new Set<ScriptDocumentKind>([
  'script',
  'outline',
  'analysis',
  'teardown',
  'scoring',
  'translation',
]);
const VALID_BIBLE_CATEGORIES = new Set<StoryBibleCategory>([
  'world_rule',
  'character',
  'relationship',
  'key_item',
  'scene',
  'timeline',
]);
const VALID_GENRE_TRACKS = new Set<ScoringGenreTrack>([
  'auto',
  'female_romance',
  'male_counterattack',
  'suspense_mystery',
  'urban_family',
  'overseas_vertical',
]);

function sanitizeGenreTrack(raw: unknown): ScoringGenreTrack {
  return typeof raw === 'string' && VALID_GENRE_TRACKS.has(raw as ScoringGenreTrack)
    ? (raw as ScoringGenreTrack)
    : 'auto';
}

function sanitizeCustomGlossary(raw: unknown): GlossaryLockEntry[] {
  if (!Array.isArray(raw)) return [];
  const validCats = new Set<GlossaryLockEntry['category']>(['人名', '称谓', '专有名词', '口头禅']);
  const seen = new Set<string>();
  const out: GlossaryLockEntry[] = [];
  for (const item of raw) {
    if (!isObj(item)) continue;
    const sourceTerm = asStr(item.sourceTerm).slice(0, 60);
    const targetTerm = asStr(item.targetTerm).slice(0, 80);
    if (!sourceTerm || !targetTerm || seen.has(sourceTerm)) continue;
    seen.add(sourceTerm);
    const category = validCats.has(item.category as GlossaryLockEntry['category'])
      ? (item.category as GlossaryLockEntry['category'])
      : '人名';
    const note = asStr(item.note).slice(0, 120);
    out.push({ sourceTerm, targetTerm, category, ...(note ? { note } : {}), locked: true });
    if (out.length >= 60) break;
  }
  return out;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function bibleAssetBaselineHash(name: string, category: AssetCategory, description: string): string {
  return sha256Hex(JSON.stringify([name.trim(), category, description.trim()]));
}

function isObj(value: unknown): value is Body {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function asStr(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value.trim() : fallback;
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function sanitizeMainAgent(raw: unknown, fallback: MainAgentId = 'gm3-1'): MainAgentId {
  return typeof raw === 'string' && VALID_MAIN_AGENTS.has(raw as MainAgentId)
    ? (raw as MainAgentId)
    : fallback;
}

function sanitizeOverlays(raw: unknown): SkillOverlayId[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<SkillOverlayId>();
  for (const item of raw) {
    if (typeof item === 'string' && VALID_OVERLAYS.has(item as SkillOverlayId)) {
      seen.add(item as SkillOverlayId);
    }
  }
  return Array.from(seen);
}

function sanitizeTaskType(raw: unknown, fallback: ScriptTaskType = 'chat'): ScriptTaskType {
  return typeof raw === 'string' && VALID_TASK_TYPES.has(raw as ScriptTaskType)
    ? (raw as ScriptTaskType)
    : fallback;
}

async function readScriptBody(req: IncomingMessage): Promise<Body> {
  if (!['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method ?? '')) return {};
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    total += chunk.length;
    if (total > MAX_SCRIPT_BODY_BYTES) {
      req.resume();
      throw new AppError(413, '上传素材单次不可超过 28 MB，请压缩视频或分段上传');
    }
    chunks.push(chunk);
  }
  if (!total) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (isObj(parsed)) return parsed;
  } catch {
    // 统一走下方可读提示
  }
  throw new AppError(400, '请求数据格式无效，请刷新页面后重试');
}

/**
 * 严格校验当前用户名下、未进回收站且类型为 studio 的剧本项目。
 */
function requireStudioProjectOwner(db: DatabaseSync, userId: string, projectId: string) {
  const row = db
    .prepare(
      'SELECT id, name, kind, style, description, updated_at FROM projects WHERE id = ? AND user_id = ? AND deleted_at IS NULL',
    )
    .get(projectId, userId) as
    | { id: string; name: string; kind: string; style: string; description: string; updated_at: number }
    | undefined;
  if (!row) throw new AppError(404, '剧本项目不存在或已移入回收站');
  if (row.kind !== 'studio') {
    throw new AppError(400, '该项目不是剧本工作台项目，无法执行剧本编剧操作');
  }
  return row;
}

function listAvailableTextChannels(db: DatabaseSync): AdapterChannel[] {
  const rows = db
    .prepare(
      `SELECT m.id, m.provider_id AS providerId, p.name AS providerName, p.protocol,
              p.base_url AS baseUrl, p.api_key AS apiKey, m.model_name AS modelName,
              m.request_model_key AS requestModelKey, m.display_label AS displayLabel, m.kind
       FROM ai_models m
       JOIN ai_providers p ON p.id = m.provider_id
       WHERE m.kind = 'text' AND m.enabled = 1 AND p.enabled = 1 AND p.api_key <> ''
       ORDER BY m.id ASC`,
    )
    .all() as Array<Record<string, unknown>>;
  return rows
    .filter((r) => ['openai', 'volcengine', 'gemini', 'anthropic', 'modelscope'].includes(String(r.protocol)))
    .map((r) => ({
      id: Number(r.id),
      providerId: String(r.providerId),
      providerName: String(r.providerName),
      protocol: String(r.protocol) as ProviderProtocol,
      baseUrl: String(r.baseUrl),
      apiKey: String(r.apiKey),
      modelName: String(r.modelName),
      requestModelKey: String(r.requestModelKey),
      displayLabel: String(r.displayLabel),
      kind: 'text',
    }));
}

/**
 * 自动扫描并补偿任何因极端故障停留在 refund_pending 或超期残留的待退任务，保证积分账本最终一致。
 */
export function recoverPendingScriptRefunds(db: DatabaseSync, scopedUserId?: string): number {
  const staleRunningCutoff = Date.now() - (STREAM_HARD_TIMEOUT_MS + 120_000);
  const pendingRows = (scopedUserId
    ? db
        .prepare(
          `SELECT id, user_id, project_id, credit_cost, user_message_id, error_message
           FROM script_tasks
           WHERE user_id = ? AND (status = 'refund_pending' OR (status = 'running' AND updated_at < ?))`,
        )
        .all(scopedUserId, staleRunningCutoff)
    : db
        .prepare(
          `SELECT id, user_id, project_id, credit_cost, user_message_id, error_message
           FROM script_tasks
           WHERE status = 'refund_pending' OR (status = 'running' AND updated_at < ?)`,
        )
        .all(staleRunningCutoff)) as Array<{
    id: string;
    user_id: string;
    project_id: string;
    credit_cost: number;
    user_message_id: string;
    error_message: string | null;
  }>;

  let recovered = 0;
  for (const task of pendingRows) {
    try {
      runInTransaction(db, () => {
        const claimed = db
          .prepare(
            `UPDATE script_tasks SET status = 'failed', error_message = COALESCE(error_message, '任务超时或中断自动退分'), updated_at = ?
             WHERE id = ? AND status IN ('refund_pending', 'running')`,
          )
          .run(Date.now(), task.id);
        if (!claimed.changes) return;
        if (task.credit_cost > 0) {
          applyCreditChange(db, {
            userId: task.user_id,
            delta: task.credit_cost,
            bizType: 'refund',
            idempotencyKey: `script:refund:${task.id}`,
            refId: task.project_id,
            note: '剧本任务中断补偿退回积分',
          });
        }
        db.prepare('UPDATE script_messages SET refunded = 1 WHERE id = ?').run(task.user_message_id);
        recovered += 1;
      });
    } catch {
      // 单条补偿若因外力仍失败，保留原状待下次继续重试
    }
  }
  return recovered;
}

function toSessionDto(row: Record<string, unknown>): ScriptSessionRecord {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    title: String(row.title),
    mainAgent: sanitizeMainAgent(row.main_agent),
    skillOverlays: sanitizeOverlays(parseJsonSafe(row.skill_overlays_json, [])),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function toMessageDto(row: Record<string, unknown>): ScriptMessageRecord {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    role: row.role === 'assistant' ? 'assistant' : 'user',
    content: String(row.content),
    mainAgent: sanitizeMainAgent(row.main_agent),
    skillOverlays: sanitizeOverlays(parseJsonSafe(row.skill_overlays_json, [])),
    documentId: row.document_id ? String(row.document_id) : null,
    suggestions: parseJsonSafe<NextActionSuggestion[]>(row.suggestions_json, []),
    proposals: parseJsonSafe(row.proposals_json, []),
    creditCost: Number(row.credit_cost || 0),
    refunded: Boolean(row.refunded),
    createdAt: Number(row.created_at),
  };
}

function toDocumentDto(row: Record<string, unknown>, includeFullContent = true): ScriptDocumentRecord {
  const fullContent = String(row.content ?? '');
  const storedStats = parseJsonSafe<ScriptDocumentRecord['stats'] | null>(row.stats_json, null);
  const storedToc = parseJsonSafe<ScriptDocumentRecord['toc'] | null>(row.toc_json, null);
  const analyzed = !storedStats || typeof storedStats.hanCharacters !== 'number' ? analyzeScriptManuscript(fullContent) : null;
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    sessionId: row.session_id ? String(row.session_id) : null,
    title: String(row.title),
    kind: VALID_DOC_KINDS.has(row.kind as ScriptDocumentKind) ? (row.kind as ScriptDocumentKind) : 'script',
    version: Number(row.version || 1),
    content: includeFullContent ? fullContent : '',
    contentLoaded: includeFullContent,
    stats: analyzed ? analyzed.stats : storedStats!,
    toc: analyzed ? analyzed.toc : (storedToc ?? []),
    structuredJson: includeFullContent && row.structured_json ? String(row.structured_json) : null,
    createdAt: Number(row.created_at),
  };
}

function sanitizeMaterialMetaJson(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const parsed = parseJsonSafe<Record<string, unknown> | null>(raw, null);
  if (!parsed) return undefined;
  // 剔除可能包含大体积图片的字段，列表只传轻量摘要元数据
  const { shots: _shots, wavBase64: _wav, thumbnails: _thumbs, ...lightMeta } = parsed;
  return Object.keys(lightMeta).length ? JSON.stringify(lightMeta) : undefined;
}

function toMaterialDto(row: Record<string, unknown>): ScriptMaterialItem {
  const full = String(row.full_text ?? '');
  const preview = typeof row.text_preview === 'string' ? row.text_preview : full.slice(0, 240);
  const lightMeta = sanitizeMaterialMetaJson(row.meta_json);
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    name: String(row.name),
    mimeType: String(row.mime_type),
    kind: row.kind === 'video' ? 'video' : row.kind === 'subtitle' ? 'subtitle' : 'document',
    charCount: Number(row.char_count || full.length),
    textPreview: preview.slice(0, 240),
    ...(lightMeta ? { metaJson: lightMeta } : {}),
    createdAt: Number(row.created_at),
  };
}

function toBibleDto(row: Record<string, unknown>, summaryById?: ReadonlyMap<string, string>): StoryBibleItem {
  const replacesId = row.replaces_id ? String(row.replaces_id) : null;
  const previousSummary = replacesId && summaryById ? (summaryById.get(replacesId) ?? null) : null;
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    category: VALID_BIBLE_CATEGORIES.has(row.category as StoryBibleCategory)
      ? (row.category as StoryBibleCategory)
      : 'character',
    name: String(row.name),
    summary: String(row.summary),
    details: String(row.details ?? ''),
    status: (['proposed', 'confirmed', 'rejected'].includes(String(row.status))
      ? String(row.status)
      : 'confirmed') as StoryBibleStatus,
    ...(row.source_episode ? { sourceEpisode: String(row.source_episode) } : {}),
    replacesId,
    previousSummary,
    syncedAssetId: row.synced_asset_id ? String(row.synced_asset_id) : null,
    updatedAt: Number(row.updated_at),
  };
}

function listProjectBibleDtos(db: DatabaseSync, userId: string, projectId: string, order: 'ASC' | 'DESC' = 'DESC'): StoryBibleItem[] {
  const rows = db
    .prepare(`SELECT * FROM script_story_bible WHERE project_id = ? AND user_id = ? ORDER BY updated_at ${order}, rowid ${order}`)
    .all(projectId, userId) as Array<Record<string, unknown>>;
  const summaryById = new Map<string, string>();
  for (const r of rows) {
    summaryById.set(String(r.id), [String(r.summary || ''), String(r.details || '')].filter(Boolean).join('｜'));
  }
  return rows.map((r) => toBibleDto(r, summaryById));
}

function toRequirementDto(row: Record<string, unknown>): RequirementItem {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    ruleText: String(row.rule_text),
    sourceQuote: String(row.source_quote ?? ''),
    active: Boolean(row.active),
    updatedAt: Number(row.updated_at),
  };
}

function ensureDefaultSession(
  db: DatabaseSync,
  userId: string,
  projectId: string,
  preferredAgent: MainAgentId = 'gm3-1',
): ScriptSessionRecord[] {
  const existing = db
    .prepare('SELECT * FROM script_sessions WHERE project_id = ? AND user_id = ? ORDER BY updated_at DESC, rowid DESC')
    .all(projectId, userId) as Array<Record<string, unknown>>;
  if (existing.length) return existing.map(toSessionDto);
  const now = Date.now();
  const id = randomUUID();
  db.prepare(
    `INSERT INTO script_sessions (id, project_id, user_id, title, main_agent, skill_overlays_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, '[]', ?, ?)`,
  ).run(id, projectId, userId, '主线共创', preferredAgent, now, now);
  const created = db
    .prepare('SELECT * FROM script_sessions WHERE id = ?')
    .get(id) as Record<string, unknown>;
  return [toSessionDto(created)];
}

function touchProjectUpdatedAt(db: DatabaseSync, userId: string, projectId: string, candidateTime = Date.now()): void {
  db.prepare('UPDATE projects SET updated_at = MAX(updated_at + 1, ?) WHERE id = ? AND user_id = ?').run(
    candidateTime,
    projectId,
    userId,
  );
}

function saveVersionedDocument(
  db: DatabaseSync,
  input: {
    userId: string;
    projectId: string;
    sessionId: string | null;
    title: string;
    kind: ScriptDocumentKind;
    content: string;
    structuredJson?: string | null;
  },
): ScriptDocumentRecord {
  const cleanTitle = input.title.trim() || '未命名稿件';
  const latest = db
    .prepare(
      `SELECT MAX(version) AS maxVer FROM script_documents
       WHERE project_id = ? AND user_id = ? AND kind = ? AND title = ?`,
    )
    .get(input.projectId, input.userId, input.kind, cleanTitle) as { maxVer?: number | null } | undefined;
  const nextVersion = Number(latest?.maxVer || 0) + 1;
  const analyzed = analyzeScriptManuscript(input.content);
  const id = randomUUID();
  const now = Date.now();
  db.prepare(
    `INSERT INTO script_documents
      (id, project_id, session_id, user_id, title, kind, version, content, stats_json, toc_json, structured_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.projectId,
    input.sessionId,
    input.userId,
    cleanTitle,
    input.kind,
    nextVersion,
    input.content,
    JSON.stringify(analyzed.stats),
    JSON.stringify(analyzed.toc),
    input.structuredJson ?? null,
    now,
  );
  touchProjectUpdatedAt(db, input.userId, input.projectId, now);
  const row = db.prepare('SELECT * FROM script_documents WHERE id = ?').get(id) as Record<string, unknown>;
  return toDocumentDto(row, true);
}

/**
 * 仅在成功完成的轮次中，从创作者本人输入的非台词指令里提取硬性要求。
 * 严格排除粘贴的剧本台词（如「甲：不要开门」）、引号内台词、动作行与系统自动默认指令。
 */
function extractExplicitRequirementsFromPrompt(
  db: DatabaseSync,
  userId: string,
  projectId: string,
  promptText: string,
): void {
  const trimmed = promptText.trim();
  if (!trimmed || trimmed.length > 400) return;
  // 若整段文本含多处场次、动作符号或多行角色对白，判定为粘贴剧本原文，禁止从中提取规则
  const rawLines = trimmed.split(/\r\n?|\n/).map((l) => l.trim()).filter(Boolean);
  const dialogueLineCount = rawLines.filter((l) => /^[^\s：:△#，。！？“”"']{1,12}[：:]/.test(l)).length;
  if (/^△/mu.test(trimmed) || dialogueLineCount >= 2 || /^第\s*[0-9零一二三四五六七八九十百]+\s*集/mu.test(trimmed)) {
    return;
  }

  const candidateLines = rawLines
    .filter((line) => {
      if (/^△/.test(line) || /^#/.test(line)) return false;
      if (/^\[\d{1,2}:\d{2}/.test(line)) return false;
      if (/^\d+\s*[-－]\s*\d+/.test(line)) return false;
      // 排除单行对白（如「甲：不要打开门」或「林夏：（冷笑）别加戏」）
      if (/^[^\s：:，。！？“”"']{1,12}[：:]/.test(line)) return false;
      return true;
    })
    // 剔除引号包裹的示例台词内容，避免「把“不要开门”改成更紧张的说法」误入硬性要求
    .map((line) =>
      line
        .replace(/“[^”]*”/g, ' ')
        .replace(/"[^"]*"/g, ' ')
        .replace(/「[^」]*」/g, ' ')
        .replace(/『[^』]*』/g, ' '),
    );

  const cleanedText = candidateLines.join('\n');
  if (!cleanedText.trim()) return;

  const patterns: RegExp[] = [
    /每集\s*\d{2,5}\s*(?:[-~～至到]\s*\d{2,5}\s*)?(?:个?汉字|字)/gu,
    /(?:一共|总共|全剧|目标)\s*\d{1,3}\s*集/gu,
    /(?:不要|禁止|不得|别加|不准)[^，。；！？\n]{2,28}/gu,
  ];
  const existingRows = db
    .prepare('SELECT rule_text FROM script_requirements WHERE project_id = ? AND user_id = ?')
    .all(projectId, userId) as Array<{ rule_text: string }>;
  const existingSet = new Set(existingRows.map((r) => r.rule_text));
  const now = Date.now();

  for (const re of patterns) {
    for (const match of cleanedText.matchAll(re)) {
      const phrase = match[0].trim();
      if (phrase.length < 4 || existingSet.has(phrase)) continue;
      existingSet.add(phrase);
      db.prepare(
        `INSERT INTO script_requirements (id, project_id, user_id, rule_text, source_quote, active, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)`,
      ).run(randomUUID(), projectId, userId, phrase, phrase, now);
    }
  }
}

/**
 * 按章节或字符偏移切分长原稿，支持任意多章区间及超长单章（>46000字）的首尾/指定偏移读取（B08）。
 */
/**
 * 对多份原稿按统一顺序合并后执行全局章节窗口切分（解决多 TXT / DOCX 合并选章时逐文件切片漏章问题，B06 & B07）。
 */
function buildUnifiedWindowedMaterialsContext(
  materials: ReadonlyArray<{ name: string; text: string }>,
  budgetChars: number,
  explicitWindow: { startChapter: number; endChapter?: number; startOffset?: number },
): {
  block: string;
  coverage: {
    startChapter: number;
    endChapter: number;
    totalChapters: number;
    isAutoSegmented: boolean;
    nextChapter: number | null;
    nextOffset: number;
  };
} {
  const combinedName =
    materials.length === 1
      ? materials[0].name
      : `${materials[0].name} 等 ${materials.length} 份原稿`;
  const combinedText = combineNormalizedNovelMaterials(materials.map((m) => m.text));
  const plan = planNovelAdaptationBatches(combinedText, materials[0]?.name || '第 1 章', 12000);
  const chapters = plan.chapters;
  const unit = plan.isAutoSegmented ? '段' : '章';

  const startChapter = Math.max(1, Math.min(chapters.length, Math.trunc(explicitWindow.startChapter)));
  const requestedEndChapter =
    explicitWindow.endChapter && Number.isFinite(explicitWindow.endChapter)
      ? Math.max(startChapter, Math.min(chapters.length, Math.trunc(explicitWindow.endChapter)))
      : chapters.length;
  const rawStartOffset =
    typeof explicitWindow.startOffset === 'number' && Number.isFinite(explicitWindow.startOffset) && explicitWindow.startOffset > 0
      ? Math.trunc(explicitWindow.startOffset)
      : 0;

  const directoryPreview =
    chapters
      .slice(0, 60)
      .map((ch) => `第${ch.chapter}${unit}《${ch.title.slice(0, 24)}》（${ch.length}字）`)
      .join('、') + (chapters.length > 60 ? ` … 共 ${chapters.length} ${unit}` : '');

  const pickedChapters: string[] = [];
  let usedChars = 0;
  let actualEndChapter = startChapter;
  let singlePartial = '';
  let nextChapter: number | null = null;
  let nextOffset = 0;

  for (let i = startChapter - 1; i < requestedEndChapter && i < chapters.length; i++) {
    const ch = chapters[i];
    const chapOffset = i === startChapter - 1 ? Math.min(rawStartOffset, Math.max(0, ch.content.length - 1)) : 0;
    const remContent = chapOffset > 0 ? ch.content.slice(chapOffset) : ch.content;

    if (usedChars > 0 && usedChars + remContent.length > budgetChars) break;

    if (remContent.length > budgetChars) {
      const chunk = remContent.slice(0, budgetChars);
      pickedChapters.push(chunk);
      usedChars += chunk.length;
      actualEndChapter = ch.chapter;
      const newEndOffset = chapOffset + chunk.length;
      singlePartial = `（其中第 ${ch.chapter} ${unit}超长，本轮读取第 ${chapOffset + 1}–${newEndOffset} / ${ch.content.length} 字）`;
      if (newEndOffset < ch.content.length) {
        nextChapter = ch.chapter;
        nextOffset = newEndOffset;
      } else {
        nextChapter = ch.chapter < chapters.length ? ch.chapter + 1 : null;
        nextOffset = 0;
      }
      break;
    }

    if (chapOffset > 0) {
      singlePartial = `（其中第 ${ch.chapter} ${unit}续读第 ${chapOffset + 1}–${ch.content.length} 字尾段）`;
    }
    pickedChapters.push(remContent);
    usedChars += remContent.length;
    actualEndChapter = ch.chapter;
    nextChapter = actualEndChapter < chapters.length ? actualEndChapter + 1 : null;
    nextOffset = 0;
    if (usedChars >= budgetChars) break;
  }

  const allCovered =
    !singlePartial && rawStartOffset === 0 && startChapter === 1 && actualEndChapter === chapters.length && nextChapter === null;
  const coverageNote = allCovered
    ? `完整覆盖全书第 1–${chapters.length} ${unit}`
    : `全稿共 ${chapters.length} ${unit} / ${combinedText.length} 字；本轮实际读取第 ${startChapter}–${actualEndChapter} ${unit}（${usedChars} 字）${singlePartial}，其余未读部分仅列目录，严禁冒称已审读未覆盖内容`;

  return {
    block: [
      `【参考原稿：${combinedName}（${coverageNote}）】`,
      `【全稿目录】${directoryPreview}`,
      pickedChapters.join('\n\n'),
    ].join('\n'),
    coverage: {
      startChapter,
      endChapter: actualEndChapter,
      totalChapters: chapters.length,
      isAutoSegmented: plan.isAutoSegmented,
      nextChapter,
      nextOffset,
    },
  };
}

function buildMaterialContextBlock(
  name: string,
  fullText: string,
  prompt: string,
  budgetChars: number,
  explicitWindow?: { startChapter?: number; endChapter?: number } | null,
): string {
  const rawChapters = splitManuscriptIntoChapters(fullText, name);
  const chapters =
    rawChapters.length === 1 && fullText.length > 9000 && Boolean(explicitWindow?.startChapter)
      ? planNovelAdaptationBatches(fullText, name).chapters
      : rawChapters;
  if (fullText.length <= budgetChars && !explicitWindow?.startChapter) {
    return `【参考原稿：${name}（完整全文，共 ${chapters.length} 章/集，${fullText.length} 字）】\n${fullText}`;
  }
  const wantsTail = /(?:尾章|最后一[章集段]|结尾|结局|大结局|末尾|后半|收尾)/u.test(prompt);
  const offsetMatch = /从?\s*第?\s*(\d{2,7})\s*字起?/u.exec(prompt);

  // 单章超长原稿（无多章标题）：按字符偏移精准截取首段、指定起点或末尾段落，确保单章尾部 100% 可达
  if (chapters.length === 1 && fullText.length > budgetChars) {
    let sliceStart = 0;
    if (offsetMatch) {
      sliceStart = Math.min(Math.max(0, Number(offsetMatch[1]) - 1), Math.max(0, fullText.length - 1000));
    } else if (wantsTail) {
      sliceStart = Math.max(0, fullText.length - budgetChars);
    }
    const slice = fullText.slice(sliceStart, sliceStart + budgetChars);
    const sliceEnd = sliceStart + slice.length;
    const nextHint =
      sliceEnd < fullText.length
        ? `如需继续读取后续区间，请指定「从第 ${sliceEnd + 1} 字起」或「读取结尾段落」`
        : sliceStart > 0
          ? `当前已直达全文末尾（前 ${sliceStart} 字未包含在本轮窗口内）`
          : '';
    return [
      `【参考原稿：${name}（单章长稿共 ${fullText.length} 字；本轮实际读取第 ${sliceStart + 1}–${sliceEnd} 字，共 ${slice.length} 字；未覆盖字数严禁冒称已审${nextHint ? `；${nextHint}` : ''}）】`,
      slice,
    ].join('\n');
  }

  let startChapter = 1;
  let requestedEndChapter = chapters.length;

  if (explicitWindow?.startChapter && Number.isFinite(explicitWindow.startChapter)) {
    startChapter = Math.max(1, Math.min(chapters.length, Math.trunc(explicitWindow.startChapter)));
    if (explicitWindow.endChapter && Number.isFinite(explicitWindow.endChapter)) {
      requestedEndChapter = Math.max(startChapter, Math.min(chapters.length, Math.trunc(explicitWindow.endChapter)));
    }
  } else if (prompt) {
    const rangeMatch = /第\s*(\d{1,4})\s*(?:[-~～至到]\s*(\d{1,4})\s*)?[章集回节]/u.exec(prompt);
    if (rangeMatch) {
      startChapter = Math.max(1, Math.min(chapters.length, Number(rangeMatch[1])));
      if (rangeMatch[2]) {
        requestedEndChapter = Math.max(startChapter, Math.min(chapters.length, Number(rangeMatch[2])));
      }
    } else if (wantsTail) {
      let reverseChars = 0;
      startChapter = chapters.length;
      for (let idx = chapters.length - 1; idx >= 0; idx--) {
        const len = chapters[idx].content.length;
        if (reverseChars > 0 && reverseChars + len > budgetChars) break;
        reverseChars += len;
        startChapter = chapters[idx].chapter;
      }
    }
  }

  const directoryPreview =
    chapters
      .slice(0, 60)
      .map((ch) => `第${ch.chapter}章《${ch.title.slice(0, 24)}》（${ch.length}字）`)
      .join('、') + (chapters.length > 60 ? ` … 共 ${chapters.length} 章` : '');

  const pickedChapters: string[] = [];
  let usedChars = 0;
  let actualEndChapter = startChapter;
  let singleChapterPartialNote = '';

  for (let i = startChapter - 1; i < requestedEndChapter && i < chapters.length; i++) {
    const ch = chapters[i];
    if (usedChars > 0 && usedChars + ch.content.length > budgetChars) break;
    if (ch.content.length > budgetChars) {
      const subStart = offsetMatch
        ? Math.min(Math.max(0, Number(offsetMatch[1]) - 1), Math.max(0, ch.content.length - 1000))
        : wantsTail
          ? Math.max(0, ch.content.length - budgetChars)
          : 0;
      const chunk = ch.content.slice(subStart, subStart + budgetChars);
      pickedChapters.push(chunk);
      usedChars += chunk.length;
      actualEndChapter = ch.chapter;
      singleChapterPartialNote = `（其中第 ${ch.chapter} 章超长，仅读取章内第 ${subStart + 1}–${subStart + chunk.length} 字）`;
      break;
    }
    pickedChapters.push(ch.content);
    usedChars += ch.content.length;
    actualEndChapter = ch.chapter;
    if (usedChars >= budgetChars) break;
  }

  const allCovered =
    !singleChapterPartialNote &&
    startChapter === 1 &&
    actualEndChapter === chapters.length &&
    usedChars >= fullText.length - 32;
  const coverageNote = allCovered
    ? `完整覆盖全书第 1–${chapters.length} 章`
    : `全书共 ${chapters.length} 章 / ${fullText.length} 字；本轮实际读取第 ${startChapter}–${actualEndChapter} 章（${usedChars} 字）${singleChapterPartialNote}，其余未读部分仅列目录，严禁冒称已审读未覆盖内容；如需继续读取请指定「第 ${Math.min(chapters.length, actualEndChapter + 1)} 章起」或「尾章」`;

  return [
    `【参考原稿：${name}（${coverageNote}）】`,
    `【全稿章节目录】${directoryPreview}`,
    pickedChapters.join('\n\n'),
  ].join('\n');
}

function loadConfirmedProjectGlossary(
  db: DatabaseSync,
  userId: string,
  projectId: string,
  config: TranslationConfig,
): TranslationGlossaryItem[] {
  const rows = db
    .prepare(
      `SELECT structured_json FROM script_documents
       WHERE project_id = ? AND user_id = ? AND kind = 'translation' AND structured_json IS NOT NULL
       ORDER BY created_at ASC, rowid ASC`,
    )
    .all(projectId, userId) as Array<{ structured_json: string }>;

  const map = new Map<string, TranslationGlossaryItem>();
  for (const row of rows) {
    const parsed = parseJsonSafe<TranslationReport | null>(row.structured_json, null);
    if (!parsed?.config || !Array.isArray(parsed.glossary)) continue;
    if (
      parsed.config.targetMarket.trim().toLowerCase() !== config.targetMarket.trim().toLowerCase() ||
      parsed.config.dialogueLanguage.trim().toLowerCase() !== config.dialogueLanguage.trim().toLowerCase()
    ) {
      continue;
    }
    for (const item of parsed.glossary) {
      if (item?.sourceTerm && item?.targetTerm) {
        map.set(item.sourceTerm.trim(), item);
      }
    }
  }
  return Array.from(map.values());
}

function formatTeardownMarkdown(report: TeardownReport): string {
  const lines: string[] = [`# 原片与剧本拉片拆解报告`, ``];
  if (report.coverage) {
    const cov = report.coverage;
    const partialVideo = cov.totalDurationSec > cov.analyzedDurationSec + 0.5;
    const cutDesc =
      cov.samplingMode === 'uniform_fallback'
        ? '未检出明显切镜，采用均匀时间点抽样（非真实剪辑切点）'
        : (cov.hardCutCount ?? 0) === 0 && (cov.fadeCount ?? 0) > 0
          ? `检出黑场渐隐/渐显转场（共 ${cov.fadeCount} 处）`
          : (cov.fadeCount ?? 0) > 0
            ? `检出硬切与黑场渐隐转场（硬切 ${cov.hardCutCount ?? 0} 处 / 渐隐 ${cov.fadeCount} 处）`
            : '按画面特征检出硬切镜头';
    const subSuffix =
      typeof cov.pairedSubtitleCount === 'number' && cov.pairedSubtitleCount > 0
        ? `；已配对并命中 ${cov.pairedSubtitleCount} 个镜头的精确字幕时间轴`
        : '';
    const audioOnlyFallback = subSuffix ? '已依据配对字幕与画面分析' : '仅依据画面分析';
    lines.push(
      `## 实际采样与分析覆盖范围`,
      `- **画面覆盖**：已分析 0–${cov.analyzedDurationSec.toFixed(1)} 秒 / 全片 ${cov.totalDurationSec.toFixed(1)} 秒${partialVideo ? '（超出上限片段未读取，本报告结论仅针对已覆盖区间）' : '（全片完整覆盖）'}`,
      `- **镜头采样方式**：${cutDesc}`,
      `- **音轨与字幕状态**：${
        cov.audioStatus === 'audible'
          ? `已提取前 ${cov.audioAnalyzedSec.toFixed(1)} 秒音轨${subSuffix}`
          : cov.audioStatus === 'silent'
            ? `未检出有效人声音轨（静音或极低音量）${subSuffix}`
            : cov.audioStatus === 'skipped_oversize'
              ? `原视频超过 96 MB，已跳过音轨提取，${audioOnlyFallback}`
              : `音轨解码未成功，${audioOnlyFallback}`
      }`,
      ``,
    );
  }
  lines.push(
    `## 黄金前 3 秒钩子诊断`,
    `- **钩子模型**：${report.hookType || '待定'}`,
    `- **开场拆解**：${report.goldenThreeSecReview || '—'}`,
    `- **平均镜长**：${Number(report.avgShotDurationSec || 0).toFixed(1)} 秒`,
    `- **集尾付费卡点**：${report.payoffCliffhanger || '—'}`,
    `- **可复用反转骨架**：${report.reusableSkeleton || '—'}`,
    ``,
    `## 逐镜头节奏、台词与情绪曲线`,
  );
  for (const s of report.shots) {
    const transText =
      s.transitionType === 'fade' ? ' ｜ 渐隐转场' : s.transitionType === 'hard_cut' ? ' ｜ 硬切' : '';
    const spkText = s.speakerHint ? `（${s.speakerHint}）` : '';
    lines.push(
      `### 镜 #${String(s.shotNumber).padStart(2, '0')} ｜ ${s.timeRange} ｜ ${s.shotScale || '常景'}${transText} ｜ 情绪 ${s.emotionScore}/5`,
      `- 画面动作：${s.visualAction || '—'}`,
      `- 台词转写${spkText}：${s.dialogue || '（无对白）'}`,
      `- 戏剧作用：${s.hookOrBeat || '—'}`,
      ``,
    );
  }
  return lines.join('\n');
}

function formatScoringMarkdown(report: ScoringReport): string {
  const lines: string[] = [
    `# 剧本五维诊断评分报告（总分 ${report.overallScore} / 100 · ${report.verdict}）`,
    ``,
    ...(report.detectedGenre ? [`- **识别题材赛道**：${report.detectedGenre}`] : []),
    `- **一句话梗概**：${report.logline || '—'}`,
    `- **总体审稿结论**：${report.summary || '—'}`,
  ];
  if (report.healthMetrics) {
    const hm = report.healthMetrics;
    lines.push(
      `- **客观文本体检**：体检分 ${hm.healthScore100}/100 ｜ 预估时长 ${hm.estimatedDurationSec} 秒 ｜ 对白 ${hm.totalDialogues} 句 / 动作 ${hm.totalActions} 处 ｜ 套话命中 ${hm.slopHits.length} 处 / 节奏预警 ${hm.pacingAlerts.length} 处`,
    );
  }
  lines.push(``, `## 五维锚点明细与原文证据定位`);
  for (const d of report.dimensions) {
    lines.push(
      `### ${d.dimension}：${d.score} / ${d.maxScore}（${d.anchorSummary}）`,
      `- **定位集场**：${d.episodeScene || '全剧'}`,
      `- **原文引用**：「${d.quote || '—'}」`,
      `- **核心问题**：${d.issue || '—'}`,
      `- **修改建议**：${d.fixSuggestion || '—'}`,
      ``,
    );
  }
  return lines.join('\n');
}

function formatTranslationMarkdown(
  report: TranslationReport,
  explicitSaveContent?: string,
): string {
  const lines: string[] = [
    `# 剧本本土化双语译本（${report.config.targetMarket} · ${report.config.dialogueLanguage}）`,
    ``,
    `- **源语言**：${report.config.scriptLanguage || '简体中文'}`,
    `- **目标对白语言**：${report.config.dialogueLanguage}`,
    `- **画面提示词语言**：${report.config.promptLanguage || report.config.dialogueLanguage}`,
    ``,
  ];

  if (report.glossary.length > 0) {
    lines.push(`## 锁定人名与术语对照表`);
    for (const g of report.glossary) {
      lines.push(`- **${g.sourceTerm}** → **${g.targetTerm}**（${g.category}${g.note ? `：${g.note}` : ''}）`);
    }
    lines.push(``);
  }

  if (report.culturalNotes.length > 0) {
    lines.push(`## 本土化改写说明`);
    for (const note of report.culturalNotes) {
      lines.push(`- ${note}`);
    }
    lines.push(``);
  }

  const candidateBody = (explicitSaveContent ?? '').trim();
  if (candidateBody.length > 0) {
    lines.push(`## 译稿正文`, candidateBody, ``);
  }

  if (report.lines.length > 0) {
    lines.push(`## 逐句双语对白与口型对照`);
    for (const line of report.lines) {
      const prefix = line.speaker ? `${line.speaker}：` : '';
      lines.push(
        `### ${line.anchorId || '对白'}`,
        `- 原文：${prefix}${line.sourceText}`,
        ...(line.literalDraft ? [`- 直译底稿：${line.literalDraft}`] : []),
        `- 本土化译文：${prefix}${line.localizedText}`,
        ...(line.lipSyncHint ? [`- 口型与时长提示：${line.lipSyncHint}`] : []),
        ``,
      );
    }
  }

  return lines.join('\n').trim();
}

function sendSse(res: ServerResponse, event: string, data: object): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function jsonReply(res: ServerResponse, status: number, body: object): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

export async function handleScriptApi(
  db: DatabaseSync,
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  drain: Drain,
  upstreamFetch: typeof fetch = fetch,
  beeftvOptions: BeeftvBridgeOptions = {},
): Promise<boolean> {
  if (!pathname.startsWith('/api/script/')) return false;

  const user = getSessionUser(db, req);
  if (!user) {
    jsonReply(res, 401, { error: '请先登录玄机万构账号' });
    return true;
  }

  const method = req.method === 'HEAD' ? 'GET' : (req.method ?? 'GET');
  const currentBeeftvAuthorized = () => {
    const freshUser = getSessionUser(db, req);
    return isBeeftvCanvasEnabledForUser(freshUser, beeftvOptions);
  };
  const assertStillAuthorizedForBeeftv = () => {
    const freshUser = getSessionUser(db, req);
    if (!freshUser || freshUser.id !== user.id) {
      throw new AppError(401, '登录状态已失效，请重新登录');
    }
    if (!isBeeftvCanvasEnabledForUser(freshUser, beeftvOptions)) {
      throw new AppError(403, '当前账号的 BeefTV 无限画布权限已变更');
    }
  };
  const projectProjection = (projectId: string) =>
    getProjectRecord(db, user.id, projectId, { includeBeeftvLink: currentBeeftvAuthorized() });

  // 1. Word (.docx) 标准排版下载（流式直出二进制）
  const docxMatch = /^\/api\/script\/documents\/([^/]+)\/docx$/.exec(pathname);
  if (docxMatch && method === 'GET') {
    const docRow = db
      .prepare('SELECT * FROM script_documents WHERE id = ? AND user_id = ?')
      .get(docxMatch[1], user.id) as Record<string, unknown> | undefined;
    if (!docRow) throw new AppError(404, '要下载的稿件不存在');
    const doc = toDocumentDto(docRow, true);
    requireStudioProjectOwner(db, user.id, doc.projectId);
    const docxBytes = buildManuscriptDocx({
      title: `${doc.title}（第${doc.version}版）`,
      kind: doc.kind,
      content: doc.content,
    });
    const safeFileName = `${doc.title.replace(/[\\/:*?"<>|]/g, '_')}_V${doc.version}.docx`;
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'Content-Length': String(docxBytes.length),
      'Content-Disposition': `attachment; filename="script.docx"; filename*=UTF-8''${encodeURIComponent(safeFileName)}`,
      'Cache-Control': 'no-store',
    });
    res.end(docxBytes);
    return true;
  }

  // 1b. 按需拉取单篇历史稿件完整正文与结构化报告
  const getDocMatch = /^\/api\/script\/documents\/([^/]+)$/.exec(pathname);
  if (getDocMatch && method === 'GET') {
    const docRow = db
      .prepare('SELECT * FROM script_documents WHERE id = ? AND user_id = ?')
      .get(getDocMatch[1], user.id) as Record<string, unknown> | undefined;
    if (!docRow) throw new AppError(404, '稿件不存在');
    requireStudioProjectOwner(db, user.id, String(docRow.project_id));
    jsonReply(res, 200, { document: toDocumentDto(docRow, true) });
    return true;
  }

  // 1c. 断流后查询任务真实结算状态与成果（B01 / B03）
  const taskStatusMatch = /^\/api\/script\/tasks\/([^/]+)$/.exec(pathname);
  if (taskStatusMatch && method === 'GET') {
    recoverPendingScriptRefunds(db, user.id);
    const clientTaskKey = decodeURIComponent(taskStatusMatch[1]);
    const taskRow = db
      .prepare('SELECT * FROM script_tasks WHERE user_id = ? AND client_task_key = ?')
      .get(user.id, clientTaskKey) as Record<string, unknown> | undefined;
    const profile = getUser(db, user.id);
    if (!taskRow) {
      jsonReply(res, 200, { found: false, credits: profile.credits });
      return true;
    }
    const status = String(taskRow.status) as 'running' | 'succeeded' | 'failed' | 'refund_pending';
    const assistantMsgRow = taskRow.assistant_message_id
      ? (db
          .prepare('SELECT * FROM script_messages WHERE id = ? AND user_id = ?')
          .get(String(taskRow.assistant_message_id), user.id) as Record<string, unknown> | undefined)
      : undefined;
    const docRow = taskRow.document_id
      ? (db
          .prepare('SELECT * FROM script_documents WHERE id = ? AND user_id = ?')
          .get(String(taskRow.document_id), user.id) as Record<string, unknown> | undefined)
      : undefined;
    const docDto = docRow ? toDocumentDto(docRow, true) : null;
    let sourceDocDto: ScriptDocumentRecord | null = null;
    if (docDto?.kind === 'scoring' && docDto.structuredJson) {
      const parsedScore = parseJsonSafe<{ sourceDocumentId?: string | null } | null>(docDto.structuredJson, null);
      if (parsedScore?.sourceDocumentId) {
        const srcRow = db
          .prepare('SELECT * FROM script_documents WHERE id = ? AND user_id = ?')
          .get(String(parsedScore.sourceDocumentId), user.id) as Record<string, unknown> | undefined;
        if (srcRow) sourceDocDto = toDocumentDto(srcRow, true);
      }
    }
    const projectId = String(taskRow.project_id);
    let latestProject = null;
    try {
      requireStudioProjectOwner(db, user.id, projectId);
      latestProject = projectProjection(projectId);
    } catch {
      latestProject = null;
    }
    const latestBible = latestProject ? listProjectBibleDtos(db, user.id, latestProject.id, 'DESC') : [];
    jsonReply(res, 200, {
      found: true,
      status,
      creditCost: Number(taskRow.credit_cost || 0),
      refunded: status === 'failed',
      refundPending: status === 'refund_pending',
      errorMessage: taskRow.error_message ? String(taskRow.error_message) : null,
      assistantMessage: assistantMsgRow ? toMessageDto(assistantMsgRow) : null,
      document: docDto,
      sourceDocument: sourceDocDto,
      bible: latestBible,
      project: latestProject,
      credits: profile.credits,
    });
    return true;
  }

  // 2. 项目工作台快照加载
  const wsMatch = /^\/api\/script\/projects\/([^/]+)\/workspace$/.exec(pathname);
  if (wsMatch && method === 'GET') {
    recoverPendingScriptRefunds(db, user.id);
    const projectRow = requireStudioProjectOwner(db, user.id, wsMatch[1]);
    const sessions = ensureDefaultSession(db, user.id, projectRow.id);
    const activeSessionId = sessions[0].id;
    const messages = (
      db
        .prepare('SELECT * FROM script_messages WHERE session_id = ? AND user_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(activeSessionId, user.id) as Array<Record<string, unknown>>
    ).map(toMessageDto);
    const eagerDocRows = db
      .prepare(
        `SELECT * FROM script_documents
         WHERE project_id = ? AND user_id = ?
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(projectRow.id, user.id, EAGER_DOCUMENT_CONTENT_LIMIT) as Array<Record<string, unknown>>;
    const olderSummaryDocRows = db
      .prepare(
        `SELECT id, project_id, session_id, title, kind, version, '' AS content,
                stats_json, toc_json, NULL AS structured_json, created_at
         FROM script_documents
         WHERE project_id = ? AND user_id = ?
         ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?`,
      )
      .all(projectRow.id, user.id, EAGER_DOCUMENT_CONTENT_LIMIT) as Array<Record<string, unknown>>;
    const documents = [
      ...eagerDocRows.map((row) => toDocumentDto(row, true)),
      ...olderSummaryDocRows.map((row) => toDocumentDto(row, false)),
    ];
    const materials = (
      db
        .prepare(
          `SELECT id, project_id, name, mime_type, kind, char_count,
                  SUBSTR(full_text, 1, 240) AS text_preview, meta_json, created_at
           FROM script_materials
           WHERE project_id = ? AND user_id = ?
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(projectRow.id, user.id) as Array<Record<string, unknown>>
    ).map(toMaterialDto);
    const bible = listProjectBibleDtos(db, user.id, projectRow.id, 'DESC');
    const requirements = (
      db
        .prepare('SELECT * FROM script_requirements WHERE project_id = ? AND user_id = ? ORDER BY updated_at DESC')
        .all(projectRow.id, user.id) as Array<Record<string, unknown>>
    ).map(toRequirementDto);
    const textModels = listAvailableTextChannels(db).map((ch) => ({
      key: ch.requestModelKey,
      label: ch.displayLabel,
      providerName: ch.providerName,
      protocol: ch.protocol,
    }));

    jsonReply(res, 200, {
      sessions,
      activeSessionId,
      messages,
      documents,
      materials,
      bible,
      requirements,
      textModels,
      project: projectProjection(projectRow.id),
    });
    return true;
  }

  // 3. 会话消息查询
  const sessMsgMatch = /^\/api\/script\/sessions\/([^/]+)\/messages$/.exec(pathname);
  if (sessMsgMatch && method === 'GET') {
    const sessRow = db
      .prepare('SELECT * FROM script_sessions WHERE id = ? AND user_id = ?')
      .get(sessMsgMatch[1], user.id) as Record<string, unknown> | undefined;
    if (!sessRow) throw new AppError(404, '会话不存在');
    requireStudioProjectOwner(db, user.id, String(sessRow.project_id));
    const messages = (
      db
        .prepare('SELECT * FROM script_messages WHERE session_id = ? AND user_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(sessMsgMatch[1], user.id) as Array<Record<string, unknown>>
    ).map(toMessageDto);
    jsonReply(res, 200, { session: toSessionDto(sessRow), messages });
    return true;
  }

  // 读取请求体（兼容大原稿与视频切镜压缩音轨上传）
  const body = await readScriptBody(req);

  // 3b. 无状态解析 DOCX 纯文本（供前端选文件后实时规划章节与预提取术语，不写数据库、不建空项目，B06）
  if (pathname === '/api/script/parse-docx' && method === 'POST') {
    const b64 = typeof body.docxBase64 === 'string' ? body.docxBase64.trim() : '';
    if (!b64) throw new AppError(400, '请提供有效的 Word 文档内容');
    const textContent = extractDocxPlainText(Buffer.from(b64, 'base64'));
    jsonReply(res, 200, { textContent, charCount: textContent.length });
    return true;
  }

  // 4. 新建会话
  const createSessMatch = /^\/api\/script\/projects\/([^/]+)\/sessions$/.exec(pathname);
  if (createSessMatch && method === 'POST') {
    const proj = requireStudioProjectOwner(db, user.id, createSessMatch[1]);
    const mainAgent = sanitizeMainAgent(body.mainAgent);
    const skillOverlays = sanitizeOverlays(body.skillOverlays);
    const agentMeta = MAIN_AGENT_CATALOG.find((a) => a.id === mainAgent);
    const title = asStr(body.title) || `${agentMeta?.shortLabel || '剧本'}共创`;
    const id = randomUUID();
    const now = Date.now();
    db.prepare(
      `INSERT INTO script_sessions (id, project_id, user_id, title, main_agent, skill_overlays_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, proj.id, user.id, title.slice(0, 60), mainAgent, JSON.stringify(skillOverlays), now, now);
    const row = db.prepare('SELECT * FROM script_sessions WHERE id = ?').get(id) as Record<string, unknown>;
    jsonReply(res, 201, { session: toSessionDto(row) });
    return true;
  }

  // 5. 更新会话能力配置或标题（切换本身不扣分、不发请求）
  const patchSessMatch = /^\/api\/script\/sessions\/([^/]+)$/.exec(pathname);
  if (patchSessMatch && method === 'PATCH') {
    const sessRow = db
      .prepare('SELECT * FROM script_sessions WHERE id = ? AND user_id = ?')
      .get(patchSessMatch[1], user.id) as Record<string, unknown> | undefined;
    if (!sessRow) throw new AppError(404, '会话不存在');
    requireStudioProjectOwner(db, user.id, String(sessRow.project_id));
    const current = toSessionDto(sessRow);
    const nextTitle = body.title !== undefined ? (asStr(body.title) || current.title).slice(0, 60) : current.title;
    const nextAgent = body.mainAgent !== undefined ? sanitizeMainAgent(body.mainAgent, current.mainAgent) : current.mainAgent;
    const nextOverlays = body.skillOverlays !== undefined ? sanitizeOverlays(body.skillOverlays) : current.skillOverlays;
    const now = Date.now();
    db.prepare(
      'UPDATE script_sessions SET title = ?, main_agent = ?, skill_overlays_json = ?, updated_at = ? WHERE id = ? AND user_id = ?',
    ).run(nextTitle, nextAgent, JSON.stringify(nextOverlays), now, current.id, user.id);
    const updated = db.prepare('SELECT * FROM script_sessions WHERE id = ?').get(current.id) as Record<string, unknown>;
    jsonReply(res, 200, { session: toSessionDto(updated) });
    return true;
  }

  // 6. 上传项目原稿（TXT / MD / SRT / VTT / DOCX / 视频切镜元数据，仅落库准备素材不扣费）
  const matMatch = /^\/api\/script\/projects\/([^/]+)\/materials$/.exec(pathname);
  if (matMatch && method === 'POST') {
    const proj = requireStudioProjectOwner(db, user.id, matMatch[1]);
    const name = asStr(body.name);
    if (!name) throw new AppError(400, '请提供原稿文件名称');
    const mimeType = asStr(body.mimeType, 'text/plain');
    const kind = body.kind === 'video' ? 'video' : body.kind === 'subtitle' ? 'subtitle' : 'document';

    let fullText = '';
    if (typeof body.docxBase64 === 'string' && body.docxBase64.trim()) {
      const buf = Buffer.from(body.docxBase64.trim(), 'base64');
      fullText = extractDocxPlainText(buf);
    } else if (typeof body.textContent === 'string') {
      fullText = body.textContent.replace(/^\uFEFF/, '');
    }

    if (kind !== 'video' && !fullText.trim()) {
      throw new AppError(400, '原稿内容为空，请选择包含有效文字的文档');
    }

    const metaObj = sanitizeMaterialMetaJson(isObj(body.meta) ? JSON.stringify(body.meta) : '') ?? '{}';
    const id = randomUUID();
    const now = Date.now();
    db.prepare(
      `INSERT INTO script_materials (id, project_id, user_id, name, mime_type, kind, char_count, full_text, meta_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, proj.id, user.id, name.slice(0, 120), mimeType, kind, fullText.length, fullText, metaObj, now);
    const row = db.prepare('SELECT * FROM script_materials WHERE id = ?').get(id) as Record<string, unknown>;
    jsonReply(res, 201, { material: toMaterialDto(row) });
    return true;
  }

  // 7. 手动新增或编辑稿件保存新版本（严格校验会话归属并返回最新 project 时间戳）
  const createDocMatch = /^\/api\/script\/projects\/([^/]+)\/documents$/.exec(pathname);
  if (createDocMatch && method === 'POST') {
    const proj = requireStudioProjectOwner(db, user.id, createDocMatch[1]);
    const title = asStr(body.title, `${proj.name} · 剧本稿`);
    const kind = VALID_DOC_KINDS.has(body.kind as ScriptDocumentKind) ? (body.kind as ScriptDocumentKind) : 'script';
    const content = typeof body.content === 'string' ? body.content : '';
    if (!content.trim()) throw new AppError(400, '稿件正文不能为空');
    const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : null;
    if (sessionId) {
      const ownsSession = db
        .prepare('SELECT 1 FROM script_sessions WHERE id = ? AND project_id = ? AND user_id = ?')
        .get(sessionId, proj.id, user.id);
      if (!ownsSession) {
        throw new AppError(400, '所关联的创作会话不属于当前剧本项目');
      }
    }
    const saved = runInTransaction(db, () =>
      saveVersionedDocument(db, {
        userId: user.id,
        projectId: proj.id,
        sessionId,
        title,
        kind,
        content,
      }),
    );
    jsonReply(res, 201, {
      document: saved,
      project: projectProjection(proj.id),
    });
    return true;
  }

  // 8. 设定库审批确认 / 拒绝（确认变更时原子替换原条目并继承关联资产）
  const bibleDecisionMatch = /^\/api\/script\/bible\/([^/]+)\/decision$/.exec(pathname);
  if (bibleDecisionMatch && method === 'POST') {
    const row = db
      .prepare('SELECT * FROM script_story_bible WHERE id = ? AND user_id = ?')
      .get(bibleDecisionMatch[1], user.id) as Record<string, unknown> | undefined;
    if (!row) throw new AppError(404, '该设定提案不存在');
    const projectId = String(row.project_id);
    requireStudioProjectOwner(db, user.id, projectId);
    const decision: StoryBibleStatus = body.decision === 'reject' ? 'rejected' : 'confirmed';

    const updatedItem = runInTransaction(db, () => {
      const now = Date.now();
      if (decision === 'confirmed') {
        let inheritedAssetId = row.synced_asset_id ? String(row.synced_asset_id) : null;
        let inheritedHash = row.last_synced_hash ? String(row.last_synced_hash) : null;

        // 查找显式 replaces_id 或同名同类别旧已确认条目，原子替换并继承已绑定资产
        const oldCandidates = db
          .prepare(
            `SELECT id, synced_asset_id, last_synced_hash FROM script_story_bible
             WHERE project_id = ? AND user_id = ? AND id != ?
               AND (id = ? OR (status = 'confirmed' AND category = ? AND name = ?))`,
          )
          .all(
            projectId,
            user.id,
            bibleDecisionMatch[1],
            row.replaces_id ? String(row.replaces_id) : '',
            String(row.category),
            String(row.name),
          ) as Array<{ id: string; synced_asset_id: string | null; last_synced_hash: string | null }>;

        for (const old of oldCandidates) {
          if (!inheritedAssetId && old.synced_asset_id) {
            inheritedAssetId = old.synced_asset_id;
            inheritedHash = old.last_synced_hash;
          }
          db.prepare('DELETE FROM script_story_bible WHERE id = ? AND user_id = ?').run(old.id, user.id);
        }

        db.prepare(
          `UPDATE script_story_bible
           SET status = 'confirmed', replaces_id = NULL, synced_asset_id = ?, last_synced_hash = ?, updated_at = ?
           WHERE id = ? AND user_id = ?`,
        ).run(inheritedAssetId, inheritedHash, now, bibleDecisionMatch[1], user.id);
      } else {
        db.prepare('UPDATE script_story_bible SET status = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(
          'rejected',
          now,
          bibleDecisionMatch[1],
          user.id,
        );
      }

      const fresh = db
        .prepare('SELECT * FROM script_story_bible WHERE id = ?')
        .get(bibleDecisionMatch[1]) as Record<string, unknown>;
      return toBibleDto(fresh);
    });

    jsonReply(res, 200, {
      item: updatedItem,
      bible: listProjectBibleDtos(db, user.id, projectId, 'DESC'),
    });
    return true;
  }

  const createBibleMatch = /^\/api\/script\/projects\/([^/]+)\/bible$/.exec(pathname);
  if (createBibleMatch && method === 'POST') {
    const proj = requireStudioProjectOwner(db, user.id, createBibleMatch[1]);
    const category = VALID_BIBLE_CATEGORIES.has(body.category as StoryBibleCategory)
      ? (body.category as StoryBibleCategory)
      : 'character';
    const name = asStr(body.name);
    const summary = asStr(body.summary);
    if (!name || !summary) throw new AppError(400, '请填写设定名称与核心特征说明');
    const details = asStr(body.details);
    const sourceEpisode = asStr(body.sourceEpisode);
    const item = runInTransaction(db, () => {
      const now = Date.now();
      const existingConfirmed = db
        .prepare(
          `SELECT id, synced_asset_id, last_synced_hash FROM script_story_bible
           WHERE project_id = ? AND user_id = ? AND category = ? AND name = ? AND status = 'confirmed'
           LIMIT 1`,
        )
        .get(proj.id, user.id, category, name.slice(0, 60)) as
        | { id: string; synced_asset_id: string | null; last_synced_hash: string | null }
        | undefined;
      if (existingConfirmed) {
        db.prepare(
          `UPDATE script_story_bible
           SET summary = ?, details = ?, source_episode = COALESCE(?, source_episode), updated_at = ?
           WHERE id = ? AND user_id = ?`,
        ).run(summary, details, sourceEpisode || null, now, existingConfirmed.id, user.id);
        const row = db.prepare('SELECT * FROM script_story_bible WHERE id = ?').get(existingConfirmed.id) as Record<string, unknown>;
        return toBibleDto(row);
      }
      const id = randomUUID();
      db.prepare(
        `INSERT INTO script_story_bible
          (id, project_id, user_id, category, name, summary, details, status, source_episode, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?)`,
      ).run(id, proj.id, user.id, category, name.slice(0, 60), summary, details, sourceEpisode || null, now);
      const row = db.prepare('SELECT * FROM script_story_bible WHERE id = ?').get(id) as Record<string, unknown>;
      return toBibleDto(row);
    });
    jsonReply(res, 201, { item, bible: listProjectBibleDtos(db, user.id, proj.id, 'DESC') });
    return true;
  }

  // 9. 创作要求清单：手动新增 / 切换启用停用
  const createReqMatch = /^\/api\/script\/projects\/([^/]+)\/requirements$/.exec(pathname);
  if (createReqMatch && method === 'POST') {
    const proj = requireStudioProjectOwner(db, user.id, createReqMatch[1]);
    const ruleText = asStr(body.ruleText);
    if (!ruleText) throw new AppError(400, '请填写要遵守的创作要求');
    const id = randomUUID();
    const now = Date.now();
    db.prepare(
      `INSERT INTO script_requirements (id, project_id, user_id, rule_text, source_quote, active, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?)`,
    ).run(id, proj.id, user.id, ruleText.slice(0, 240), asStr(body.sourceQuote, '手动添加'), now);
    const row = db.prepare('SELECT * FROM script_requirements WHERE id = ?').get(id) as Record<string, unknown>;
    jsonReply(res, 201, { requirement: toRequirementDto(row) });
    return true;
  }

  const patchReqMatch = /^\/api\/script\/requirements\/([^/]+)$/.exec(pathname);
  if (patchReqMatch && method === 'PATCH') {
    const row = db
      .prepare('SELECT * FROM script_requirements WHERE id = ? AND user_id = ?')
      .get(patchReqMatch[1], user.id) as Record<string, unknown> | undefined;
    if (!row) throw new AppError(404, '该创作要求不存在');
    requireStudioProjectOwner(db, user.id, String(row.project_id));
    const active = body.active !== undefined ? (body.active ? 1 : 0) : Number(row.active);
    const ruleText = body.ruleText !== undefined ? (asStr(body.ruleText) || String(row.rule_text)) : String(row.rule_text);
    const now = Date.now();
    db.prepare('UPDATE script_requirements SET rule_text = ?, active = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(
      ruleText.slice(0, 240),
      active,
      now,
      patchReqMatch[1],
      user.id,
    );
    const updated = db.prepare('SELECT * FROM script_requirements WHERE id = ?').get(patchReqMatch[1]) as Record<string, unknown>;
    jsonReply(res, 200, { requirement: toRequirementDto(updated) });
    return true;
  }

  // 10. 一键保存人物、场景和道具到「我的资产」（支持指定条目与提案原子确认同步，按同步基线保护外部手改，B08）
  const syncAssetsMatch = /^\/api\/script\/projects\/([^/]+)\/sync-assets$/.exec(pathname);
  if (syncAssetsMatch && method === 'POST') {
    const proj = requireStudioProjectOwner(db, user.id, syncAssetsMatch[1]);
    const hasScopedBibleIds = Array.isArray(body.bibleIds);
    const requestedBibleIds = hasScopedBibleIds
      ? Array.from(
          new Set(
            (body.bibleIds as unknown[])
              .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
              .map((x) => x.trim()),
          ),
        )
      : [];
    if (hasScopedBibleIds && requestedBibleIds.length === 0) {
      throw new AppError(400, '请至少选择一项要保存的人物、场景或道具');
    }
    const confirmProposed = body.confirmProposed === true;
    const expectedUpdatedAtById = isObj(body.expectedUpdatedAtById) ? body.expectedUpdatedAtById : null;

    const catMap: Record<string, AssetCategory> = {
      character: '人设',
      scene: '场景',
      key_item: '道具',
    };
    const forceOverwrite = body.forceOverwrite === true;
    const cleanSourceProjName = proj.name.replace(/^【工具】\s*/, '').trim() || proj.name;

    const result = runInTransaction(db, () => {
      const now = Date.now();
      let rows: Array<Record<string, unknown>> = [];

      if (hasScopedBibleIds) {
        const fetched = db
          .prepare(
            `SELECT * FROM script_story_bible
             WHERE project_id = ? AND user_id = ?
               AND category IN ('character', 'scene', 'key_item')
               AND id IN (${requestedBibleIds.map(() => '?').join(',')})`,
          )
          .all(proj.id, user.id, ...requestedBibleIds) as Array<Record<string, unknown>>;
        if (fetched.length !== requestedBibleIds.length) {
          throw new AppError(404, '部分待同步设定不存在或不属于当前项目，请刷新后重试');
        }
        for (const r of fetched) {
          const rid = String(r.id);
          if (expectedUpdatedAtById && typeof expectedUpdatedAtById[rid] === 'number') {
            if (Number(r.updated_at) !== Number(expectedUpdatedAtById[rid])) {
              throw new AppError(409, `设定「${String(r.name)}」已发生变更，请核对最新内容后再保存`);
            }
          }
          const st = String(r.status);
          if (st === 'rejected') {
            throw new AppError(400, `设定「${String(r.name)}」已被驳回，无法同步入库`);
          }
          if (st === 'proposed') {
            if (!confirmProposed) {
              throw new AppError(400, `设定「${String(r.name)}」尚未确认，请先确认后再同步`);
            }
            let inheritedAssetId = r.synced_asset_id ? String(r.synced_asset_id) : null;
            let inheritedHash = r.last_synced_hash ? String(r.last_synced_hash) : null;
            const oldCandidates = db
              .prepare(
                `SELECT id, synced_asset_id, last_synced_hash FROM script_story_bible
                 WHERE project_id = ? AND user_id = ? AND id != ?
                   AND (id = ? OR (status = 'confirmed' AND category = ? AND name = ?))`,
              )
              .all(
                proj.id,
                user.id,
                rid,
                r.replaces_id ? String(r.replaces_id) : '',
                String(r.category),
                String(r.name),
              ) as Array<{ id: string; synced_asset_id: string | null; last_synced_hash: string | null }>;
            for (const old of oldCandidates) {
              if (!inheritedAssetId && old.synced_asset_id) {
                inheritedAssetId = old.synced_asset_id;
                inheritedHash = old.last_synced_hash;
              }
              db.prepare('DELETE FROM script_story_bible WHERE id = ? AND user_id = ?').run(old.id, user.id);
            }
            db.prepare(
              `UPDATE script_story_bible
               SET status = 'confirmed', replaces_id = NULL, synced_asset_id = ?, last_synced_hash = ?, updated_at = ?
               WHERE id = ? AND user_id = ?`,
            ).run(inheritedAssetId, inheritedHash, now, rid, user.id);
          }
        }
        rows = db
          .prepare(
            `SELECT * FROM script_story_bible
             WHERE project_id = ? AND user_id = ? AND status = 'confirmed'
               AND id IN (${requestedBibleIds.map(() => '?').join(',')})
             ORDER BY updated_at ASC`,
          )
          .all(proj.id, user.id, ...requestedBibleIds) as Array<Record<string, unknown>>;
      } else {
        rows = db
          .prepare(
            `SELECT * FROM script_story_bible
             WHERE project_id = ? AND user_id = ? AND status = 'confirmed'
               AND category IN ('character', 'scene', 'key_item')
             ORDER BY updated_at ASC`,
          )
          .all(proj.id, user.id) as Array<Record<string, unknown>>;
      }

      if (!rows.length) {
        throw new AppError(400, '设定库中还没有已确认的人物、场景或道具，请先确认设定或手动添加');
      }

      let characterCount = 0;
      let sceneCount = 0;
      let propCount = 0;
      let protectedCount = 0;

      for (const item of rows) {
        const rawCat = String(item.category);
        const assetCat = catMap[rawCat];
        if (!assetCat) continue;
        const name = String(item.name).trim();
        const desc = [String(item.summary), String(item.details || ''), `来源剧目：《${cleanSourceProjName}》`]
          .filter(Boolean)
          .join('\n');
        const currentBibleHash = bibleAssetBaselineHash(name, assetCat, desc);
        const lastSyncedHash = item.last_synced_hash ? String(item.last_synced_hash) : null;

        let assetId = item.synced_asset_id ? String(item.synced_asset_id) : '';
        let handledExisting = false;

        if (assetId) {
          const existingAsset = db
            .prepare('SELECT id, name, category, description FROM assets WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
            .get(assetId, user.id) as
            | { id: string; name: string; category: AssetCategory; description: string }
            | undefined;

          if (existingAsset) {
            handledExisting = true;
            const currentAssetHash = bibleAssetBaselineHash(
              existingAsset.name,
              existingAsset.category,
              existingAsset.description,
            );
            const bibleUnchanged = lastSyncedHash === currentBibleHash;
            const legacyUnbaselinedDiff = lastSyncedHash === null && currentAssetHash !== currentBibleHash;
            const manuallyEditedInAssets =
              Boolean(lastSyncedHash && currentAssetHash !== lastSyncedHash) || legacyUnbaselinedDiff;

            if (bibleUnchanged) {
              // 设定未变，不重写，避免刷新时间戳或覆盖用户在资产页的手改
            } else if (lastSyncedHash === null && currentAssetHash === currentBibleHash) {
              // 历史无基线存量但两边完全一致：仅补齐同步基线不改写资产
              db.prepare('UPDATE script_story_bible SET last_synced_hash = ?, updated_at = ? WHERE id = ?').run(
                currentBibleHash,
                now,
                String(item.id),
              );
            } else if (manuallyEditedInAssets && !forceOverwrite) {
              // 用户已在「我的资产」手动编辑过该条目（或旧数据两边不一致），默认保护手改不覆盖
              protectedCount += 1;
            } else {
              db.prepare(
                'UPDATE assets SET name = ?, category = ?, description = ?, updated_at = MAX(updated_at + 1, ?) WHERE id = ? AND user_id = ?',
              ).run(name, assetCat, desc, now, assetId, user.id);
              db.prepare('UPDATE script_story_bible SET last_synced_hash = ?, updated_at = ? WHERE id = ?').run(
                currentBibleHash,
                now,
                String(item.id),
              );
            }
          }
        }

        if (!handledExisting) {
          assetId = randomUUID();
          db.prepare(
            'INSERT INTO assets (id, user_id, name, category, description, preview, updated_at) VALUES (?, ?, ?, ?, ?, NULL, ?)',
          ).run(assetId, user.id, name, assetCat, desc, now);
          db.prepare(
            'UPDATE script_story_bible SET synced_asset_id = ?, last_synced_hash = ?, updated_at = ? WHERE id = ?',
          ).run(assetId, currentBibleHash, now, String(item.id));
        }

        if (rawCat === 'character') characterCount++;
        else if (rawCat === 'scene') sceneCount++;
        else if (rawCat === 'key_item') propCount++;
      }

      return {
        total: characterCount + sceneCount + propCount,
        protectedCount,
        counts: { character: characterCount, scene: sceneCount, prop: propCount },
      };
    });

    const summaryParts: string[] = [];
    if (result.counts.character) summaryParts.push(`${result.counts.character} 个人物`);
    if (result.counts.scene) summaryParts.push(`${result.counts.scene} 个场景`);
    if (result.counts.prop) summaryParts.push(`${result.counts.prop} 个道具`);
    const protectedSuffix = result.protectedCount ? `（其中 ${result.protectedCount} 项保留了你在资产库的手改内容）` : '';

    jsonReply(res, 200, {
      ...result,
      summaryText: `已同步 ${summaryParts.join('、')} 到「我的资产」${protectedSuffix}`,
      assets: listAssetRecords(db, user.id),
      bible: listProjectBibleDtos(db, user.id, proj.id, 'DESC'),
      project: projectProjection(proj.id),
    });
    return true;
  }

  // 10b. 打开画布前确保该项目已初始化画布流（B13），若当前账号已启用 BeefTV 则同步确保关联画布存在
  const ensureCanvasMatch = /^\/api\/script\/projects\/([^/]+)\/ensure-canvas$/.exec(pathname);
  if (ensureCanvasMatch && method === 'POST') {
    const proj = requireStudioProjectOwner(db, user.id, ensureCanvasMatch[1]);
    let beeftvMeta: { beeftvCanvasId: string; beeftvRevision: number } | null = null;
    if (currentBeeftvAuthorized()) {
      beeftvMeta = await ensureBeeftvCanvasForProject(
        db,
        user,
        { id: proj.id, name: proj.name },
        {
          ...beeftvOptions,
          fetchImpl: beeftvOptions.fetchImpl ?? upstreamFetch,
          assertStillAuthorized: assertStillAuthorizedForBeeftv,
        },
      );
      // 异步等待后输出受限字段前再次核验实时会话与权限（B06）
      assertStillAuthorizedForBeeftv();
    }
    const flow = ensureProjectCanvasFlow(db, user.id, proj.id);
    const stillAuthorized = currentBeeftvAuthorized();
    jsonReply(res, 200, {
      flowId: flow.id,
      canvasRevision: flow.canvasRevision,
      ...(beeftvMeta && stillAuthorized
        ? { beeftvCanvasId: beeftvMeta.beeftvCanvasId, beeftvRevision: beeftvMeta.beeftvRevision }
        : {}),
      project: projectProjection(proj.id),
    });
    return true;
  }

  // 11. 拆分镜并写入「智能画布」（复用画布初始化迁移、30 份上限备份、乐观版本校验与扩展字段保留；若已启用 BeefTV 则同步写入原生分镜表）
  const pushCanvasMatch = /^\/api\/script\/projects\/([^/]+)\/push-to-canvas$/.exec(pathname);
  if (pushCanvasMatch && method === 'POST') {
    const proj = requireStudioProjectOwner(db, user.id, pushCanvasMatch[1]);
    const docId = asStr(body.documentId);
    if (body.mode !== 'append' && body.mode !== 'replace') {
      throw new AppError(400, '请明确选择「追加到现有画布」或「替换现有画布」');
    }
    const mode: 'append' | 'replace' = body.mode;
    if (typeof body.expectedRevision !== 'number' || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision <= 0) {
      throw new AppError(400, '请先获取并确认当前画布版本号（expectedRevision）后再写入分镜');
    }
    const expectedRevision = body.expectedRevision;
    const expectedFlowId = asStr(body.flowId) || undefined;
    const expectedBeeftvCanvasId = asStr(body.expectedBeeftvCanvasId) || undefined;
    const expectedBeeftvRevision =
      typeof body.expectedBeeftvRevision === 'number' &&
      Number.isSafeInteger(body.expectedBeeftvRevision) &&
      body.expectedBeeftvRevision >= 0
        ? body.expectedBeeftvRevision
        : undefined;

    const docRow = docId
      ? (db
          .prepare('SELECT * FROM script_documents WHERE id = ? AND project_id = ? AND user_id = ?')
          .get(docId, proj.id, user.id) as Record<string, unknown> | undefined)
      : (db
          .prepare(
            `SELECT * FROM script_documents WHERE project_id = ? AND user_id = ?
             AND kind IN ('script', 'teardown') ORDER BY created_at DESC, rowid DESC LIMIT 1`,
          )
          .get(proj.id, user.id) as Record<string, unknown> | undefined);

    if (!docRow) throw new AppError(400, '当前项目还没有可拆解分镜的剧本或拉片稿件');
    const doc = toDocumentDto(docRow, true);

    const teardown = doc.kind === 'teardown' ? parseJsonSafe<TeardownReport | null>(doc.structuredJson, null) : null;
    const assetRows = db
      .prepare('SELECT id, name, category, description FROM assets WHERE user_id = ? AND deleted_at IS NULL')
      .all(user.id) as Array<{ id: string; name: string; category: string; description: string }>;

    const generated = buildCanvasFlowFromScript({
      projectId: proj.id,
      title: `${doc.title}（第${doc.version}版）`,
      ...(teardown?.shots?.length ? { shots: teardown.shots } : { manuscript: doc.content }),
      assets: assetRows,
    });

    if (!generated.shotCount) {
      throw new AppError(400, '未在当前稿件中识别到可拆解的场景、动作或镜头，请先生成分场内容');
    }

    const commitLocal = (allowedLeaseOwner?: string) =>
      writeScriptShotsToCanvasFlow(db, user.id, proj.id, {
        mode,
        ...(expectedFlowId ? { expectedFlowId } : {}),
        expectedRevision,
        nodes: generated.nodes,
        edges: generated.edges,
        backupName: `写入《${doc.title}》V${doc.version}分镜前备份`,
        ...(allowedLeaseOwner ? { allowedLeaseOwner } : {}),
      });

    let flowWrite: { flowId: string; canvasRevision: number; nodeCount: number };
    let beeftvResult: { beeftvCanvasId: string; beeftvRevision: number; shotCount: number; nodeCount: number } | null = null;
    if (currentBeeftvAuthorized()) {
      const pushed = await pushScriptToBeeftvCanvas(
        db,
        user,
        { id: proj.id, name: proj.name },
        {
          docId: doc.id,
          docVersion: doc.version,
          docTitle: `${doc.title}（第${doc.version}版）`,
          mode,
          expectedFlowId,
          expectedFlowRevision: expectedRevision,
          expectedBeeftvCanvasId,
          expectedBeeftvRevision,
          ...(teardown?.shots?.length ? { shots: teardown.shots } : { manuscript: doc.content }),
          assets: assetRows,
          assertStillAuthorized: assertStillAuthorizedForBeeftv,
          assertLocalFlowReady: () => {
            const currentFlow = ensureProjectCanvasFlow(db, user.id, proj.id);
            if (expectedFlowId && expectedFlowId !== currentFlow.id) {
              throw new AppError(409, '当前项目画布流已发生变更，请重新确认后再写入分镜', {
                code: 'flow_revision_conflict',
                flow: currentFlow,
              });
            }
            if (expectedRevision !== currentFlow.canvasRevision) {
              throw new AppError(409, '画布已在其他标签页更新，请先确认最新画布后再写入分镜', {
                code: 'flow_revision_conflict',
                flow: currentFlow,
              });
            }
          },
          commitLocalFlow: commitLocal,
        },
        { ...beeftvOptions, fetchImpl: beeftvOptions.fetchImpl ?? upstreamFetch },
      );
      flowWrite = pushed.localCommit;
      beeftvResult = {
        beeftvCanvasId: pushed.beeftvCanvasId,
        beeftvRevision: pushed.beeftvRevision,
        shotCount: pushed.shotCount,
        nodeCount: pushed.nodeCount,
      };
    } else {
      flowWrite = commitLocal();
    }

    jsonReply(res, 200, {
      flowId: flowWrite.flowId,
      canvasRevision: flowWrite.canvasRevision,
      shotCount: beeftvResult ? beeftvResult.shotCount : generated.shotCount,
      nodeCount: beeftvResult ? beeftvResult.nodeCount : flowWrite.nodeCount,
      ...(beeftvResult
        ? {
            beeftvCanvasId: beeftvResult.beeftvCanvasId,
            beeftvRevision: beeftvResult.beeftvRevision,
            beeftvSynced: true,
          }
        : {}),
      version: doc.version,
      title: doc.title,
      summaryText: `${doc.title}（第 ${doc.version} 版）已${mode === 'append' ? '追加' : '写入'} ${beeftvResult ? beeftvResult.shotCount : generated.shotCount} 个分镜${beeftvResult ? '到 BeefTV 画布' : ''}`,
      project: projectProjection(proj.id),
    });
    return true;
  }

  // 12. 核心 SSE 流式共创与四大专项执行入口
  const streamMatch = /^\/api\/script\/sessions\/([^/]+)\/stream$/.exec(pathname);
  if (streamMatch && method === 'POST') {
    if (drain.draining) {
      throw new AppError(503, '系统正在平滑切换新版本，请稍候几秒再试（未扣积分）');
    }
    recoverPendingScriptRefunds(db, user.id);

    const sessRow = db
      .prepare('SELECT * FROM script_sessions WHERE id = ? AND user_id = ?')
      .get(streamMatch[1], user.id) as Record<string, unknown> | undefined;
    if (!sessRow) throw new AppError(404, '当前创作会话不存在');
    const session = toSessionDto(sessRow);
    const proj = requireStudioProjectOwner(db, user.id, session.projectId);

    const requestedModelKey = asStr(body.modelKey);
    const prompt = asStr(body.prompt);
    const isAutoPrompt = body.isAutoPrompt === true;
    const videoPayload = isObj(body.videoPayload) ? body.videoPayload : null;
    const hasExplicitMaterialArray = Array.isArray(body.materialIds);
    const requestedMaterialIds: string[] = [];
    if (hasExplicitMaterialArray) {
      const seenIds = new Set<string>();
      for (const rawId of body.materialIds as unknown[]) {
        if (typeof rawId === 'string' && rawId.trim() && !seenIds.has(rawId.trim())) {
          seenIds.add(rawId.trim());
          requestedMaterialIds.push(rawId.trim());
        }
      }
    }
    const targetDocId = asStr(body.targetDocumentId);
    const chapterWindow = isObj(body.chapterWindow)
      ? {
          startChapter: typeof body.chapterWindow.startChapter === 'number' ? body.chapterWindow.startChapter : undefined,
          endChapter: typeof body.chapterWindow.endChapter === 'number' ? body.chapterWindow.endChapter : undefined,
          ...(typeof body.chapterWindow.startOffset === 'number' &&
          Number.isFinite(body.chapterWindow.startOffset) &&
          body.chapterWindow.startOffset > 0
            ? { startOffset: Math.trunc(body.chapterWindow.startOffset) }
            : {}),
        }
      : null;
    const scoringGenreTrack = sanitizeGenreTrack(body.scoringGenreTrack);
    const sourceSignature = asStr(body.sourceSignature).slice(0, 80);
    const preferredSaveTitle = asStr(body.preferredSaveTitle).slice(0, 80);
    const preferredSaveKind: ScriptDocumentKind | undefined =
      body.preferredSaveKind && VALID_DOC_KINDS.has(body.preferredSaveKind as ScriptDocumentKind)
        ? (body.preferredSaveKind as ScriptDocumentKind)
        : undefined;
    const carryBibleIds = Array.isArray(body.carryBibleIds)
      ? Array.from(
          new Set(
            (body.carryBibleIds as unknown[])
              .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
              .map((x) => x.trim()),
          ),
        )
      : null;
    const customGlossary = isObj(body.translationConfig) ? sanitizeCustomGlossary(body.translationConfig.customGlossary) : [];
    const translationConfig: TranslationConfig | undefined = isObj(body.translationConfig)
      ? {
          targetMarket: asStr(body.translationConfig.targetMarket, '北美'),
          scriptLanguage: asStr(body.translationConfig.scriptLanguage, '简体中文'),
          dialogueLanguage: asStr(body.translationConfig.dialogueLanguage),
          promptLanguage: asStr(body.translationConfig.promptLanguage, asStr(body.translationConfig.dialogueLanguage, '英语')),
          ...(customGlossary.length ? { customGlossary } : {}),
        }
      : undefined;

    const rawPairedSubtitleText =
      videoPayload && typeof videoPayload.pairedSubtitleText === 'string' ? videoPayload.pairedSubtitleText.trim() : '';
    const rawVadSegments: SpeechVadSegment[] =
      videoPayload && Array.isArray(videoPayload.vadSegments)
        ? videoPayload.vadSegments
            .filter(isObj)
            .map((seg, i) => ({
              segmentIndex: Number(seg.segmentIndex ?? i + 1),
              startSec: Number(seg.startSec ?? 0),
              endSec: Number(seg.endSec ?? 0),
              durationSec: Math.max(0, Number(seg.endSec ?? 0) - Number(seg.startSec ?? 0)),
              speakerTag: asStr(seg.speakerTag, '说话人 A'),
              pitchHz: Number(seg.pitchHz ?? 0),
              energyRms: Number(seg.energyRms ?? 0),
            }))
            .filter((seg) => Number.isFinite(seg.startSec) && Number.isFinite(seg.endSec) && seg.endSec > seg.startSec)
        : [];

    // B01 & B03：保持与 4082e2b 历史幂等指纹 100% 字节级向后兼容（新增可选字段缺席时绝不塞入 null 属性），
    // 同时将声纹分段 vadSegments、配对字幕摘要与赛道参数完整纳入指纹！
    const clientTaskKey = (asStr(body.idempotencyKey) || randomUUID()).slice(0, 120);
    const videoDigest = videoPayload
      ? sha256Hex(
          JSON.stringify({
            durationSec: videoPayload.durationSec ?? null,
            wavHash: typeof videoPayload.wavBase64 === 'string' ? sha256Hex(videoPayload.wavBase64) : null,
            coverage: videoPayload.coverage ?? null,
            shots: Array.isArray(videoPayload.shots) ? videoPayload.shots : null,
            ...(rawPairedSubtitleText ? { pairedSubHash: sha256Hex(rawPairedSubtitleText) } : {}),
            ...(rawVadSegments.length > 0 ? { vadSegments: rawVadSegments } : {}),
          }),
        )
      : null;
    const requestFingerprint = sha256Hex(
      JSON.stringify({
        sessionId: session.id,
        requestedMainAgent: body.mainAgent !== undefined ? asStr(body.mainAgent) : null,
        requestedOverlays: Array.isArray(body.skillOverlays) ? sanitizeOverlays(body.skillOverlays) : null,
        requestedTaskType: body.taskType !== undefined ? asStr(body.taskType) : null,
        requestedModelKey: requestedModelKey || null,
        prompt,
        isAutoPrompt,
        explicitMaterialIds: hasExplicitMaterialArray ? requestedMaterialIds : null,
        explicitTargetDocId: targetDocId || null,
        chapterWindow,
        translationConfig: translationConfig ?? null,
        videoDigest,
        ...(body.scoringGenreTrack !== undefined ? { scoringGenreTrack } : {}),
        ...(preferredSaveTitle || preferredSaveKind
          ? { preferredSaveTitle: preferredSaveTitle || null, preferredSaveKind: preferredSaveKind ?? null }
          : {}),
        ...(carryBibleIds !== null ? { carryBibleIds } : {}),
      }),
    );

    const earlyExistingTask = db
      .prepare('SELECT * FROM script_tasks WHERE user_id = ? AND client_task_key = ?')
      .get(user.id, clientTaskKey) as Record<string, unknown> | undefined;

    if (earlyExistingTask) {
      if (String(earlyExistingTask.request_fingerprint) !== requestFingerprint) {
        throw new AppError(409, '该操作号已绑定另一组请求参数，请发起新任务（本次未扣积分）');
      }
      const st = String(earlyExistingTask.status);
      if (st === 'running') {
        throw new AppError(409, '该任务正在生成中，请勿重复提交（未重复扣积分）');
      }
      if (st === 'failed' || st === 'refund_pending') {
        throw new AppError(409, '该请求此前已中止并处理退分，请重新点击发送发起新请求（本次未扣积分）');
      }
      // 已成功任务直接无状态重放原成果（不受后续新增文档或默认模型切换影响）
      const profile = getUser(db, user.id);
      const assistantMsgRow = earlyExistingTask.assistant_message_id
        ? (db
            .prepare('SELECT * FROM script_messages WHERE id = ? AND user_id = ?')
            .get(String(earlyExistingTask.assistant_message_id), user.id) as Record<string, unknown> | undefined)
        : undefined;
      const docRow = earlyExistingTask.document_id
        ? (db
            .prepare('SELECT * FROM script_documents WHERE id = ? AND user_id = ?')
            .get(String(earlyExistingTask.document_id), user.id) as Record<string, unknown> | undefined)
        : undefined;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      sendSse(res, 'meta', {
        taskId: String(earlyExistingTask.id),
        clientTaskKey,
        replayed: true,
        userMessageId: String(earlyExistingTask.user_message_id),
        creditCost: Number(earlyExistingTask.credit_cost || 0),
        credits: profile.credits,
        modelLabel: '历史已完成回放',
      });
      sendSse(res, 'done', {
        replayed: true,
        assistantMessage: assistantMsgRow ? toMessageDto(assistantMsgRow) : null,
        document: docRow ? toDocumentDto(docRow, true) : null,
        bible: listProjectBibleDtos(db, user.id, proj.id, 'DESC'),
        requirements: (
          db
            .prepare('SELECT * FROM script_requirements WHERE project_id = ? AND user_id = ? ORDER BY updated_at DESC')
            .all(proj.id, user.id) as Array<Record<string, unknown>>
        ).map(toRequirementDto),
        project: projectProjection(proj.id),
        credits: profile.credits,
      });
      res.end();
      return true;
    }

    const channels = listAvailableTextChannels(db);
    if (!channels.length) {
      throw new AppError(
        409,
        '尚未配置或启用平台文本大模型（本次未扣积分）。请管理员在右上角头像菜单「模型接口设置」中添加支持文本协议的模型后再开始创作。',
      );
    }
    // S1：显式模型选择仅按唯一 requestModelKey 精确匹配，杜绝停用模型与另一启用模型上游名重合时静默改投
    const channel = requestedModelKey
      ? channels.find((c) => c.requestModelKey === requestedModelKey)
      : channels[0];
    if (!channel) {
      throw new AppError(
        409,
        `所选文本模型（${requestedModelKey}）已停用或不存在，请重新选择可用模型后再试（本次未扣积分）`,
      );
    }

    const mainAgent = body.mainAgent !== undefined ? sanitizeMainAgent(body.mainAgent, session.mainAgent) : session.mainAgent;
    const skillOverlays = body.skillOverlays !== undefined ? sanitizeOverlays(body.skillOverlays) : session.skillOverlays;
    const agentMeta = MAIN_AGENT_CATALOG.find((a) => a.id === mainAgent);
    const taskType = sanitizeTaskType(body.taskType, agentMeta?.defaultTaskType ?? 'chat');

    // 先加载所选原稿，以便在预扣前统一核验配对字幕与有效镜头的时间重叠证据（B04 & B11）
    let orderedMaterialRows: Array<Record<string, unknown>> = [];
    if (hasExplicitMaterialArray) {
      if (requestedMaterialIds.length > 0) {
        const fetched = db
          .prepare(
            `SELECT * FROM script_materials WHERE project_id = ? AND user_id = ?
             AND id IN (${requestedMaterialIds.map(() => '?').join(',')})`,
          )
          .all(proj.id, user.id, ...requestedMaterialIds) as Array<Record<string, unknown>>;
        if (fetched.length !== requestedMaterialIds.length) {
          throw new AppError(400, '所选原稿素材不存在或不属于当前项目（本次未扣积分）');
        }
        const byId = new Map(fetched.map((r) => [String(r.id), r]));
        orderedMaterialRows = requestedMaterialIds.map((id) => byId.get(id)!);
      }
    } else {
      orderedMaterialRows = db
        .prepare('SELECT * FROM script_materials WHERE project_id = ? AND user_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(proj.id, user.id) as Array<Record<string, unknown>>;
    }

    const dedupSubtitleTexts = Array.from(
      new Set(
        [
          ...orderedMaterialRows
            .filter((r) => String(r.kind) === 'subtitle')
            .map((r) => String(r.full_text ?? '').trim()),
          rawPairedSubtitleText,
        ].filter(Boolean),
      ),
    );
    const rawParsedPairedCues = dedupSubtitleTexts.flatMap((t) => parseSubtitleText(t));
    const seenCueKeys = new Set<string>();
    const preParsedPairedCues = rawParsedPairedCues.filter((c) => {
      const k = `${Math.round(c.startSec * 1000)}|${Math.round(c.endSec * 1000)}|${(c.speaker ?? '').trim()}|${c.text.trim()}`;
      if (seenCueKeys.has(k)) return false;
      seenCueKeys.add(k);
      return true;
    });

    // B04：严格校验视频镜头时间段与真实可用音画/重叠字幕证据（无效字符串或全错轴字幕绝不能放行空镜头扣费）
    const hasUsableAudioPayload = Boolean(
      videoPayload && typeof videoPayload.wavBase64 === 'string' && videoPayload.wavBase64.length > 64,
    );
    const rawVideoShots = videoPayload && Array.isArray(videoPayload.shots) ? videoPayload.shots.filter(isObj) : [];
    const videoShots: VideoShotFrameInput[] = [];
    for (let idx = 0; idx < Math.min(rawVideoShots.length, 36); idx++) {
      const s = rawVideoShots[idx];
      const shotNumber = Number(s.shotNumber ?? idx + 1);
      const startSec = Number(s.startSec);
      const endSec = Number(s.endSec);
      const hasThumb = typeof s.thumbnailDataUrl === 'string' && s.thumbnailDataUrl.startsWith('data:image/');
      const hasTranscript = typeof s.transcript === 'string' && s.transcript.trim().length > 0;
      const hasOverlappingSubtitle =
        Number.isFinite(startSec) &&
        Number.isFinite(endSec) &&
        endSec > startSec &&
        preParsedPairedCues.some(
          (c) => c.text.trim().length > 0 && Math.min(endSec, c.endSec) > Math.max(startSec, c.startSec),
        );
      if (
        !Number.isInteger(shotNumber) ||
        shotNumber <= 0 ||
        !Number.isFinite(startSec) ||
        !Number.isFinite(endSec) ||
        startSec < 0 ||
        endSec <= startSec ||
        (!hasThumb && !hasTranscript && !hasUsableAudioPayload && !hasOverlappingSubtitle)
      ) {
        continue;
      }
      const transKind: ShotTransitionKind | undefined =
        s.transitionType === 'hard_cut' || s.transitionType === 'fade' || s.transitionType === 'uniform'
          ? s.transitionType
          : undefined;
      const speakerHint = asStr(s.speakerHint);
      const hsvScore = Number(s.hsvScore);
      videoShots.push({
        shotNumber,
        startSec,
        endSec,
        durationSec: Number.isFinite(Number(s.durationSec)) && Number(s.durationSec) > 0 ? Number(s.durationSec) : endSec - startSec,
        ...(hasThumb ? { thumbnailDataUrl: String(s.thumbnailDataUrl) } : {}),
        ...(hasTranscript ? { transcript: String(s.transcript).trim() } : {}),
        ...(transKind ? { transitionType: transKind } : {}),
        ...(speakerHint ? { speakerHint } : {}),
        ...(Number.isFinite(hsvScore) ? { hsvScore } : {}),
      });
    }
    const videoCoverage: VideoCoverageMeta | undefined =
      videoPayload && isObj(videoPayload.coverage)
        ? {
            totalDurationSec: Number(videoPayload.coverage.totalDurationSec || videoPayload.durationSec || 0),
            analyzedDurationSec: Number(videoPayload.coverage.analyzedDurationSec || videoPayload.durationSec || 0),
            audioAnalyzedSec: Number(videoPayload.coverage.audioAnalyzedSec || 0),
            audioStatus: ['audible', 'silent', 'skipped_oversize', 'decode_failed'].includes(
              String(videoPayload.coverage.audioStatus),
            )
              ? (String(videoPayload.coverage.audioStatus) as VideoCoverageMeta['audioStatus'])
              : 'silent',
            samplingMode:
              videoPayload.coverage.samplingMode === 'uniform_fallback' ? 'uniform_fallback' : 'scene_cut',
            ...(typeof videoPayload.coverage.hardCutCount === 'number'
              ? { hardCutCount: Number(videoPayload.coverage.hardCutCount) }
              : {}),
            ...(typeof videoPayload.coverage.fadeCount === 'number'
              ? { fadeCount: Number(videoPayload.coverage.fadeCount) }
              : {}),
            ...(typeof videoPayload.coverage.speakerCount === 'number'
              ? { speakerCount: Number(videoPayload.coverage.speakerCount) }
              : {}),
          }
        : undefined;

    const isToolArchiveProj = proj.name.startsWith('【工具】');
    const usableMaterialTexts = orderedMaterialRows
      .filter((r) => !(videoShots.length > 0 && String(r.kind) === 'subtitle'))
      .map((r) => ({ name: String(r.name), text: String(r.full_text ?? '').trim(), kind: String(r.kind) }))
      .filter((m) => m.text.length > 0);

    // B10 & B05：内部归档工具项目（【工具】*）未显式指定 targetDocumentId 时绝不隐式挂载上一部作品的旧稿件；
    // 评分任务明确传入待评原稿时亦不自动绑定旧剧本稿。
    let targetDocRow: Record<string, unknown> | undefined;
    if (targetDocId) {
      targetDocRow = db
        .prepare('SELECT * FROM script_documents WHERE id = ? AND project_id = ? AND user_id = ?')
        .get(targetDocId, proj.id, user.id) as Record<string, unknown> | undefined;
      if (!targetDocRow) {
        throw new AppError(404, '所选目标稿件不存在或不属于当前项目（本次未扣积分）');
      }
    } else if (isToolArchiveProj) {
      targetDocRow = undefined;
    } else if (
      (mainAgent === 'scoring' || taskType === 'deep_scoring') &&
      hasExplicitMaterialArray &&
      usableMaterialTexts.length > 0
    ) {
      targetDocRow = undefined;
    } else if (mainAgent === 'translate' || mainAgent === 'scoring' || mainAgent === 'teardown') {
      targetDocRow = db
        .prepare(
          `SELECT * FROM script_documents
           WHERE project_id = ? AND user_id = ? AND kind IN ('script', 'outline')
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get(proj.id, user.id) as Record<string, unknown> | undefined;
    } else {
      targetDocRow = db
        .prepare(
          `SELECT * FROM script_documents
           WHERE project_id = ? AND user_id = ? AND kind IN ('script', 'outline', 'analysis')
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get(proj.id, user.id) as Record<string, unknown> | undefined;
    }
    const targetDoc = targetDocRow ? toDocumentDto(targetDocRow, true) : null;

    const hasUsableInput =
      Boolean(prompt) || videoShots.length > 0 || usableMaterialTexts.length > 0 || Boolean(targetDoc?.content.trim());
    if (!hasUsableInput) {
      throw new AppError(400, '请输入创作要求，或选择一份包含有效文字的稿件/原稿（本次未扣积分）');
    }

    // B04：按实际送入上下文的全部待译来源（勾选原稿 + 当前选中工作稿件 + 输入指令）统一判定是否包含多集，杜绝混合输入漏判为单集 5 分
    let isMultiEpisodeContent = false;
    if (mainAgent === 'translate' || taskType === 'single_translate' || taskType === 'multi_translate') {
      const sentTranslateSources = [
        ...usableMaterialTexts.map((m) => m.text),
        ...(targetDoc?.content.trim() ? [targetDoc.content.trim()] : []),
        ...(prompt ? [prompt] : []),
      ].filter((s) => s.length > 0);
      const epNumbers = new Set<number>();
      let singleSourceMultiChapter = false;
      for (const src of sentTranslateSources) {
        const st = analyzeScriptManuscript(src).stats;
        for (const ep of st.episodes) epNumbers.add(ep.episodeNumber);
        if (st.episodes.length === 0 && splitManuscriptIntoChapters(src).length >= 2) {
          singleSourceMultiChapter = true;
        }
      }
      const uniqueJoinedLength = Array.from(new Set(sentTranslateSources)).join('\n\n').length;
      isMultiEpisodeContent = epNumbers.size >= 2 || singleSourceMultiChapter || uniqueJoinedLength > 5500;
    }

    const expectedCreditCost =
      typeof body.expectedCreditCost === 'number' && Number.isFinite(body.expectedCreditCost)
        ? body.expectedCreditCost
        : undefined;

    const contractCheck = validateScriptTurnContract({
      mainAgent,
      taskType,
      hasVideoPayload: Boolean(videoPayload) || rawVideoShots.length > 0,
      hasVideoShots: videoShots.length > 0,
      hasTranslationLanguage: Boolean(translationConfig?.dialogueLanguage),
      isMultiEpisodeContent,
      expectedCreditCost,
    });
    if (!contractCheck.ok) {
      throw new AppError(contractCheck.status ?? 400, contractCheck.error ?? '任务与计费档位不匹配（未扣积分）', {
        requiredTaskType: contractCheck.taskType,
        requiredMainAgent: contractCheck.mainAgent,
        requiredCreditCost: contractCheck.creditCost,
      });
    }
    const creditCost = contractCheck.creditCost;

    // 由服务端统一组装专项任务核心指令，并在存在用户补充要求时叠加而非覆盖（既不改变 5500 字翻译计费阈值，又绝不丢失专项结构要求，B01）
    const cleanProjLabel = proj.name.replace(/^【工具】\s*/, '').trim() || proj.name;
    const specialistBaseInstruction =
      taskType === 'video_teardown'
        ? '请结合原片关键帧、转场类型与对齐台词，拆解开场前 3 秒钩子、逐镜台词、情绪变化曲线与集尾付费卡点。'
        : taskType === 'text_teardown'
          ? '请拆解已提供剧本或字幕的开场前 3 秒钩子、逐场情绪变化曲线、集尾付费卡点与可复用反转骨架。'
          : taskType === 'deep_scoring'
            ? `请按当前题材赛道标准与系统体检数据，对《${targetDoc?.title || usableMaterialTexts[0]?.name || cleanProjLabel}》执行五维深度评分，引用具体原句指出问题并给出可直接替换的改法。`
            : mainAgent === 'translate' || taskType === 'single_translate' || taskType === 'multi_translate'
              ? `请遵循「术语锁定 → 直译底稿 → 语境反思本土化重写」三步法，将待译文稿按${translationConfig?.targetMarket || '目标地区'}习惯译为地道${translationConfig?.dialogueLanguage || '目标语言'}，在 translationReport.lines 中完整保留直译底稿 literalDraft、本土化终稿 localizedText 与口型时长提示 lipSyncHint。`
              : taskType === 'novel_breakdown'
                ? '请拆解已提供的小说原文，在 visualAssets 中提取人物、场景与关键道具视觉设定，并输出结构清晰的分集短剧改编细纲。'
                : mainAgent === 'novel-1-2' || (isToolArchiveProj && taskType === 'batch_episodes')
                  ? '请将已提供的小说原文改编为符合短剧拍摄规范的标准分场剧本（含集场号、人物表、△动作画面与强潜台词对白），在 visualAssets 中提取人物、场景与关键道具视觉设定，并保存完整剧本正文。'
                  : '请按已选择的原稿与稿件开始处理。';
    const userDisplayPrompt = !prompt
      ? specialistBaseInstruction
      : isToolArchiveProj && !preferredSaveTitle
        ? `${specialistBaseInstruction}\n\n【用户补充要求】\n${prompt}`
        : prompt;

    // 在单一短事务内完成：幂等任务核查、同会话并行写轮互斥、预扣积分、任务建档、用户消息写入（B01 / B02 / B06）
    const reservation = runInTransaction(db, () => {
      requireStudioProjectOwner(db, user.id, proj.id);

      const existingTask = db
        .prepare('SELECT * FROM script_tasks WHERE user_id = ? AND client_task_key = ?')
        .get(user.id, clientTaskKey) as Record<string, unknown> | undefined;

      if (existingTask) {
        if (String(existingTask.request_fingerprint) !== requestFingerprint) {
          throw new AppError(409, '该操作号已绑定另一组请求参数，请发起新任务（本次未扣积分）');
        }
        const st = String(existingTask.status);
        if (st === 'running') {
          throw new AppError(409, '该任务正在生成中，请勿重复提交（未重复扣积分）');
        }
        if (st === 'failed' || st === 'refund_pending') {
          throw new AppError(409, '该请求此前已中止并处理退分，请重新点击发送发起新请求（本次未扣积分）');
        }
        return {
          mode: 'replay' as const,
          existingTask,
        };
      }

      const runningOnSession = db
        .prepare("SELECT id FROM script_tasks WHERE session_id = ? AND status = 'running' LIMIT 1")
        .get(session.id);
      if (runningOnSession) {
        throw new AppError(409, '当前会话上一轮内容仍在生成中，请等待完成后再发送（本次未扣积分）');
      }

      const now = Date.now();
      const taskId = randomUUID();
      const userMsgId = randomUUID();

      db.prepare('UPDATE script_sessions SET main_agent = ?, skill_overlays_json = ?, updated_at = ? WHERE id = ?').run(
        mainAgent,
        JSON.stringify(skillOverlays),
        now,
        session.id,
      );

      const { balance: balanceAfterConsume } = applyCreditChange(db, {
        userId: user.id,
        delta: -creditCost,
        bizType: 'consume',
        idempotencyKey: `script:consume:${taskId}`,
        refId: proj.id,
        note: `剧本智能体 · ${agentMeta?.shortLabel || '共创'}`,
      });

      db.prepare(
        `INSERT INTO script_messages
          (id, session_id, project_id, user_id, role, content, main_agent, skill_overlays_json, credit_cost, refunded, created_at)
         VALUES (?, ?, ?, ?, 'user', ?, ?, ?, ?, 0, ?)`,
      ).run(userMsgId, session.id, proj.id, user.id, userDisplayPrompt, mainAgent, JSON.stringify(skillOverlays), creditCost, now);

      db.prepare(
        `INSERT INTO script_tasks
          (id, user_id, project_id, session_id, client_task_key, request_fingerprint, task_type, main_agent,
           credit_cost, status, user_message_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)`,
      ).run(
        taskId,
        user.id,
        proj.id,
        session.id,
        clientTaskKey,
        requestFingerprint,
        taskType,
        mainAgent,
        creditCost,
        userMsgId,
        now,
        now,
      );

      return {
        mode: 'started' as const,
        taskId,
        userMsgId,
        balanceAfterConsume,
      };
    });

    // 若同一操作号已成功完成，直接通过 SSE 原样回放已持久化成果，绝不二次调上游、建重复稿或触发退款（B01）
    if (reservation.mode === 'replay') {
      const t = reservation.existingTask;
      const profile = getUser(db, user.id);
      const assistantMsgRow = t.assistant_message_id
        ? (db
            .prepare('SELECT * FROM script_messages WHERE id = ? AND user_id = ?')
            .get(String(t.assistant_message_id), user.id) as Record<string, unknown> | undefined)
        : undefined;
      const docRow = t.document_id
        ? (db
            .prepare('SELECT * FROM script_documents WHERE id = ? AND user_id = ?')
            .get(String(t.document_id), user.id) as Record<string, unknown> | undefined)
        : undefined;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      sendSse(res, 'meta', {
        taskId: String(t.id),
        clientTaskKey,
        replayed: true,
        userMessageId: String(t.user_message_id),
        creditCost: Number(t.credit_cost || creditCost),
        credits: profile.credits,
        modelLabel: channel.displayLabel,
      });
      sendSse(res, 'done', {
        replayed: true,
        assistantMessage: assistantMsgRow ? toMessageDto(assistantMsgRow) : null,
        document: docRow ? toDocumentDto(docRow, true) : null,
        bible: listProjectBibleDtos(db, user.id, proj.id, 'DESC'),
        requirements: (
          db
            .prepare('SELECT * FROM script_requirements WHERE project_id = ? AND user_id = ? ORDER BY updated_at DESC')
            .all(proj.id, user.id) as Array<Record<string, unknown>>
        ).map(toRequirementDto),
        project: projectProjection(proj.id),
        credits: profile.credits,
      });
      res.end();
      return true;
    }

    const { taskId, userMsgId, balanceAfterConsume } = reservation;

    // 开启 SSE 流，并通过 drain.trackTask 确保平滑关闭信号等待本任务落库或退分结算完毕再关库（B02）
    drain.track(res, true);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    await drain.trackTask(async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(new AppError(504, '模型生成超时')), STREAM_HARD_TIMEOUT_MS);
      let committedOutcome: {
        assistantMessage: ScriptMessageRecord;
        document: ScriptDocumentRecord | null;
        sourceDocument: ScriptDocumentRecord | null;
      } | null = null;

      const onClientClose = () => {
        if (!committedOutcome) controller.abort(new AppError(499, '连接已中断'));
      };
      req.on('close', onClientClose);
      res.on('close', onClientClose);

      sendSse(res, 'meta', {
        taskId,
        clientTaskKey,
        userMessageId: userMsgId,
        creditCost,
        credits: balanceAfterConsume,
        modelLabel: channel.displayLabel,
      });

      try {
        // 处理原片视频拉片：仅当配对字幕真实命中镜头时采信配对字幕，未命中或仅部分覆盖时结合音轨转写补齐（B04 & B11 & S01）
        let audioSourceNote = '';
        if (videoShots.length > 0) {
          const subAligned =
            preParsedPairedCues.length > 0
              ? alignSubtitlesAndVadToShots(videoShots, {
                  subtitles: preParsedPairedCues,
                  vadSegments: rawVadSegments,
                })
              : [];
          const subMatchedByNum = new Map(
            subAligned.filter((a) => a.source === 'subtitle' && a.transcript.trim()).map((a) => [a.shotNumber, a]),
          );
          const matchedSubShotCount = subMatchedByNum.size;

          for (const shot of videoShots) {
            const subHit = subMatchedByNum.get(shot.shotNumber);
            if (subHit) {
              shot.transcript = subHit.transcript;
              if (subHit.speakerHint) shot.speakerHint = subHit.speakerHint;
            }
          }
          if (videoCoverage && matchedSubShotCount > 0) {
            videoCoverage.pairedSubtitleCount = matchedSubShotCount;
          }

          const needsAsrForRemaining = matchedSubShotCount < videoShots.length && hasUsableAudioPayload;
          if (needsAsrForRemaining && typeof videoPayload?.wavBase64 === 'string') {
            sendSse(res, 'stage', { message: '正在转写台词并对齐说话人时间轴' });
            const wavBytes = Buffer.from(videoPayload.wavBase64, 'base64');
            const asr = await transcribeAudioChannelUpstream(
              channel,
              { wavBytes, durationSec: Number(videoPayload.durationSec || 0) },
              controller.signal,
              upstreamFetch,
            );
            if (asr.hasTimestamps && asr.segments.length > 0) {
              const asrAligned = alignSubtitlesAndVadToShots(videoShots, {
                asrSegments: asr.segments,
                vadSegments: rawVadSegments,
              });
              const asrByNum = new Map(asrAligned.map((a) => [a.shotNumber, a]));
              for (const shot of videoShots) {
                if (subMatchedByNum.has(shot.shotNumber)) continue;
                const hit = asrByNum.get(shot.shotNumber);
                if (hit?.transcript) shot.transcript = hit.transcript;
                if (hit?.speakerHint) shot.speakerHint = hit.speakerHint;
              }
              audioSourceNote =
                matchedSubShotCount > 0
                  ? `已为 ${matchedSubShotCount} 个镜头精准对齐配对字幕，其余镜头通过语音识别转写 ${asr.segments.length} 句时间码台词补齐。`
                  : `已通过语音识别转写 ${asr.segments.length} 句带时间码台词，并结合声纹特征对齐到对应镜头${rawVadSegments.length ? '与说话人' : ''}。`;
            } else if (matchedSubShotCount > 0) {
              audioSourceNote = `已为 ${matchedSubShotCount} 个镜头对齐配对字幕，其余未命中字幕的镜头未检出带时间码语音，未覆盖处严禁编造台词。`;
            } else if (!asr.hasTimestamps && asr.text.trim().length > 0) {
              audioSourceNote = `语音识别返回了无时间码的整段转写文本（未逐镜对齐，严禁将整段文字拆抄冒充单镜精确对白）：\n${asr.text.trim()}`;
            } else if (asr.source === 'whisper') {
              audioSourceNote = '已对音轨执行语音识别，未识别出人声对白（无台词或纯配乐/环境音），各镜台词须如实标为（无对白），严禁编造台词。';
            } else {
              audioSourceNote = '当前所选文本模型渠道未开放独立语音转写接口，仅依据关键帧画面与画面内字幕分析，未见字幕处严禁编造口播台词。';
            }
          } else if (matchedSubShotCount > 0) {
            audioSourceNote =
              matchedSubShotCount === videoShots.length
                ? `已将配对字幕精准对齐到全部 ${matchedSubShotCount} 个镜头，请以该对白与说话人为准。`
                : `已将配对字幕对齐到其中 ${matchedSubShotCount} / ${videoShots.length} 个镜头，其余未命中字幕的镜头请标为（无对白），严禁编造台词。`;
          } else if (videoCoverage) {
            if (videoCoverage.audioStatus === 'skipped_oversize') {
              audioSourceNote = '原视频超过 96 MB，已跳过音轨提取，本次仅依据关键帧画面分析，未见画面字幕处对白请标为「未提取音轨」。';
            } else if (videoCoverage.audioStatus === 'silent') {
              audioSourceNote = '原视频未检出有效人声音轨（静音或极低音量），各镜台词请如实标为（无对白）。';
            } else if (videoCoverage.audioStatus === 'decode_failed') {
              audioSourceNote = '原视频音轨解码未成功，本次仅依据关键帧画面分析，未见画面字幕处不得编造口播台词。';
            }
          }
          sendSse(res, 'stage', { message: '正在分析前 3 秒钩子、转场节奏与付费点' });
        }

        const allProjectBible = listProjectBibleDtos(db, user.id, proj.id, 'ASC');
        const bibleItems = isToolArchiveProj
          ? carryBibleIds
            ? allProjectBible.filter((b) => carryBibleIds.includes(b.id) && b.status === 'confirmed')
            : []
          : allProjectBible;
        const reqItems = isToolArchiveProj
          ? []
          : (
              db
                .prepare('SELECT * FROM script_requirements WHERE project_id = ? AND user_id = ? ORDER BY updated_at ASC')
                .all(proj.id, user.id) as Array<Record<string, unknown>>
            ).map(toRequirementDto);

        const lockedGlossary = translationConfig?.customGlossary ?? [];
        const lockedSourceSet = new Set(lockedGlossary.map((g) => g.sourceTerm.trim()));
        const existingGlossary =
          !isToolArchiveProj && mainAgent === 'translate' && translationConfig
            ? loadConfirmedProjectGlossary(db, user.id, proj.id, translationConfig).filter(
                (g) => !lockedSourceSet.has(g.sourceTerm.trim()),
              )
            : [];

        // 若为评分任务，先对待评文稿执行确定性剧本体检（WritingBench + EQ-Bench）
        const isScoringTurn = mainAgent === 'scoring' || taskType === 'deep_scoring';
        const preEvaluatedSourceText = isScoringTurn
          ? (targetDoc?.content.trim() || usableMaterialTexts.map((m) => m.text).join('\n\n').trim() || prompt.trim())
          : '';
        const preComputedHealthMetrics: DramaticHealthMetrics | null =
          isScoringTurn && preEvaluatedSourceText ? analyzeDramaticHealth(preEvaluatedSourceText) : null;

        const capsule = buildCreativeCapsule({
          requirements: reqItems,
          bibleItems,
          ...(targetDoc
            ? {
                latestManuscriptSummary: `当前工作稿件《${targetDoc.title}》第${targetDoc.version}版（共${targetDoc.stats.hanCharacters}汉字）`,
              }
            : {}),
          ...(videoShots.length ? { videoShots } : {}),
          ...(lockedGlossary.length ? { lockedGlossary } : {}),
          ...(existingGlossary.length ? { existingGlossary } : {}),
        });

        const systemPrompt = buildSystemPrompt({
          mainAgent,
          skillOverlays,
          taskType,
          ...(translationConfig ? { translationConfig } : {}),
          ...(isScoringTurn ? { scoringGenreTrack } : {}),
          ...(preComputedHealthMetrics
            ? { dramaticHealthSummary: formatDramaticHealthForPrompt(preComputedHealthMetrics) }
            : {}),
        });

        // B09：历史对话严格按关联任务已成功且未退分筛选；独立工具归档桶各次运行相互隔离，不混入前次其他作品对话
        const historyRows = isToolArchiveProj
          ? []
          : (
              db
                .prepare(
                  `SELECT m.role, m.content
                   FROM script_messages m
                   WHERE m.session_id = ? AND m.user_id = ? AND m.id != ? AND m.refunded = 0
                     AND NOT EXISTS (
                       SELECT 1 FROM script_tasks t
                       WHERE t.user_message_id = m.id AND t.status != 'succeeded'
                     )
                   ORDER BY m.created_at DESC, m.rowid DESC LIMIT 10`,
                )
                .all(session.id, user.id, userMsgId) as Array<{ role: string; content: string }>
            );
        historyRows.reverse();

        const contextBlocks: string[] = [];
        if (proj.style) contextBlocks.push(`【项目画面风格】${proj.style}`);
        if (capsule) contextBlocks.push(capsule);
        if (videoCoverage) {
          const partial = videoCoverage.totalDurationSec > videoCoverage.analyzedDurationSec + 0.5;
          const cutSummary =
            videoCoverage.samplingMode === 'uniform_fallback'
              ? '未检出显著切镜，按均匀时间点抽样（不可冒称精确硬切点）'
              : (videoCoverage.hardCutCount ?? 0) === 0 && (videoCoverage.fadeCount ?? 0) > 0
                ? '检出黑场渐隐/渐显转场'
                : '按画面特征检出切镜';
          contextBlocks.push(
            [
              `【原片采样与覆盖边界（严禁对未覆盖区间下结论）】`,
              `- 原片总时长：${videoCoverage.totalDurationSec.toFixed(1)} 秒；实际画面采样区间：0–${videoCoverage.analyzedDurationSec.toFixed(1)} 秒${partial ? '（超出区间未读取，报告须明确仅覆盖已分析片段）' : '（全片覆盖）'}`,
              `- 音轨分析时长：${videoCoverage.audioAnalyzedSec.toFixed(1)} 秒（状态：${videoCoverage.audioStatus}）`,
              `- 切镜方式：${cutSummary}`,
            ].join('\n'),
          );
        }
        if (audioSourceNote) contextBlocks.push(`【音轨识别说明】${audioSourceNote}`);

        let actualChapterCoverage:
          | {
              startChapter: number;
              endChapter: number;
              totalChapters: number;
              isAutoSegmented: boolean;
              nextChapter: number | null;
              nextOffset: number;
            }
          | null = null;
        if (chapterWindow?.startChapter && usableMaterialTexts.length > 0) {
          const unified = buildUnifiedWindowedMaterialsContext(
            usableMaterialTexts,
            MAX_MATERIAL_PROMPT_CHARS,
            {
              startChapter: chapterWindow.startChapter,
              ...(chapterWindow.endChapter ? { endChapter: chapterWindow.endChapter } : {}),
              ...(chapterWindow.startOffset ? { startOffset: chapterWindow.startOffset } : {}),
            },
          );
          contextBlocks.push(unified.block);
          actualChapterCoverage = unified.coverage;
        } else {
          const perMaterialBudget = Math.max(
            10_000,
            Math.floor(MAX_MATERIAL_PROMPT_CHARS / Math.max(1, usableMaterialTexts.length)),
          );
          for (const mat of usableMaterialTexts) {
            contextBlocks.push(buildMaterialContextBlock(mat.name, mat.text, prompt, perMaterialBudget, chapterWindow));
          }
        }

        // 只要存在目标工作稿件（非纯视频拉片），始终附上所选稿件正文，确保有原稿时续写不丢所选稿件（B08）
        if (targetDoc && (videoShots.length === 0 || Boolean(targetDocId))) {
          const docSlice = targetDoc.content.slice(0, MAX_MATERIAL_PROMPT_CHARS);
          const docTrunc = targetDoc.content.length > MAX_MATERIAL_PROMPT_CHARS;
          contextBlocks.push(
            `【当前选中工作稿件：${targetDoc.title}（第${targetDoc.version}版${docTrunc ? `，已截取前 ${MAX_MATERIAL_PROMPT_CHARS} 字` : ''}）】\n${docSlice}`,
          );
        }

        const finalUserText = [...contextBlocks, `【本轮创作者指令】\n${userDisplayPrompt}`].join('\n\n');

        // 视频关键帧附图逐张绑定镜号与起止秒数（兼顾前3秒开场钩子、最大转场峰值与片尾卡点，最多精选 8 张）
        let userMessageContent: unknown = finalUserText;
        const framesWithImg = videoShots.filter((s) => s.thumbnailDataUrl && s.thumbnailDataUrl.startsWith('data:image/'));
        if (framesWithImg.length > 0) {
          const indices = new Set<number>([
            0,
            Math.min(1, framesWithImg.length - 1),
            Math.floor(framesWithImg.length * 0.25),
            Math.floor(framesWithImg.length * 0.5),
            Math.floor(framesWithImg.length * 0.75),
            framesWithImg.length - 1,
          ]);
          const peakSorted = framesWithImg
            .map((f, i) => ({ i, score: (f.transitionType === 'fade' ? 50 : 0) + (f.hsvScore ?? f.motionScore ?? 0) }))
            .sort((a, b) => b.score - a.score);
          for (const p of peakSorted) {
            if (indices.size >= 8) break;
            indices.add(p.i);
          }
          const picked = Array.from(indices)
            .sort((a, b) => a - b)
            .map((idx) => framesWithImg[idx])
            .filter(Boolean);
          const parts: Array<Record<string, unknown>> = [{ type: 'text', text: finalUserText }];
          for (const shot of picked) {
            parts.push({
              type: 'text',
              text: `【关键帧附图 → 镜 #${shot.shotNumber}（${shot.startSec.toFixed(1)}s–${shot.endSec.toFixed(1)}s）】`,
            });
            parts.push({
              type: 'image_url',
              image_url: { url: shot.thumbnailDataUrl! },
            });
          }
          userMessageContent = parts;
        }

        const llmMessages = [
          { role: 'system', content: systemPrompt },
          ...historyRows.map((h) => ({ role: h.role === 'assistant' ? 'assistant' : 'user', content: h.content })),
          { role: 'user', content: userMessageContent },
        ];

        let rawAccumulated = '';
        let sentVisibleLen = 0;

        await streamTextChannelUpstream(
          channel,
          { messages: llmMessages },
          (delta) => {
            rawAccumulated += delta;
            const visible = stripStreamingMetaBlock(rawAccumulated);
            if (visible.length > sentVisibleLen) {
              const chunk = visible.slice(sentVisibleLen);
              sentVisibleLen = visible.length;
              sendSse(res, 'delta', { text: chunk });
            }
          },
          controller.signal,
          upstreamFetch,
        );

        const parsed = parseAssistantTurnOutput(rawAccumulated);
        const cleanText = parsed.cleanText.trim();
        const explicitSaveDocContent = parsed.saveDocument ? (parsed.saveDocument.content ?? cleanText).trim() : '';
        const validSaveDoc =
          parsed.saveDocument && explicitSaveDocContent
            ? { ...parsed.saveDocument, content: explicitSaveDocContent }
            : null;

        // B16：原片视频拉片严格校验返回镜号与覆盖时长边界，剔除越界臆造镜头，且严禁按数组下标错挂缩略图
        let validatedTeardownReport = parsed.teardownReport ?? null;
        if (validatedTeardownReport && videoShots.length > 0) {
          const inputShotByNum = new Map(videoShots.map((s) => [s.shotNumber, s]));
          const maxAnalyzedSec =
            (videoCoverage?.analyzedDurationSec && videoCoverage.analyzedDurationSec > 0
              ? videoCoverage.analyzedDurationSec
              : Math.max(...videoShots.map((s) => s.endSec))) + 1.0;

          const validShots = validatedTeardownReport.shots
            .filter((s) => inputShotByNum.has(s.shotNumber) && s.startSec < maxAnalyzedSec && s.endSec <= maxAnalyzedSec + 0.5)
            .map((s) => {
              const matchedInput = inputShotByNum.get(s.shotNumber)!;
              const mergedSpeaker = s.speakerHint || matchedInput.speakerHint;
              const mergedTrans = s.transitionType || matchedInput.transitionType;
              return {
                ...s,
                ...(mergedSpeaker ? { speakerHint: mergedSpeaker } : {}),
                ...(mergedTrans ? { transitionType: mergedTrans } : {}),
                ...(matchedInput.thumbnailDataUrl ? { thumbnailDataUrl: matchedInput.thumbnailDataUrl } : {}),
              };
            });

          if (validShots.length === 0) {
            throw new AppError(502, '模型返回的镜头编号或时间段超出了实际采样覆盖范围，已拦截越界结果');
          }
          validatedTeardownReport = {
            ...validatedTeardownReport,
            ...(videoCoverage ? { coverage: videoCoverage } : {}),
            shots: validShots,
          };
        } else if (validatedTeardownReport && videoCoverage) {
          validatedTeardownReport = { ...validatedTeardownReport, coverage: videoCoverage };
        }

        // B10 / B11 / B03：各专项任务必须校验结构化交付物真实有效，严禁空回执或残缺报告蒙混扣费
        if (mainAgent === 'scoring' || taskType === 'deep_scoring') {
          if (!parsed.scoringReport) {
            throw new AppError(502, '模型未返回符合五维标准的完整评分报告');
          }
        }
        if (mainAgent === 'teardown' || taskType === 'text_teardown' || taskType === 'video_teardown') {
          if (!validatedTeardownReport || validatedTeardownReport.shots.length === 0) {
            throw new AppError(502, '模型未返回有效的逐镜拉片拆解报告');
          }
        }
        if (mainAgent === 'translate' || taskType === 'single_translate' || taskType === 'multi_translate') {
          const hasTransDeliverable = Boolean(
            parsed.translationReport &&
              (parsed.translationReport.lines.length > 0 || (parsed.saveDocument?.content ?? '').trim().length > 0),
          );
          if (!hasTransDeliverable) {
            throw new AppError(502, '模型未产出可交付的双语译文内容');
          }
        }

        // B09 & B10：校验并强制锁定用户译名（冲突回执直接拦截退分，绝不污染术语表），并在译本中持久化原字幕真实时间轴
        let validatedTranslationReport = parsed.translationReport ?? null;
        if (validatedTranslationReport) {
          if (translationConfig) {
            validatedTranslationReport = {
              ...validatedTranslationReport,
              config: {
                targetMarket: translationConfig.targetMarket || validatedTranslationReport.config.targetMarket,
                scriptLanguage: translationConfig.scriptLanguage || validatedTranslationReport.config.scriptLanguage,
                dialogueLanguage: translationConfig.dialogueLanguage || validatedTranslationReport.config.dialogueLanguage,
                promptLanguage: translationConfig.promptLanguage || validatedTranslationReport.config.promptLanguage,
              },
            };
          }
          if (lockedGlossary.length > 0) {
            const modelGlossaryBySrc = new Map(
              validatedTranslationReport.glossary.map((g) => [g.sourceTerm.trim(), g]),
            );
            const combinedTranslateInputs = [
              ...usableMaterialTexts.map((m) => m.text),
              targetDoc?.content ?? '',
              prompt,
            ].join('\n');
            for (const lock of lockedGlossary) {
              const srcKey = lock.sourceTerm.trim();
              const expectedTarget = lock.targetTerm.trim();
              const expectedLower = expectedTarget.toLowerCase();
              const modelEntry = modelGlossaryBySrc.get(srcKey);
              if (
                modelEntry &&
                modelEntry.targetTerm.trim() &&
                modelEntry.targetTerm.trim().toLowerCase() !== expectedLower
              ) {
                throw new AppError(
                  502,
                  `模型未遵守已锁定译名「${srcKey} → ${expectedTarget}」（返回了冲突译名「${modelEntry.targetTerm.trim()}」），已拦截并退回积分`,
                );
              }
              // 独立校验每句明确点名的原句与对应译句（无论模型是否返回词表，只要原句明确出现锁定项而译句未包含锁定译名即拦截退分，B09）
              for (const ln of validatedTranslationReport.lines) {
                if (
                  ln.sourceText.includes(srcKey) &&
                  ln.localizedText.trim() &&
                  !ln.localizedText.toLowerCase().includes(expectedLower)
                ) {
                  throw new AppError(
                    502,
                    `译文对白未采用已锁定译名「${srcKey} → ${expectedTarget}」，已拦截并退回积分`,
                  );
                }
              }
              const escapedSrc = srcKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              if (
                validatedTranslationReport.lines.length > 0 &&
                new RegExp(`(?:^|\\n)\\s*${escapedSrc}\\s*[：:]`, 'u').test(combinedTranslateInputs)
              ) {
                const speakerOrLinePreserved = validatedTranslationReport.lines.some((ln) => {
                  const spk = (ln.speaker ?? '').trim();
                  return (
                    spk === srcKey ||
                    spk.toLowerCase() === expectedLower ||
                    ln.localizedText.toLowerCase().includes(expectedLower)
                  );
                });
                if (!speakerOrLinePreserved) {
                  throw new AppError(
                    502,
                    `说话人标签未遵守已锁定译名「${srcKey} → ${expectedTarget}」，已拦截并退回积分`,
                  );
                }
              }
              modelGlossaryBySrc.set(srcKey, {
                sourceTerm: srcKey,
                targetTerm: expectedTarget,
                category: lock.category,
                note: lock.note || modelEntry?.note || '用户锁定译名',
              });
            }
            validatedTranslationReport = {
              ...validatedTranslationReport,
              glossary: Array.from(modelGlossaryBySrc.values()),
            };
          }

          const turnSubSources = [
            ...orderedMaterialRows
              .filter((r) => String(r.kind) === 'subtitle' || String(r.full_text ?? '').includes('-->'))
              .map((r) => String(r.full_text ?? '')),
            ...(targetDoc?.content.includes('-->') ? [targetDoc.content] : []),
            ...(prompt.includes('-->') ? [prompt] : []),
          ];
          const turnCues = turnSubSources.flatMap((s) => parseSubtitleText(s));
          if (turnCues.length > 0 && validatedTranslationReport.lines.length > 0) {
            const alignedLines = alignTranslationLinesWithCues(validatedTranslationReport.lines, turnCues);
            if (alignedLines.matchedCount > 0) {
              validatedTranslationReport = {
                ...validatedTranslationReport,
                lines: alignedLines.lines,
                hasMatchedTimeline: alignedLines.hasMatchedTimeline,
              };
            }
          }
        }

        const hasStructuredDeliverable = Boolean(
          validatedTeardownReport || parsed.scoringReport || validatedTranslationReport || validSaveDoc,
        );
        if (!cleanText && !hasStructuredDeliverable) {
          throw new AppError(502, '模型未产出有效正文或结构化成果');
        }
        const cleanReply =
          cleanText ||
          (parsed.scoringReport
            ? `已完成五维深度评分（总分 ${parsed.scoringReport.overallScore} / 100 · ${parsed.scoringReport.verdict}），请在中间审稿舞台查看原文证据与改写建议。`
            : validatedTeardownReport
              ? `已完成拉片拆解（共 ${validatedTeardownReport.shots.length} 镜），请在中间拉片舞台查看钩子诊断与情绪曲线。`
              : validatedTranslationReport
                ? `已完成 ${validatedTranslationReport.config.dialogueLanguage} 本土化译本，请在中间译本舞台核对或下载 Word。`
                : `已生成《${validSaveDoc?.title || cleanProjLabel}》，请在稿件舞台查看。`);

        if (
          cleanText &&
          cleanText.length > sentVisibleLen &&
          cleanText.startsWith(stripStreamingMetaBlock(rawAccumulated).slice(0, sentVisibleLen))
        ) {
          const tail = cleanText.slice(sentVisibleLen);
          if (tail) sendSse(res, 'delta', { text: tail });
        }

        // 原子提交成果：二次核验项目未进回收站 + 任务状态有条件从 running -> succeeded（B01 / B02 / B06）
        committedOutcome = runInTransaction(db, () => {
          requireStudioProjectOwner(db, user.id, proj.id);

          let createdDoc: ScriptDocumentRecord | null = null;
          let autoSavedSourceDoc: ScriptDocumentRecord | null = null;
          const finishTime = Date.now();

          // 1. 评分报告：若尚无已绑定源稿（如直接上传或显式指定新原稿评分），自动将所评原文存为可回看版本并单次解析匹配锚点（B10 / S4）
          let scoringReport = parsed.scoringReport ?? null;
          let scoringSourceDoc = targetDoc;
          if (scoringReport) {
            if (!scoringSourceDoc) {
              const rawEvaluatedSource =
                usableMaterialTexts.map((m) => m.text).join('\n\n').trim() || prompt.trim();
              if (rawEvaluatedSource) {
                const sourceTitle = usableMaterialTexts[0]?.name
                  ? usableMaterialTexts[0].name.replace(/\.[^.\\/]+$/, '')
                  : `${cleanProjLabel} · 待评原稿`;
                autoSavedSourceDoc = saveVersionedDocument(db, {
                  userId: user.id,
                  projectId: proj.id,
                  sessionId: session.id,
                  title: sourceTitle,
                  kind: 'script',
                  content: rawEvaluatedSource,
                  structuredJson: JSON.stringify({ internalScoringSource: true }),
                });
                scoringSourceDoc = autoSavedSourceDoc;
              }
            }
            if (scoringSourceDoc) {
              const { blocks } = analyzeScriptManuscript(scoringSourceDoc.content);
              const finalHealth = analyzeDramaticHealth(scoringSourceDoc.content);
              scoringReport = {
                ...scoringReport,
                genreTrack: scoringGenreTrack,
                healthMetrics: finalHealth,
                dimensions: scoringReport.dimensions.map((dim) => {
                  const hit = locateQuoteAnchorInBlocks(blocks, dim.quote, dim.episodeScene);
                  return { ...dim, matchedAnchorId: hit ? hit.anchorId : null };
                }),
              };
            } else if (preComputedHealthMetrics) {
              scoringReport = {
                ...scoringReport,
                genreTrack: scoringGenreTrack,
                healthMetrics: preComputedHealthMetrics,
              };
            }
          }

          // 2. 先落库本轮设定提案与视觉资产锁定，收集本轮关联的精确 bible ID 供文稿绑定（B08 & B09）
          // 独立工具归档项目（【工具】*）中不同作品同名人物严格按本轮独立建行，仅在 carryBibleIds 显式沿用同一作品已确认设定时关联原行！
          const storedProposals: Array<StoryBibleItem> = [];
          const touchedVisualBibleIds: string[] = [];
          const carrySet = new Set(carryBibleIds ?? []);
          const upsertProposalOrConfirmed = (entry: {
            category: StoryBibleCategory;
            name: string;
            summary: string;
            details: string;
            sourceEpisode?: string;
          }) => {
            const existingConfirmed = isToolArchiveProj
              ? carrySet.size > 0
                ? (db
                    .prepare(
                      `SELECT id, summary, details FROM script_story_bible
                       WHERE project_id = ? AND user_id = ? AND category = ? AND name = ? AND status = 'confirmed'
                         AND id IN (${Array.from(carrySet).map(() => '?').join(',')})
                       ORDER BY updated_at DESC LIMIT 1`,
                    )
                    .get(proj.id, user.id, entry.category, entry.name, ...Array.from(carrySet)) as
                    | { id: string; summary: string; details: string }
                    | undefined)
                : undefined
              : (db
                  .prepare(
                    `SELECT id, summary, details FROM script_story_bible
                     WHERE project_id = ? AND user_id = ? AND category = ? AND name = ? AND status = 'confirmed'
                     ORDER BY updated_at DESC LIMIT 1`,
                  )
                  .get(proj.id, user.id, entry.category, entry.name) as
                  | { id: string; summary: string; details: string }
                  | undefined);

            if (
              existingConfirmed &&
              existingConfirmed.summary.trim() === entry.summary.trim() &&
              existingConfirmed.details.trim() === entry.details.trim()
            ) {
              if (['character', 'scene', 'key_item'].includes(entry.category)) {
                touchedVisualBibleIds.push(existingConfirmed.id);
              }
              return;
            }

            const isCore = CORE_BIBLE_CATEGORIES.includes(entry.category);
            if (!isCore) {
              let savedId = existingConfirmed?.id ?? '';
              if (existingConfirmed) {
                db.prepare(
                  `UPDATE script_story_bible
                   SET summary = ?, details = ?, source_episode = COALESCE(?, source_episode), updated_at = ?
                   WHERE id = ? AND user_id = ?`,
                ).run(entry.summary, entry.details, entry.sourceEpisode ?? null, finishTime, existingConfirmed.id, user.id);
              } else {
                savedId = randomUUID();
                db.prepare(
                  `INSERT INTO script_story_bible
                    (id, project_id, user_id, category, name, summary, details, status, source_episode, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?)`,
                ).run(
                  savedId,
                  proj.id,
                  user.id,
                  entry.category,
                  entry.name,
                  entry.summary,
                  entry.details,
                  entry.sourceEpisode ?? null,
                  finishTime,
                );
              }
              if (savedId && ['character', 'scene', 'key_item'].includes(entry.category)) {
                touchedVisualBibleIds.push(savedId);
              }
              return;
            }

            // 独立工具归档桶绝不覆写其他会话/作品遗留的同名待审行，每次提取生成独立不可变提案 ID（B08）
            const existingPending = isToolArchiveProj
              ? undefined
              : (db
                  .prepare(
                    `SELECT id FROM script_story_bible
                     WHERE project_id = ? AND user_id = ? AND category = ? AND name = ? AND status = 'proposed'
                     ORDER BY updated_at DESC LIMIT 1`,
                  )
                  .get(proj.id, user.id, entry.category, entry.name) as { id: string } | undefined);

            const bid = existingPending?.id ?? randomUUID();
            if (existingPending) {
              db.prepare(
                `UPDATE script_story_bible
                 SET summary = ?, details = ?, source_episode = ?, replaces_id = ?, updated_at = ?
                 WHERE id = ? AND user_id = ?`,
              ).run(
                entry.summary,
                entry.details,
                entry.sourceEpisode ?? null,
                existingConfirmed?.id ?? null,
                finishTime,
                bid,
                user.id,
              );
            } else {
              db.prepare(
                `INSERT INTO script_story_bible
                  (id, project_id, user_id, category, name, summary, details, status, source_episode, replaces_id, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?, ?)`,
              ).run(
                bid,
                proj.id,
                user.id,
                entry.category,
                entry.name,
                entry.summary,
                entry.details,
                entry.sourceEpisode ?? null,
                existingConfirmed?.id ?? null,
                finishTime,
              );
            }
            if (['character', 'scene', 'key_item'].includes(entry.category)) {
              touchedVisualBibleIds.push(bid);
            }
            const summaryMap = new Map<string, string>();
            if (existingConfirmed) {
              summaryMap.set(
                existingConfirmed.id,
                [existingConfirmed.summary, existingConfirmed.details].filter(Boolean).join('｜'),
              );
            }
            const row = db.prepare('SELECT * FROM script_story_bible WHERE id = ?').get(bid) as Record<string, unknown>;
            storedProposals.push(toBibleDto(row, summaryMap));
          };

          for (const prop of parsed.bibleProposals) {
            upsertProposalOrConfirmed(prop);
          }
          for (const va of parsed.visualAssets) {
            const mappedCat: StoryBibleCategory =
              va.assetCategory === '人设' ? 'character' : va.assetCategory === '场景' ? 'scene' : 'key_item';
            upsertProposalOrConfirmed({
              category: mappedCat,
              name: va.name,
              summary: va.visualAppearance,
              details: `一致性锚点：${va.consistencyAnchor}`,
              sourceEpisode: va.sourceRef || undefined,
            });
          }

          if (parsed.timelineUpdate) {
            db.prepare(
              `INSERT INTO script_story_bible
                (id, project_id, user_id, category, name, summary, details, status, source_episode, updated_at)
               VALUES (?, ?, ?, 'timeline', ?, ?, ?, 'confirmed', ?, ?)`,
            ).run(
              randomUUID(),
              proj.id,
              user.id,
              parsed.timelineUpdate.name,
              parsed.timelineUpdate.summary,
              parsed.timelineUpdate.details,
              parsed.timelineUpdate.sourceEpisode ?? null,
              finishTime,
            );
          }

          const uniqueTouchedBibleIds = Array.from(new Set(touchedVisualBibleIds));
          const manuscriptMetaObj: Record<string, unknown> = {
            ...(actualChapterCoverage ? { chapterCoverage: actualChapterCoverage } : {}),
            ...(uniqueTouchedBibleIds.length > 0 ? { extractedBibleIds: uniqueTouchedBibleIds } : {}),
            ...(sourceSignature ? { sourceSignature } : {}),
            ...(preferredSaveTitle ? { isOptimizedRewrite: true } : {}),
          };
          const manuscriptStructuredJson =
            Object.keys(manuscriptMetaObj).length > 0 ? JSON.stringify(manuscriptMetaObj) : null;

          // 3. 保存版本化交付物（优化稿、分章元数据、本轮提取设定 ID 与双语时间轴在同一事务原子持久化，B05 / B07 / B08 / B10 / B12）
          if (validatedTeardownReport) {
            createdDoc = saveVersionedDocument(db, {
              userId: user.id,
              projectId: proj.id,
              sessionId: session.id,
              title: validSaveDoc?.title || `${cleanProjLabel} · 拉片报告`,
              kind: 'teardown',
              content: formatTeardownMarkdown(validatedTeardownReport),
              structuredJson: JSON.stringify(validatedTeardownReport),
            });
          } else if (scoringReport) {
            createdDoc = saveVersionedDocument(db, {
              userId: user.id,
              projectId: proj.id,
              sessionId: session.id,
              title: validSaveDoc?.title || `${scoringSourceDoc?.title || cleanProjLabel} · 五维评分`,
              kind: 'scoring',
              content: formatScoringMarkdown(scoringReport),
              structuredJson: JSON.stringify({ ...scoringReport, sourceDocumentId: scoringSourceDoc?.id ?? null }),
            });
          } else if (validatedTranslationReport) {
            createdDoc = saveVersionedDocument(db, {
              userId: user.id,
              projectId: proj.id,
              sessionId: session.id,
              title:
                parsed.saveDocument?.title ||
                `${targetDoc?.title || cleanProjLabel} · ${validatedTranslationReport.config.dialogueLanguage || '多语'}译本`,
              kind: 'translation',
              content: formatTranslationMarkdown(
                validatedTranslationReport,
                parsed.saveDocument?.content,
              ),
              structuredJson: JSON.stringify(validatedTranslationReport),
            });
          } else if (validSaveDoc) {
            createdDoc = saveVersionedDocument(db, {
              userId: user.id,
              projectId: proj.id,
              sessionId: session.id,
              title: preferredSaveTitle || validSaveDoc.title,
              kind: preferredSaveKind || validSaveDoc.kind,
              content: validSaveDoc.content,
              structuredJson: manuscriptStructuredJson,
            });
          } else if (preferredSaveTitle && cleanReply.trim()) {
            createdDoc = saveVersionedDocument(db, {
              userId: user.id,
              projectId: proj.id,
              sessionId: session.id,
              title: preferredSaveTitle,
              kind: preferredSaveKind || 'script',
              content: cleanReply,
              structuredJson: manuscriptStructuredJson,
            });
          } else if (
            cleanReply.trim() &&
            (isToolArchiveProj ||
              mainAgent === 'novel-1-2' ||
              taskType === 'novel_breakdown' ||
              Boolean(actualChapterCoverage) ||
              uniqueTouchedBibleIds.length > 0 ||
              (/^第\s*[0-9零一二三四五六七八九十百]+\s*集/mu.test(cleanReply) && /△/.test(cleanReply)))
          ) {
            const autoKind: ScriptDocumentKind =
              preferredSaveKind || (taskType === 'novel_breakdown' ? 'outline' : 'script');
            const autoTitle =
              taskType === 'novel_breakdown'
                ? `${usableMaterialTexts[0]?.name.replace(/\.[^.\\/]+$/, '') || cleanProjLabel} · 分集细纲`
                : `${usableMaterialTexts[0]?.name.replace(/\.[^.\\/]+$/, '') || cleanProjLabel} · 剧本正文`;
            createdDoc = saveVersionedDocument(db, {
              userId: user.id,
              projectId: proj.id,
              sessionId: session.id,
              title: autoTitle,
              kind: autoKind,
              content: cleanReply,
              structuredJson: manuscriptStructuredJson,
            });
          }

          // 4. 仅在非内部工具桶且用户手输明确指令时提取长期创作要求（B09）
          if (!isToolArchiveProj && prompt && !isAutoPrompt) {
            extractExplicitRequirementsFromPrompt(db, user.id, proj.id, prompt);
          }

          // 6. 落库 assistant 消息并有条件推进任务状态 running -> succeeded
          const assistantMsgId = randomUUID();
          db.prepare(
            `INSERT INTO script_messages
              (id, session_id, project_id, user_id, role, content, main_agent, skill_overlays_json,
               document_id, suggestions_json, proposals_json, credit_cost, refunded, created_at)
             VALUES (?, ?, ?, ?, 'assistant', ?, ?, ?, ?, ?, ?, 0, 0, ?)`,
          ).run(
            assistantMsgId,
            session.id,
            proj.id,
            user.id,
            cleanReply,
            mainAgent,
            JSON.stringify(skillOverlays),
            createdDoc?.id ?? null,
            JSON.stringify(parsed.suggestions),
            JSON.stringify(storedProposals),
            finishTime,
          );
          db.prepare('UPDATE script_sessions SET updated_at = ? WHERE id = ?').run(finishTime, session.id);
          touchProjectUpdatedAt(db, user.id, proj.id, finishTime);

          const taskClaim = db
            .prepare(
              `UPDATE script_tasks
               SET status = 'succeeded', assistant_message_id = ?, document_id = ?, updated_at = ?
               WHERE id = ? AND status = 'running'`,
            )
            .run(assistantMsgId, createdDoc?.id ?? null, finishTime, taskId);
          if (!taskClaim.changes) {
            throw new AppError(409, '任务状态已变更，中止重复写入');
          }

          const msgRow = db.prepare('SELECT * FROM script_messages WHERE id = ?').get(assistantMsgId) as Record<string, unknown>;
          return {
            assistantMessage: toMessageDto(msgRow),
            document: createdDoc,
            sourceDocument: autoSavedSourceDoc,
          };
        });

        // 已成功提交落库后，任何下游套接字写入异常均不得再触发退款（B02）
        try {
          const allBible = listProjectBibleDtos(db, user.id, proj.id, 'DESC');
          const allReqs = (
            db
              .prepare('SELECT * FROM script_requirements WHERE project_id = ? AND user_id = ? ORDER BY updated_at DESC')
              .all(proj.id, user.id) as Array<Record<string, unknown>>
          ).map(toRequirementDto);
          const profile = getUser(db, user.id);
          const latestProject = projectProjection(proj.id);

          sendSse(res, 'done', {
            taskId,
            clientTaskKey,
            assistantMessage: committedOutcome.assistantMessage,
            document: committedOutcome.document,
            ...(committedOutcome.sourceDocument ? { sourceDocument: committedOutcome.sourceDocument } : {}),
            ...(actualChapterCoverage ? { chapterCoverage: actualChapterCoverage } : {}),
            bible: allBible,
            requirements: allReqs,
            project: latestProject,
            credits: profile.credits,
          });
          if (!res.writableEnded) res.end();
        } catch {
          // 响应写出失败不影响已落库成果，前端通过 tasks/:clientTaskKey 可精确查回
        }
      } catch (err) {
        const errMsg = err instanceof AppError ? err.message : '模型生成中断，请稍后重试';
        let actualRefunded = 0;
        let currentBalance = balanceAfterConsume;
        let refundPending = false;

        try {
          const refundedResult = runInTransaction(db, () => {
            const currentTask = db
              .prepare('SELECT status FROM script_tasks WHERE id = ?')
              .get(taskId) as { status?: string } | undefined;
            if (currentTask?.status === 'succeeded') {
              return null;
            }
            if (currentTask) {
              const claimed = db
                .prepare(
                  `UPDATE script_tasks
                   SET status = 'failed', error_message = ?, updated_at = ?
                   WHERE id = ? AND status IN ('running', 'refund_pending')`,
                )
                .run(errMsg, Date.now(), taskId);
              if (!claimed.changes) return null;
            }

            // 即使任务记录曾被外部删除，仍凭唯一幂等键 script:refund:<taskId> 退还首次扣款（applied=false 时不误报二次退分）
            const refund = applyCreditChange(db, {
              userId: user.id,
              delta: creditCost,
              bizType: 'refund',
              idempotencyKey: `script:refund:${taskId}`,
              refId: proj.id,
              note: '剧本任务未完成自动退回积分',
            });
            db.prepare('UPDATE script_messages SET refunded = 1 WHERE id = ?').run(userMsgId);
            return refund;
          });

          if (refundedResult !== null && refundedResult.applied) {
            actualRefunded = creditCost;
            currentBalance = refundedResult.balance;
          } else {
            currentBalance = getUser(db, user.id).credits;
          }
        } catch {
          // 退款写库自身异常时，转入 refund_pending 待自动恢复补偿，绝不伪报“已退回”（B02）
          refundPending = true;
          try {
            db.prepare(
              `UPDATE script_tasks SET status = 'refund_pending', error_message = ?, updated_at = ?
               WHERE id = ? AND status = 'running'`,
            ).run(errMsg, Date.now(), taskId);
            currentBalance = getUser(db, user.id).credits;
          } catch {
            // 数据库连接不可用时保持原余额与待核对标志
          }
        }

        sendSse(res, 'error', {
          taskId,
          clientTaskKey,
          error: refundPending ? `${errMsg}（积分退回正在自动核对补偿中，请稍后查看积分明细）` : errMsg,
          refundedCredits: actualRefunded,
          refundPending,
          credits: currentBalance,
        });
        if (!res.writableEnded) res.end();
      } finally {
        clearTimeout(timeout);
        req.off('close', onClientClose);
        res.off('close', onClientClose);
      }
    });
    return true;
  }

  throw new AppError(404, '剧本智能体接口不存在');
}
