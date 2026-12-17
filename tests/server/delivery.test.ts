import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync,
  symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { createServer, request, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { archiveWebAssets } from '../../scripts/archive-web-assets.mjs';
import { createAppServer } from '../../server/app.ts';
import { createGatewayServer } from '../../server/gateway.ts';

const host = '127.0.0.1';
const port = (server: Server) => (server.address() as AddressInfo).port;

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'mf-web-'));
  const webDistDir = path.join(root, 'dist');
  const assets = path.join(webDistDir, 'assets');
  const archivedAssetsDir = path.join(root, 'archive');
  const upstreamFile = path.join(root, 'upstream.json');
  mkdirSync(assets, { recursive: true });
  mkdirSync(archivedAssetsDir);
  const servers: Server[] = [];
  t.after(async () => {
    for (const server of servers.reverse()) {
      if (!server.listening) continue;
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    rmSync(root, { recursive: true, force: true });
  });
  async function listen(server: Server) {
    servers.push(server);
    server.listen(0, host);
    await once(server, 'listening');
    return `http://${host}:${port(server)}`;
  }
  function switchTo(server: Server, slot: string) {
    writeFileSync(upstreamFile + '.tmp', JSON.stringify({ host, port: port(server), slot }));
    renameSync(upstreamFile + '.tmp', upstreamFile);
  }
  const app = () => createAppServer({ dbPath: ':memory:', webDistDir, archivedAssetsDir });
  return { root, webDistDir, assets, archivedAssetsDir, upstreamFile, listen, switchTo, app };
}

test('清单优先、兼容版本上限、开发版回退、接口版本头和静态缓存', async t => {
  const { app, webDistDir, assets, archivedAssetsDir, listen } = fixture(t);
  const fallback = await listen(app());
  const dev = await (await fetch(fallback + '/api/version')).json() as any;
  assert.equal(dev.version, JSON.parse(readFileSync('package.json', 'utf8')).version);
  assert.equal(dev.buildId, 'dev');
  writeFileSync(path.join(webDistDir, 'version.json'), JSON.stringify({
    version: '1.2.3', minCompatibleVersion: '2.0.0', buildId: 'build-20261217', releaseNotes: '发布说明',
    hashedAssets: ['app-WhAs2x_v.js'],
  }));
  writeFileSync(path.join(webDistDir, 'index.html'), '<main>新版</main>');
  writeFileSync(path.join(assets, 'app-WhAs2x_v.js'), '新版脚本');
  writeFileSync(path.join(assets, 'hero-auth-drama.jpg'), '固定头图');
  writeFileSync(path.join(archivedAssetsDir, 'app-WhAs2x_v.js'), '过期副本');
  writeFileSync(path.join(archivedAssetsDir, 'old-AbCdEf01.js'), '旧路由脚本');
  const url = await listen(app());
  const response = await fetch(url + '/api/version');
  assert.equal(response.headers.get('cache-control'), 'no-store, no-cache, must-revalidate');
  assert.equal(response.headers.get('x-app-version'), '1.2.3');
  assert.equal(response.headers.get('x-app-build-id'), 'build-20261217');
  const data = await response.json() as any;
  assert.equal(data.displayVersion, 'V1.2.3');
  assert.equal(data.minCompatibleVersion, '1.2.3');
  assert.equal(data.releaseNotes, '发布说明');
  for (const route of ['/', '/index.html', '/version.json', '/studio/123?project=2']) {
    const res = await fetch(url + route);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.ok(res.headers.get('content-security-policy'));
    if (route !== '/version.json') assert.equal(await res.text(), '<main>新版</main>');
  }
  for (const [file, content] of [['app-WhAs2x_v.js', '新版脚本'], ['old-AbCdEf01.js', '旧路由脚本']]) {
    const res = await fetch(url + '/assets/' + file);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.match(res.headers.get('content-type')!, /javascript/);
    assert.equal(await res.text(), content);
  }
  // 固定文件名图片（如 hero-auth-drama.jpg）绝不可误判为一年不可变缓存
  const fixedImg = await fetch(url + '/assets/hero-auth-drama.jpg');
  assert.equal(fixedImg.status, 200);
  assert.equal(fixedImg.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
  const missing = await fetch(url + '/api/missing');
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('x-app-build-id'), 'build-20261217');
  assert.equal((await fetch(url + '/assets/missing.js')).status, 404);
  assert.equal((await fetch(url + '/assets/missing')).status, 404);
});

