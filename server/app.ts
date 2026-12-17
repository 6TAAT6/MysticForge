import { createHash, timingSafeEqual } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { DatabaseSync } from 'node:sqlite';
import type { AppVersionInfo, HealthStatus } from '../shared/types.ts';
import { checkOrigin, getSessionUser, handleAuth, requirePhone } from './auth.ts';
import { adminAdjustCredits, getCreditsOverview, listAdminUsers, performDailyCheckin } from './credits.ts';
import { AppError, openDatabase, type DatabaseOptions } from './db.ts';
import { Drain } from './drain.ts';
import { readVersion, safeFile } from './version.ts';
import { handleWorkspace } from './workspace.ts';

interface AppOptions extends DatabaseOptions {
  webDistDir?: string;
  archivedAssetsDir?: string;
  internalSecret?: string;
}

function secretMatched(provided: unknown, expected: string): boolean {
  if (!expected || typeof provided !== 'string' || !provided) return false;
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

interface Reply {
  status?: number;
  cookie?: string;
  body: object;
}

function json(res: ServerResponse, { status = 200, cookie, body }: Reply) {
  if (cookie) res.setHeader('Set-Cookie', cookie);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.statusCode = status;
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method ?? '')) return {};
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) {
      req.resume();
      throw new AppError(413, '请求内容超过 8 MB');
    }
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // 统一返回可读的参数错误。
  }
  throw new AppError(400, '请提交有效的 JSON 对象');
}

async function api(
  db: DatabaseSync,
  req: IncomingMessage,
  pathname: string,
  searchParams: URLSearchParams,
  drain: Drain,
  info: AppVersionInfo,
  internalSecret: string,
): Promise<Reply> {
  const method = req.method === 'HEAD' ? 'GET' : req.method ?? '';
  const route = `${method} ${pathname}`;
  if (route === 'GET /api/internal/session') {
    if (!secretMatched(req.headers['x-mf-internal-secret'], internalSecret)) {
      throw new AppError(404, '接口不存在');
    }
    return { body: { user: getSessionUser(db, req) } };
  }
  if (route === 'GET /api/version') {
    const { hashedAssets: _omit, ...publicInfo } = info;
    return { body: publicInfo };
  }
  if (route === 'GET /api/health') {
    const { draining, activeRequests, activeStreams } = drain;
    const { appName, version, displayVersion, buildId } = info;
    const body: HealthStatus = {
      ok: !draining, draining, activeRequests, activeStreams, appName, version, displayVersion,
      buildId, time: new Date().toISOString(),
    };
    return { status: draining ? 503 : 200, body };
  }
  const body = await readBody(req);
  if (pathname.startsWith('/api/auth/')) return handleAuth(db, req, route, body);
  if (!/^\/api\/(credits|projects|assets)(\/|$)/.test(pathname)) throw new AppError(404, '接口不存在');
  const user = getSessionUser(db, req);
  if (!user) throw new AppError(401, '请先登录');
  if (!pathname.startsWith('/api/credits')) return handleWorkspace(db, user.id, method, pathname, body, searchParams);
  if (route === 'GET /api/credits') return { body: getCreditsOverview(db, user.id) };
  if (route === 'POST /api/credits/checkin') return { body: performDailyCheckin(db, user.id) };
  if (user.role !== 'admin') throw new AppError(403, '仅管理员可执行此操作');
  if (route === 'GET /api/credits/admin-users') return { body: { users: listAdminUsers(db) } };
  if (route === 'POST /api/credits/admin-adjust') {
    const { targetPhone, delta, note, idempotencyKey } = body;
    if (typeof delta !== 'number' || typeof note !== 'string' || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
      throw new AppError(400, '调账必须提供合法金额、备注和幂等键');
    }
    return { body: adminAdjustCredits(db, { targetPhone: requirePhone(targetPhone), delta, note, idempotencyKey }) };
  }
  throw new AppError(404, '接口不存在');
}

const mimeTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.webm': 'video/webm', '.txt': 'text/plain; charset=utf-8',
};

const FALLBACK_HASHED_BUNDLE = /^[^/]+-[A-Za-z0-9_-]{8}\.(?:js|mjs|css|woff2?|webp|png|jpg|jpeg|svg)$/;

