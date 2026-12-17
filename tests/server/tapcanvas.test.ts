import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createAppServer } from '../../server/app.ts';
import { openDatabase } from '../../server/db.ts';

const prefix = '/api/tapcanvas';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRbkAAAAASUVORK5CYII=', 'base64');
// 最小合法双盒 MP4 样本（24 字节 ftyp + 16 字节 mdat）
const validMp4 = Buffer.concat([
  Buffer.from('\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2', 'latin1'),
  Buffer.from('\x00\x00\x00\x10mdat01234567', 'latin1'),
]);
const apiKey = 'only-for-tests-secret';
const provider = { name: '单测渠道', protocol: 'openai', baseUrl: 'https://example.test/v1/', apiKey };
const model = { kind: 'image', modelName: 'image-1', requestModelKey: 'image-key', displayLabel: '图片生成', creditCost: 20 };
const imageRequest = { request: { kind: 'text_to_image', prompt: '山水', extras: { modelKey: model.requestModelKey } } };

async function fixture(t: TestContext, upstreamFetch: typeof fetch = async () => { throw new Error('禁止真实上游调用'); }) {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mf-tapcanvas-'));
  const webDistDir = path.join(dataDir, 'dist');
  const archivedAssetsDir = path.join(dataDir, 'archive');
  const mediaDir = path.join(dataDir, 'canvas-media');
  const servers: ReturnType<typeof createAppServer>[] = [];
  t.after(async () => {
    for (const server of servers) {
      if (server.listening) await server.shutdown();
    }
    rmSync(dataDir, { recursive: true, force: true });
  });
  async function listen() {
    const server = createAppServer({ dataDir, webDistDir, archivedAssetsDir, upstreamFetch });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    return { server, base };
  }
  const { server, base } = await listen();
  function client(cookie: string, origin = base) {
    const send = (route: string, options: RequestInit = {}) => fetch(origin + prefix + route,
      { ...options, headers: { cookie, ...options.headers } });
    async function json(route: string, method = 'GET', body?: object, status = 200, headers?: Record<string, string>) {
      const res = await send(route, { method, body: body && JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...headers } });
      const data = await res.json() as any;
      assert.equal(res.status, status, method + ' ' + route + ' ' + JSON.stringify(data));
      return data;
    }
    const post = (route: string, body?: object, status = 200) => json(route, 'POST', body, status);
    async function poll(id: string, status: string) {
      let result: any;
      await t.waitFor(async () => {
        result = await post('/public/tasks/result', { taskId: id });
        assert.equal(result.result.status, status, JSON.stringify(result));
      }, { timeout: 3000, interval: 10 });
      return result;
    }
    return { send, json, post, poll, cookie };
  }
  async function register(phone: string) {
    const result = await fetch(base + '/api/auth/register', { method: 'POST',
      body: JSON.stringify({ phone, password: 'test-only', nickname: '画师', agreedTerms: true }) });
    assert.equal(result.status, 201);
    return { ...client(result.headers.get('set-cookie')!.split(';')[0]), user: (await result.json() as any).user };
  }
  const admin = await register('13800001234');
  const member = await register('13800001235');
  async function setup(cost = model.creditCost) {
    const channel = await admin.post('/admin/providers', provider);
    const image = await admin.post('/admin/models', { ...model, creditCost: cost, providerId: channel.id });
    return { channel, image };
  }
  return { server, db: server.db, dataDir, webDistDir, archivedAssetsDir, mediaDir, base, client, listen, admin, member, setup };
}

test('所有画布路径在解析请求体前必须登录，写操作校验来源，个人空间复用动态积分', async t => {
  const { client, admin, member, base } = await fixture(t);
  const guest = client('');
  for (const route of ['/auth/session', '/teams', '/projects', '/flows', '/assets', '/materials/assets',
    '/media/id', '/public/asset-download', '/tasks/pending', '/admin/providers', '/new-api-models', '/unknown']) {
    assert.equal((await guest.send(route)).status, 401, route);
  }
  for (const route of ['/assets/upload', '/public/tasks', '/public/draw', '/public/tasks/result',
    '/agents/llm/v1/chat/completions', '/activity/ping', '/admin/providers', '/flows']) {
    assert.equal((await guest.send(route, { method: 'POST', body: '无效 JSON', headers: { 'x-public-api-key': 'test' } })).status, 401, route);
    assert.equal((await member.send(route, { method: 'POST', body: '无效 JSON', headers: { Origin: 'https://elsewhere.test' } })).status, 403, route);
  }
  const session = await member.json('/auth/session');
  assert.equal(session.authenticated, true);
  assert.deepEqual(session.user, { sub: member.user.id, login: member.user.phone,
    name: '画师', phone: member.user.phone, role: 'member', hasPassword: true });
  assert.equal((await admin.json('/auth/session')).user.role, 'admin');
  const { team, role } = await member.json('/teams/me');
  assert.equal(role, 'owner');
  assert.equal(team.id, 'personal:' + member.user.id);
  assert.equal(team.name, '画师的工作空间');
  assert.equal(team.credits, 100);
  const checkin = await fetch(base + '/api/credits/checkin', { method: 'POST', headers: { cookie: member.cookie } });
  assert.equal(checkin.status, 200);
  assert.equal((await member.json('/teams'))[0].creditsAvailable, 120);
  assert.equal((await admin.json('/teams/me')).team.credits, 100);
});

test('双槽位首屏只创建一个默认项目和画布，项目简介作为初始文本，跨用户和回收站隔离', async t => {
  const { db, base, member, admin, client, listen } = await fixture(t);
  const other = client(member.cookie, (await listen()).base);
  const [[project], { items, nextCursor }] = await Promise.all([member.json('/projects'), other.json('/projects?limit=5')]);
  assert.equal(items[0].id, project.id);
  assert.equal(nextCursor, null);
  assert.equal(project.owner, member.user.id);
  assert.equal(project.name, '未命名项目');
  assert.equal(db.prepare('SELECT count(*) AS n FROM projects').get()!.n, 1);
  const path = '/flows?projectId=' + project.id;
  const [[first], [second]] = await Promise.all([member.json(path), other.json(path)]);
  assert.deepEqual(first, second);
  assert.equal(first.ownerId, project.id);
  assert.deepEqual(first.data.nodes, []);
  assert.equal(first.canvasRevision, 1);
  const created = await fetch(base + '/api/projects', { method: 'POST', headers: { cookie: member.cookie },
    body: JSON.stringify({ name: '测试', description: '山间的一座白塔' }) });
  const { project: source } = await created.json() as any;
  const [seed] = await member.json('/flows?projectId=' + source.id);
  assert.equal(seed.data.nodes[0].type, 'taskNode');
  assert.equal(seed.data.nodes[0].data.prompt, source.description);
  const renamed = await member.post('/projects', { id: source.id, name: '白塔' });
  assert.equal(renamed.name, '白塔');
  const a = await member.post('/projects', { name: '新画布' });
  assert.equal(db.prepare('SELECT style FROM projects WHERE id=?').get(a.id)!.style, '真人');
  await admin.json('/projects/' + source.id, 'GET', undefined, 404);
  await admin.post('/projects', { id: source.id, name: '不允许改名' }, 404);
  await admin.json(path, 'GET', undefined, 404);
  await admin.json('/flows/' + first.id, 'GET', undefined, 404);
  await admin.post('/flows', { id: first.id, data: first.data }, 404);
  await admin.post('/flows', { projectId: project.id, data: first.data }, 404);
  await admin.post('/flows/' + first.id + '/versions', {}, 404);
  await admin.json('/assets?projectId=' + project.id, 'GET', undefined, 404);
  await member.post('/flows', { id: first.id, ownerId: source.id, data: first.data, expectedRevision: 1 }, 404);
  const trash = await fetch(base + '/api/projects/' + project.id + '/trash', { method: 'POST', headers: { cookie: member.cookie } });
  assert.equal(trash.status, 200);
  await member.json('/flows/' + first.id, 'GET', undefined, 404);
  await member.json(path, 'GET', undefined, 404);
});

