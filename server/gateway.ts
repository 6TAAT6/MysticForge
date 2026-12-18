import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream';
import type { UserProfile } from '../shared/types.ts';
import { BEEFTV_APP_PREFIX, isBeeftvUserAuthorized } from './beeftv-bridge.ts';
import { Drain } from './drain.ts';

interface Upstream {
  host: string;
  port: number;
  slot?: string;
  version?: string;
  buildId?: string;
}

interface GatewayOptions {
  upstreamFile?: string;
  pollIntervalMs?: number;
  canvasHost?: string;
  canvasPort?: number;
  canvasBridgeSecret?: string;
  beeftvHost?: string;
  beeftvPort?: number;
  beeftvAllowedRoles?: string;
  beeftvSessionCheckIntervalMs?: number;
}

interface ResolvedSession {
  user: UserProfile | null;
  beeftvAuthorized: boolean;
}

interface ActiveBeeftvConnection {
  sessionKey: string;
  userId: string;
  cookieHeader: string;
  hostHeader: string;
  close: () => void;
}

const CANVAS_PREFIX = '/canvas-app';
const BEEFTV_ROOT = '/beeftv';
const MAX_BEEFTV_HTML_BYTES = 2 * 1024 * 1024;
const BEEFTV_HARNESS_SCRIPT =
  '<script>window.__BEEFTV_HARNESS__={embedded:true,basePath:"/beeftv/app",apiBase:"/beeftv/app/api",parentOrigin:window.location.origin};</script>';
const SAFE_WS_RESPONSE_HEADERS = new Set([
  'upgrade',
  'connection',
  'sec-websocket-accept',
  'sec-websocket-protocol',
  'sec-websocket-extensions',
]);

function readUpstream(file: string): Upstream {
  const next = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof next?.host !== 'string' || !next.host || !Number.isInteger(next.port) ||
      next.port < 1 || next.port > 65535) throw new Error('上游地址或端口无效');
  return next;
}

function passHeaders(source: IncomingHttpHeaders, options?: { stripAuthBridge?: boolean; stripCookie?: boolean }) {
  const headers = { ...source };
  // 来源和主机共同参与应用的同源判断，客户端不能把它们声明为逐跳头而绕过校验。
  const nominated = source.connection?.split(',').map(name => name.toLowerCase().trim())
    .filter(name => name !== 'origin' && name !== 'host') ?? [];
  for (const key of [
    'connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailer', 'transfer-encoding', 'upgrade', ...nominated,
  ]) delete headers[key];
  if (options?.stripCookie) delete headers.cookie;
  if (options?.stripAuthBridge) {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase().startsWith('x-mf-')) delete headers[key];
    }
  }
  return headers;
}

function extractSessionKey(cookieHeader: string | undefined): string {
  if (!cookieHeader) return '';
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    if (name === 'mf_session') {
      const value = part.slice(idx + 1).trim();
      if (value) return createHash('sha256').update(value).digest('hex');
    }
  }
  return createHash('sha256').update(cookieHeader).digest('hex');
}