function isImmutableAsset(pathname: string, hashedSet: ReadonlySet<string> | null, fromArchive: boolean): boolean {
  if (!pathname.startsWith('/assets/')) return false;
  const rel = pathname.slice('/assets/'.length);
  if (rel.includes('/')) return false;
  if (fromArchive) return true;
  if (hashedSet) return hashedSet.has(rel);
  return FALLBACK_HASHED_BUNDLE.test(rel);
}

async function serveWeb(
  req: IncomingMessage, res: ServerResponse, pathname: string, drain: Drain,
  webDistDir: string, archivedAssetsDir: string, hashedSet: ReadonlySet<string> | null,
) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new AppError(405, '不支持该操作');
  const asset = pathname.startsWith('/assets/');
  let fromArchive = false;
  let file = safeFile(webDistDir, pathname.slice(1));
  if (!file && asset) {
    file = safeFile(archivedAssetsDir, pathname.slice('/assets/'.length));
    fromArchive = Boolean(file);
  }
  if (!file && !asset && !path.extname(pathname)) file = safeFile(webDistDir, 'index.html');
  if (!file) throw new AppError(404, '文件不存在');
  const immutable = isImmutableAsset(pathname, hashedSet, fromArchive);
  res.setHeader('Cache-Control', immutable ? 'public, max-age=31536000, immutable' : 'no-cache, no-store, must-revalidate');
  res.setHeader('Content-Type', mimeTypes[path.extname(file).toLowerCase()] ?? 'application/octet-stream');
  res.setHeader('Content-Length', statSync(file).size);
  if (req.method === 'HEAD') return res.end();
  drain.track(res, true);
  await pipeline(createReadStream(file), res);
}

function decodePath(raw: string) {
  let pathname: string;
  try {
    pathname = decodeURIComponent(raw);
  } catch {
    throw new AppError(400, '网址编码无效');
  }
  if (!pathname.startsWith('/') || pathname.includes('//') || /[\\\0]/.test(pathname) ||
      pathname.split('/').some(segment => segment.startsWith('.'))) {
    throw new AppError(403, '不允许访问该路径');
  }
  return pathname;
}

export function createAppServer(options: AppOptions = {}) {
  const dataDir = options.dataDir ?? (process.env.MYSTIC_DATA_DIR || 'data');
  const webDistDir = options.webDistDir ?? (process.env.MYSTIC_WEB_DIST_DIR || 'dist');
  const archivedAssetsDir = options.archivedAssetsDir ??
    (process.env.MYSTIC_ARCHIVED_ASSETS_DIR || path.join(dataDir, 'archived-assets'));
  const internalSecret = options.internalSecret ?? (process.env.MYSTIC_CANVAS_BRIDGE_SECRET || '');
  const version = readVersion(webDistDir);
  const hashedSet = version.hashedAssets ? new Set(version.hashedAssets) : null;
  const db = openDatabase({ dataDir, dbPath: options.dbPath });
  const drain = new Drain();
  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const urlStr = req.url ?? '/';
    const qIdx = urlStr.indexOf('?');
    const raw = qIdx >= 0 ? urlStr.slice(0, qIdx) : urlStr;
    const searchParams = new URLSearchParams(qIdx >= 0 ? urlStr.slice(qIdx + 1) : '');
    const apiHeaders = () => {
      res.setHeader('X-App-Version', version.version);
      res.setHeader('X-App-Build-Id', version.buildId);
    };
    try {
      if (raw.startsWith('/api/')) apiHeaders();
      const pathname = decodePath(raw);
      const isApi = pathname === '/api' || pathname.startsWith('/api/');
      if (isApi) {
        if (!res.hasHeader('X-App-Version')) apiHeaders();
        checkOrigin(req);
      }
      if (pathname !== '/api/health' && pathname !== '/api/version' && pathname !== '/api/internal/session') {
        if (drain.draining) throw new AppError(503, '服务正在切换，请稍后重试');
        drain.track(res);
      }
      if (isApi) json(res, await api(db, req, pathname, searchParams, drain, version, internalSecret));
      else await serveWeb(req, res, pathname, drain, webDistDir, archivedAssetsDir, hashedSet);
    } catch (error) {
      if (res.headersSent || res.destroyed) return res.destroy();
      const failure = error instanceof AppError ? error : new AppError(500, '服务暂时不可用');
      if (!(error instanceof AppError)) console.error('请求处理失败', error);
      res.removeHeader('Content-Length');
      json(res, { status: failure.status, body: { error: failure.message, ...failure.details } });
    }
  });
  server.once('close', () => db.close());
  return Object.assign(server, { db, drain, version, shutdown: () => drain.close(server) });
}