test('并发乐观锁只提交一个版本，节点变化或超一分钟留档，手动快照、回滚与最多 30 条', async t => {
  const { member, admin, client, listen, db } = await fixture(t);
  const other = client(member.cookie, (await listen()).base);
  const [flow] = await member.json('/flows');
  const { id } = flow;
  const versions = '/flows/' + id + '/versions';
  const data = { nodes: [{ id: 'n', type: 'taskNode', data: { prompt: '一' } }], edges: [], viewport: null };
  const save = (caller: typeof other, name: string) => caller.send('/flows', { method: 'POST',
    body: JSON.stringify({ id, name, data, expectedRevision: 1 }) });
  const requests = await Promise.all([save(member, '甲'), save(other, '乙')]);
  assert.deepEqual(requests.map(r => r.status).sort(), [200, 409]);
  const receipt = await requests.find(r => r.ok)!.json() as any;
  assert.equal(receipt.canvasRevision, 2);
  assert.equal(receipt.dataAdjusted, false);
  assert.equal(receipt.data, undefined);
  const conflict = await requests.find(r => !r.ok)!.json() as any;
  assert.equal(conflict.code, 'flow_revision_conflict');
  assert.equal(conflict.error, '画布已在其他标签页更新');
  assert.deepEqual(conflict.flow, await member.json('/flows/' + id));
  const [snapshot] = await member.json(versions);
  assert.equal(snapshot.canvasRevision, 2);
  await member.post('/flows', { id, data, expectedRevision: 2 });
  assert.equal((await member.json(versions)).length, 1);
  db.prepare('UPDATE canvas_flow_versions SET created_at=? WHERE id=?').run(new Date(Date.now() - 61_000).toISOString(), snapshot.id);
  await member.post('/flows', { id, data, expectedRevision: 3 });
  assert.equal((await member.json(versions)).length, 2);
  const manual = await member.post(versions, { name: '保存点', expectedRevision: 4 });
  assert.equal(manual.name, '保存点');
  await member.post('/flows', { id, data: { ...data, nodes: [] }, expectedRevision: 4 });
  const rollback = versions + '/' + manual.id + '/rollback';
  await admin.post(rollback, { expectedRevision: 5 }, 404);
  const restored = await member.post(rollback, { expectedRevision: 5 });
  assert.equal(restored.canvasRevision, 6);
  assert.deepEqual(restored.data, data);
  const another = await member.post('/flows', { projectId: flow.ownerId, data });
  await member.post('/flows/' + another.id + '/versions/' + manual.id + '/rollback', { expectedRevision: 1 }, 404);
  assert.equal((await member.post('/flows/' + id + '/rollback', { versionId: manual.id, expectedRevision: 6 })).canvasRevision, 7);
  for (let i = 0; i < 32; i++) await member.post(versions, { name: '版本' + i, expectedRevision: 7 });
  const list = await member.json(versions);
  assert.equal(list.length, 30);
  assert.equal(list[0].name, '版本31');
  assert.equal((await member.json(versions + '?limit=10')).items.length, 10);
  await member.post(rollback, { expectedRevision: 7 }, 404);
});

test('管理员配置和删除渠道与模型，全程脱敏，禁用时不以推荐项替代，空密钥更新保留', async t => {
  const { admin, member, db, setup } = await fixture(t);
  const catalog = await member.json('/new-api-models');
  assert.ok(catalog.every((item: any) => item.meta.configured === false));
  for (const kind of ['text', 'image', 'video']) assert.ok(catalog.some((item: any) => item.kind === kind));
  assert.equal((await member.post('/public/tasks', imageRequest, 400)).code, 'model_provider_not_configured');
  await member.post('/agents/llm/v1/chat/completions', { model: 'gpt-4o-mini' }, 400);
  for (const [method, route] of [['GET', '/providers'], ['POST', '/providers'], ['POST', '/models'],
    ['DELETE', '/models/1'], ['DELETE', '/providers/1']]) {
    await member.json('/admin' + route, method, undefined, 403);
  }
  for (const baseUrl of ['ftp://example.test', 'javascript:alert(1)', 'https://u:p@example.test', 'http://']) {
    await admin.post('/admin/providers', { ...provider, baseUrl }, 400);
  }
  const { channel, image } = await setup();
  const config = await admin.json('/admin/providers');
  assert.equal(config.providers[0].hasApiKey, true);
  assert.ok(config.providers[0].maskedApiKey);
  assert.equal(config.providers[0].apiKey, undefined);
  assert.ok(!JSON.stringify([channel, config]).includes(apiKey));
  const query = '/new-api-models?kind=image';
  const [item] = await member.json(query);
  assert.deepEqual(item.routingAliases, [model.modelName, model.requestModelKey]);
  assert.equal(item.requestModelKey, model.requestModelKey);
  assert.deepEqual(item.meta, { providerId: channel.id, protocol: 'openai' });
  assert.equal(item.description, provider.name);
  assert.deepEqual(item.pricing, { cost: 20, enabled: true, specCosts: [] });
  assert.deepEqual(await member.json('/new-api-models?kind=text'), []);
  await admin.post('/admin/models', { ...model, providerId: channel.id }, 409);
  await admin.post('/admin/models', { ...model, providerId: channel.id, creditCost: -1 }, 400);
  await admin.post('/admin/models', { ...image, creditCost: 8, enabled: false });
  assert.deepEqual(await member.json(query), []);
  await admin.post('/admin/models', { ...image, creditCost: 8, enabled: true });
  await admin.post('/admin/providers', { ...channel, enabled: false, apiKey: '' });
  assert.deepEqual(await member.json(query), []);
  await admin.post('/admin/providers', { ...channel, name: '更名' });
  assert.equal(db.prepare('SELECT api_key FROM ai_providers WHERE id=?').get(channel.id)!.api_key, apiKey);
  assert.equal((await member.json(query))[0].pricing.cost, 8);
  await admin.json('/admin/models/' + image.id, 'DELETE');
  await admin.post('/admin/models', { ...model, providerId: channel.id });
  await admin.json('/admin/providers/' + channel.id, 'DELETE');
  assert.deepEqual(await admin.json('/admin/providers'), { providers: [], models: [] });
});

test('超过 8 MB 的 multipart 视频落盘，完整、尾部、开放范围和无效 Range，下载与删除隔离', async t => {
  const { admin, member, mediaDir, db, server } = await fixture(t);
  const [project] = await member.json('/projects');
  const content = Buffer.alloc(9 * 1024 * 1024, 101);
  content.write('\x00\x00\x00\x18ftypisom', 0, 'latin1');
  content.write('0123456789', 1024);
  const form = new FormData();
  form.set('file', new Blob([content], { type: 'video/mp4' }), 'clip.mp4');
  form.set('name', '片段');
  form.set('projectId', project.id);
  const upload = await member.send('/assets/upload', { method: 'POST', body: form });
  assert.equal(upload.status, 200);
  const asset = await upload.json() as any;
  assert.equal(asset.userId, member.user.id);
  assert.equal(asset.projectId, project.id);
  assert.equal(asset.name, '片段');
  assert.deepEqual(asset.data, {
    url: prefix + '/media/' + asset.id,
    videoUrl: prefix + '/media/' + asset.id,
    kind: 'upload',
    type: 'video',
    mimeType: 'video/mp4',
    sizeBytes: content.length,
    size: content.length,
    originalName: 'clip.mp4',
  });
  const file = path.join(mediaDir, asset.id + '.mp4');
  assert.deepEqual(readFileSync(file), content);
  const media = '/media/' + asset.id;
  const listing = await member.json('/assets?kind=video&projectId=' + project.id);
  assert.deepEqual(listing, { items: [asset], cursor: null });
  assert.deepEqual((await member.json('/assets?kind=image')).items, []);
  assert.deepEqual((await admin.json('/assets')).items, []);
  assert.equal((await admin.send(media)).status, 404);
  await admin.json('/assets/' + asset.id, 'DELETE', undefined, 404);
  await admin.json('/public/asset-download?assetId=' + asset.id, 'GET', undefined, 403);
  for (const url of ['https://example.test/a', 'http://127.0.0.1', '//localhost', '/api/tapcanvas/media/../secret', 'file:///etc/hosts']) {
    await member.json('/public/asset-download?url=' + encodeURIComponent(url), 'GET', undefined, 400);
  }
  for (const params of ['assetId=' + asset.id, 'url=' + encodeURIComponent(asset.data.url)]) {
    const download = await member.send('/public/asset-download?' + params, { method: 'HEAD' });
    assert.equal(download.status, 200);
    assert.match(download.headers.get('content-disposition')!, /^attachment/);
    assert.equal(download.headers.get('content-length'), String(content.length));
  }
  const full = await member.send(media);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('cache-control'), 'private, no-store');
  assert.equal(full.headers.get('vary'), 'Cookie');
  assert.equal(full.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(full.headers.get('content-type'), 'video/mp4');
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.equal(server.drain.activeStreams, 1);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), content);
  for (const [range, start, end] of [['1024-1033', 1024, 1033], ['-12', content.length - 12, content.length - 1],
    [String(content.length - 8) + '-', content.length - 8, content.length - 1], ['0-3', 0, 3]] as const) {
    const res = await member.send(media, { headers: { Range: 'bytes=' + range } });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), 'bytes ' + start + '-' + end + '/' + content.length);
    assert.equal(res.headers.get('content-length'), String(end - start + 1));
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), content.subarray(start, end + 1));
  }
  for (const range of ['bytes=-0', 'bytes=5-2', 'bytes=0-4,6-9', 'bytes=999999999-']) {
    const invalid = await member.send(media, { headers: { Range: range } });
    assert.equal(invalid.status, 416);
    assert.equal(invalid.headers.get('content-range'), 'bytes */' + content.length);
  }
  assert.equal(server.drain.activeStreams, 0);
  await member.json('/assets/' + asset.id, 'DELETE');
  assert.equal(existsSync(file), false);
  assert.equal(db.prepare('SELECT count(*) AS n FROM canvas_media').get()!.n, 0);
  assert.equal((await member.send(media)).status, 404);
});

