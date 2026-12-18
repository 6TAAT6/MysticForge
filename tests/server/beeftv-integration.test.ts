import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { connect as tcpConnect, type Socket } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAppServer } from '../../server/app.ts';
import { createGatewayServer, rewriteBeeftvHtml, rewriteBeeftvLocation } from '../../server/gateway.ts';

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') return reject(new Error('无法获取监听端口'));
      resolve(addr.port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

function cookiePair(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? '';
  return raw.split(';')[0] ?? '';
}

function rawWsUpgrade(
  port: number,
  targetPath: string,
  headers: Record<string, string>,
): Promise<{ statusCode: number; rawHeaders: string; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const socket = tcpConnect(port, '127.0.0.1', () => {
      const lines = [
        `GET ${targetPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
      ];
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    let buf = '';
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('latin1');
      const endIdx = buf.indexOf('\r\n\r\n');
      if (endIdx === -1) return;
      socket.off('data', onData);
      const headerBlock = buf.slice(0, endIdx);
      const statusMatch = /^HTTP\/1\.1\s+(\d+)/.exec(headerBlock);
      resolve({
        statusCode: statusMatch ? Number(statusMatch[1]) : 0,
        rawHeaders: headerBlock,
        socket,
      });
    };
    socket.on('data', onData);
    socket.once('error', reject);
  });
}

function createMockBeeftvServer() {
  const canvases = new Map<string, Record<string, unknown>>();
  const deletedTombstones = new Set<string>();
  const requests: Array<{ method: string; url: string; headers: Record<string, string | string[] | undefined> }> = [];
  const sseStreams = new Map<string, { res: import('node:http').ServerResponse; closed: boolean }>();
  const wsSockets = new Set<Socket>();

  let conflictWithInjectedNodeForCanvasId: { id: string; nodeTitle: string } | null = null;
  let forcePutStatus: number | null = null;
  let forceHtml200 = false;
  let forceMalformedJson200 = false;
  let dropResponseAfterSaveOnce = false;
  let holdGetGate: { resolve: () => void; promise: Promise<void>; arrived: number } | null = null;
  let serverPort = 0;

  const server = createServer((req, res) => {
    const urlStr = req.url ?? '/';
    const pathname = urlStr.split('?')[0] ?? '/';
    requests.push({ method: req.method ?? 'GET', url: urlStr, headers: { ...req.headers } });

    if (pathname === '/static/chunk-test.js') {
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-MF-Upstream-Leak': 'must-strip',
      });
      res.end('console.log("beeftv-chunk");');
      return;
    }

    if (pathname === '/oversize-html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body>' + 'A'.repeat(2 * 1024 * 1024 + 1024) + '</body></html>');
      return;
    }

    if (pathname === '/redirect-root-query') {
      res.writeHead(302, { Location: '/?tab=canvas' });
      res.end();
      return;
    }

    if (pathname === '/redirect-abs-upstream') {
      res.writeHead(302, { Location: `http://127.0.0.1:${serverPort}/canvas/abc?from=1#top` });
      res.end();
      return;
    }

    if (pathname === '/redirect-test') {
      res.writeHead(302, { Location: '/canvas' });
      res.end();
      return;
    }

    const sseMatch = /^\/api\/canvas-projects\/([^/]+)\/events$/.exec(pathname);
    if (sseMatch) {
      const streamKey = decodeURIComponent(sseMatch[1]);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Accel-Buffering': 'no',
        'X-MF-Bad': 'strip-me',
      });
      const entry = { res, closed: false };
      sseStreams.set(streamKey, entry);
      res.once('close', () => {
        entry.closed = true;
      });
      res.write('event: ping\ndata: {"seq":1}\n\n');
      return;
    }

    const canvasMatch = /^\/api\/canvas-projects\/([^/]+)$/.exec(pathname);
    if (canvasMatch) {
      const id = decodeURIComponent(canvasMatch[1]);
      if (req.method === 'GET') {
        const respondGet = () => {
          if (forceHtml200) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<!doctype html><html><body>nginx 502 fallback html</body></html>');
            return;
          }
          if (forceMalformedJson200) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ code: 0, data: { project: { id: 'wrong-id' } } }));
            return;
          }
          if (deletedTombstones.has(id)) {
            res.writeHead(410, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ code: 410, msg: '画布已被删除' }));
            return;
          }
          const doc = canvases.get(id);
          if (!doc) {
            res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ code: 404, msg: '画布不存在' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ code: 0, msg: 'ok', data: { project: doc } }));
        };
        if (holdGetGate) {
          holdGetGate.arrived += 1;
          void holdGetGate.promise.then(respondGet);
          return;
        }
        respondGet();
        return;
      }

      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(Buffer.from(c)));
        req.on('end', () => {
          if (forceHtml200) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<!doctype html><html><body>proxy error page</body></html>');
            return;
          }
          if (forceMalformedJson200) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ code: 0, data: {} }));
            return;
          }
          if (forcePutStatus !== null) {
            res.writeHead(forcePutStatus, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ code: forcePutStatus, msg: '模拟上游故障' }));
            return;
          }
          if (deletedTombstones.has(id)) {
            res.writeHead(410, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ code: 410, msg: '画布已被删除' }));
            return;
          }
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { project: Record<string, unknown> };
          const project = parsed.project;
          const prev = canvases.get(id);
          const expectedRev = Number(project.revision ?? 0);
          const prevRev = prev ? Number(prev.revision ?? 0) : 0;

          if (conflictWithInjectedNodeForCanvasId?.id === id) {
            const injectedTitle = conflictWithInjectedNodeForCanvasId.nodeTitle;
            conflictWithInjectedNodeForCanvasId = null;
            if (prev) {
              const prevNodes = Array.isArray(prev.nodes) ? [...(prev.nodes as Array<Record<string, unknown>>)] : [];
              prevNodes.push({
                id: 'concurrent-user-edit-node',
                type: 'text',
                title: injectedTitle,
                position: { x: 20, y: 20 },
                width: 300,
                height: 200,
                metadata: { content: '用户在画布中刚手写的新节点' },
              });
              prev.nodes = prevNodes;
              prev.revision = prevRev + 1;
            }
            res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ code: 409, msg: '画布版本冲突' }));
            return;
          }
          if (prev && expectedRev !== prevRev) {
            res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ code: 409, msg: '画布版本冲突' }));
            return;
          }
          const nextRev = prev ? prevRev + 1 : 1;
          const stored = { ...project, id, revision: nextRev };
          canvases.set(id, stored);

          if (dropResponseAfterSaveOnce) {
            dropResponseAfterSaveOnce = false;
            res.destroy();
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Set-Cookie': 'beeftv_session=should_strip',
            'X-MF-Leak': 'must-strip',
          });
          res.end(JSON.stringify({ code: 0, msg: 'ok', data: { project: { id, revision: nextRev, title: stored.title } } }));
        });
        return;
      }
    }

    // SPA HTML fallback
    const html =
      '<!doctype html><html><head><base href="/" /><link rel="icon" href="/beef-logo.png" /><script type="module" src="/static/index.js"></script></head><body><div id="root"></div></body></html>';
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Set-Cookie': 'beeftv_sid=forbidden_leak; Path=/',
      'X-MF-Html-Leak': 'strip-me',
      ETag: '"raw-upstream-etag"',
      'Last-Modified': 'Wed, 18 Dec 2026 00:00:00 GMT',
      'Content-Length': String(Buffer.byteLength(html, 'utf8')),
    });
    res.end(req.method === 'HEAD' ? undefined : html);
  });

  server.on('upgrade', (_req, socket: Socket) => {
    wsSockets.add(socket);
    socket.once('close', () => wsSockets.delete(socket));
    // 故意在 101 响应中夹带 Set-Cookie 和 X-MF-*，验证网关严格剥离
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Accept: mock-accept',
        'Set-Cookie: evil_ws_cookie=1; Path=/',
        'X-MF-WS-Leak: forbidden',
        '',
        '',
      ].join('\r\n'),
    );
  });

  return {
    server,
    canvases,
    deletedTombstones,
    requests,
    sseStreams,
    wsSockets,
    setPort(p: number) {
      serverPort = p;
    },
    setConflictWithInjectedNode(id: string | null, nodeTitle = '并发手写节点') {
      conflictWithInjectedNodeForCanvasId = id ? { id, nodeTitle } : null;
    },
    setForcePutStatus(status: number | null) {
      forcePutStatus = status;
    },
    setForceHtml200(flag: boolean) {
      forceHtml200 = flag;
    },
    setForceMalformedJson200(flag: boolean) {
      forceMalformedJson200 = flag;
    },
    setDropResponseAfterSaveOnce(flag: boolean) {
      dropResponseAfterSaveOnce = flag;
    },
    armHoldGetGate() {
      let resolveFn!: () => void;
      const promise = new Promise<void>((resolve) => {
        resolveFn = resolve;
      });
      holdGetGate = { resolve: resolveFn, promise, arrived: 0 };
      return holdGetGate;
    },
    releaseHoldGetGate() {
      if (holdGetGate) {
        holdGetGate.resolve();
        holdGetGate = null;
      }
    },
  };
}