function decodePathnameStrict(urlStr: string): string | null {
  const qIdx = urlStr.indexOf('?');
  const raw = qIdx >= 0 ? urlStr.slice(0, qIdx) : urlStr;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function decodePathname(urlStr: string): string {
  return decodePathnameStrict(urlStr) ?? (urlStr.split('?')[0] ?? '/');
}

function isInternalApiPath(urlStr: string): boolean {
  const pathname = decodePathname(urlStr).replace(/\/+/g, '/').toLowerCase();
  return pathname === '/api/internal' || pathname.startsWith('/api/internal/') || urlStr.toLowerCase().includes('/api/internal');
}

function hasPathTraversal(urlStr: string): boolean {
  const pathname = decodePathnameStrict(urlStr);
  if (pathname === null) return true;
  return pathname.includes('\\') || pathname.includes('\0') || pathname.split('/').some(seg => seg === '..');
}

function isCanvasPath(urlStr: string): boolean {
  const qIdx = urlStr.indexOf('?');
  const raw = qIdx >= 0 ? urlStr.slice(0, qIdx) : urlStr;
  return raw === CANVAS_PREFIX || raw.startsWith(`${CANVAS_PREFIX}/`);
}

function rewriteCanvasPath(urlStr: string): string {
  const qIdx = urlStr.indexOf('?');
  const raw = qIdx >= 0 ? urlStr.slice(0, qIdx) : urlStr;
  const query = qIdx >= 0 ? urlStr.slice(qIdx) : '';
  const stripped = raw.slice(CANVAS_PREFIX.length);
  if (!stripped || stripped === '/') return `/static/canvas.html${query}`;
  return `${stripped}${query}`;
}

function isBeeftvPath(urlStr: string): boolean {
  const qIdx = urlStr.indexOf('?');
  const raw = qIdx >= 0 ? urlStr.slice(0, qIdx) : urlStr;
  return raw === BEEFTV_ROOT || raw.startsWith(`${BEEFTV_ROOT}/`);
}

function resolveBeeftvPath(
  urlStr: string,
): { kind: 'redirect'; location: string } | { kind: 'forward'; path: string } | { kind: 'invalid' } {
  const qIdx = urlStr.indexOf('?');
  const raw = qIdx >= 0 ? urlStr.slice(0, qIdx) : urlStr;
  const query = qIdx >= 0 ? urlStr.slice(qIdx) : '';
  if (raw === BEEFTV_ROOT || raw === `${BEEFTV_ROOT}/` || raw === BEEFTV_APP_PREFIX) {
    return { kind: 'redirect', location: `${BEEFTV_APP_PREFIX}/${query}` };
  }
  if (raw.startsWith(`${BEEFTV_APP_PREFIX}/`)) {
    return { kind: 'forward', path: `${raw.slice(BEEFTV_APP_PREFIX.length)}${query}` };
  }
  return { kind: 'invalid' };
}

export function rewriteBeeftvHtml(html: string): string {
  let out = html;
  const baseTagRe = /<base\s+href=["']\/["']\s*\/?>/i;
  if (baseTagRe.test(out)) {
    out = out.replace(baseTagRe, `<base href="${BEEFTV_APP_PREFIX}/" />${BEEFTV_HARNESS_SCRIPT}`);
  } else if (/<head[^>]*>/i.test(out)) {
    out = out.replace(/<head[^>]*>/i, (matched) => `${matched}<base href="${BEEFTV_APP_PREFIX}/" />${BEEFTV_HARNESS_SCRIPT}`);
  } else {
    out = `<base href="${BEEFTV_APP_PREFIX}/" />${BEEFTV_HARNESS_SCRIPT}${out}`;
  }
  out = out
    .replace(/href="\/beef-logo\.png"/g, `href="${BEEFTV_APP_PREFIX}/beef-logo.png"`)
    .replace(/(src|href)="\/static\//g, `$1="${BEEFTV_APP_PREFIX}/static/`);
  return out;
}

export function rewriteBeeftvLocation(
  rawLocation: string,
  beeftvHost: string,
  beeftvPort: number,
  requestPath = '/',
): string {
  const trimmed = rawLocation.trim();
  if (!trimmed) return rawLocation;
  const upstreamOrigin = `http://${beeftvHost}:${beeftvPort}`;
  const cleanRequestPath = requestPath.startsWith('/') ? requestPath : `/${requestPath}`;
  try {
    const parsed = new URL(trimmed, `${upstreamOrigin}${cleanRequestPath}`);
    const sameUpstream =
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.hostname.toLowerCase() === beeftvHost.toLowerCase() &&
      (parsed.port || (parsed.protocol === 'https:' ? '443' : '80')) === String(beeftvPort);
    if (!sameUpstream) {
      return trimmed;
    }
    const targetPathname =
      parsed.pathname === BEEFTV_APP_PREFIX || parsed.pathname.startsWith(`${BEEFTV_APP_PREFIX}/`)
        ? parsed.pathname
        : `${BEEFTV_APP_PREFIX}${parsed.pathname}`;
    return `${targetPathname}${parsed.search}${parsed.hash}`;
  } catch {
    return trimmed;
  }
}

function isHtmlNavigation(req: IncomingMessage, rewrittenPath: string): boolean {
  if ((req.method ?? 'GET') !== 'GET') return false;
  const pathname = rewrittenPath.split('?')[0] ?? '';
  const accept = String(req.headers.accept ?? '').toLowerCase();
  return pathname === '/' || pathname.endsWith('.html') || accept.includes('text/html');
}

function checkTrustedOrigin(
  req: IncomingMessage,
  enforceOnGet = false,
  options?: { requireOrigin?: boolean },
): boolean {
  if (!enforceOnGet && ['GET', 'HEAD', 'OPTIONS'].includes(req.method ?? '')) return true;
  const origin = req.headers.origin;
  if (origin === undefined || origin === '') {
    return !options?.requireOrigin;
  }
  const protocol = process.env.MYSTIC_COOKIE_SECURE === '1' ? 'https:' : 'http:';
  const allowed = process.env.MYSTIC_ALLOWED_ORIGINS?.split(',').map(item => item.trim()).filter(Boolean) ?? [];
  try {
    const url = new URL(origin);
    const host = req.headers.host;
    if (url.origin === origin && ['http:', 'https:'].includes(url.protocol) &&
        (allowed.includes(origin) || (host && new URL(`${protocol}//${host}`).origin === origin))) {
      return true;
    }
  } catch {
    // 拒绝非法来源
  }
  return false;
}

function resolveSessionOnce(
  upstream: Upstream,
  cookieHeader: string | undefined,
  hostHeader: string | undefined,
  bridgeSecret: string,
): Promise<ResolvedSession> {
  return new Promise((resolve, reject) => {
    const headers: IncomingHttpHeaders = {
      'x-mf-internal-secret': bridgeSecret,
      host: hostHeader || '127.0.0.1',
    };
    if (cookieHeader) headers.cookie = cookieHeader;
    const sent = request({
      host: upstream.host,
      port: upstream.port,
      method: 'GET',
      path: '/api/internal/session',
      headers,
      agent: false,
      timeout: 5000,
    }, incoming => {
      const chunks: Buffer[] = [];
      incoming.on('data', chunk => chunks.push(Buffer.from(chunk)));
      incoming.on('end', () => {
        if ((incoming.statusCode ?? 500) !== 200) {
          return reject(new Error(`内部鉴权响应异常：${incoming.statusCode}`));
        }
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            user?: UserProfile | null;
            beeftvAuthorized?: unknown;
          };
          resolve({
            user: parsed.user ?? null,
            // 旧槽位若未返回 beeftvAuthorized 一律按未授权收紧，避免常驻网关放行
            beeftvAuthorized: parsed.beeftvAuthorized === true,
          });
        } catch (error) {
          reject(error);
        }
      });
    });
    sent.on('timeout', () => {
      sent.destroy(new Error('内部鉴权超时'));
    });
    sent.on('error', reject);
    sent.end();
  });
}

async function resolveSession(
  getUpstream: () => Upstream,
  reload: () => Upstream,
  cookieHeader: string | undefined,
  hostHeader: string | undefined,
  bridgeSecret: string,
): Promise<ResolvedSession> {
  const current = getUpstream();
  try {
    return await resolveSessionOnce(current, cookieHeader, hostHeader, bridgeSecret);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ECONNREFUSED') {
      const next = reload();
      if (next.host !== current.host || next.port !== current.port) {
        return await resolveSessionOnce(next, cookieHeader, hostHeader, bridgeSecret);
      }
    }
    throw error;
  }
}