test('上传按边界跨块解析，拒绝脚本和伪装扩展、越界链接、超限与畸形表单，临时文件不残留', async t => {
  const { base, member, admin, dataDir, mediaDir, db } = await fixture(t);
  const post = (type: string, body: Buffer | string, name: string) => member.send('/assets/upload?name=' + encodeURIComponent(name),
    { method: 'POST', body, headers: { 'Content-Type': type } });
  for (const [type, filename, content] of [
    ['text/html', 'index.html', '<html>'], ['image/svg+xml', 'test.svg', '<svg>'], ['application/javascript', 'test.js', 'alert(1)'],
    ['image/png', 'bad.html', 'bad'], ['application/octet-stream', 'bad.svg', '<svg>'],
    ['image/png', 'bad.png', '<script>alert(1)</script>'], ['text/plain', 'bad.txt', '<svg onload="alert(1)">'],
  ]) {
    assert.equal((await post(type, content, filename)).status, 415);
    const form = new FormData();
    form.append('file', new Blob([content], { type }), filename);
    assert.equal((await member.send('/assets/upload', { method: 'POST', body: form })).status, 415);
  }
  const [project] = await admin.json('/projects');
  const form = new FormData();
  form.append('projectId', project.id);
  form.append('file', new Blob([png], { type: 'image/png' }), 'file.png');
  assert.equal((await member.send('/assets/upload', { method: 'POST', body: form })).status, 404);
  assert.equal((await post('multipart/form-data; boundary=broken', '--broken\r\n', 'broken')).status, 400);
  const over = request(base + prefix + '/assets/upload', { method: 'POST', headers: {
    'Content-Length': 100 * 1024 * 1024 + 1, 'Content-Type': 'image/png', Cookie: member.cookie, Connection: 'close',
  } });
  const result = once(over, 'response');
  over.end(png);
  const [res] = await result;
  assert.equal(res.statusCode, 413);
  res.resume();
  assert.deepEqual(readdirSync(mediaDir), []);

  const boundary = 'unit-boundary';
  const content = '声明\r\n--unit-boundaryX不是分隔符';
  const data = Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="段落.md"\r\n' +
    'Content-Type: text/markdown\r\n\r\n' + content + '\r\n--' + boundary +
    '\r\nContent-Disposition: form-data; name="name"\r\n\r\n文字\r\n--' + boundary + '--\r\n');
  const req = request(base + prefix + '/assets/upload', { method: 'POST', headers: {
    'Content-Type': 'multipart/form-data; boundary="' + boundary + '"', Cookie: member.cookie,
  } });
  const response = once(req, 'response');
  for (let i = 0; i < data.length; i += 3) {
    req.write(data.subarray(i, i + 3));
    await new Promise(resolve => setImmediate(resolve));
  }
  req.end();
  const [part] = await response;
  let body = '';
  for await (const chunk of part) body += chunk;
  assert.equal(part.statusCode, 200, body);
  const asset = JSON.parse(body);
  assert.equal(asset.name, '文字');
  assert.equal(await (await member.send('/media/' + asset.id)).text(), content);
  const outside = path.join(dataDir, 'outside.txt');
  writeFileSync(outside, '不可访问');
  symlinkSync(outside, path.join(mediaDir, 'escape.txt'));
  db.prepare('UPDATE canvas_media SET storage_key=? WHERE id=?').run('escape.txt', asset.id);
  assert.equal((await member.send('/media/' + asset.id)).status, 403);
  await member.json('/assets/' + asset.id, 'DELETE', undefined, 403);
  assert.equal(readFileSync(outside, 'utf8'), '不可访问');
});

test('原始二进制和图文个人素材复用媒体归属，素材副本不受原图删除影响', async t => {
  const { member, admin, base } = await fixture(t);
  const file = await member.send('/assets/upload?name=白塔', { method: 'POST', body: png,
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'tower.png' } });
  assert.equal(file.status, 200);
  const source = await file.json() as any;
  const payload = { name: '白塔', kind: 'scene', initialData: { imageUrl: source.data.url } };
  await admin.post('/materials/assets', payload, 404);
  const { asset, version } = await member.post('/materials/assets', payload);
  assert.equal(version.assetId, asset.id);
  assert.equal(asset.scope, 'personal');
  assert.equal(version.data.imageUrl, prefix + '/media/' + asset.id);
  await member.json('/assets/' + source.id, 'DELETE');
  assert.deepEqual(Buffer.from(await (await member.send('/media/' + asset.id)).arrayBuffer()), png);
  assert.deepEqual(await member.json('/materials/assets?kind=scene'), [asset]);
  const workspaceAssets = async (cookie: string) => (await (await fetch(base + '/api/assets', { headers: { cookie } })).json() as any).assets;
  const [saved] = await workspaceAssets(member.cookie);
  assert.equal(saved.name, '白塔');
  assert.equal(saved.category, '场景');
  assert.equal(saved.preview, 'data:image/png;base64,' + png.toString('base64'));
  assert.deepEqual(await workspaceAssets(admin.cookie), []);
  await member.post('/materials/assets', { name: '段落', kind: 'text', initialData: { content: '正文' } });
  assert.equal((await member.json('/materials/assets?kind=text'))[0].latestVersion.data.content, '正文');
  assert.deepEqual(await admin.json('/materials/assets'), []);
});

test('预扣后立即返回，轮询与待处理列表按用户隔离，成功图片转本地且对外只返回本站地址', async t => {
  const delayed = Promise.withResolvers<Response>();
  const called = Promise.withResolvers<void>();
  let endpoint = '';
  let options: RequestInit | undefined;
  const { db, setup, member, admin, mediaDir, server } = await fixture(t, async (url, init) => {
    endpoint = String(url);
    options = init;
    called.resolve();
    return delayed.promise;
  });
  await setup();
  const [target] = await member.json('/projects');
  const [foreign] = await admin.json('/projects');
  await member.post('/public/tasks', { ...imageRequest, projectId: foreign.id }, 404);
  const response = await member.post('/public/tasks', { ...imageRequest, projectId: target.id });
  const { id } = response.result;
  assert.deepEqual(response, { vendor: 'mysticforge', creditsBalance: 80, result: { id, kind: 'text_to_image', status: 'running',
    assets: [], raw: { creditsBalance: 80 } } });
  await called.promise;
  assert.equal(endpoint, 'https://example.test/v1/images/generations');
  assert.equal(new Headers(options?.headers).get('authorization'), 'Bearer ' + apiKey);
  assert.equal(JSON.parse(String(options?.body)).model, 'image-1');
  assert.equal(JSON.parse(String(options?.body)).prompt, '山水');
  assert.ok(options?.signal instanceof AbortSignal);
  assert.equal(server.drain.activeRequests, 0);
  assert.equal((await member.json('/teams/me')).team.credits, 80);
  assert.equal((await member.json('/tasks/pending'))[0].taskId, id);
  assert.deepEqual(await admin.json('/tasks/pending'), []);
  await admin.post('/public/tasks/result', { taskId: id }, 404);
  const pending = await member.post('/public/tasks/result', { taskId: id });
  assert.equal(pending.result.status, 'running');
  delayed.resolve(Response.json({ data: [{ b64_json: png.toString('base64') }] }));
  const completed = await member.poll(id, 'succeeded');
  assert.equal(completed.creditsBalance, 80);
  assert.equal(completed.result.assets[0].type, 'image');
  const asset = completed.result.assets[0];
  assert.equal(asset.url, prefix + '/media/' + asset.assetId);
  assert.deepEqual(readFileSync(path.join(mediaDir, asset.assetId + '.png')), png);
  assert.deepEqual(Buffer.from(await (await member.send('/media/' + asset.assetId)).arrayBuffer()), png);
  assert.equal((await admin.send('/media/' + asset.assetId)).status, 404);
  assert.equal((await member.json('/assets?projectId=' + target.id)).items[0].id, asset.assetId);
  assert.deepEqual(await member.json('/tasks/pending'), []);
  const ledger = db.prepare('SELECT * FROM credit_ledger WHERE ref_id=?').all(id);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].delta, -20);
  assert.equal(ledger[0].idempotency_key, 'canvas_task:' + id);
  assert.equal(ledger[0].note, '画布生成 · 图片生成');
  assert.ok(!JSON.stringify(completed).includes(apiKey));
});