test('rewriteBeeftvHtml and rewriteBeeftvLocation rewrite embedded harness, root queries, and same-upstream redirects', () => {
  const html =
    '<!doctype html><html><head><base href="/" /><link rel="icon" href="/beef-logo.png" /><script src="/static/app.js"></script></head><body></body></html>';
  const out = rewriteBeeftvHtml(html);
  assert.match(out, /<base href="\/beeftv\/app\/" \/>/);
  assert.match(out, /window\.__BEEFTV_HARNESS__=\{embedded:true,basePath:"\/beeftv\/app",apiBase:"\/beeftv\/app\/api",parentOrigin:window\.location\.origin\}/);
  assert.match(out, /href="\/beeftv\/app\/beef-logo\.png"/);
  assert.match(out, /src="\/beeftv\/app\/static\/app\.js"/);

  assert.equal(rewriteBeeftvLocation('/canvas', '127.0.0.1', 18300), '/beeftv/app/canvas');
  assert.equal(rewriteBeeftvLocation('/?tab=canvas', '127.0.0.1', 18300), '/beeftv/app/?tab=canvas');
  assert.equal(
    rewriteBeeftvLocation('http://127.0.0.1:18300/canvas/abc?from=1#top', '127.0.0.1', 18300),
    '/beeftv/app/canvas/abc?from=1#top',
  );
  assert.equal(
    rewriteBeeftvLocation('https://external.example/oauth', '127.0.0.1', 18300),
    'https://external.example/oauth',
  );
  assert.equal(
    rewriteBeeftvLocation('//127.0.0.1:18300/canvas/a', '127.0.0.1', 18300, '/canvas'),
    '/beeftv/app/canvas/a',
  );
  assert.equal(
    rewriteBeeftvLocation('?view=b', '127.0.0.1', 18300, '/canvas/proj1'),
    '/beeftv/app/canvas/proj1?view=b',
  );
  assert.equal(
    rewriteBeeftvLocation('next', '127.0.0.1', 18300, '/canvas/proj1/'),
    '/beeftv/app/canvas/proj1/next',
  );
});