test('拒绝编码目录穿越、反斜杠、畸形编码以及两个静态目录的越界符号链接', async t => {
  const { root, webDistDir, archivedAssetsDir, app, listen } = fixture(t);
  const outside = path.join(root, 'outside.txt');
  writeFileSync(outside, '不可公开');
  symlinkSync(outside, path.join(webDistDir, 'escape.txt'));
  symlinkSync(outside, path.join(archivedAssetsDir, 'escape-12345678.js'));
  const url = await listen(app());
  for (const route of ['/%2e%2e%2foutside.txt', '/..%5coutside.txt', '/escape.txt', '/assets/escape-12345678.js', '/assets/%2Fetc/passwd']) {
    const result = await fetch(url + route);
    assert.equal(result.status, 403, route);
    assert.doesNotMatch(await result.text(), /不可公开/);
  }
  assert.equal((await fetch(url + '/%GG')).status, 400);
});

test('排空时探活返回 503，已开始的请求可完成并在关闭监听后提交', { timeout: 8000 }, async t => {
  const { app, listen } = fixture(t);
  const server = app();
  const url = await listen(server);
  const getHealth = () => fetch(url + '/api/health');
  const before = await getHealth();
  assert.equal(before.status, 200);
  assert.equal((await before.json() as any).activeRequests, 0);
  const started = once(server, 'request');
  const req = request(url + '/api/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  const response = once(req, 'response');
  req.write('{"phone":"13800000000",');
  await started;
  server.drain.begin();
  const health = await getHealth();
  assert.equal(health.status, 503);
  const info = await health.json() as any;
  assert.equal(info.draining, true);
  assert.equal(info.ok, false);
  assert.equal(info.activeRequests, 1);
  assert.equal((await fetch(url + '/api/auth/me')).status, 503);
  const drained = server.shutdown();
  req.end('"password":"test-pass","agreedTerms":true}');
  const [result] = await response;
  assert.equal(result.statusCode, 201);
  let text = '';
  for await (const chunk of result) text += chunk;
  assert.equal(JSON.parse(text).user.credits, 100);
  await drained;
  assert.equal(server.drain.activeRequests, 0);
});

test('网关热切后新请求进入 B，A 的在途流和多条 Cookie 均保留，关闭网关等待在途流', { timeout: 8000 }, async t => {
  const { listen, upstreamFile, switchTo } = fixture(t);
  let stream: ServerResponse;
  const a = createServer((_req, res) => {
    stream = res;
    res.setHeader('Set-Cookie', ['first=1; HttpOnly', 'second=2; Path=/']);
    res.setHeader('X-App-Build-Id', 'build-a');
    res.write('A1');
  });
  const b = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    res.setHeader('X-App-Build-Id', 'build-b');
    res.end(`B:${req.method}:${req.url}:${req.headers.host}:${data}`);
  });
  await listen(a);
  await listen(b);
  switchTo(a, 'A');
  const gateway = createGatewayServer({ upstreamFile, pollIntervalMs: 60_000 });
  const url = await listen(gateway);
  const first = await fetch(url + '/stream');
  assert.deepEqual(first.headers.getSetCookie(), ['first=1; HttpOnly', 'second=2; Path=/']);
  assert.equal(first.headers.get('x-app-build-id'), 'build-a');
  const reader = first.body!.getReader();
  assert.equal(Buffer.from((await reader.read()).value!).toString(), 'A1');
  switchTo(b, 'B');
  process.emit('SIGHUP', 'SIGHUP');
  const oldClosed = once(a, 'close');
  a.close();
  const next = await fetch(url + '/submit?id=3', { method: 'POST', body: '新请求' });
  assert.equal(next.headers.get('x-app-build-id'), 'build-b');
  assert.equal(await next.text(), `B:POST:/submit?id=3:${new URL(url).host}:新请求`);
  const closed = gateway.shutdown();
  stream!.end('A2');
  assert.equal(Buffer.from((await reader.read()).value!).toString(), 'A2');
  assert.equal((await reader.read()).done, true);
  await Promise.all([oldClosed, closed]);
});