function buildBridgeHeaders(user: UserProfile, bridgeSecret: string): Record<string, string> {
  return {
    'x-mf-proxy-secret': bridgeSecret,
    'x-mf-user-id': user.id,
    'x-mf-user-role': user.role === 'admin' ? 'super_admin' : 'member',
    'x-mf-user-name': encodeURIComponent(user.nickname || '创作者'),
    'x-mf-base-path': CANVAS_PREFIX,
  };
}

function forward(
  req: IncomingMessage,
  res: ServerResponse,
  upstream: Upstream,
  reload: () => Upstream,
  retry: boolean,
  onUpstreamResponse?: (statusCode: number) => void,
) {
  const sent = request({
    host: upstream.host, port: upstream.port, method: req.method, path: req.url,
    headers: passHeaders(req.headers), agent: false,
  }, incoming => {
    const statusCode = incoming.statusCode ?? 502;
    onUpstreamResponse?.(statusCode);
    res.writeHead(statusCode, passHeaders(incoming.headers));
    pipeline(incoming, res, error => {
      if (error) res.destroy();
    });
  });
  const abort = () => sent.destroy();
  res.once('close', abort);
  sent.once('error', (error: NodeJS.ErrnoException) => {
    res.off('close', abort);
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy();
    if (retry && error.code === 'ECONNREFUSED') {
      // 旧槽已下线但轮询还未触发，立刻重读一次。写请求和带正文请求绝不重放。
      const next = reload();
      if (next.host !== upstream.host || next.port !== upstream.port) {
        return forward(req, res, next, reload, false, onUpstreamResponse);
      }
    }
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: '上游服务暂时不可用' }));
  });
  if (req.readableEnded) sent.end();
  else req.pipe(sent);
}

function isCanvasPublicCodeAsset(rewrittenPath: string, method: string): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  const pathname = rewrittenPath.split('?')[0] ?? '';
  return (
    pathname.startsWith('/static/js/') ||
    pathname.startsWith('/static/css/') ||
    pathname.startsWith('/static/vendor/') ||
    pathname.startsWith('/static/images/') ||
    pathname.startsWith('/static/runninghub/')
  );
}

function forwardCanvasPublicStatic(
  req: IncomingMessage,
  res: ServerResponse,
  canvasHost: string,
  canvasPort: number,
  rewrittenPath: string,
) {
  const headers = passHeaders(req.headers, { stripAuthBridge: true, stripCookie: true });
  const sent = request({
    host: canvasHost,
    port: canvasPort,
    method: req.method,
    path: rewrittenPath,
    headers,
    agent: false,
  }, incoming => {
    const outHeaders = passHeaders(incoming.headers, { stripAuthBridge: true });
    delete outHeaders['set-cookie'];
    if ((incoming.statusCode ?? 500) === 200) {
      outHeaders['cache-control'] = 'public, max-age=31536000, immutable';
    }
    outHeaders['x-content-type-options'] = 'nosniff';
    res.writeHead(incoming.statusCode ?? 502, outHeaders);
    pipeline(incoming, res, error => {
      if (error) res.destroy();
    });
  });
  const abort = () => sent.destroy();
  res.once('close', abort);
  sent.once('error', () => {
    res.off('close', abort);
    if (res.destroyed || res.headersSent) return;
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: '画布静态资源暂不可用' }));
  });
  sent.end();
}

