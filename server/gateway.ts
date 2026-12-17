import { readFileSync } from 'node:fs';
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect, type Socket } from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream';
import type { UserProfile } from '../shared/types.ts';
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
}

const CANVAS_PREFIX = '/canvas-app';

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

function decodePathname(urlStr: string): string {
  const qIdx = urlStr.indexOf('?');
  const raw = qIdx >= 0 ? urlStr.slice(0, qIdx) : urlStr;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function isInternalApiPath(urlStr: string): boolean {
  const pathname = decodePathname(urlStr).replace(/\/+/g, '/').toLowerCase();
  return pathname === '/api/internal' || pathname.startsWith('/api/internal/') || urlStr.toLowerCase().includes('/api/internal');
}

function hasPathTraversal(urlStr: string): boolean {
  const pathname = decodePathname(urlStr);
  return pathname.includes('\\') || pathname.split('/').some(seg => seg === '..');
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

function isHtmlNavigation(req: IncomingMessage, rewrittenPath: string): boolean {
  if ((req.method ?? 'GET') !== 'GET') return false;
  const pathname = rewrittenPath.split('?')[0] ?? '';
  const accept = String(req.headers.accept ?? '').toLowerCase();
  return pathname === '/' || pathname.endsWith('.html') || accept.includes('text/html');
}

function checkTrustedOrigin(req: IncomingMessage, enforceOnGet = false): boolean {
  if (!enforceOnGet && ['GET', 'HEAD', 'OPTIONS'].includes(req.method ?? '')) return true;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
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
  req: IncomingMessage,
  bridgeSecret: string,
): Promise<UserProfile | null> {
  return new Promise((resolve, reject) => {
    const headers: IncomingHttpHeaders = {
      'x-mf-internal-secret': bridgeSecret,
      host: req.headers.host || '127.0.0.1',
    };
    if (req.headers.cookie) headers.cookie = req.headers.cookie;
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
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { user?: UserProfile | null };
          resolve(parsed.user ?? null);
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
  req: IncomingMessage,
  bridgeSecret: string,
): Promise<UserProfile | null> {
  const current = getUpstream();
  try {
    return await resolveSessionOnce(current, req, bridgeSecret);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ECONNREFUSED') {
      const next = reload();
      if (next.host !== current.host || next.port !== current.port) {
        return await resolveSessionOnce(next, req, bridgeSecret);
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
  req: IncomingMessage, res: ServerResponse, upstream: Upstream, reload: () => Upstream, retry: boolean,
) {
  const sent = request({
    host: upstream.host, port: upstream.port, method: req.method, path: req.url,
    headers: passHeaders(req.headers), agent: false,
  }, incoming => {
    res.writeHead(incoming.statusCode ?? 502, passHeaders(incoming.headers));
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
        return forward(req, res, next, reload, false);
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
    const outHeaders = passHeaders(incoming.headers);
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
    const outHeaders = passHeaders(incoming.headers);
    // 禁止画布子服务写入独立 Cookie，保证玄机万构为唯一会话来源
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

function rejectSocket(socket: Socket, statusLine: string) {
  if (!socket.destroyed) {
    socket.end(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }
}

export function createGatewayServer({
  upstreamFile = process.env.MYSTIC_UPSTREAM_FILE || path.join(process.env.MYSTIC_DATA_DIR || 'data', 'upstream.json'),
  pollIntervalMs = 1000,
  canvasHost = process.env.MYSTIC_CANVAS_HOST || '127.0.0.1',
  canvasPort = Number(process.env.MYSTIC_CANVAS_PORT || 0),
  canvasBridgeSecret = process.env.MYSTIC_CANVAS_BRIDGE_SECRET || '',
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
      void resolveSession(() => upstream, reload, req, canvasBridgeSecret)
        .then(user => {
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

    drain.track(res);
    const retry = (req.method === 'GET' || req.method === 'HEAD') &&
      !req.headers['transfer-encoding'] && !Number(req.headers['content-length']);
    forward(req, res, upstream, reload, retry);
  });

  // WebSocket 升级转发：仅放行经过玄机万构鉴权的 /canvas-app/* 长连接
  server.on('upgrade', (req, socket: Socket, head: Buffer) => {
    const urlStr = req.url ?? '/';
    if (!isCanvasPath(urlStr) || !canvasPort || !canvasBridgeSecret) {
      return rejectSocket(socket, '404 Not Found');
    }
    if (!checkTrustedOrigin(req, true)) {
      return rejectSocket(socket, '403 Forbidden');
    }
    if (hasPathTraversal(urlStr)) {
      return rejectSocket(socket, '400 Bad Request');
    }
    const rewritten = rewriteCanvasPath(urlStr);
    void resolveSession(() => upstream, reload, req, canvasBridgeSecret)
      .then(user => {
        if (socket.destroyed) return;
        if (!user) return rejectSocket(socket, '401 Unauthorized');
        const bridge = buildBridgeHeaders(user, canvasBridgeSecret);
        const lines = [`GET ${rewritten} HTTP/1.1`];
        for (const [rawKey, rawVal] of Object.entries(req.headers)) {
          if (rawVal === undefined) continue;
          const lower = rawKey.toLowerCase();
          if (lower === 'cookie' || lower.startsWith('x-mf-')) continue;
          const val = Array.isArray(rawVal) ? rawVal.join(', ') : rawVal;
          lines.push(`${rawKey}: ${val}`);
        }
        for (const [k, v] of Object.entries(bridge)) {
          lines.push(`${k}: ${v}`);
        }
        const upstreamSocket = connect(canvasPort, canvasHost, () => {
          upstreamSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
          if (head.length > 0) upstreamSocket.write(head);
          upstreamSocket.pipe(socket);
          socket.pipe(upstreamSocket);
        });
        const cleanup = () => {
          if (!upstreamSocket.destroyed) upstreamSocket.destroy();
          if (!socket.destroyed) socket.destroy();
        };
        upstreamSocket.on('error', () => rejectSocket(socket, '502 Bad Gateway'));
        socket.on('error', cleanup);
        upstreamSocket.on('close', () => {
          if (!socket.destroyed) socket.end();
        });
        socket.on('close', () => {
          if (!upstreamSocket.destroyed) upstreamSocket.end();
        });
      })
      .catch(() => rejectSocket(socket, '502 Bad Gateway'));
  });

  const timer = setInterval(reload, pollIntervalMs);
  timer.unref();
  process.on('SIGHUP', reload);
  server.once('close', () => {
    clearInterval(timer);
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