test('网关透传来源和主机供应用校验，跨站写入不能要求网关丢弃来源头', async t => {
  const { app, listen, upstreamFile, switchTo } = fixture(t);
  const backend = app();
  await listen(backend);
  switchTo(backend, 'A');
  const url = await listen(createGatewayServer({ upstreamFile }));
  const req = request(url + '/api/auth/logout', {
    method: 'POST', headers: { Origin: 'https://external.example', Connection: 'origin' },
  });
  const result = once(req, 'response');
  req.end();
  const [res] = await result;
  res.resume();
  assert.equal(res.statusCode, 403);
  const sameOrigin = await fetch(url + '/api/auth/logout', { method: 'POST', headers: { Origin: url } });
  assert.equal(sameOrigin.status, 200);
});

test('网关轮询读取新上游，遇到损坏的配置时保留最近可用槽位', async t => {
  const { listen, upstreamFile, switchTo } = fixture(t);
  const a = createServer((_req, res) => res.end('A'));
  const b = createServer((_req, res) => res.end('B'));
  await listen(a);
  await listen(b);
  switchTo(a, 'A');
  const gateway = createGatewayServer({ upstreamFile, pollIntervalMs: 15 });
  const url = await listen(gateway);
  const read = async () => (await fetch(url)).text();
  assert.equal(await read(), 'A');
  switchTo(b, 'B');
  await t.waitFor(async () => assert.equal(await read(), 'B'), { timeout: 2000 });
  const log = t.mock.method(console, 'error', () => {});
  writeFileSync(upstreamFile, '{');
  gateway.reload();
  assert.equal(await read(), 'B');
  assert.equal(log.mock.callCount(), 1);
});

test('切槽瞬间旧端口拒绝连接时，GET 和 HEAD 自动重试，POST 不重放', async t => {
  const { listen, upstreamFile, switchTo } = fixture(t);
  let calls = 0;
  const a = createServer((_req, res) => res.end('A'));
  const b = createServer((_req, res) => {
    calls++;
    res.setHeader('X-App-Build-Id', 'B');
    res.end('B');
  });
  await listen(a);
  await listen(b);
  switchTo(a, 'A');
  const gateways = await Promise.all(['POST', 'GET', 'HEAD'].map(async method => ({
    method, url: await listen(createGatewayServer({ upstreamFile, pollIntervalMs: 60_000 })),
  })));
  const closed = once(a, 'close');
  a.close();
  await closed;
  switchTo(b, 'B');
  for (const { method, url } of gateways) {
    const result = await fetch(url, { method, body: method === 'POST' ? '写操作' : undefined });
    assert.equal(result.status, method === 'POST' ? 502 : 200);
    if (method !== 'POST') assert.equal(result.headers.get('x-app-build-id'), 'B');
    await result.text();
  }
  assert.equal(calls, 2);
});