function forwardCanvasHttp(
  req: IncomingMessage,
  res: ServerResponse,
  canvasHost: string,
  canvasPort: number,
  user: UserProfile,
  bridgeSecret: string,
  rewrittenPath: string,
) {
  const headers: IncomingHttpHeaders = {
    ...passHeaders(req.headers, { stripAuthBridge: true, stripCookie: true }),
    ...buildBridgeHeaders(user, bridgeSecret),
  };
  const sent = request({
    host: canvasHost,
    port: canvasPort,
    method: req.method,
    path: rewrittenPath,
    headers,
    agent: false,
  }, incoming => {
    const outHeaders = passHeaders(incoming.headers, { stripAuthBridge: true });
    // 禁止画布子服务写入独立 Cookie 与桥接头，保证玄机万构为唯一会话来源
    delete outHeaders['set-cookie'];
    // 仅放行同源 iframe 嵌入并维持基础防护
    outHeaders['x-frame-options'] = 'SAMEORIGIN';
    outHeaders['x-content-type-options'] = 'nosniff';
    outHeaders['referrer-policy'] = 'strict-origin-when-cross-origin';
    const location = outHeaders.location;
    if (typeof location === 'string' && location.startsWith('/') && !location.startsWith(`${CANVAS_PREFIX}/`) && !location.startsWith('/?')) {
      outHeaders.location = `${CANVAS_PREFIX}${location}`;
    }
    res.writeHead(incoming.statusCode ?? 502, outHeaders);
    pipeline(incoming, res, error => {
      if (error) res.destroy();
    });
  });
  const abort = () => sent.destroy();
  res.once('close', abort);
  sent.once('error', () => {
    res.off('close', abort);
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy();
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: '玄机无限画布引擎正在启动或暂不可用，请稍后刷新重试' }));
  });
  if (req.readableEnded) sent.end();
  else req.pipe(sent);
}

function forwardBeeftvHttp(
  req: IncomingMessage,
  res: ServerResponse,
  beeftvHost: string,
  beeftvPort: number,
  rewrittenPath: string,
  user: UserProfile,
  activeConnections: Set<ActiveBeeftvConnection>,
  isRevoked: () => boolean,
) {
  req.setTimeout(0);
  res.setTimeout(0);
  const headers: IncomingHttpHeaders = passHeaders(req.headers, { stripAuthBridge: true, stripCookie: true });
  const pathnameOnly = rewrittenPath.split('?')[0] ?? '/';
  const isHtmlCandidate =
    (req.method === 'GET' || req.method === 'HEAD') &&
    !pathnameOnly.startsWith('/api/') &&
    !pathnameOnly.startsWith('/static/');
  if (isHtmlCandidate) {
    delete headers['accept-encoding'];
  }

  let registeredConn: ActiveBeeftvConnection | null = null;
  let activeIncoming: IncomingMessage | null = null;
  const unregister = () => {
    if (registeredConn) {
      activeConnections.delete(registeredConn);
      registeredConn = null;
    }
  };

  const sent = request({
    host: beeftvHost,
    port: beeftvPort,
    method: req.method,
    path: rewrittenPath,
    headers,
    agent: false,
  }, incoming => {
    activeIncoming = incoming;
    // 首包到达前若会话已在等待期间被登出或降权，立刻拦截并不向下游输出任何首包字节（B09）
    if (isRevoked()) {
      unregister();
      incoming.destroy();
      sent.destroy();
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: '登录状态已失效，请重新登录' }));
      }
      return;
    }
    const outHeaders = passHeaders(incoming.headers, { stripAuthBridge: true });
    delete outHeaders['set-cookie'];
    outHeaders['x-frame-options'] = 'SAMEORIGIN';
    outHeaders['x-content-type-options'] = 'nosniff';
    outHeaders['referrer-policy'] = 'strict-origin-when-cross-origin';
    // 受限 BeefTV 全路径（含静态资源）禁用跨会话共享/跨换号私有持久化缓存
    outHeaders['cache-control'] = 'private, no-store, must-revalidate';
    outHeaders.vary = 'Cookie';
    const location = outHeaders.location;
    if (typeof location === 'string') {
      outHeaders.location = rewriteBeeftvLocation(location, beeftvHost, beeftvPort, rewrittenPath);
    }

    const contentType = String(incoming.headers['content-type'] ?? '').toLowerCase();
    const isHtmlResponse = isHtmlCandidate && contentType.includes('text/html');
    if (isHtmlResponse) {
      delete outHeaders.etag;
      delete outHeaders['last-modified'];
      delete outHeaders['content-encoding'];
      if (req.method === 'HEAD') {
        delete outHeaders['content-length'];
        incoming.resume();
        unregister();
        res.writeHead(incoming.statusCode ?? 200, outHeaders);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let overflow = false;
      incoming.on('data', (chunk: Buffer) => {
        if (overflow) return;
        totalBytes += chunk.length;
        if (totalBytes > MAX_BEEFTV_HTML_BYTES) {
          overflow = true;
          unregister();
          incoming.destroy();
          if (!res.headersSent && !res.destroyed) {
            res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ error: '画布页面体积超出安全上限' }));
          }
          return;
        }
        chunks.push(Buffer.from(chunk));
      });
      incoming.on('end', () => {
        unregister();
        if (overflow || res.destroyed || res.headersSent) return;
        if (isRevoked()) {
          res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: '登录状态已失效，请重新登录' }));
          return;
        }
        const rewrittenHtml = rewriteBeeftvHtml(Buffer.concat(chunks).toString('utf8'));
        const payload = Buffer.from(rewrittenHtml, 'utf8');
        outHeaders['content-length'] = String(payload.length);
        res.writeHead(incoming.statusCode ?? 200, outHeaders);
        res.end(payload);
      });
      incoming.on('error', () => {
        unregister();
        if (!res.destroyed) res.destroy();
      });
      return;
    }

    res.writeHead(incoming.statusCode ?? 502, outHeaders);
    pipeline(incoming, res, error => {
      unregister();
      if (error) res.destroy();
    });
  });
  sent.setTimeout(0);

  // 在发出上游请求前即登记到实时撤权表，覆盖等待上游首包期间的登出/降权竞态（B09）
  let closedByRevoke = false;
  registeredConn = {
    sessionKey: extractSessionKey(req.headers.cookie),
    userId: user.id,
    cookieHeader: req.headers.cookie ?? '',
    hostHeader: req.headers.host || '127.0.0.1',
    close: () => {
      if (closedByRevoke) return;
      closedByRevoke = true;
      unregister();
      if (activeIncoming && !activeIncoming.destroyed) activeIncoming.destroy();
      if (!sent.destroyed) sent.destroy();
      if (!res.destroyed && !res.writableEnded) {
        if (!res.headersSent) {
          res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: '登录状态已失效，请重新登录' }));
        } else {
          res.destroy();
        }
      }
    },
  };
  activeConnections.add(registeredConn);
  res.once('finish', unregister);
  const abort = () => {
    unregister();
    sent.destroy();
  };
  res.once('close', abort);
  sent.once('error', () => {
    unregister();
    res.off('close', abort);
    if (closedByRevoke || res.destroyed || res.writableEnded) return;
    if (res.headersSent) return res.destroy();
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'BeefTV 无限画布服务正在启动或暂不可用，请稍后刷新重试' }));
  });
  if (req.readableEnded) sent.end();
  else req.pipe(sent);
}