test('跨槽位并发只放行一次付费生成，余额不足 402，失败只退一次且不泄露上游报错', async t => {
  const response = Promise.withResolvers<Response>();
  let calls = 0;
  const { db, setup, member, client, listen } = await fixture(t, async () => { calls++; return response.promise; });
  await setup(70);
  const other = client(member.cookie, (await listen()).base);
  const send = (caller: typeof other) => caller.send('/public/draw', { method: 'POST', body: JSON.stringify(imageRequest.request) });
  const sent = await Promise.all([send(member), send(other)]);
  assert.deepEqual(sent.map(res => res.status).sort(), [200, 402]);
  assert.match((await sent.find(res => !res.ok)!.json() as any).error, /积分不足/);
  const { id } = (await sent.find(res => res.ok)!.json() as any).result;
  assert.equal((await member.json('/teams/me')).team.credits, 30);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM canvas_tasks').get()!.n, 1);
  response.resolve(Response.json({ error: { message: apiKey } }, { status: 502 }));
  const failed = await other.poll(id, 'failed');
  assert.match(failed.result.raw.error, /502/);
  assert.ok(!JSON.stringify(failed).includes(apiKey));
  assert.equal(failed.creditsBalance, 100);
  assert.equal(calls, 1);
  await Promise.all([other.poll(id, 'failed'), member.poll(id, 'failed')]);
  const ledger = db.prepare('SELECT * FROM credit_ledger WHERE ref_id=? ORDER BY rowid').all(id);
  assert.deepEqual(ledger.map(row => row.delta), [-70, 70]);
  assert.equal(ledger[1].idempotency_key, 'refund:canvas_task:' + id);
  assert.equal(ledger[1].biz_type, 'refund');
  assert.equal(ledger[1].note, '画布任务失败退还积分');
});

test('模型 URL 转视频时不转发令牌，参考图按用户读取，阻止内网回源且多结果失败无半成品', async t => {
  const video = validMp4;
  const requests: { url: string; init?: RequestInit }[] = [];
  const { setup, member, admin, mediaDir } = await fixture(t, async (url, init) => {
    requests.push({ url: String(url), init });
    if (String(url).endsWith('/v1/videos/generations')) return Response.json({ data: [{ url: 'https://1.1.1.1/movie.mp4' }] });
    if (String(url) === 'https://1.1.1.1/movie.mp4') return new Response(video, { headers: { 'Content-Type': 'video/mp4' } });
    if (String(url).endsWith('/v1/images/generations')) return Response.json({ data: [
      { b64_json: png.toString('base64') }, { url: 'http://169.254.169.254/metadata' },
    ] });
    throw new Error('不应请求此地址');
  });
  const { channel } = await setup();
  await admin.post('/admin/models', { kind: 'video', providerId: channel.id, modelName: 'v1', displayLabel: '测试视频' });
  const source = await member.send('/assets/upload', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png });
  const { data } = await source.json() as any;
  const payload = { request: { kind: 'image_to_video', prompt: '视频', extras: { modelAlias: 'v1', referenceImages: [data.url] } } };
  const started = await member.post('/public/tasks', payload);
  const completed = await member.poll(started.result.id, 'succeeded');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, 'https://example.test/v1/videos/generations');
  assert.equal(JSON.parse(String(requests[0].init?.body)).image, 'data:image/png;base64,' + png.toString('base64'));
  assert.equal(new Headers(requests[1].init?.headers).has('authorization'), false);
  assert.equal(requests[1].init?.redirect, 'error');
  const output = completed.result.assets[0];
  assert.deepEqual(Buffer.from(await (await member.send('/media/' + output.assetId)).arrayBuffer()), video);
  // 跨用户引用私有参考图在扣费前直接拦截（404），绝不预扣、不创建任务、不请求上游
  await admin.post('/public/tasks', payload, 404);
  assert.equal((await admin.json('/teams/me')).team.credits, 100);
  assert.equal(requests.length, 2);
  const before = readdirSync(mediaDir);
  const bad = await member.post('/public/tasks', imageRequest);
  assert.equal((await member.poll(bad.result.id, 'failed')).creditsBalance, 100);
  assert.equal(requests.length, 3);
  assert.deepEqual(readdirSync(mediaDir), before);
});

test('自备密钥仅用于管理员已启用渠道且免扣积分，文本结果同步写入 raw.text，对话代理复用计费和超时退分', async t => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const { member, admin, db } = await fixture(t, async (url, init) => {
    calls.push({ url: String(url), init });
    if (calls.length === 4) throw new DOMException('超时', 'TimeoutError');
    return Response.json({ choices: [{ message: { content: '已生成' } }] });
  });
  const key = 'personal-test-token';
  const chat = { request: { kind: 'chat', prompt: '灵感', extras: { modelAlias: 'demo-text', baseUrl: 'http://127.0.0.1' } } };
  // 未配置任何渠道时，即使用户提供自备密钥也绝不静默发往未配置的外部默认地址
  const rejected = await member.json('/public/tasks', 'POST', chat, 400, { 'x-public-api-key': key });
  assert.equal(rejected.code, 'model_provider_not_configured');
  assert.equal(calls.length, 0);
  // 管理员配置可信渠道（即便不填平台密钥）后，用户可携自备密钥走该渠道且不重复扣积分
  const { id } = await admin.post('/admin/providers', { ...provider, baseUrl: 'https://example.test', apiKey: '' });
  await admin.post('/admin/models', { kind: 'text', providerId: id, modelName: 'demo-text', displayLabel: '文本', creditCost: 10 });
  const personalResult = await member.json('/public/tasks', 'POST', chat, 200, { 'x-public-api-key': key });
  assert.equal(personalResult.result.status, 'succeeded');
  assert.equal(personalResult.result.raw.text, '已生成');
  assert.equal(personalResult.creditsBalance, 100);
  assert.equal(calls[0].url, 'https://example.test/v1/chat/completions');
  assert.equal(new Headers(calls[0].init?.headers).get('authorization'), 'Bearer ' + key);
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM canvas_tasks').all()).includes(key));
  // 管理员补上平台密钥后，走平台通道按模型定价扣费
  await admin.post('/admin/providers', { id, ...provider, baseUrl: 'https://example.test' });
  const text = await member.post('/public/tasks', chat);
  assert.equal(text.result.status, 'succeeded');
  assert.equal(text.result.raw.text, '已生成');
  assert.equal(text.creditsBalance, 90);
  const input = { model: 'demo-text', messages: [{ role: 'user', content: '测试对话' }], temperature: 0.1, max_tokens: 20 };
  const reply = await member.post('/agents/llm/v1/chat/completions', input);
  assert.equal(reply.choices[0].message.content, '已生成');
  assert.equal(calls[2].url, 'https://example.test/v1/chat/completions');
  assert.deepEqual(JSON.parse(String(calls[2].init?.body)).messages, input.messages);
  assert.equal((await member.json('/teams/me')).team.credits, 80);
  const timedOut = await member.post('/public/tasks', chat, 502);
  assert.match(timedOut.error, /超时|未返回可用结果|稍后重试/);
  assert.equal((await member.json('/teams/me')).team.credits, 80);
});

