import { readFileSync } from 'node:fs';
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream';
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
}

function readUpstream(file: string): Upstream {
  const next = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof next?.host !== 'string' || !next.host || !Number.isInteger(next.port) ||
      next.port < 1 || next.port > 65535) throw new Error('上游地址或端口无效');
  return next;
}

function passHeaders(source: IncomingHttpHeaders) {
  const headers = { ...source };
  // 来源和主机共同参与应用的同源判断，客户端不能把它们声明为逐跳头而绕过校验。
  const nominated = source.connection?.split(',').map(name => name.toLowerCase().trim())
    .filter(name => name !== 'origin' && name !== 'host') ?? [];
  for (const key of [
    'connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailer', 'transfer-encoding', 'upgrade', ...nominated,
  ]) delete headers[key];
  return headers;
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

export function createGatewayServer({
  upstreamFile = process.env.MYSTIC_UPSTREAM_FILE || path.join(process.env.MYSTIC_DATA_DIR || 'data', 'upstream.json'),
  pollIntervalMs = 1000,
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
    drain.track(res);
    const retry = (req.method === 'GET' || req.method === 'HEAD') &&
      !req.headers['transfer-encoding'] && !Number(req.headers['content-length']);
    forward(req, res, upstream, reload, retry);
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