function rejectSocket(socket: Socket, statusLine: string) {
  if (!socket.destroyed && !socket.writableEnded) {
    socket.end(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }
}

function forwardWebSocketUpgrade(
  req: IncomingMessage,
  socket: Socket,
  head: Buffer,
  options: {
    targetHost: string;
    targetPort: number;
    rewrittenPath: string;
    extraHeaders?: Record<string, string>;
    strictResponseAllowlist?: boolean;
    registerInflight?: (closeFn: () => void) => () => void;
    isRevoked?: () => boolean;
  },
) {
  const wsReqHeaders: IncomingHttpHeaders = {};
  for (const [rawKey, rawVal] of Object.entries(req.headers)) {
    if (rawVal === undefined) continue;
    const lower = rawKey.toLowerCase();
    if (lower === 'cookie' || lower.startsWith('x-mf-')) continue;
    wsReqHeaders[rawKey] = rawVal;
  }
  if (options.extraHeaders) {
    for (const [k, v] of Object.entries(options.extraHeaders)) {
      wsReqHeaders[k] = v;
    }
  }
  wsReqHeaders.connection = 'Upgrade';
  wsReqHeaders.upgrade = req.headers.upgrade || 'websocket';

  const upstreamReq = request({
    host: options.targetHost,
    port: options.targetPort,
    method: 'GET',
    path: options.rewrittenPath,
    headers: wsReqHeaders,
    agent: false,
  });

  upstreamReq.setTimeout(0);
  socket.setTimeout(0);

  let activeUpstreamSocket: Socket | null = null;
  let upgraded = false;
  let closed = false;
  let cleanupRegistered: (() => void) | null = null;
  const unregister = () => {
    if (cleanupRegistered) {
      const fn = cleanupRegistered;
      cleanupRegistered = null;
      fn();
    }
  };

  const closeAll = () => {
    if (closed) return;
    closed = true;
    unregister();
    if (!socket.destroyed) {
      if (!upgraded) rejectSocket(socket, '401 Unauthorized');
      else socket.destroy();
    }
    if (activeUpstreamSocket && !activeUpstreamSocket.destroyed) activeUpstreamSocket.destroy();
    if (!upstreamReq.destroyed) upstreamReq.destroy();
  };

  // 握手等待 101 期间即登记撤权表，登出或降权时立即阻断并销毁在途上游连接（B09）
  if (options.registerInflight) {
    cleanupRegistered = options.registerInflight(closeAll);
  }

  upstreamReq.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
    activeUpstreamSocket = upstreamSocket;
    if (closed || socket.destroyed || options.isRevoked?.()) {
      closed = true;
      unregister();
      upstreamSocket.destroy();
      if (!socket.destroyed) rejectSocket(socket, '401 Unauthorized');
      return;
    }
    // 严格过滤上游 101 握手响应头：禁止 Set-Cookie 与 X-MF-* 透传到浏览器；BeefTV 仅放行必要 WS 协商头
    const responseLines = ['HTTP/1.1 101 Switching Protocols'];
    let hasUpgrade = false;
    let hasConnection = false;
    const rawPairs = upstreamRes.rawHeaders;
    for (let i = 0; i + 1 < rawPairs.length; i += 2) {
      const rawKey = rawPairs[i];
      const rawVal = rawPairs[i + 1];
      const lower = rawKey.toLowerCase();
      if (lower === 'set-cookie' || lower.startsWith('x-mf-')) continue;
      if (options.strictResponseAllowlist && !SAFE_WS_RESPONSE_HEADERS.has(lower)) continue;
      if (lower === 'upgrade') hasUpgrade = true;
      if (lower === 'connection') hasConnection = true;
      responseLines.push(`${rawKey}: ${rawVal}`);
    }
    if (!hasUpgrade) responseLines.push('Upgrade: websocket');
    if (!hasConnection) responseLines.push('Connection: Upgrade');

    upgraded = true;
    socket.write(`${responseLines.join('\r\n')}\r\n\r\n`);
    if (upstreamHead.length > 0) socket.write(upstreamHead);
    if (head.length > 0) upstreamSocket.write(head);

    upstreamSocket.pipe(socket);
    socket.pipe(upstreamSocket);

    upstreamSocket.on('error', closeAll);
    socket.on('error', closeAll);
    upstreamSocket.on('close', () => {
      unregister();
      if (!socket.destroyed) socket.end();
    });
    socket.on('close', () => {
      unregister();
      if (!upstreamSocket.destroyed) upstreamSocket.end();
    });
  });

  upstreamReq.on('response', (upstreamRes) => {
    if (closed) {
      upstreamRes.resume();
      return;
    }
    closed = true;
    unregister();
    const status = upstreamRes.statusCode ?? 502;
    const reason = upstreamRes.statusMessage || 'Bad Gateway';
    upstreamRes.resume();
    rejectSocket(socket, `${status} ${reason}`);
  });

  upstreamReq.on('error', () => {
    if (closed) return;
    closed = true;
    unregister();
    if (!upgraded) rejectSocket(socket, '502 Bad Gateway');
    else if (!socket.destroyed) socket.destroy();
  });

  socket.once('close', () => {
    closed = true;
    unregister();
    if (!upstreamReq.destroyed) upstreamReq.destroy();
  });

  upstreamReq.end();
}