test('切换排空不等待上游，旧槽位只结算自己的任务，取消后迟到响应不会二次结算', { timeout: 5000 }, async t => {
  const waiting = Promise.withResolvers<Response>();
  const signals: AbortSignal[] = [];
  const { server, member, setup, client, listen } = await fixture(t, async (_url, options) => {
    signals.push(options!.signal!);
    return (await waiting.promise).clone();
  });
  await setup(30);
  const first = await member.post('/public/tasks', imageRequest);
  const next = await listen();
  const other = client(member.cookie, next.base);
  const second = await other.post('/public/tasks', imageRequest);
  await t.waitFor(() => assert.equal(signals.length, 2));
  await server.shutdown();
  assert.equal(signals[0].aborted, true);
  assert.equal(signals[1].aborted, false);
  const cancelled = await other.poll(first.result.id, 'failed');
  assert.equal(cancelled.creditsBalance, 70);
  assert.equal((await other.json('/tasks/pending'))[0].taskId, second.result.id);
  waiting.resolve(Response.json({ data: [{ b64_json: png.toString('base64') }] }));
  await other.poll(second.result.id, 'succeeded');
  assert.equal((await other.poll(first.result.id, 'failed')).creditsBalance, 70);
  assert.equal(next.server.db.prepare("SELECT COUNT(*) AS n FROM credit_ledger WHERE biz_type='refund'").get()!.n, 1);
});

test('外围接口按约定返回空结构，不写入画布或任务数据', async t => {
  const { member, admin, db } = await fixture(t);
  const [target] = await member.json('/projects');
  for (const [method, path, expected] of [
    ['POST', '/activity/ping', { ok: true }],
    ['GET', '/account/notifications', { items: [], unreadCount: 0 }],
    ['GET', '/ai/prompt-samples', { samples: [] }],
    ['GET', '/ai/node-presets', { items: [] }],
    ['GET', '/agents/capability-bay', { skills: [], workflows: [], builtIns: [] }],
    ['GET', '/tasks/inbox', { items: [], unreadCount: 0 }],
    ['GET', '/users/me/generation-prefs', {}],
    ['PUT', '/users/me/generation-prefs', {}],
    ['GET', '/director-personas', []],
    ['GET', '/assets/books', []],
    ['GET', '/executions', []],
    ['GET', '/executions/history', { items: [], nextCursor: null }],
    ['GET', '/assets/character-library/characters', { characters: [], total: 0, syncState: null }],
    ['GET', '/projects/' + target.id + '/director-persona', { persona: null }],
    ['POST', '/projects/' + target.id + '/cover-meta', { ok: true }],
  ] as const) {
    assert.deepEqual(await member.json(path, method), expected);
    if (path.startsWith('/projects/')) await admin.json(path, method, undefined, 404);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM canvas_tasks').get()!.n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM canvas_flows').get()!.n, 0);
});

test('画布独立入口、同源框架策略和归档资源回退仅限画布路径', async t => {
  const { webDistDir, archivedAssetsDir, base, dataDir } = await fixture(t);
  const live = path.join(webDistDir, 'tap-canvas');
  const archived = path.join(archivedAssetsDir, 'tap-canvas');
  mkdirSync(path.join(live, 'assets'), { recursive: true });
  mkdirSync(path.join(archived, 'assets'), { recursive: true });
  writeFileSync(path.join(webDistDir, 'index.html'), '主站');
  writeFileSync(path.join(live, 'index.html'), '画布');
  writeFileSync(path.join(live, 'assets', 'app-12345678.js'), '新版本');
  writeFileSync(path.join(live, 'assets', 'extra.js'), '非哈希文件');
  writeFileSync(path.join(live, 'assets-manifest.json'), JSON.stringify({ hashedAssets: ['app-12345678.js'] }));
  writeFileSync(path.join(archived, 'assets', 'app-12345678.js'), '历史副本');
  writeFileSync(path.join(archived, 'assets', 'older-87654321.js'), '旧版本');
  writeFileSync(path.join(archived, 'older-11223344.css'), '旧样式');
  writeFileSync(path.join(dataDir, 'private.js'), '不可访问');
  symlinkSync(path.join(dataDir, 'private.js'), path.join(archived, 'escape.js'));
  for (const url of ['/tap-canvas', '/tap-canvas/', '/tap-canvas/index.html', '/tap-canvas/project/123']) {
    const response = await fetch(base + url);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), '画布');
    assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.match(response.headers.get('cache-control')!, /no-store/);
    for (const policy of ["frame-ancestors 'self'", "script-src 'self' 'unsafe-inline'", "worker-src 'self' blob:",
      "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "media-src 'self' data: blob:"]) {
      assert.ok(response.headers.get('content-security-policy')?.includes(policy));
    }
  }
  for (const [file, content] of [['app-12345678.js', '新版本'], ['older-87654321.js', '旧版本'], ['older-11223344.css', '旧样式']]) {
    const response = await fetch(base + '/tap-canvas/assets/' + file);
    assert.equal(await response.text(), content);
    assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.match(response.headers.get('content-security-policy')!, /frame-ancestors 'self'/);
  }
  const unhashed = await fetch(base + '/tap-canvas/assets/extra.js');
  assert.equal(await unhashed.text(), '非哈希文件');
  assert.equal(unhashed.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
  assert.equal((await fetch(base + '/tap-canvas/assets/missing')).status, 404);
  assert.equal((await fetch(base + '/tap-canvas/assets/escape.js')).status, 403);
  for (const route of ['/', '/tap-canvas-lookalike', '/api/tapcanvas/auth/session']) {
    const main = await fetch(base + route);
    assert.equal(main.headers.get('x-frame-options'), 'DENY');
    assert.match(main.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
    if (route !== '/api/tapcanvas/auth/session') assert.equal(await main.text(), '主站');
  }
});

test('任务插入失败时回滚预扣和流水，超时上游即使忽略取消信号也仅退还一次', async t => {
  const deferred = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const { setup, db, member } = await fixture(t, async () => {
    started.resolve();
    return deferred.promise;
  });
  await setup();
  const log = t.mock.method(console, 'error', () => {});
  db.exec("CREATE TRIGGER reject_task BEFORE INSERT ON canvas_tasks BEGIN SELECT RAISE(ABORT,'模拟任务表写入失败'); END");
  await member.post('/public/tasks', imageRequest, 500);
  assert.equal(log.mock.callCount(), 1);
  db.exec('DROP TRIGGER reject_task');
  assert.equal((await member.json('/teams/me')).team.credits, 100);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM credit_ledger WHERE biz_type='consume'").get()!.n, 0);
  const clock = new AbortController();
  const timeout = AbortSignal.timeout;
  let observedTimeout = false;
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    if (ms !== 180_000) return timeout(ms);
    observedTimeout = true;
    return clock.signal;
  });
  const { result } = await member.post('/public/tasks', imageRequest);
  await started.promise;
  assert.equal(observedTimeout, true);
  clock.abort();
  const failed = await member.poll(result.id, 'failed');
  assert.equal(failed.creditsBalance, 100);
  assert.match(failed.result.raw.error, /180 秒/);
  deferred.resolve(Response.json({ data: [{ b64_json: png.toString('base64') }] }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await member.poll(result.id, 'failed')).creditsBalance, 100);
  assert.deepEqual((await member.json('/assets')).items, []);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM credit_ledger WHERE biz_type='refund'").get()!.n, 1);
});

test('没有 Content-Length 时按实际字节限制 100 MB，超限回收临时文件', async t => {
  const { base, member, mediaDir, db } = await fixture(t);
  const upload = request(base + prefix + '/assets/upload', { method: 'POST', headers: {
    'Content-Type': 'video/mp4', Cookie: member.cookie, Connection: 'close',
  } });
  const result = once(upload, 'response');
  const block = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < 100; i++) {
    if (!upload.write(block)) await once(upload, 'drain');
  }
  upload.end('x');
  const [response] = await result;
  assert.equal(response.statusCode, 413);
  response.resume();
  assert.deepEqual(readdirSync(mediaDir), []);
  assert.equal(db.prepare('SELECT count(*) AS n FROM canvas_media').get()!.n, 0);
});