test('原子归档仅处理哈希文件，支持含连字符哈希且绝不误删归档目录中的无关文件', t => {
  const { assets, archivedAssetsDir: archiveDir } = fixture(t);
  const current = 'CanvasStudio-Bs-EKM70.js';
  const fresh = 'route-fresh123.css';
  const expired = 'route-expired1.css';
  const older = 'route-older123.css';
  const unrelated = 'operator-note.txt';
  const oldFile = (name: string, ageDays: number) => {
    const file = path.join(archiveDir, name);
    writeFileSync(file, '1234');
    const time = new Date(Date.now() - ageDays * 86400000);
    utimesSync(file, time, time);
  };
  writeFileSync(path.join(assets, current), '1234');
  writeFileSync(path.join(assets, 'plain.js'), '固定文件');
  writeFileSync(path.join(assets, 'hero-auth-drama.jpg'), '固定图片不归档');
  symlinkSync(path.join(assets, 'plain.js'), path.join(assets, 'fake-Symlink0.js'));
  oldFile(older, 2);
  oldFile(fresh, 1);
  oldFile(expired, 31);
  oldFile(unrelated, 45);
  const archive = (maxBytes?: number) => archiveWebAssets({ sourceAssetsDir: assets, archiveDir, maxBytes });
  assert.deepEqual(archive(), { copied: 1, removed: 1, bytes: 12 });
  assert.equal(existsSync(path.join(archiveDir, expired)), false);
  assert.equal(existsSync(path.join(archiveDir, unrelated)), true);
  assert.deepEqual(archive(8), { copied: 1, removed: 1, bytes: 8 });
  assert.equal(existsSync(path.join(archiveDir, unrelated)), true);
  assert.deepEqual(
    readdirSync(archiveDir).filter((n) => !n.startsWith('.')).sort(),
    [current, fresh, unrelated].sort(),
  );
  assert.deepEqual(archive(1), { copied: 1, removed: 1, bytes: 4 });
  assert.deepEqual(
    readdirSync(archiveDir).filter((n) => !n.startsWith('.')).sort(),
    [current, unrelated].sort(),
  );
  assert.equal(readFileSync(path.join(archiveDir, current), 'utf8'), '1234');
  assert.equal(readFileSync(path.join(archiveDir, unrelated), 'utf8'), '1234');
});

