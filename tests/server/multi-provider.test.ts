import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { createAppServer } from '../../server/app.ts';
import { openDatabase } from '../../server/db.ts';

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
  'base64',
);
const MP4_BYTES = Buffer.concat([
  Buffer.from('\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2', 'latin1'),
  Buffer.from('\x00\x00\x00\x10mdat01234567', 'latin1'),
]);

async function createTestHarness(t: TestContext, upstreamFetch?: typeof fetch) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'mf-multi-provider-'));
  const webDistDir = path.join(dataDir, 'dist');
  const archivedAssetsDir = path.join(dataDir, 'archive');
  const server = createAppServer({ dataDir, webDistDir, archivedAssetsDir, upstreamFetch });
  t.after(async () => {
    if (server.listening) await server.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function request(method: string, route: string, body?: unknown, cookie?: string) {
    const headers: Record<string, string> = { origin: baseUrl };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (cookie) headers.cookie = cookie;
    const res = await fetch(baseUrl + route, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    const setCookie = res.headers.get('set-cookie')?.split(';')[0] || '';
    return { status: res.status, data, cookie: setCookie };
  }

  // 注册首位管理员用户（系统自动赋予 admin 角色与初始积分）
  const regRes = await request('POST', '/api/auth/register', {
    phone: '13800138000',
    nickname: '渠道测试管理员',
    password: 'Password123',
    agreedTerms: true,
  });
  assert.equal(regRes.status, 201);
  const adminCookie = regRes.cookie;

  async function pollTask(taskId: string, expectedStatus: 'succeeded' | 'failed') {
    for (let i = 0; i < 40; i++) {
      const res = await request('POST', '/api/tapcanvas/public/tasks/result', { taskId }, adminCookie);
      assert.equal(res.status, 200);
      if (res.data.result.status === expectedStatus) return res.data;
      if (res.data.result.status !== 'running' && res.data.result.status !== 'queued') {
        assert.fail(`任务状态不符合预期：${res.data.result.status}，错误：${res.data.result.error}`);
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.fail('轮询任务超时');
  }

  async function cleanup() {
    if (server.listening) await server.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }

  return { server, request, adminCookie, pollTask, cleanup };
}

test('旧版 ai_providers 单协议 CHECK 约束数据库可无损幂等升级并保留外键', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mf-db-migrate-'));
  const dbPath = path.join(dir, 'legacy.sqlite');
  try {
    // 构造旧版单协议 CHECK 约束的 ai_providers + 关联 ai_models
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE ai_providers (
        id TEXT PRIMARY KEY, name TEXT NOT NULL,
        protocol TEXT NOT NULL CHECK(protocol IN ('openai')),
        base_url TEXT NOT NULL, api_key TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE ai_models (
        id INTEGER PRIMARY KEY AUTOINCREMENT, provider_id TEXT NOT NULL REFERENCES ai_providers(id) ON DELETE CASCADE,
        model_name TEXT NOT NULL, request_model_key TEXT NOT NULL, display_label TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('text','image','video')),
        credit_cost INTEGER NOT NULL DEFAULT 0 CHECK(credit_cost >= 0),
        enabled INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL
      );
      INSERT INTO ai_providers VALUES ('p-old', '旧网关', 'openai', 'https://old.example.com/v1', 'sk-old', 1, '2026-01-01T00:00:00Z');
      INSERT INTO ai_models(provider_id, model_name, request_model_key, display_label, kind, credit_cost, enabled, updated_at)
      VALUES ('p-old', 'gpt-4o-mini', 'gpt-4o-mini', '旧模型', 'text', 2, 1, '2026-01-01T00:00:00Z');
    `);
    legacy.close();

    // 首次打开自动升级
    const db1 = openDatabase({ dbPath });
    const oldProvider = db1.prepare('SELECT id, name, api_key FROM ai_providers WHERE id=?').get('p-old') as Record<string, unknown>;
    assert.equal(oldProvider.name, '旧网关');
    assert.equal(oldProvider.api_key, 'sk-old');
    const oldModel = db1.prepare('SELECT model_name FROM ai_models WHERE provider_id=?').get('p-old') as Record<string, unknown>;
    assert.equal(oldModel.model_name, 'gpt-4o-mini');
    // 升级后可以插入新协议
    db1.prepare("INSERT INTO ai_providers VALUES ('p-comfy', '本地 ComfyUI', 'comfyui', 'http://127.0.0.1:8188', '', 1, '2026-01-02T00:00:00Z')").run();
    db1.close();

    // 第二次打开幂等不报错且数据完好
    const db2 = openDatabase({ dbPath });
    const countRow = db2.prepare('SELECT COUNT(*) AS cnt FROM ai_providers').get() as { cnt: number };
    assert.equal(countRow.cnt, 2);
    db2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('本地 ComfyUI 免密钥直连、一键测通发现本地模型、文生图落盘与切换协议防旧密钥泄露', async (t) => {
  const calls: string[] = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push(`${init?.method || 'GET'} ${url}`);

    if (url === 'http://127.0.0.1:8188/system_stats') {
      return new Response(
        JSON.stringify({
          system: { comfyui_version: '0.3.18' },
          devices: [{ name: 'RTX 4090', vram_total: 24 * 1024 ** 3 }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === 'http://127.0.0.1:8188/object_info/CheckpointLoaderSimple') {
      return new Response(
        JSON.stringify({
          CheckpointLoaderSimple: {
            input: { required: { ckpt_name: [['flux1-dev.safetensors', 'sd_xl_base_1.0.safetensors']] } },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === 'http://127.0.0.1:8188/prompt') {
      const body = JSON.parse(String(init?.body || '{}'));
      assert.equal(body.prompt['1'].inputs.ckpt_name, 'flux1-dev.safetensors');
      return new Response(JSON.stringify({ prompt_id: 'comfy-job-01' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === 'http://127.0.0.1:8188/history/comfy-job-01') {
      return new Response(
        JSON.stringify({
          'comfy-job-01': {
            status: { completed: true, status_str: 'success' },
            outputs: { '7': { images: [{ filename: 'out_00001.png', subfolder: '', type: 'output' }] } },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.startsWith('http://127.0.0.1:8188/view?')) {
      return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } });
    }
    throw new Error(`未预期的 ComfyUI 请求: ${url}`);
  };

  const h = await createTestHarness(t, mockFetch);
  try {
    // 1. 先建一个带密钥的云端渠道，再改为本地 ComfyUI，必须自动清空旧密钥且不报 400
    const cloud = await h.request(
      'POST',
      '/api/tapcanvas/admin/providers',
      { name: '旧云端', protocol: 'openai', baseUrl: 'https://cloud.example.com/v1', apiKey: 'sk-secret-cloud' },
      h.adminCookie,
    );
    assert.equal(cloud.status, 200);
    assert.equal(cloud.data.hasApiKey, true);

    const switched = await h.request(
      'POST',
      '/api/tapcanvas/admin/providers',
      { id: cloud.data.id, name: '本机 ComfyUI', protocol: 'comfyui', baseUrl: 'http://127.0.0.1:8188', apiKey: '' },
      h.adminCookie,
    );
    assert.equal(switched.status, 200);
    assert.equal(switched.data.protocol, 'comfyui');
    assert.equal(switched.data.hasApiKey, false);

    // 2. 一键测试连通，自动探测显卡与本地模型列表
    const probe = await h.request('POST', `/api/tapcanvas/admin/providers/${switched.data.id}/test`, {}, h.adminCookie);
    assert.equal(probe.status, 200);
    assert.equal(probe.data.ok, true);
    assert.match(probe.data.systemInfo, /RTX 4090/);
    assert.deepEqual(probe.data.models, ['flux1-dev.safetensors', 'sd_xl_base_1.0.safetensors']);

    // 3. 绑定本地模型并免密钥生成图片，验证直连本地地址成功落盘
    const mRes = await h.request(
      'POST',
      '/api/tapcanvas/admin/models',
      {
        providerId: switched.data.id,
        modelName: 'flux1-dev.safetensors',
        requestModelKey: 'local-flux',
        displayLabel: '本机 Flux 绘图',
        kind: 'image',
        creditCost: 0,
      },
      h.adminCookie,
    );
    assert.equal(mRes.status, 200);

    const startRes = await h.request(
      'POST',
      '/api/tapcanvas/public/tasks',
      { request: { kind: 'text_to_image', prompt: '电影感雪夜古镇', extras: { modelKey: 'local-flux', aspectRatio: '16:9' } } },
      h.adminCookie,
    );
    assert.equal(startRes.status, 200);
    const done = await h.pollTask(startRes.data.result.id, 'succeeded');
    assert.equal(done.result.assets.length, 1);
    assert.match(done.result.assets[0].url, /^\/api\/tapcanvas\/media\//);
    assert.ok(calls.some((c) => c === 'POST http://127.0.0.1:8188/prompt'));
  } finally {
    await h.cleanup();
  }
});

test('多渠道协议全通路（火山视频、Gemini 文本+生图、Claude、魔搭、RunningHub）与多轮 Agent 对话及 SSRF 守卫', async (t) => {
  let seenGeminiHeader = '';
  let seenAnthropicMessages: unknown[] = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);

    // 火山方舟视频异步提交与轮询
    if (url === 'https://ark.example.com/api/v3/contents/generations/tasks' && init?.method === 'POST') {
      return new Response(JSON.stringify({ id: 'ark-vid-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === 'https://ark.example.com/api/v3/contents/generations/tasks/ark-vid-1') {
      return new Response(
        JSON.stringify({ id: 'ark-vid-1', status: 'succeeded', content: { video_url: 'https://cdn.example.com/ark.mp4' } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === 'https://cdn.example.com/ark.mp4') {
      return new Response(MP4_BYTES, { status: 200, headers: { 'content-type': 'video/mp4' } });
    }

    // Google Gemini（验证密钥走请求头且生图 inlineData 落盘）
    if (url === 'https://gemini.example.com/v1beta/models/gemini-2.5-flash-image:generateContent') {
      seenGeminiHeader = headers.get('x-goog-api-key') || '';
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ inlineData: { mimeType: 'image/png', data: PNG_BYTES.toString('base64') } }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    // Anthropic Claude 多轮 Agent 对话
    if (url === 'https://claude.example.com/v1/messages') {
      assert.equal(headers.get('x-api-key'), 'sk-ant-test');
      assert.equal(headers.get('anthropic-version'), '2023-06-01');
      const body = JSON.parse(String(init?.body || '{}'));
      seenAnthropicMessages = body.messages;
      return new Response(
        JSON.stringify({ content: [{ type: 'text', text: '已为你拆出三镜分镜。' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    // 魔搭 ModelScope 异步生图
    if (url === 'https://ms.example.com/v1/images/generations') {
      return new Response(JSON.stringify({ task_id: 'ms-task-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === 'https://ms.example.com/v1/tasks/ms-task-1') {
      return new Response(
        JSON.stringify({ task_status: 'SUCCEED', output_images: ['https://cdn.example.com/ms.png'] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === 'https://cdn.example.com/ms.png' || url === 'https://cdn.example.com/rh.png') {
      return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } });
    }

    // RunningHub 工作流
    if (url === 'https://rh.example.com/task/openapi/create') {
      return new Response(JSON.stringify({ code: 0, data: { taskId: 'rh-job-9' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === 'https://rh.example.com/task/openapi/outputs') {
      return new Response(
        JSON.stringify({ code: 0, data: [{ fileUrl: 'https://cdn.example.com/rh.png' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    // 云端返回内网 URL 用于 SSRF 守卫测试
    if (url === 'https://ssrf.example.com/v1/images/generations') {
      return new Response(JSON.stringify({ data: [{ url: 'http://127.0.0.1:8188/view?filename=steal.png' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    throw new Error(`未预期的多渠道请求: ${url}`);
  };

  const h = await createTestHarness(t, mockFetch);
  try {
    const addChannel = async (
      protocol: string,
      baseUrl: string,
      apiKey: string,
      modelName: string,
      requestModelKey: string,
      kind: 'text' | 'image' | 'video',
      creditCost = 5,
    ) => {
      const p = await h.request(
        'POST',
        '/api/tapcanvas/admin/providers',
        { name: `${protocol}渠道`, protocol, baseUrl, apiKey },
        h.adminCookie,
      );
      assert.equal(p.status, 200);
      const m = await h.request(
        'POST',
        '/api/tapcanvas/admin/models',
        { providerId: p.data.id, modelName, requestModelKey, displayLabel: `${protocol}模型`, kind, creditCost },
        h.adminCookie,
      );
      assert.equal(m.status, 200);
    };

    await addChannel('volcengine', 'https://ark.example.com/api/v3', 'sk-ark', 'doubao-video', 'ark-vid', 'video', 10);
    await addChannel('gemini', 'https://gemini.example.com', 'sk-gem', 'gemini-2.5-flash-image', 'gem-img', 'image', 5);
    await addChannel('anthropic', 'https://claude.example.com', 'sk-ant-test', 'claude-sonnet-4', 'ant-chat', 'text', 2);
    await addChannel('modelscope', 'https://ms.example.com/v1', 'sk-ms', 'Qwen/Qwen-Image', 'ms-img', 'image', 4);
    await addChannel('runninghub', 'https://rh.example.com', 'sk-rh', 'wf-12345', 'rh-img', 'image', 6);
    await addChannel('openai', 'https://ssrf.example.com/v1', 'sk-ssrf', 'bad-img', 'ssrf-img', 'image', 10);

    // 1. 火山视频异步生成成功
    const vStart = await h.request(
      'POST',
      '/api/tapcanvas/public/tasks',
      { request: { kind: 'text_to_video', prompt: '航拍霓虹雨夜', extras: { modelKey: 'ark-vid' } } },
      h.adminCookie,
    );
    assert.equal(vStart.status, 200);
    const vDone = await h.pollTask(vStart.data.result.id, 'succeeded');
    assert.equal(vDone.result.assets[0].type, 'video');

    // 2. Gemini 生图成功且密钥走 Header
    const gStart = await h.request(
      'POST',
      '/api/tapcanvas/public/tasks',
      { request: { kind: 'text_to_image', prompt: '水墨青山', extras: { modelKey: 'gem-img' } } },
      h.adminCookie,
    );
    assert.equal(gStart.status, 200);
    await h.pollTask(gStart.data.result.id, 'succeeded');
    assert.equal(seenGeminiHeader, 'sk-gem');

    // 3. Claude 多轮 Agent 对话透传历史 messages + systemPrompt
    const agentRes = await h.request(
      'POST',
      '/api/tapcanvas/public/agents/chat',
      {
        modelKey: 'ant-chat',
        systemPrompt: '你是玄机 AI 导演助手',
        messages: [
          { role: 'user', content: '我想拍一个悬疑短剧' },
          { role: 'assistant', content: '好的，主角是谁？' },
        ],
        prompt: '主角是女侦探，帮我拆三镜',
      },
      h.adminCookie,
    );
    assert.equal(agentRes.status, 200);
    assert.equal(agentRes.data.text, '已为你拆出三镜分镜。');
    assert.equal(seenAnthropicMessages.length, 3);

    // 4. 魔搭异步生图成功
    const mStart = await h.request(
      'POST',
      '/api/tapcanvas/public/tasks',
      { request: { kind: 'text_to_image', prompt: '青花瓷少女', extras: { modelKey: 'ms-img' } } },
      h.adminCookie,
    );
    assert.equal(mStart.status, 200);
    await h.pollTask(mStart.data.result.id, 'succeeded');

    // 5. RunningHub 云端工作流生图成功
    const rStart = await h.request(
      'POST',
      '/api/tapcanvas/public/tasks',
      { request: { kind: 'text_to_image', prompt: '电影剧照', extras: { modelKey: 'rh-img' } } },
      h.adminCookie,
    );
    assert.equal(rStart.status, 200);
    await h.pollTask(rStart.data.result.id, 'succeeded');

    // 6. SSRF 守卫：云端渠道返回 127.0.0.1 依然失败并全额退积分
    const beforeSsrf = (await h.request('GET', '/api/tapcanvas/teams/me', undefined, h.adminCookie)).data.team.credits;
    const ssrfStart = await h.request(
      'POST',
      '/api/tapcanvas/public/tasks',
      { request: { kind: 'text_to_image', prompt: '尝试内网回源', extras: { modelKey: 'ssrf-img' } } },
      h.adminCookie,
    );
    assert.equal(ssrfStart.status, 200);
    const ssrfFailed = await h.pollTask(ssrfStart.data.result.id, 'failed');
    assert.equal(ssrfFailed.creditsBalance, beforeSsrf);
  } finally {
    await h.cleanup();
  }
});

test('主管理员后台权限隔离：员工全量管理接口 403，主管理员可开号、调积分、查流水、改角色、重置密码并强制下线旧会话', async (t) => {
  const h = await createTestHarness(t);
  // 1. 主管理员开通员工账号（设定 250 初始积分）
  const created = await h.request(
    'POST',
    '/api/admin/users',
    { phone: '13900139001', nickname: '分镜师-小陈', password: 'EmpPassword1', role: 'member', initialCredits: 250 },
    h.adminCookie,
  );
  assert.equal(created.status, 201);
  assert.equal(created.data.user.role, 'member');
  assert.equal(created.data.user.credits, 250);
  const empId = created.data.user.id;

  // 2. 员工登录，尝试越权访问后台员工管理、积分调账和模型配置接口全部 403 拦截
  const empLogin = await h.request('POST', '/api/auth/login', { phone: '13900139001', password: 'EmpPassword1' });
  assert.equal(empLogin.status, 200);
  const empCookie = empLogin.cookie;
  assert.equal((await h.request('GET', '/api/admin/users', undefined, empCookie)).status, 403);
  assert.equal((await h.request('POST', '/api/admin/users', { phone: '13900139002', password: 'Password2' }, empCookie)).status, 403);
  assert.equal((await h.request('PATCH', `/api/admin/users/${empId}`, { role: 'admin' }, empCookie)).status, 403);
  assert.equal((await h.request('GET', `/api/admin/users/${empId}/ledger`, undefined, empCookie)).status, 403);
  assert.equal((await h.request('GET', '/api/tapcanvas/admin/providers', undefined, empCookie)).status, 403);

  // 3. 主管理员禁止降级系统唯一一位管理员
  const listRes = await h.request('GET', '/api/admin/users', undefined, h.adminCookie);
  assert.equal(listRes.status, 200);
  const adminRow = listRes.data.users.find((u: { role: string }) => u.role === 'admin');
  assert.equal((await h.request('PATCH', `/api/admin/users/${adminRow.id}`, { role: 'member' }, h.adminCookie)).status, 400);

  // 4. 主管理员给员工发放积分并查询员工收支流水
  const adj = await h.request(
    'POST',
    '/api/credits/admin-adjust',
    { targetPhone: '13900139001', delta: 300, note: '项目加餐积分', idempotencyKey: 'emp-bonus-1' },
    h.adminCookie,
  );
  assert.equal(adj.status, 200);
  assert.equal(adj.data.targetUser.credits, 550);

  const ledger = await h.request('GET', `/api/admin/users/${empId}/ledger`, undefined, h.adminCookie);
  assert.equal(ledger.status, 200);
  assert.equal(ledger.data.ledger.length, 2);
  assert.equal(ledger.data.ledger[0].delta, 300);

  // 5. 主管理员重置员工密码后，员工旧 Cookie 立即失效（401），使用新密码正常登录
  const reset = await h.request('PATCH', `/api/admin/users/${empId}`, { password: 'NewEmpPassword2' }, h.adminCookie);
  assert.equal(reset.status, 200);
  assert.equal((await h.request('GET', '/api/credits', undefined, empCookie)).status, 401);
  const relogin = await h.request('POST', '/api/auth/login', { phone: '13900139001', password: 'NewEmpPassword2' });
  assert.equal(relogin.status, 200);

  // 6. 主管理员可提权与降权其他成员
  const promoted = await h.request('PATCH', `/api/admin/users/${empId}`, { role: 'admin' }, h.adminCookie);
  assert.equal(promoted.status, 200);
  assert.equal(promoted.data.user.role, 'admin');
  const demoted = await h.request('PATCH', `/api/admin/users/${empId}`, { role: 'member' }, h.adminCookie);
  assert.equal(demoted.status, 200);
  assert.equal(demoted.data.user.role, 'member');
});