test('旧版画布多节点无损迁移并自动留档，后续编辑与清空绝不覆盖原 projects.canvas_json，纯剧本项不混入画布项目列表', async t => {
  const { base, member, db } = await fixture(t);
  // 1. 创建一个纯剧本工坊项目和一个含真实旧版节点数据的画布项目
  const studioRes = await fetch(base + '/api/projects', {
    method: 'POST',
    headers: { cookie: member.cookie },
    body: JSON.stringify({ name: '剧本工坊A', kind: 'studio', description: '纯剧本' }),
  });
  assert.equal(studioRes.status, 201);
  const { project: studioProj } = await studioRes.json() as any;

  const legacyCanvas = {
    viewport: { x: 42, y: -18, zoom: 1.25 },
    nodes: [
      { id: 'leg-1', type: 'script', title: '第一幕雨夜', content: '霓虹雨巷里的重逢', x: 120, y: 90 },
      { id: 'leg-2', type: 'visual', title: '特写分镜', content: '青蓝冷暖光影特写', x: 520, y: 160 },
    ],
  };
  const canvasRes = await fetch(base + '/api/projects', {
    method: 'POST',
    headers: { cookie: member.cookie },
    body: JSON.stringify({ name: '旧版画布项目', kind: 'canvas', description: '简介', canvasData: legacyCanvas }),
  });
  assert.equal(canvasRes.status, 201);
  const { project: legacyProj } = await canvasRes.json() as any;

  // 2. 画布项目列表应包含旧版画布项目，不包含纯剧本项目
  const projectList = await member.json('/projects');
  assert.ok(projectList.some((p: any) => p.id === legacyProj.id));
  assert.ok(!projectList.some((p: any) => p.id === studioProj.id));

  // 3. 首次打开旧版画布项目时无损迁移全部节点、坐标与视口，并立即留存初始版本快照
  const [migrated] = await member.json('/flows?projectId=' + legacyProj.id);
  assert.deepEqual(migrated.data.viewport, legacyCanvas.viewport);
  assert.equal(migrated.data.nodes.length, 2);
  assert.equal(migrated.data.nodes[0].data.label, '第一幕雨夜');
  assert.equal(migrated.data.nodes[0].data.prompt, '霓虹雨巷里的重逢');
  assert.deepEqual(migrated.data.nodes[0].position, { x: 120, y: 90 });
  assert.equal(migrated.data.nodes[1].data.kind, 'image');
  assert.equal(migrated.data.nodes[1].data.label, '特写分镜');
  const initialVersions = await member.json('/flows/' + migrated.id + '/versions');
  assert.equal(initialVersions.length, 1);

  // 4. 在新画布清空节点并保存后，主站原 projects.canvas_json 必须完好无损
  await member.post('/flows', {
    id: migrated.id,
    name: migrated.name,
    data: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
    expectedRevision: migrated.canvasRevision,
  });
  const storedRaw = String(db.prepare('SELECT canvas_json FROM projects WHERE id=?').get(legacyProj.id)!.canvas_json);
  assert.deepEqual(JSON.parse(storedRaw), legacyCanvas);
});

test('缺失或过期的 expectedRevision 严格阻断更新、快照和回滚，回滚前自动生成备份快照', async t => {
  const { member } = await fixture(t);
  const [flow] = await member.json('/flows');
  const v1Data = { nodes: [{ id: 'n1', type: 'taskNode', data: { prompt: '初稿' } }], edges: [], viewport: null };
  const v2Data = { nodes: [{ id: 'n2', type: 'taskNode', data: { prompt: '二稿' } }], edges: [], viewport: null };

  // 缺 expectedRevision -> 400；过期 expectedRevision -> 409
  await member.post('/flows', { id: flow.id, data: v1Data }, 400);
  const r2 = await member.post('/flows', { id: flow.id, data: v1Data, expectedRevision: 1 });
  assert.equal(r2.canvasRevision, 2);
  await member.post('/flows/' + flow.id + '/versions', { name: '无版本号' }, 400);
  await member.post('/flows/' + flow.id + '/versions', { name: '过期版本号', expectedRevision: 1 }, 409);
  const snap = await member.post('/flows/' + flow.id + '/versions', { name: '初稿快照', expectedRevision: 2 });

  const r3 = await member.post('/flows', { id: flow.id, data: v2Data, expectedRevision: 2 });
  assert.equal(r3.canvasRevision, 3);
  await member.post('/flows/' + flow.id + '/rollback', { versionId: snap.id }, 400);
  await member.post('/flows/' + flow.id + '/rollback', { versionId: snap.id, expectedRevision: 2 }, 409);

  const rolled = await member.post('/flows/' + flow.id + '/rollback', { versionId: snap.id, expectedRevision: 3 });
  assert.equal(rolled.canvasRevision, 4);
  assert.deepEqual(rolled.data, v1Data);
  const history = await member.json('/flows/' + flow.id + '/versions');
  assert.ok(history.some((v: any) => String(v.name).includes('回滚前备份')), '回滚前必须自动备份当前状态');
});