test('gateway enforces app-synced auth, private no-store static cache, bidirectional WS header isolation, live SSE/WS revocation, and edge guards (B05/B07/B08/B09/S02/S03)', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'mf-beeftv-gw-'));
  const secret = 'test-bridge-secret-12345';
  const mockBeeftv = createMockBeeftvServer();
  const beeftvPort = await listen(mockBeeftv.server);
  mockBeeftv.setPort(beeftvPort);

  // 故意让应用只允许 admin，而常驻网关放宽为 admin,member，验证 B05：应用收紧后网关必须同步拒绝 member
  const app = createAppServer({
    dataDir: tempDir,
    dbPath: path.join(tempDir, 'test.db'),
    internalSecret: secret,
    beeftvBackendUrl: `http://127.0.0.1:${beeftvPort}`,
    beeftvAllowedRoles: 'admin',
    beeftvGatewayPort: beeftvPort,
  });
  const appPort = await listen(app);
  const upstreamFile = path.join(tempDir, 'upstream.json');
  writeFileSync(upstreamFile, JSON.stringify({ host: '127.0.0.1', port: appPort, slot: 'a' }), 'utf8');

  const gateway = createGatewayServer({
    upstreamFile,
    canvasBridgeSecret: secret,
    beeftvHost: '127.0.0.1',
    beeftvPort,
    beeftvAllowedRoles: 'admin,member',
    beeftvSessionCheckIntervalMs: 80,
  });
  const gwPort = await listen(gateway);
  const base = `http://127.0.0.1:${gwPort}`;

  try {
    // 创建首位主管理员 A、第二位管理员 B（通过后台创建）和普通成员 C
    const adminAReg = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13800138000', password: 'password123', nickname: '管理员A', agreedTerms: true }),
    });
    assert.equal(adminAReg.status, 201);
    const adminABody = (await adminAReg.json()) as { user: { id: string; role: string }; beeftvEnabled?: boolean; beeftvBasePath?: string };
    assert.equal(adminABody.beeftvEnabled, true);
    assert.equal(adminABody.beeftvBasePath, '/beeftv/app');
    const adminACookie = cookiePair(adminAReg);

    const createAdminBRes = await fetch(`${base}/api/admin/users`, {
      method: 'POST',
      headers: { Cookie: adminACookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13800138002', password: 'password123', nickname: '管理员B', role: 'admin' }),
    });
    assert.equal(createAdminBRes.status, 201);
    const adminBId = ((await createAdminBRes.json()) as { user: { id: string } }).user.id;
    const adminBLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13800138002', password: 'password123' }),
    });
    assert.equal(adminBLogin.status, 200);
    const adminBCookie = cookiePair(adminBLogin);

    const memberReg = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13800138001', password: 'password123', nickname: '普通成员', agreedTerms: true }),
    });
    assert.equal(memberReg.status, 201);
    const memberBody = (await memberReg.json()) as { user: { role: string }; beeftvEnabled?: boolean; beeftvBasePath?: string };
    assert.equal(memberBody.beeftvEnabled, undefined);
    assert.equal(memberBody.beeftvBasePath, undefined);
    const memberCookie = cookiePair(memberReg);

    // B05：即使网关角色表写着 admin,member，应用收紧为 admin 后 member 访问 HTML/API/静态/WS 全部 403
    assert.equal((await fetch(`${base}/beeftv/app/canvas`, { headers: { Cookie: memberCookie, Accept: 'text/html' } })).status, 403);
    assert.equal((await fetch(`${base}/beeftv/app/api/canvas-projects/x`, { headers: { Cookie: memberCookie } })).status, 403);
    assert.equal((await fetch(`${base}/beeftv/app/static/chunk-test.js`, { headers: { Cookie: memberCookie } })).status, 403);
    const memberWs = await rawWsUpgrade(gwPort, '/beeftv/app/ws', { Cookie: memberCookie, Origin: base });
    assert.equal(memberWs.statusCode, 403);
    memberWs.socket.destroy();

    // B07：受限静态资源必须返回 private, no-store 与 Vary: Cookie，且剥离 X-MF-*；匿名 401、成员 403
    const staticRes = await fetch(`${base}/beeftv/app/static/chunk-test.js`, { headers: { Cookie: adminACookie } });
    assert.equal(staticRes.status, 200);
    assert.match(staticRes.headers.get('cache-control') ?? '', /private/);
    assert.match(staticRes.headers.get('cache-control') ?? '', /no-store/);
    assert.doesNotMatch(staticRes.headers.get('cache-control') ?? '', /max-age|immutable|public/i);
    assert.equal(staticRes.headers.get('vary'), 'Cookie');
    assert.equal(staticRes.headers.get('x-mf-upstream-leak'), null);
    assert.equal((await fetch(`${base}/beeftv/app/static/chunk-test.js`)).status, 401);

    // S02 & S03：非法百分号编码 400、超限 HTML 502、HEAD 省略错误 Content-Length 与 ETag、完整 Location 改写
    assert.equal((await fetch(`${base}/beeftv/app/%E0%A4%A`, { headers: { Cookie: adminACookie } })).status, 400);
    assert.equal((await fetch(`${base}/beeftv/app/..%2Fetc/passwd`, { headers: { Cookie: adminACookie } })).status, 400);
    assert.equal((await fetch(`${base}/beeftv/app/oversize-html`, { headers: { Cookie: adminACookie } })).status, 502);

    const headHtml = await fetch(`${base}/beeftv/app/canvas`, { method: 'HEAD', headers: { Cookie: adminACookie } });
    assert.equal(headHtml.status, 200);
    assert.equal(headHtml.headers.get('content-length'), null);
    assert.equal(headHtml.headers.get('etag'), null);
    assert.equal(headHtml.headers.get('last-modified'), null);
    assert.equal(headHtml.headers.get('x-mf-html-leak'), null);

    const redirRootQ = await fetch(`${base}/beeftv/app/redirect-root-query`, { headers: { Cookie: adminACookie }, redirect: 'manual' });
    assert.equal(redirRootQ.headers.get('location'), '/beeftv/app/?tab=canvas');
    const redirAbs = await fetch(`${base}/beeftv/app/redirect-abs-upstream`, { headers: { Cookie: adminACookie }, redirect: 'manual' });
    assert.equal(redirAbs.headers.get('location'), '/beeftv/app/canvas/abc?from=1#top');

    // S03：缺失 Origin 的 BeefTV WS 必须 403
    const noOriginWs = await rawWsUpgrade(gwPort, '/beeftv/app/ws', { Cookie: adminACookie });
    assert.equal(noOriginWs.statusCode, 403);
    noOriginWs.socket.destroy();

    // B08：授权 WS 101 必须过滤上游夹带的 Set-Cookie 和 X-MF-*，保留合法 WS 握手头
    const adminWs = await rawWsUpgrade(gwPort, '/beeftv/app/ws', { Cookie: adminACookie, Origin: base });
    assert.equal(adminWs.statusCode, 101);
    assert.match(adminWs.rawHeaders, /Sec-WebSocket-Accept:\s*mock-accept/i);
    assert.doesNotMatch(adminWs.rawHeaders, /Set-Cookie/i);
    assert.doesNotMatch(adminWs.rawHeaders, /X-MF-/i);

    // B09 & S04：真实无缓冲 SSE（先读到首段再由上游发次段）+ 登出立即断开 A 的 SSE/WS 且不影响 B + 降权立即断开 B 的 SSE
    const sseA = await fetch(`${base}/beeftv/app/api/canvas-projects/stream-a/events`, { headers: { Cookie: adminACookie } });
    assert.equal(sseA.status, 200);
    assert.equal(sseA.headers.get('x-mf-bad'), null);
    const readerA = sseA.body!.getReader();
    const firstA = await readerA.read();
    assert.equal(firstA.done, false);
    assert.match(new TextDecoder().decode(firstA.value), /"seq":1/);

    const sseB = await fetch(`${base}/beeftv/app/api/canvas-projects/stream-b/events`, { headers: { Cookie: adminBCookie } });
    assert.equal(sseB.status, 200);
    const readerB = sseB.body!.getReader();
    const firstB = await readerB.read();
    assert.equal(firstB.done, false);
    assert.match(new TextDecoder().decode(firstB.value), /"seq":1/);

    // 确认管理员 B 在 A 登出前能收到实时推送
    adminWs.socket.resume();
    const wsAClosed = new Promise<boolean>((resolve) => adminWs.socket.once('close', () => resolve(true)));
    const logoutRes = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: adminACookie, Origin: base },
    });
    assert.equal(logoutRes.status, 200);

    // 登出后尝试向上游 stream-a 写事件，A 的 SSE 与 WS 均须已断开，绝不收到登出后数据
    const postLogoutReadA = await readerA.read().catch(() => ({ done: true, value: undefined }));
    assert.equal(postLogoutReadA.done, true);
    assert.equal(await wsAClosed, true);

    // 管理员 B 的有效 SSE 仍存活并能收到新事件
    const streamB = mockBeeftv.sseStreams.get('stream-b');
    assert.ok(streamB && !streamB.closed);
    streamB.res.write('event: live\ndata: {"seq":2}\n\n');
    const secondB = await readerB.read();
    assert.equal(secondB.done, false);
    assert.match(new TextDecoder().decode(secondB.value), /"seq":2/);

    // 重新登录管理员 A，把管理员 B 降权为 member -> 管理员 B 的 SSE 必须立即断开
    const reloginA = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13800138000', password: 'password123' }),
    });
    const adminACookie2 = cookiePair(reloginA);
    const demoteRes = await fetch(`${base}/api/admin/users/${adminBId}`, {
      method: 'PATCH',
      headers: { Cookie: adminACookie2, Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'member' }),
    });
    assert.equal(demoteRes.status, 200);

    const postDemoteReadB = await readerB.read().catch(() => ({ done: true, value: undefined }));
    assert.equal(postDemoteReadB.done, true);
  } finally {
    for (const s of mockBeeftv.wsSockets) s.destroy();
    for (const s of mockBeeftv.sseStreams.values()) s.res.destroy();
    await closeServer(gateway);
    await closeServer(app);
    await closeServer(mockBeeftv.server);
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('app with gatewayPort=0 does not advertise beeftvEnabled and demoted admin loses project.beeftvCanvasId (B05/B06)', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'mf-beeftv-b06-'));
  const mockBeeftv = createMockBeeftvServer();
  const beeftvPort = await listen(mockBeeftv.server);

  const disabledGatewayApp = createAppServer({
    dataDir: tempDir,
    dbPath: path.join(tempDir, 'disabled.db'),
    internalSecret: 'secret-disabled-port',
    beeftvBackendUrl: `http://127.0.0.1:${beeftvPort}`,
    beeftvAllowedRoles: 'admin',
    beeftvGatewayPort: 0,
  });
  const disabledPort = await listen(disabledGatewayApp);

  const missingSecretApp = createAppServer({
    dataDir: tempDir,
    dbPath: path.join(tempDir, 'no-secret.db'),
    internalSecret: '',
    beeftvBackendUrl: `http://127.0.0.1:${beeftvPort}`,
    beeftvAllowedRoles: 'admin',
    beeftvGatewayPort: beeftvPort,
  });
  const missingSecretPort = await listen(missingSecretApp);

  const app = createAppServer({
    dataDir: tempDir,
    dbPath: path.join(tempDir, 'demote.db'),
    internalSecret: 'secret-demote-test',
    beeftvBackendUrl: `http://127.0.0.1:${beeftvPort}`,
    beeftvAllowedRoles: 'admin',
    beeftvGatewayPort: beeftvPort,
  });
  const appPort = await listen(app);
  const base = `http://127.0.0.1:${appPort}`;

  try {
    // 网关端口未启用或缺少内部桥接凭据时，/api/auth/me 与注册响应均绝不宣称 beeftvEnabled（B05）
    const reg0 = await fetch(`http://127.0.0.1:${disabledPort}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13700137000', password: 'password123', agreedTerms: true }),
    });
    const body0 = (await reg0.json()) as { beeftvEnabled?: boolean; beeftvBasePath?: string };
    assert.equal(body0.beeftvEnabled, undefined);
    assert.equal(body0.beeftvBasePath, undefined);

    const regNoSecret = await fetch(`http://127.0.0.1:${missingSecretPort}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13700137009', password: 'password123', agreedTerms: true }),
    });
    const bodyNoSecret = (await regNoSecret.json()) as { beeftvEnabled?: boolean; beeftvBasePath?: string };
    assert.equal(bodyNoSecret.beeftvEnabled, undefined);
    assert.equal(bodyNoSecret.beeftvBasePath, undefined);

    // 管理员 1 开通管理员 2；管理员 2 建项目并关联 BeefTV 后，由管理员 1 降权为 member
    const a1Reg = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13700137001', password: 'password123', nickname: '主A', agreedTerms: true }),
    });
    const a1Cookie = cookiePair(a1Reg);
    const a2Create = await fetch(`${base}/api/admin/users`, {
      method: 'POST',
      headers: { Cookie: a1Cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13700137002', password: 'password123', nickname: '临管B', role: 'admin' }),
    });
    const a2Id = ((await a2Create.json()) as { user: { id: string } }).user.id;
    const a2Login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13700137002', password: 'password123' }),
    });
    const a2Cookie = cookiePair(a2Login);

    const projRes = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { Cookie: a2Cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '降权核查剧', kind: 'studio', style: '真人' }),
    });
    const projId = ((await projRes.json()) as { project: { id: string } }).project.id;
    const ensured = await (await fetch(`${base}/api/script/projects/${projId}/ensure-canvas`, {
      method: 'POST',
      headers: { Cookie: a2Cookie, 'Content-Type': 'application/json' },
      body: '{}',
    })).json() as { beeftvCanvasId?: string };
    assert.ok(ensured.beeftvCanvasId);

    // 降权为 member
    const demote = await fetch(`${base}/api/admin/users/${a2Id}`, {
      method: 'PATCH',
      headers: { Cookie: a1Cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'member' }),
    });
    assert.equal(demote.status, 200);

    // 降权后项目列表、ensure-canvas 返回的嵌套 project 均不再暴露 beeftvCanvasId
    const listAfter = (await (await fetch(`${base}/api/projects`, { headers: { Cookie: a2Cookie } })).json()) as {
      projects: Array<{ id: string; beeftvCanvasId?: string }>;
    };
    const found = listAfter.projects.find((p) => p.id === projId);
    assert.ok(found);
    assert.equal(found.beeftvCanvasId, undefined);

    const ensureAfter = (await (await fetch(`${base}/api/script/projects/${projId}/ensure-canvas`, {
      method: 'POST',
      headers: { Cookie: a2Cookie, 'Content-Type': 'application/json' },
      body: '{}',
    })).json()) as { beeftvCanvasId?: string; project: { beeftvCanvasId?: string } };
    assert.equal(ensureAfter.beeftvCanvasId, undefined);
    assert.equal(ensureAfter.project.beeftvCanvasId, undefined);
  } finally {
    await closeServer(disabledGatewayApp);
    await closeServer(missingSecretApp);
    await closeServer(app);
    await closeServer(mockBeeftv.server);
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('script bridge prevents duplicate concurrent writes, idempotently recovers lost PUT responses, protects replace revisions, rejects HTML 200, and handles tombstones (B01/B02/B03/B04/S04)', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'mf-beeftv-bridge-'));
  const mockBeeftv = createMockBeeftvServer();
  const beeftvPort = await listen(mockBeeftv.server);
  const app = createAppServer({
    dataDir: tempDir,
    dbPath: path.join(tempDir, 'test.db'),
    internalSecret: 'secret-bridge-test',
    beeftvBackendUrl: `http://127.0.0.1:${beeftvPort}`,
    beeftvAllowedRoles: 'admin',
    beeftvGatewayPort: beeftvPort,
  });
  const appPort = await listen(app);
  const base = `http://127.0.0.1:${appPort}`;

  try {
    const adminReg = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13900139000', password: 'password123', nickname: '导演管理员', agreedTerms: true }),
    });
    const adminCookie = cookiePair(adminReg);

    const memberReg = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13900139001', password: 'password123', nickname: '成员B', agreedTerms: true }),
    });
    const memberCookie = cookiePair(memberReg);

    const projRes = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '雨夜归来', kind: 'studio', style: '真人', description: '短剧测试' }),
    });
    const { project } = (await projRes.json()) as { project: { id: string } };

    await fetch(`${base}/api/assets`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '林夏', category: '人设', description: '黑色风衣，冷峻短发' }),
    });

    const docRes = await fetch(`${base}/api/script/projects/${project.id}/documents`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '第 1 集正文',
        kind: 'script',
        content: [
          '1-1场 公寓玄关 夜 内',
          '人物：林夏',
          '△ 暴雨拍打落地窗，林夏握紧门把手猛然回头。',
          '林夏：别开门，门外那个人不是我。',
          '',
          '1-2场 走廊电梯口 夜 内',
          '△ 电梯灯闪烁，走廊尽头出现黑衣背影。',
        ].join('\n'),
      }),
    });
    const { document } = (await docRes.json()) as { document: { id: string } };

    // B04：上游返回 HTTP 200 HTML 或残缺 JSON 必须拒绝为 502，不建关联不推进本地版本
    mockBeeftv.setForceHtml200(true);
    const htmlEnsure = await fetch(`${base}/api/script/projects/${project.id}/ensure-canvas`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(htmlEnsure.status, 502);
    mockBeeftv.setForceHtml200(false);
    mockBeeftv.setForceMalformedJson200(true);
    const malformedEnsure = await fetch(`${base}/api/script/projects/${project.id}/ensure-canvas`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(malformedEnsure.status, 502);
    mockBeeftv.setForceMalformedJson200(false);

    // B02：并发首次 ensure-canvas 必须收敛到唯一画布 ID，绝不分裂两张画布
    const [e1, e2] = await Promise.all([
      fetch(`${base}/api/script/projects/${project.id}/ensure-canvas`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: '{}',
      }),
      fetch(`${base}/api/script/projects/${project.id}/ensure-canvas`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: '{}',
      }),
    ]);
    assert.equal(e1.status, 200);
    assert.equal(e2.status, 200);
    const ensured1 = (await e1.json()) as { flowId: string; canvasRevision: number; beeftvCanvasId: string; beeftvRevision: number };
    const ensured2 = (await e2.json()) as { beeftvCanvasId: string; beeftvRevision: number };
    assert.equal(ensured1.beeftvCanvasId, ensured2.beeftvCanvasId);
    assert.equal(mockBeeftv.canvases.size, 1);

    // B01：同版本并发两次 append 只有一个成功（200），另一个立即被租约拦截（409），且内置流保存也受同一项目租约拦截
    const gate = mockBeeftv.armHoldGetGate();
    const p1 = fetch(`${base}/api/script/projects/${project.id}/push-to-canvas`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documentId: document.id,
        mode: 'append',
        flowId: ensured1.flowId,
        expectedRevision: ensured1.canvasRevision,
      }),
    });
    // 等待首个请求持租约进入上游 GET
    while (gate.arrived < 1) await new Promise((r) => setTimeout(r, 10));
    const p2 = fetch(`${base}/api/script/projects/${project.id}/push-to-canvas`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documentId: document.id,
        mode: 'append',
        flowId: ensured1.flowId,
        expectedRevision: ensured1.canvasRevision,
      }),
    });
    const concurrentBuiltinSave = await fetch(`${base}/api/tapcanvas/flows`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: ensured1.flowId,
        projectId: project.id,
        expectedRevision: ensured1.canvasRevision,
        data: { nodes: [], edges: [] },
      }),
    });
    assert.equal(concurrentBuiltinSave.status, 409);
    const res2 = await p2;
    assert.equal(res2.status, 409);
    mockBeeftv.releaseHoldGetGate();
    const res1 = await p1;
    assert.equal(res1.status, 200);
    const afterConcurrent = (await res1.json()) as { canvasRevision: number; beeftvRevision: number; beeftvCanvasId: string };
    const docAfterConcurrent = mockBeeftv.canvases.get(ensured1.beeftvCanvasId) as { nodes: Array<{ type: string }> };
    assert.equal(docAfterConcurrent.nodes.filter((n) => n.type === 'script').length, 1);

    // B01：模拟 PUT 已落盘但响应丢失，桥接自动查回确认并成功落本地，再次同版本重放不会多写
    mockBeeftv.setDropResponseAfterSaveOnce(true);
    const droppedRes = await fetch(`${base}/api/script/projects/${project.id}/push-to-canvas`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documentId: document.id,
        mode: 'append',
        flowId: ensured1.flowId,
        expectedRevision: afterConcurrent.canvasRevision,
      }),
    });
    assert.equal(droppedRes.status, 200);
    const afterDrop = (await droppedRes.json()) as { canvasRevision: number; beeftvRevision: number };
    const docAfterDrop = mockBeeftv.canvases.get(ensured1.beeftvCanvasId) as { nodes: Array<{ type: string }> };
    assert.equal(docAfterDrop.nodes.filter((n) => n.type === 'script').length, 2);

    // B03：replace 必须携带 expectedBeeftvCanvasId 与 expectedBeeftvRevision
    const missingRevReplace = await fetch(`${base}/api/script/projects/${project.id}/push-to-canvas`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documentId: document.id,
        mode: 'replace',
        flowId: ensured1.flowId,
        expectedRevision: afterDrop.canvasRevision,
      }),
    });
    assert.equal(missingRevReplace.status, 400);

    // B03：replace 在 PUT 瞬间遭遇上游新编辑（409）必须立刻拒绝并保留用户新节点，绝不静默覆盖
    mockBeeftv.setConflictWithInjectedNode(ensured1.beeftvCanvasId, '不可被替换覆盖的新节点');
    const conflictReplace = await fetch(`${base}/api/script/projects/${project.id}/push-to-canvas`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documentId: document.id,
        mode: 'replace',
        flowId: ensured1.flowId,
        expectedRevision: afterDrop.canvasRevision,
        expectedBeeftvCanvasId: ensured1.beeftvCanvasId,
        expectedBeeftvRevision: afterDrop.beeftvRevision,
      }),
    });
    assert.equal(conflictReplace.status, 409);
    const docAfterBlockedReplace = mockBeeftv.canvases.get(ensured1.beeftvCanvasId) as {
      revision: number;
      nodes: Array<{ title: string }>;
    };
    assert.ok(docAfterBlockedReplace.nodes.some((n) => n.title === '不可被替换覆盖的新节点'));

    // B03：确认后上游又新增编辑（旧 expectedBeeftvRevision）再次 replace 也必须 409 拦截
    const staleUpstreamReplace = await fetch(`${base}/api/script/projects/${project.id}/push-to-canvas`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documentId: document.id,
        mode: 'replace',
        flowId: ensured1.flowId,
        expectedRevision: afterDrop.canvasRevision,
        expectedBeeftvCanvasId: ensured1.beeftvCanvasId,
        expectedBeeftvRevision: afterDrop.beeftvRevision,
      }),
    });
    assert.equal(staleUpstreamReplace.status, 409);

    // B03 & S04：append 遭遇 409 并发插入真实节点时，自动无损重读合并并保留新节点
    mockBeeftv.setConflictWithInjectedNode(ensured1.beeftvCanvasId, '追加期间并发手写节点');
    const mergeAppend = await fetch(`${base}/api/script/projects/${project.id}/push-to-canvas`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documentId: document.id,
        mode: 'append',
        flowId: ensured1.flowId,
        expectedRevision: afterDrop.canvasRevision,
      }),
    });
    assert.equal(mergeAppend.status, 200);
    const afterMerge = (await mergeAppend.json()) as { canvasRevision: number };
    const docAfterMerge = mockBeeftv.canvases.get(ensured1.beeftvCanvasId) as { nodes: Array<{ title: string }> };
    assert.ok(docAfterMerge.nodes.some((n) => n.title === '不可被替换覆盖的新节点'));
    assert.ok(docAfterMerge.nodes.some((n) => n.title === '追加期间并发手写节点'));

    // B02 & S04：GET 直接 410（上游已删除留墓碑）时 append 自动恢复新 ID，并验证项目列表已更新关联
    mockBeeftv.canvases.delete(ensured1.beeftvCanvasId);
    mockBeeftv.deletedTombstones.add(ensured1.beeftvCanvasId);
    const tombstoneRes = await fetch(`${base}/api/script/projects/${project.id}/push-to-canvas`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documentId: document.id,
        mode: 'append',
        flowId: ensured1.flowId,
        expectedRevision: afterMerge.canvasRevision,
      }),
    });
    assert.equal(tombstoneRes.status, 200);
    const recreated = (await tombstoneRes.json()) as { beeftvCanvasId: string; canvasRevision: number };
    assert.notEqual(recreated.beeftvCanvasId, ensured1.beeftvCanvasId);
    const projsAfterTombstone = (await (await fetch(`${base}/api/projects`, { headers: { Cookie: adminCookie } })).json()) as {
      projects: Array<{ id: string; beeftvCanvasId?: string }>;
    };
    assert.equal(projsAfterTombstone.projects.find((p) => p.id === project.id)?.beeftvCanvasId, recreated.beeftvCanvasId);

    // S04：上游 PUT 500 返回 502 后回查本地流版本保持未前移
    mockBeeftv.setForcePutStatus(500);
    const failRes = await fetch(`${base}/api/script/projects/${project.id}/push-to-canvas`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documentId: document.id,
        mode: 'append',
        flowId: ensured1.flowId,
        expectedRevision: recreated.canvasRevision,
      }),
    });
    assert.equal(failRes.status, 502);
    mockBeeftv.setForcePutStatus(null);
    const checkFlowRev = (await (await fetch(`${base}/api/script/projects/${project.id}/ensure-canvas`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: '{}',
    })).json()) as { canvasRevision: number };
    assert.equal(checkFlowRev.canvasRevision, recreated.canvasRevision);

    // S04：普通成员完整执行 ensure + push，验证上游 BeefTV 请求增量为 0
    const memProj = ((await (await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { Cookie: memberCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '成员剧本', kind: 'studio', style: '真人' }),
    })).json()) as { project: { id: string } }).project;
    const memDoc = ((await (await fetch(`${base}/api/script/projects/${memProj.id}/documents`, {
      method: 'POST',
      headers: { Cookie: memberCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '第 1 集', kind: 'script', content: '1-1场 室内 日\n△ 主角推门进入。' }),
    })).json()) as { document: { id: string } }).document;
    const reqCountBeforeMember = mockBeeftv.requests.length;
    const memEnsure = (await (await fetch(`${base}/api/script/projects/${memProj.id}/ensure-canvas`, {
      method: 'POST',
      headers: { Cookie: memberCookie, 'Content-Type': 'application/json' },
      body: '{}',
    })).json()) as { flowId: string; canvasRevision: number; beeftvCanvasId?: string };
    assert.equal(memEnsure.beeftvCanvasId, undefined);
    const memPush = await fetch(`${base}/api/script/projects/${memProj.id}/push-to-canvas`, {
      method: 'POST',
      headers: { Cookie: memberCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documentId: memDoc.id,
        mode: 'replace',
        flowId: memEnsure.flowId,
        expectedRevision: memEnsure.canvasRevision,
      }),
    });
    assert.equal(memPush.status, 200);
    assert.equal(mockBeeftv.requests.length, reqCountBeforeMember);

    // B03：未关联 BeefTV 的新剧本项目传入其他项目的画布 ID 尝试 replace，必须 409 拒绝且绝不篡改目标画布
    const unlinkedProj = ((await (await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '未关联新剧', kind: 'studio', style: '真人' }),
    })).json()) as { project: { id: string } }).project;
    const unlinkedDoc = ((await (await fetch(`${base}/api/script/projects/${unlinkedProj.id}/documents`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '越权测试稿', kind: 'script', content: '1-1场 室内 日\n△ 越权测试。' }),
    })).json()) as { document: { id: string } }).document;
    const crossCanvasReplace = await fetch(`${base}/api/script/projects/${unlinkedProj.id}/push-to-canvas`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documentId: unlinkedDoc.id,
        mode: 'replace',
        expectedRevision: 1,
        expectedBeeftvCanvasId: recreated.beeftvCanvasId,
        expectedBeeftvRevision: 1,
      }),
    });
    assert.equal(crossCanvasReplace.status, 409);
  } finally {
    await closeServer(app);
    await closeServer(mockBeeftv.server);
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Round-2 regression guards: doc-swap after drop, v2.11.2 404->409->404 tombstone, stale PUT revision, mid-flight demotion, and pre-101/pre-first-byte logout revocation (B01/B02/B04/B06/B09)', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'mf-beeftv-r2-'));
  const secret = 'r2-bridge-secret';
  const canvases = new Map<string, Record<string, unknown>>();
  const v2112Tombstones = new Set<string>();
  let failNextGetCount = 0;
  let dropPutAfterSave = false;
  let staleRevPutOnce = false;
  let returnRevZeroGetOnce = false;
  let holdEnsureGet: { arrived: boolean; release: () => void; promise: Promise<void> } | null = null;
  let holdPreFirstByteSse: { arrived: boolean; release: () => void; promise: Promise<void> } | null = null;
  let holdPre101Ws: { arrived: boolean; release: () => void; promise: Promise<void> } | null = null;
  const openSockets = new Set<Socket>();

  const mockUpstream = createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0] ?? '/';
    if (pathname === '/api/canvas-projects/delayed-sse/events') {
      const sendSse = () => {
        if (res.destroyed) return;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: secret\ndata: {"leaked":true}\n\n');
        res.end();
      };
      if (holdPreFirstByteSse) {
        holdPreFirstByteSse.arrived = true;
        void holdPreFirstByteSse.promise.then(sendSse);
        return;
      }
      sendSse();
      return;
    }
    const m = /^\/api\/canvas-projects\/([^/]+)$/.exec(pathname);
    if (!m) {
      res.writeHead(404);
      res.end();
      return;
    }
    const id = decodeURIComponent(m[1]);
    if (req.method === 'GET') {
      const handleGet = () => {
        if (failNextGetCount > 0) {
          failNextGetCount -= 1;
          res.destroy();
          return;
        }
        if (returnRevZeroGetOnce) {
          returnRevZeroGetOnce = false;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 0, data: { project: { id, revision: 0, nodes: [], connections: [] } } }));
          return;
        }
        const doc = canvases.get(id);
        if (!doc) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 404, msg: 'not found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { project: doc } }));
      };
      if (holdEnsureGet) {
        holdEnsureGet.arrived = true;
        void holdEnsureGet.promise.then(handleGet);
        return;
      }
      handleGet();
      return;
    }
    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        if (v2112Tombstones.has(id)) {
          // 真实 BeefTV v2.11.2 墓碑契约：GET=404、PUT=409、重读 GET=404
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 409, msg: '画布已删除冲突' }));
          return;
        }
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { project: Record<string, unknown> };
        const prev = canvases.get(id);
        const prevRev = prev ? Number(prev.revision ?? 0) : 0;
        if (staleRevPutOnce) {
          staleRevPutOnce = false;
          // 模拟未实际写入却返回 code=0 和旧版本号 prevRev（B04）
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 0, data: { project: { id, revision: prevRev } } }));
          return;
        }
        const nextRev = prevRev + 1;
        canvases.set(id, { ...parsed.project, id, revision: nextRev });
        if (dropPutAfterSave) {
          dropPutAfterSave = false;
          // 紧接着令 PUT 后的立即查回 GET 也断线，使 pending_op 留到下一轮请求核对
          failNextGetCount = 1;
          res.destroy();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { project: { id, revision: nextRev } } }));
      });
    }
  });

  mockUpstream.on('upgrade', (_req, socket: Socket) => {
    openSockets.add(socket);
    socket.once('close', () => openSockets.delete(socket));
    const finishUpgrade = () => {
      if (socket.destroyed) return;
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ok\r\n\r\n',
      );
    };
    if (holdPre101Ws) {
      holdPre101Ws.arrived = true;
      void holdPre101Ws.promise.then(finishUpgrade);
      return;
    }
    finishUpgrade();
  });

  const upPort = await listen(mockUpstream);
  const app = createAppServer({
    dataDir: tempDir,
    dbPath: path.join(tempDir, 'r2.db'),
    internalSecret: secret,
    beeftvBackendUrl: `http://127.0.0.1:${upPort}`,
    beeftvAllowedRoles: 'admin',
    beeftvGatewayPort: upPort,
  });
  const appPort = await listen(app);
  const uf = path.join(tempDir, 'upstream.json');
  writeFileSync(uf, JSON.stringify({ host: '127.0.0.1', port: appPort, slot: 'a' }), 'utf8');
  const gw = createGatewayServer({
    upstreamFile: uf,
    canvasBridgeSecret: secret,
    beeftvHost: '127.0.0.1',
    beeftvPort: upPort,
    beeftvAllowedRoles: 'admin',
  });
  const gwPort = await listen(gw);
  const base = `http://127.0.0.1:${gwPort}`;

  try {
    const a1Reg = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13600136000', password: 'password123', nickname: '主A', agreedTerms: true }),
    });
    const a1Cookie = cookiePair(a1Reg);
    const a2Create = await fetch(`${base}/api/admin/users`, {
      method: 'POST',
      headers: { Cookie: a1Cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13600136001', password: 'password123', nickname: '管B', role: 'admin' }),
    });
    const a2Id = ((await a2Create.json()) as { user: { id: string } }).user.id;
    const a2Login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13600136001', password: 'password123' }),
    });
    const a2Cookie = cookiePair(a2Login);

    const proj = ((await (await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { Cookie: a1Cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '边界复审剧', kind: 'studio', style: '真人' }),
    })).json()) as { project: { id: string } }).project;

    // B04：GET 返回 revision: 0 必须拒判 502
    returnRevZeroGetOnce = true;
    const zeroRevRes = await fetch(`${base}/api/script/projects/${proj.id}/ensure-canvas`, {
      method: 'POST',
      headers: { Cookie: a1Cookie, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(zeroRevRes.status, 502);

    // B02：真实 v2.11.2 墓碑（默认 ID 走 GET 404 -> PUT 409 -> GET 404）自动换新 ID 恢复
    const defaultId = `mf-${proj.id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48)}`;
    v2112Tombstones.add(defaultId);
    const tombEnsure = await fetch(`${base}/api/script/projects/${proj.id}/ensure-canvas`, {
      method: 'POST',
      headers: { Cookie: a1Cookie, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(tombEnsure.status, 200);
    const ensured = (await tombEnsure.json()) as { flowId: string; canvasRevision: number; beeftvCanvasId: string; beeftvRevision: number };
    assert.notEqual(ensured.beeftvCanvasId, defaultId);
    assert.equal(ensured.beeftvRevision, 1);

    // 建甲稿与乙稿
    const docA = ((await (await fetch(`${base}/api/script/projects/${proj.id}/documents`, {
      method: 'POST',
      headers: { Cookie: a1Cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '甲稿', kind: 'script', content: '1-1场 甲地 日\n△ 甲动作。' }),
    })).json()) as { document: { id: string } }).document;
    const docB = ((await (await fetch(`${base}/api/script/projects/${proj.id}/documents`, {
      method: 'POST',
      headers: { Cookie: a1Cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '乙稿', kind: 'script', content: '1-1场 乙地 夜\n△ 乙动作。' }),
    })).json()) as { document: { id: string } }).document;

    // B04：PUT 返回旧版本（revision === prevRev 且未真实保存）必须返回 502，不推进本地版本
    staleRevPutOnce = true;
    const stalePutRes = await fetch(`${base}/api/script/projects/${proj.id}/push-to-canvas`, {
      method: 'POST',
      headers: { Cookie: a1Cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documentId: docA.id,
        mode: 'append',
        flowId: ensured.flowId,
        expectedRevision: ensured.canvasRevision,
      }),
    });
    assert.equal(stalePutRes.status, 502);

    // B01：甲稿 PUT 落盘但回包丢、紧接着查回也断线 -> 返回 502；此时改推乙稿必须返回 409（绝不伪称乙稿成功！）
    dropPutAfterSave = true;
    const lostA = await fetch(`${base}/api/script/projects/${proj.id}/push-to-canvas`, {
      method: 'POST',
      headers: { Cookie: a1Cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documentId: docA.id,
        mode: 'append',
        flowId: ensured.flowId,
        expectedRevision: ensured.canvasRevision,
      }),
    });
    assert.equal(lostA.status, 502);

    const swapToB = await fetch(`${base}/api/script/projects/${proj.id}/push-to-canvas`, {
      method: 'POST',
      headers: { Cookie: a1Cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documentId: docB.id,
        mode: 'append',
        flowId: ensured.flowId,
        expectedRevision: ensured.canvasRevision,
      }),
    });
    assert.equal(swapToB.status, 409);

    // B06：管理员 B 的 ensure 在等待上游 GET 期间被管理员 A 降权 -> 放行 GET 后必须返回 403 且绝不建新画布
    const projB = ((await (await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { Cookie: a2Cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '降权竞态剧', kind: 'studio', style: '真人' }),
    })).json()) as { project: { id: string } }).project;
    let relGet!: () => void;
    holdEnsureGet = { arrived: false, release: () => relGet(), promise: new Promise((r) => { relGet = r; }) };
    const inflightEnsureB = fetch(`${base}/api/script/projects/${projB.id}/ensure-canvas`, {
      method: 'POST',
      headers: { Cookie: a2Cookie, 'Content-Type': 'application/json' },
      body: '{}',
    });
    while (!holdEnsureGet.arrived) await new Promise((r) => setTimeout(r, 10));
    const demoteB = await fetch(`${base}/api/admin/users/${a2Id}`, {
      method: 'PATCH',
      headers: { Cookie: a1Cookie, Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'member' }),
    });
    assert.equal(demoteB.status, 200);
    holdEnsureGet.release();
    holdEnsureGet = null;
    const ensureBRes = await inflightEnsureB;
    assert.equal(ensureBRes.status, 403);

    // B09：SSE 未收到首包、WS 未收到 101 时管理员 A 登出 -> 放行上游后两者均被拦截（绝不收登出后数据或 101）
    let relSse!: () => void;
    let relWs!: () => void;
    holdPreFirstByteSse = { arrived: false, release: () => relSse(), promise: new Promise((r) => { relSse = r; }) };
    holdPre101Ws = { arrived: false, release: () => relWs(), promise: new Promise((r) => { relWs = r; }) };

    const pendingSse = fetch(`${base}/beeftv/app/api/canvas-projects/delayed-sse/events`, {
      headers: { Cookie: a1Cookie },
    });
    const pendingWs = rawWsUpgrade(gwPort, '/beeftv/app/ws', { Cookie: a1Cookie, Origin: base });
    while (!holdPreFirstByteSse.arrived || !holdPre101Ws.arrived) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const logoutA1 = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: a1Cookie, Origin: base },
    });
    assert.equal(logoutA1.status, 200);

    holdPreFirstByteSse.release();
    holdPre101Ws.release();
    holdPreFirstByteSse = null;
    holdPre101Ws = null;

    const sseRes = await pendingSse;
    assert.equal(sseRes.status, 401);
    const sseText = await sseRes.text();
    assert.doesNotMatch(sseText, /leaked/);

    const wsRes = await pendingWs;
    assert.equal(wsRes.statusCode, 401);
    wsRes.socket.destroy();
  } finally {
    for (const s of openSockets) s.destroy();
    await closeServer(gw);
    await closeServer(app);
    await closeServer(mockUpstream);
    rmSync(tempDir, { recursive: true, force: true });
  }
});