export function createGatewayServer({
  upstreamFile = process.env.MYSTIC_UPSTREAM_FILE || path.join(process.env.MYSTIC_DATA_DIR || 'data', 'upstream.json'),
  pollIntervalMs = 1000,
  canvasHost = process.env.MYSTIC_CANVAS_HOST || '127.0.0.1',
  canvasPort = Number(process.env.MYSTIC_CANVAS_PORT || 0),
  canvasBridgeSecret = process.env.MYSTIC_CANVAS_BRIDGE_SECRET || '',
  beeftvHost = process.env.MYSTIC_BEEFTV_HOST || '127.0.0.1',
  beeftvPort = Number(process.env.MYSTIC_BEEFTV_PORT || 0),
  beeftvAllowedRoles = process.env.MYSTIC_BEEFTV_ALLOWED_ROLES,
  beeftvSessionCheckIntervalMs = 5000,
}: GatewayOptions = {}) {
  let upstream = readUpstream(upstreamFile);
  let lastError = '';
  const reload = () => {
    try {
      upstream = readUpstream(upstreamFile);
      lastError = '';
    } catch (error) {
      const message = String(error);
      if (lastError !== message) console.error('未切换上游，继续使用当前槽位', message);
      lastError = message;
    }
    return upstream;
  };
  const drain = new Drain();
  const activeBeeftvConnections = new Set<ActiveBeeftvConnection>();
  let revocationSeq = 0;
  const sessionRevokedAt = new Map<string, number>();
  const userRevokedAt = new Map<string, number>();

  const pruneRevocationMaps = () => {
    if (sessionRevokedAt.size > 2048) sessionRevokedAt.clear();
    if (userRevokedAt.size > 2048) userRevokedAt.clear();
  };

  const isConnRevokedSince = (sessionKey: string, userId: string, startSeq: number): boolean => {
    if (sessionKey && (sessionRevokedAt.get(sessionKey) ?? 0) > startSeq) return true;
    if (userId && (userRevokedAt.get(userId) ?? 0) > startSeq) return true;
    return false;
  };

  const revokeBeeftvBySession = (sessionKey: string) => {
    if (!sessionKey) return;
    pruneRevocationMaps();
    revocationSeq += 1;
    sessionRevokedAt.set(sessionKey, revocationSeq);
    for (const conn of Array.from(activeBeeftvConnections)) {
      if (conn.sessionKey === sessionKey) conn.close();
    }
  };

  const revokeBeeftvByUser = (userId: string) => {
    if (!userId) return;
    pruneRevocationMaps();
    revocationSeq += 1;
    userRevokedAt.set(userId, revocationSeq);
    for (const conn of Array.from(activeBeeftvConnections)) {
      if (conn.userId === userId) conn.close();
    }
  };

  let sessionCheckInFlight = false;
  const revalidateActiveBeeftvSessions = async () => {
    if (sessionCheckInFlight || activeBeeftvConnections.size === 0 || !canvasBridgeSecret) return;
    sessionCheckInFlight = true;
    try {
      const bySession = new Map<string, ActiveBeeftvConnection[]>();
      for (const conn of activeBeeftvConnections) {
        const list = bySession.get(conn.sessionKey) ?? [];
        list.push(conn);
        bySession.set(conn.sessionKey, list);
      }
      for (const conns of bySession.values()) {
        const sample = conns[0];
        if (!sample) continue;
        try {
          const checked = await resolveSession(
            () => upstream,
            reload,
            sample.cookieHeader,
            sample.hostHeader,
            canvasBridgeSecret,
          );
          const stillAllowed = Boolean(
            checked.user &&
              checked.beeftvAuthorized &&
              isBeeftvUserAuthorized(checked.user, beeftvAllowedRoles),
          );
          if (!stillAllowed) {
            for (const conn of conns) conn.close();
          }
        } catch {
          // 槽位短暂抖动时不误杀，留待下个周期复核
        }
      }
    } finally {
      sessionCheckInFlight = false;
    }
  };

  const server = createServer((req, res) => {
    const urlStr = req.url ?? '/';
    if (isInternalApiPath(urlStr)) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: '接口不存在' }));
      return;
    }

    if (isCanvasPath(urlStr)) {
      if (!canvasPort || !canvasBridgeSecret) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: '玄机无限画布引擎尚未配置启用' }));
        return;
      }
      if (!checkTrustedOrigin(req, false)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: '请求来源不受信任' }));
        return;
      }
      if (hasPathTraversal(urlStr)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: '请求路径无效' }));
        return;
      }
      const rewritten = rewriteCanvasPath(urlStr);
      // 公共前端静态代码与字体（不含任何用户数据与 HTML 页面）：直通强缓存，跳过冗余会话查库
      if (isCanvasPublicCodeAsset(rewritten, req.method ?? 'GET')) {
        drain.track(res, true);
        forwardCanvasPublicStatic(req, res, canvasHost, canvasPort, rewritten);
        return;
      }
      // 异步鉴权前先暂停请求体流，确保 POST/上传正文 100% 完整转发不丢失
      req.pause();
      // 画布直连常驻子服务，不占用玄机万构 A/B 槽位，避免热切版卡排空
      drain.track(res, true);
      void resolveSession(() => upstream, reload, req.headers.cookie, req.headers.host, canvasBridgeSecret)
        .then(({ user }) => {
          if (res.destroyed) return;
          if (!user) {
            if (isHtmlNavigation(req, rewritten)) {
              res.writeHead(303, { Location: '/?login=1', 'Cache-Control': 'no-store' });
              res.end();
              return;
            }
            res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ error: '请先登录玄机万构账号' }));
            return;
          }
          forwardCanvasHttp(req, res, canvasHost, canvasPort, user, canvasBridgeSecret, rewritten);
        })
        .catch(() => {
          if (res.destroyed || res.headersSent) return;
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: '账号会话核验失败，请稍后重试' }));
        });
      return;
    }

    if (isBeeftvPath(urlStr)) {
      if (!beeftvPort || !canvasBridgeSecret) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'BeefTV 无限画布服务尚未配置启用' }));
        return;
      }
      if (!checkTrustedOrigin(req, false)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: '请求来源不受信任' }));
        return;
      }
      if (hasPathTraversal(urlStr)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: '请求路径无效' }));
        return;
      }
      const resolved = resolveBeeftvPath(urlStr);
      if (resolved.kind === 'invalid') {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: '页面或接口不存在' }));
        return;
      }
      req.pause();
      drain.track(res, true);
      const authStartSeq = revocationSeq;
      const reqSessionKey = extractSessionKey(req.headers.cookie);
      void resolveSession(() => upstream, reload, req.headers.cookie, req.headers.host, canvasBridgeSecret)
        .then(({ user, beeftvAuthorized }) => {
          if (res.destroyed) return;
          const navPath = resolved.kind === 'forward' ? resolved.path : '/';
          if (!user || isConnRevokedSince(reqSessionKey, user.id, authStartSeq)) {
            if (isHtmlNavigation(req, navPath)) {
              res.writeHead(303, { Location: '/?login=1', 'Cache-Control': 'no-store' });
              res.end();
              return;
            }
            res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ error: '请先登录玄机万构账号' }));
            return;
          }
          // 必须同时满足当前应用槽位判权与网关角色门禁，防止应用收紧后常驻网关仍放行
          if (!beeftvAuthorized || !isBeeftvUserAuthorized(user, beeftvAllowedRoles)) {
            if (isHtmlNavigation(req, navPath)) {
              res.writeHead(403, {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'private, no-store',
                'X-Frame-Options': 'SAMEORIGIN',
              });
              res.end('<!doctype html><html lang="zh-CN"><body style="margin:0;background:#0f1419;color:#e5edf5;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;"><div><h2 style="margin:0 0 8px;">当前账号未开通 BeefTV 画布权限</h2><p style="margin:0;color:#93a4b8;">该画布仅限主管理员及已授权内部账号自用。</p></div></body></html>');
              return;
            }
            res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' });
            res.end(JSON.stringify({ error: '仅授权内部账号可使用 BeefTV 无限画布' }));
            return;
          }
          if (resolved.kind === 'redirect') {
            if (req.method !== 'GET' && req.method !== 'HEAD') {
              res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
              res.end(JSON.stringify({ error: '不支持该请求方式' }));
              return;
            }
            res.writeHead(302, { Location: resolved.location, 'Cache-Control': 'private, no-store' });
            res.end();
            return;
          }
          forwardBeeftvHttp(
            req,
            res,
            beeftvHost,
            beeftvPort,
            resolved.path,
            user,
            activeBeeftvConnections,
            () => isConnRevokedSince(reqSessionKey, user.id, authStartSeq),
          );
        })
        .catch(() => {
          if (res.destroyed || res.headersSent) return;
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: '账号会话核验失败，请稍后重试' }));
        });
      return;
    }

    drain.track(res);
    const retry = (req.method === 'GET' || req.method === 'HEAD') &&
      !req.headers['transfer-encoding'] && !Number(req.headers['content-length']);
    const rawPathname = (urlStr.split('?')[0] ?? '/').replace(/\/+/g, '/');
    const isLogoutReq = req.method === 'POST' && rawPathname === '/api/auth/logout';
    const adminUserPatchMatch = req.method === 'PATCH' ? /^\/api\/admin\/users\/([^/]+)$/.exec(rawPathname) : null;
    const reqSessionKey = isLogoutReq ? extractSessionKey(req.headers.cookie) : '';
    const patchedUserId = adminUserPatchMatch ? decodePathname(adminUserPatchMatch[1]) : '';
    forward(req, res, upstream, reload, retry, (statusCode) => {
      if (statusCode >= 200 && statusCode < 300) {
        if (isLogoutReq && reqSessionKey) revokeBeeftvBySession(reqSessionKey);
        if (patchedUserId) revokeBeeftvByUser(patchedUserId);
      }
    });
  });

  // WebSocket 升级转发：放行经过玄机万构鉴权的 /canvas-app/* 与授权内部账号的 /beeftv/app/* 长连接
  server.on('upgrade', (req, socket: Socket, head: Buffer) => {
    const urlStr = req.url ?? '/';
    const isCanvasWs = isCanvasPath(urlStr);
    const isBeeftvWs = isBeeftvPath(urlStr);
    if ((!isCanvasWs && !isBeeftvWs) || !canvasBridgeSecret) {
      return rejectSocket(socket, '404 Not Found');
    }
    if (isCanvasWs && !canvasPort) return rejectSocket(socket, '503 Service Unavailable');
    if (isBeeftvWs && !beeftvPort) return rejectSocket(socket, '503 Service Unavailable');
    // BeefTV WebSocket 仅供同源浏览器使用，必须携带受信任的非空 Origin
    if (!checkTrustedOrigin(req, true, { requireOrigin: isBeeftvWs })) {
      return rejectSocket(socket, '403 Forbidden');
    }
    if (hasPathTraversal(urlStr)) {
      return rejectSocket(socket, '400 Bad Request');
    }
    let rewritten = '';
    if (isCanvasWs) {
      rewritten = rewriteCanvasPath(urlStr);
    } else {
      const resolved = resolveBeeftvPath(urlStr);
      if (resolved.kind !== 'forward') return rejectSocket(socket, '404 Not Found');
      rewritten = resolved.path;
    }
    const wsAuthStartSeq = revocationSeq;
    const wsSessionKey = extractSessionKey(req.headers.cookie);
    void resolveSession(() => upstream, reload, req.headers.cookie, req.headers.host, canvasBridgeSecret)
      .then(({ user, beeftvAuthorized }) => {
        if (socket.destroyed) return;
        if (!user || (isBeeftvWs && isConnRevokedSince(wsSessionKey, user.id, wsAuthStartSeq))) {
          return rejectSocket(socket, '401 Unauthorized');
        }
        if (isBeeftvWs && (!beeftvAuthorized || !isBeeftvUserAuthorized(user, beeftvAllowedRoles))) {
          return rejectSocket(socket, '403 Forbidden');
        }
        forwardWebSocketUpgrade(req, socket, head, {
          targetHost: isBeeftvWs ? beeftvHost : canvasHost,
          targetPort: isBeeftvWs ? beeftvPort : canvasPort,
          rewrittenPath: rewritten,
          strictResponseAllowlist: isBeeftvWs,
          ...(isCanvasWs ? { extraHeaders: buildBridgeHeaders(user, canvasBridgeSecret) } : {}),
          ...(isBeeftvWs
            ? {
                isRevoked: () => isConnRevokedSince(wsSessionKey, user.id, wsAuthStartSeq),
                registerInflight: (closeFn) => {
                  const conn: ActiveBeeftvConnection = {
                    sessionKey: wsSessionKey,
                    userId: user.id,
                    cookieHeader: req.headers.cookie ?? '',
                    hostHeader: req.headers.host || '127.0.0.1',
                    close: closeFn,
                  };
                  activeBeeftvConnections.add(conn);
                  return () => activeBeeftvConnections.delete(conn);
                },
              }
            : {}),
        });
      })
      .catch(() => rejectSocket(socket, '502 Bad Gateway'));
  });

  const timer = setInterval(reload, pollIntervalMs);
  timer.unref();
  const sessionTimer = setInterval(() => {
    void revalidateActiveBeeftvSessions();
  }, Math.max(50, beeftvSessionCheckIntervalMs));
  sessionTimer.unref();
  process.on('SIGHUP', reload);
  server.once('close', () => {
    clearInterval(timer);
    clearInterval(sessionTimer);
    for (const conn of Array.from(activeBeeftvConnections)) conn.close();
    process.off('SIGHUP', reload);
  });
  return Object.assign(server, { reload, shutdown: () => drain.close(server) });
}

if (import.meta.main) {
  const gateway = createGatewayServer();
  const host = process.env.MYSTIC_GATEWAY_HOST || '127.0.0.1';
  const port = Number(process.env.MYSTIC_GATEWAY_PORT || 18176);
  gateway.listen(port, host, () => console.log(`网关已监听 http://${host}:${port}`));
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    gateway.shutdown().catch(error => {
      console.error('网关排空失败', error);
      process.exitCode = 1;
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