test('任务幂等键防重扣、文本代理同步传 systemPrompt、输入前置校验与魔数防伪、素材归属与渠道改地址防泄密', async t => {
  const seenPayloads: Array<{ url: string; body: any }> = [];
  let imageMode: 'valid' | 'fake_text' = 'valid';
  const { admin, member, mediaDir } = await fixture(t, async (url, init) => {
    const parsed = init?.body ? JSON.parse(String(init.body)) : {};
    seenPayloads.push({ url: String(url), body: parsed });
    if (String(url).endsWith('/v1/chat/completions')) {
      return Response.json({ choices: [{ message: { content: '润色完成' } }] });
    }
    if (String(url).endsWith('/v1/videos/generations')) {
      return Response.json({ data: [{ b64_json: validMp4.toString('base64') }] });
    }
    if (String(url).endsWith('/v1/images/generations')) {
      if (imageMode === 'fake_text') {
        return Response.json({ data: [{ b64_json: Buffer.from('not-a-real-image', 'utf8').toString('base64') }] });
      }
      return Response.json({ data: [{ b64_json: png.toString('base64') }] });
    }
    throw new Error('意外上游地址: ' + url);
  });

  // 1. 协议与模型类型严格限制：拒绝未实现的 anthropic 协议与 audio 模型类型
  await admin.post('/admin/providers', { ...provider, protocol: 'anthropic' }, 400);
  const { channel } = await (async () => {
    const c = await admin.post('/admin/providers', provider);
    await admin.post('/admin/models', { kind: 'audio', providerId: c.id, modelName: 'tts-1', displayLabel: '音频' }, 400);
    await admin.post('/admin/models', { ...model, providerId: c.id, creditCost: 15 });
    await admin.post('/admin/models', { kind: 'text', providerId: c.id, modelName: 'txt-1', requestModelKey: 'txt-key', displayLabel: '文本', creditCost: 5 });
    await admin.post('/admin/models', { kind: 'video', providerId: c.id, modelName: 'vid-1', requestModelKey: 'vid-key', displayLabel: '视频', creditCost: 20 });
    return { channel: c };
  })();

  // 2. B15：改渠道 baseUrl 且密钥留空必须 400 拦截，防止旧密钥外泄至新地址
  await admin.post('/admin/providers', { id: channel.id, name: channel.name, protocol: 'openai', baseUrl: 'https://evil.test/v1', apiKey: '' }, 400);

  // 3. B09：相同 X-Idempotency-Key 重试只建单任务、只扣一次积分
  const [proj] = await member.json('/projects');
  const idempKey = 'idem-image-001';
  const genReq = {
    request: {
      kind: 'text_to_image',
      prompt: '雨夜霓虹',
      extras: {
        modelKey: model.requestModelKey,
        generationContext: { projectId: proj.id, ownerNodeId: 'node-abc' },
      },
    },
  };
  const firstRun = await member.json('/public/tasks', 'POST', genReq, 200, { 'X-Idempotency-Key': idempKey });
  const secondRun = await member.json('/public/tasks', 'POST', genReq, 200, { 'X-Idempotency-Key': idempKey });
  assert.equal(secondRun.result.id, firstRun.result.id);
  const doneImg = await member.poll(firstRun.result.id, 'succeeded');
  assert.equal(doneImg.creditsBalance, 85);

  // 4. B13：generationContext 归属项目与 ownerNodeId 落库，冲突 projectId 拒绝，kind=generation/upload 筛选生效
  await member.post('/public/tasks', {
    projectId: 'other-id',
    request: { kind: 'text_to_image', prompt: '冲突', extras: { modelKey: model.requestModelKey, generationContext: { projectId: proj.id } } },
  }, 400);
  const genAssets = await member.json('/assets?projectId=' + proj.id + '&kind=generation');
  assert.equal(genAssets.items.length, 1);
  assert.equal(genAssets.items[0].data.kind, 'generation');
  assert.equal(genAssets.items[0].data.ownerNodeId, 'node-abc');
  assert.equal(genAssets.items[0].data.imageUrl, doneImg.result.assets[0].url);
  assert.equal((await member.json('/assets?projectId=' + proj.id + '&kind=upload')).items.length, 0);

  // 5. B10：prompt_refine 与 /public/agents/chat 透传 systemPrompt 并同步返回 raw.text
  const refined = await member.post('/public/tasks', {
    request: { kind: 'prompt_refine', prompt: '古城', systemPrompt: '只输出中文导演提示词', extras: { modelKey: 'txt-key' } },
  });
  assert.equal(refined.result.status, 'succeeded');
  assert.equal(refined.result.raw.text, '润色完成');
  const chatReqPayload = seenPayloads.find(p => p.url.endsWith('/v1/chat/completions'))!.body;
  assert.equal(chatReqPayload.messages[0].role, 'system');
  assert.equal(chatReqPayload.messages[0].content, '只输出中文导演提示词');

  const agentReply = await member.post('/public/agents/chat', {
    prompt: '帮我拆解镜头',
    systemPrompt: '你是分镜导演',
    modelKey: 'txt-key',
  });
  assert.equal(agentReply.text, '润色完成');
  assert.equal(agentReply.result.raw.text, '润色完成');

  // 6. B11：image_edit / image_remove_bg / image_to_video 缺原图在扣费前直接 400 拦截；视频透传首尾帧与参数
  const beforeCredits = (await member.json('/teams/me')).team.credits;
  await member.post('/public/tasks', { request: { kind: 'image_edit', prompt: '换天', extras: { modelKey: model.requestModelKey } } }, 400);
  await member.post('/public/tasks', { request: { kind: 'image_remove_bg', prompt: '抠图', extras: { modelKey: model.requestModelKey } } }, 400);
  await member.post('/public/tasks', { request: { kind: 'image_to_video', prompt: '动起来', extras: { modelKey: 'vid-key' } } }, 400);
  assert.equal((await member.json('/teams/me')).team.credits, beforeCredits);

  const up = await member.send('/assets/upload?projectId=' + proj.id, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png });
  const uploadedAsset = await up.json() as any;
  const vidStart = await member.post('/public/tasks', {
    request: {
      kind: 'image_to_video',
      prompt: '镜头推进',
      extras: {
        modelKey: 'vid-key',
        firstFrameAssetId: uploadedAsset.id,
        lastFrameUrl: uploadedAsset.data.url,
        durationSeconds: 8,
        aspectRatio: '16:9',
        resolution: '1080p',
      },
    },
  });
  await member.poll(vidStart.result.id, 'succeeded');
  const videoUpstream = seenPayloads.find(p => p.url.endsWith('/v1/videos/generations'))!.body;
  assert.equal(videoUpstream.duration, 8);
  assert.equal(videoUpstream.aspect_ratio, '16:9');
  assert.equal(videoUpstream.resolution, '1080p');
  assert.ok(String(videoUpstream.first_frame_image).startsWith('data:image/png;base64,'));
  assert.ok(String(videoUpstream.last_frame_image).startsWith('data:image/png;base64,'));

  // 7. B12：伪造文本 b64_json 生成物必须被魔数校验拒绝，不留文件并退还积分
  imageMode = 'fake_text';
  const beforeFakeCredits = (await member.json('/teams/me')).team.credits;
  const filesBefore = readdirSync(mediaDir).length;
  const fakeTask = await member.post('/public/tasks', {
    request: { kind: 'text_to_image', prompt: '假图', extras: { modelKey: model.requestModelKey } },
  });
  const fakeDone = await member.poll(fakeTask.result.id, 'failed');
  assert.equal(fakeDone.creditsBalance, beforeFakeCredits);
  assert.equal(readdirSync(mediaDir).length, filesBefore);

  // 8. B14：个人素材夹/编辑/删除、公共项目与执行统计等前端高频端点无 404
  assert.deepEqual(await member.json('/materials/folders'), []);
  assert.deepEqual(await member.json('/projects/public'), []);
  assert.deepEqual(await member.json('/executions/metrics'), { total: 0, succeeded: 0, failed: 0, running: 0, avgDurationMs: 0 });
  await member.post('/executions/run', {}, 400);
  const { asset: mat } = await member.post('/materials/assets', { name: '原素材', kind: 'text', initialData: { content: 'A' } });
  const updatedMat = await member.json('/materials/assets/' + mat.id, 'PUT', { name: '新素材', data: { content: 'B' } });
  assert.equal(updatedMat.name, '新素材');
  await member.json('/materials/assets/' + mat.id, 'DELETE');
  assert.ok(!(await member.json('/materials/assets')).some((item: any) => item.id === mat.id));
});