test('网关 /canvas-app/* 统一玄机万构鉴权、防伪造请求头、保留 POST 正文、拦截内部接口并支持 WebSocket', async t => {
  const { root, webDistDir, archivedAssetsDir, listen, upstreamFile, switchTo } = fixture(t);
  const secret = 'test-canvas-bridge-secret-32chars-xyz';
  const appServer = createAppServer({
    dataDir: path.join(root, 'data'),
    webDistDir,
    archivedAssetsDir,
    internalSecret: secret,
  });
  await listen(appServer);
  switchTo(appServer, 'A');

  // 模拟 Python 画布后端（HTTP + WebSocket Upgrade）
  const mockCanvas = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      res.setHeader('Set-Cookie', 'evil_canvas_cookie=1; Path=/');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({
        method: req.method,
        url: req.url,
        body: Buffer.concat(chunks).toString('utf8'),
        cookie: req.headers.cookie ?? null,
        proxySecret: req.headers['x-mf-proxy-secret'] ?? null,
        userId: req.headers['x-mf-user-id'] ?? null,
        userRole: req.headers['x-mf-user-role'] ?? null,
        userName: req.headers['x-mf-user-name'] ?? null,
        spoofed: req.headers['x-mf-spoof'] ?? null,
      }));
    });
  });
  mockCanvas.on('upgrade', (req, socket) => {
    const uid = String(req.headers['x-mf-user-id'] || '');
    const role = String(req.headers['x-mf-user-role'] || '');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Echo-User: ${uid}:${role}\r\n\r\n`,
    );
    socket.end();
  });
  await listen(mockCanvas);

  const gateway = createGatewayServer({
    upstreamFile,
    pollIntervalMs: 60_000,
    canvasHost: host,
    canvasPort: port(mockCanvas),
    canvasBridgeSecret: secret,
  });
  const gwUrl = await listen(gateway);
  const gwPort = port(gateway);

  // 1. 外网通过网关请求 /api/internal/session 即使携带正确密钥也一律被拦截 404
  const blockedInternal = await fetch(`${gwUrl}/api/internal/session`, {
    headers: { 'X-MF-Internal-Secret': secret },
  });
  assert.equal(blockedInternal.status, 404);

  // 2. 未登录访问画布 HTML 重定向回玄机万构登录，访问画布 API 返回 401
  const unauthHtml = await fetch(`${gwUrl}/canvas-app/`, {
    headers: { Accept: 'text/html' },
    redirect: 'manual',
  });
  assert.equal(unauthHtml.status, 303);
  assert.equal(unauthHtml.headers.get('location'), '/?login=1');
  const unauthApi = await fetch(`${gwUrl}/canvas-app/api/canvases`);
  assert.equal(unauthApi.status, 401);

  // 3. 注册首个管理员和第二个普通成员，验证统一鉴权、防伪造、POST 正文完整转发与角色映射
  const regAdmin = await fetch(`${gwUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: gwUrl },
    body: JSON.stringify({ phone: '13800138001', password: 'password123', nickname: '玄机管理员', agreedTerms: true }),
  });
  assert.equal(regAdmin.status, 201);
  const adminCookie = regAdmin.headers.get('set-cookie')!.split(';')[0];
  const adminData = (await regAdmin.json()) as { user: { id: string } };

  const regMember = await fetch(`${gwUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: gwUrl },
    body: JSON.stringify({ phone: '13800138002', password: 'password123', nickname: '普通创作者', agreedTerms: true }),
  });
  assert.equal(regMember.status, 201);
  const memberCookie = regMember.headers.get('set-cookie')!.split(';')[0];
  const memberData = (await regMember.json()) as { user: { id: string } };

  const postRes = await fetch(`${gwUrl}/canvas-app/api/canvases?foo=1`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: gwUrl,
      Cookie: memberCookie,
      'X-MF-User-Id': 'forged-admin',
      'X-MF-User-Role': 'super_admin',
      'X-MF-Spoof': 'bad',
    },
    body: JSON.stringify({ title: '测试画布中文正文' }),
  });
  assert.equal(postRes.status, 200);
  assert.equal(postRes.headers.get('set-cookie'), null, '画布子服务不得向浏览器写入独立 Cookie');
  assert.equal(postRes.headers.get('x-frame-options'), 'SAMEORIGIN');
  const echoed = (await postRes.json()) as Record<string, unknown>;
  assert.equal(echoed.url, '/api/canvases?foo=1');
  assert.equal(echoed.body, JSON.stringify({ title: '测试画布中文正文' }));
  assert.equal(echoed.cookie, null, '不得把玄机万构会话 Cookie 透传给画布后端');
  assert.equal(echoed.spoofed, null, '必须剥离客户端伪造的 X-MF-* 头');
  assert.equal(echoed.proxySecret, secret);
  assert.equal(echoed.userId, memberData.user.id);
  assert.equal(echoed.userRole, 'member');
  assert.equal(decodeURIComponent(String(echoed.userName)), '普通创作者');

  // 管理员映射为 super_admin
  const adminCheck = await fetch(`${gwUrl}/canvas-app/api/providers`, {
    headers: { Cookie: adminCookie },
  });
  const adminEcho = (await adminCheck.json()) as Record<string, unknown>;
  assert.equal(adminEcho.userId, adminData.user.id);
  assert.equal(adminEcho.userRole, 'super_admin');

  // 4. WebSocket 升级：未登录 401，已登录 101 并注入真实用户头
  const rawUpgrade = (headers: string) => new Promise<string>((resolve, reject) => {
    const sock = connect(gwPort, host, () => {
      sock.write(
        `GET /canvas-app/ws/stats?client_id=test HTTP/1.1\r\nHost: 127.0.0.1:${gwPort}\r\nOrigin: ${gwUrl}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${headers}\r\n`,
      );
    });
    const bufs: Buffer[] = [];
    sock.on('data', d => bufs.push(Buffer.from(d)));
    sock.on('end', () => resolve(Buffer.concat(bufs).toString('utf8')));
    sock.on('error', reject);
  });

  const wsUnauth = await rawUpgrade('');
  assert.match(wsUnauth, /^HTTP\/1\.1 401 /);
  const wsAuth = await rawUpgrade(`Cookie: ${adminCookie}\r\n`);
  assert.match(wsAuth, /^HTTP\/1\.1 101 Switching Protocols/);
  assert.match(wsAuth, new RegExp(`X-Echo-User: ${adminData.user.id}:super_admin`));
});