test('第 2 轮复审回归：旧表升级幂等、流式对话前置拦截、自备密钥必填模型、绝对地址归属、参数/损坏媒体校验、原地素材更新与实时节点计数', async t => {
  // 1. B09：无 client_task_key 列的旧版 canvas_tasks 表升级幂等且保留存量行
  const legacyDir = mkdtempSync(path.join(tmpdir(), 'mf-legacy-db-'));
  t.after(() => rmSync(legacyDir, { recursive: true, force: true }));
  const legacyDbPath = path.join(legacyDir, 'legacy.db');
  const rawDb = new DatabaseSync(legacyDbPath);
  rawDb.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, phone TEXT UNIQUE NOT NULL, nickname TEXT NOT NULL, role TEXT NOT NULL, password_hash TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO users VALUES ('u1','13900000001','旧用户','member',NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
    CREATE TABLE canvas_tasks (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      project_id TEXT, kind TEXT NOT NULL, model_key TEXT NOT NULL, prompt TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL, credit_cost INTEGER NOT NULL DEFAULT 0, result_json TEXT, error_message TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    INSERT INTO canvas_tasks VALUES ('old-task-1','u1',NULL,'chat','txt','hi','succeeded',5,'{}',NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
  `);
  rawDb.close();
  const upgraded1 = openDatabase({ dbPath: legacyDbPath });
  assert.equal((upgraded1.prepare('SELECT count(*) AS n FROM canvas_tasks WHERE id=?').get('old-task-1') as any).n, 1);
  upgraded1.close();
  const upgraded2 = openDatabase({ dbPath: legacyDbPath });
  const cols = upgraded2.prepare('PRAGMA table_info(canvas_tasks)').all() as Array<{ name: string }>;
  assert.ok(cols.some(c => c.name === 'client_task_key'));
  upgraded2.close();

  // 2. 启动带模拟上游的服务验证 B08/B10/B11/B12/B13/B14/B01
  const upstreamCalls: Array<{ url: string; body: any; auth: string | null }> = [];
  let badMediaKind: 'ok' | 'png8' | 'gif_text' | 'mp4_12' = 'ok';
  const { base, admin, member, mediaDir } = await fixture(t, async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const auth = new Headers(init?.headers).get('authorization');
    upstreamCalls.push({ url: String(url), body, auth });
    if (String(url).endsWith('/v1/chat/completions')) {
      return Response.json({ choices: [{ message: { content: '对话完成' } }] });
    }
    if (String(url).endsWith('/v1/videos/generations')) {
      if (badMediaKind === 'mp4_12') {
        return Response.json({ data: [{ b64_json: Buffer.from('\x00\x00\x00\x18ftypisom', 'latin1').toString('base64') }] });
      }
      return Response.json({ data: [{ b64_json: validMp4.toString('base64') }] });
    }
    if (String(url).endsWith('/v1/images/generations')) {
      if (badMediaKind === 'png8') {
        return Response.json({ data: [{ b64_json: Buffer.from('\x89PNG\r\n\x1a\n', 'latin1').toString('base64') }] });
      }
      if (badMediaKind === 'gif_text') {
        return Response.json({ data: [{ b64_json: Buffer.from('GIF89ahello-not-a-real-gif', 'latin1').toString('base64') }] });
      }
      return Response.json({ data: [{ b64_json: png.toString('base64') }] });
    }
    throw new Error('unexpected url: ' + url);
  });
  const ch = await admin.post('/admin/providers', provider);
  await admin.post('/admin/models', { kind: 'text', providerId: ch.id, modelName: 'txt-1', requestModelKey: 'txt-key', displayLabel: '文本', creditCost: 5 });
  await admin.post('/admin/models', { ...model, providerId: ch.id, creditCost: 10 });
  await admin.post('/admin/models', { kind: 'video', providerId: ch.id, modelName: 'vid-1', requestModelKey: 'vid-key', displayLabel: '视频', creditCost: 15 });

  // B10：流式对话必须前置 400 拒绝且 0 扣费 0 上游请求；相同 clientPendingId 幂等只扣 1 次
  const streamRej = await member.post('/public/agents/chat', { prompt: '流式', modelKey: 'txt-key', stream: true, clientPendingId: 'turn-s1' }, 400);
  assert.equal(streamRej.code, 'stream_not_supported');
  assert.equal(upstreamCalls.length, 0);
  assert.equal((await member.json('/teams/me')).team.credits, 100);
  const chat1 = await member.post('/public/agents/chat', { prompt: '同步', modelKey: 'txt-key', clientPendingId: 'turn-1' });
  const chat2 = await member.post('/public/agents/chat', { prompt: '同步', modelKey: 'txt-key', clientPendingId: 'turn-1' });
  assert.equal(chat2.result.id, chat1.result.id);
  assert.equal((await member.json('/teams/me')).team.credits, 95);

  // B08：自备密钥必须显式指定模型；对话与代理带自备密钥均免扣积分，llm-proxy 返回 creditsBalance
  await member.json('/public/tasks', 'POST', { request: { kind: 'prompt_refine', prompt: '未选模型' } }, 400, { 'x-public-api-key': 'user-key-1' });
  const chatPersonal = await member.json('/public/agents/chat', 'POST', { prompt: '自备密钥对话', modelKey: 'txt-key' }, 200, { 'x-public-api-key': 'user-key-1' });
  assert.equal(chatPersonal.creditsBalance, 95);
  const llmPersonal = await member.json('/agents/llm/v1/chat/completions', 'POST', {
    model: 'txt-key',
    messages: [{ role: 'user', content: 'hi' }],
  }, 200, { 'x-public-api-key': 'user-key-1' });
  assert.equal(llmPersonal.creditsBalance, 95);
  assert.equal(upstreamCalls[upstreamCalls.length - 1].auth, 'Bearer user-key-1');

  // B11：完整绝对地址指向他人私有媒体必须 404 拦在扣费前；非法视频时长/画幅/分辨率 400；图片 imageSize/imageResolution 与视频 size+resolution 透传
  const adminUpload = await admin.send('/assets/upload', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png });
  const adminMediaUrl = (await adminUpload.json() as any).data.url;
  const fullForeignUrl = base + adminMediaUrl;
  await member.post('/public/tasks', {
    request: { kind: 'image_edit', prompt: '跨号绝对地址', extras: { modelKey: model.requestModelKey, referenceImages: [fullForeignUrl] } },
  }, 404);
  await member.post('/public/tasks', {
    request: { kind: 'text_to_video', prompt: '负时长', extras: { modelKey: 'vid-key', durationSeconds: -3 } },
  }, 400);
  await member.post('/public/tasks', {
    request: { kind: 'text_to_video', prompt: '坏画幅', extras: { modelKey: 'vid-key', aspectRatio: 'wide' } },
  }, 400);
  await member.post('/public/tasks', {
    request: { kind: 'text_to_video', prompt: '坏分辨率', extras: { modelKey: 'vid-key', resolution: '9999z' } },
  }, 400);
  assert.equal((await member.json('/teams/me')).team.credits, 95);

  const imgSpecTask = await member.post('/public/tasks', {
    request: { kind: 'text_to_image', prompt: '规格图', extras: { modelKey: model.requestModelKey, imageSize: '2K', imageResolution: '1080p', aspectRatio: '16:9' } },
  });
  await member.poll(imgSpecTask.result.id, 'succeeded');
  const imgSent = upstreamCalls.find(c => c.url.endsWith('/v1/images/generations'))!.body;
  assert.equal(imgSent.size, '2K');
  assert.equal(imgSent.resolution, '1080p');
  assert.equal(imgSent.aspect_ratio, '16:9');

  const vidSpecTask = await member.post('/public/tasks', {
    request: { kind: 'text_to_video', prompt: '规格视频', extras: { modelKey: 'vid-key', durationSeconds: 5, size: '1280x720', resolution: '720p', aspectRatio: '16:9' } },
  });
  await member.poll(vidSpecTask.result.id, 'succeeded');
  const vidSent = upstreamCalls.find(c => c.url.endsWith('/v1/videos/generations'))!.body;
  assert.equal(vidSent.size, '1280x720');
  assert.equal(vidSent.resolution, '720p');

  // B12：仅带魔数头的损坏 PNG(8B)、GIF89a+文本、截断 MP4(12B) 必须全部拒绝并退分，零文件残留
  for (const [mode, reqBody] of [
    ['png8', { request: { kind: 'text_to_image', prompt: '截断png', extras: { modelKey: model.requestModelKey } } }],
    ['gif_text', { request: { kind: 'text_to_image', prompt: '假gif', extras: { modelKey: model.requestModelKey } } }],
    ['mp4_12', { request: { kind: 'text_to_video', prompt: '截断mp4', extras: { modelKey: 'vid-key' } } }],
  ] as const) {
    badMediaKind = mode;
    const beforeBal = (await member.json('/teams/me')).team.credits;
    const beforeFiles = readdirSync(mediaDir).length;
    const tBad = await member.post('/public/tasks', reqBody);
    const doneBad = await member.poll(tBad.result.id, 'failed');
    assert.equal(doneBad.creditsBalance, beforeBal, `损坏媒体 ${mode} 必须退还全部积分`);
    assert.equal(readdirSync(mediaDir).length, beforeFiles, `损坏媒体 ${mode} 不得残留文件`);
  }
  badMediaKind = 'ok';

  // B13：generationContext.nodeId 与 flowId 跨项目校验 + 上传 nodeId 回读
  const projA = await member.post('/projects', { name: '项目A' });
  const projB = await member.post('/projects', { name: '项目B' });
  const [flowA] = await member.json('/flows?projectId=' + projA.id);
  const [flowB] = await member.json('/flows?projectId=' + projB.id);
  await member.post('/public/tasks', {
    request: { kind: 'text_to_image', prompt: '跨画布', extras: { modelKey: model.requestModelKey, generationContext: { projectId: projA.id, flowId: flowB.id, nodeId: 'n-1' } } },
  }, 400);
  const genNodeTask = await member.post('/public/tasks', {
    request: { kind: 'text_to_image', prompt: '节点归属', extras: { modelKey: model.requestModelKey, generationContext: { projectId: projA.id, flowId: flowA.id, nodeId: 'node-real-9' } } },
  });
  await member.poll(genNodeTask.result.id, 'succeeded');
  const projAGen = (await member.json('/assets?projectId=' + projA.id + '&kind=generation')).items[0];
  assert.equal(projAGen.data.ownerNodeId, 'node-real-9');
  assert.equal(projAGen.data.nodeId, 'node-real-9');

  const upWithNode = await member.send('/assets/upload?projectId=' + projA.id + '&ownerNodeId=up-node-7', {
    method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png,
  });
  const upAsset = await upWithNode.json() as any;
  assert.equal(upAsset.data.ownerNodeId, 'up-node-7');
  assert.equal(upAsset.data.nodeId, 'up-node-7');

  // B14：PUT 原地更新分类/正文/收藏保持原 URL 200；团队素材返回空列表；新建文件夹返回 400
  assert.deepEqual(await member.json('/teams/personal:x/materials/assets'), []);
  await member.post('/materials/folders', { name: '自定义' }, 400);
  const { asset: txtMat } = await member.post('/materials/assets', { name: '旧名', kind: 'text', initialData: { content: '正文A' } });
  const movedMat = await member.json('/materials/assets/' + txtMat.id, 'PUT', {
    name: '新名',
    kind: 'scene',
    favorite: true,
    data: { content: '正文B' },
  });
  assert.equal(movedMat.name, '新名');
  assert.equal(movedMat.kind, 'scene');
  assert.equal(movedMat.favorite, true);
  assert.equal(movedMat.latestVersion.data.content, '正文B');
  assert.equal((await member.send('/media/' + txtMat.id)).status, 200);

  // B01 建议：主站 /api/projects 返回与 canvas_flows 一致的实时 canvasNodeCount
  await member.post('/flows', {
    id: flowA.id,
    name: flowA.name,
    data: { nodes: [{ id: 'n1', type: 'taskNode', data: { prompt: '1' } }, { id: 'n2', type: 'taskNode', data: { prompt: '2' } }], edges: [], viewport: null },
    expectedRevision: flowA.canvasRevision,
  });
  const wsProjects = (await (await fetch(base + '/api/projects', { headers: { cookie: member.cookie } })).json() as any).projects;
  const wsProjA = wsProjects.find((p: any) => p.id === projA.id);
  assert.equal(wsProjA.canvasNodeCount, 2);
});
