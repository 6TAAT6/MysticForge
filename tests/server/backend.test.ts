import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createAppServer } from '../../server/app.ts';
import { applyCreditChange, getCreditsOverview, InsufficientCreditsError, MAX_CREDIT_DELTA } from '../../server/credits.ts';
import { defaultCanvasDocument } from '../../shared/types.ts';

const phone = '13800000001';
const other = '13900000002';
const password = '测试用登录密码';
const registration = { phone, password, agreedTerms: true, nickname: '创作者' };
// 最小合法 1x1 PNG（完整头+长度>=24字节）
const validPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

async function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'mf-api-'));
  const server = createAppServer({ dbPath: ':memory:', webDistDir: root });
  const { db } = server;
  const keys = ['MYSTIC_COOKIE_SECURE', 'MYSTIC_ALLOWED_ORIGINS', 'MYSTIC_SMS_DEMO_MODE'];
  const original = keys.map(key => process.env[key]);
  for (const key of keys) delete process.env[key];
  t.after(async () => {
    keys.forEach((key, index) => {
      if (original[index] === undefined) delete process.env[key];
      else process.env[key] = original[index];
    });
    await server.shutdown();
    rmSync(root, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  async function call(route: string, status = 200, cookie = '', data?: object, method = data ? 'POST' : 'GET', origin = url) {
    const res = await fetch(url + '/api/' + route, {
      method, headers: { cookie, origin, 'Content-Type': 'application/json' },
      body: data ? JSON.stringify(data) : undefined,
    });
    const body = await res.json() as Record<string, any>;
    assert.equal(res.status, status, `${method} ${route} 返回 ${res.status}，${body.error ?? ''}`);
    assert.equal(res.headers.get('x-app-build-id'), 'dev');
    assert.ok(res.headers.get('x-app-version'));
    const setCookie = res.headers.get('set-cookie') ?? '';
    return { body, cookie: setCookie.split(';')[0], setCookie };
  }
  const register = (number = phone) => call('auth/register', 201, '', { ...registration, phone: number });
  return { db, call, register };
}

test('注册、首个管理员、密码和令牌哈希、过期会话与登出', async t => {
  const { db, call, register } = await fixture(t);
  assert.deepEqual((await call('auth/me')).body, { user: null, smsEnabled: false });
  for (const invalid of [{ phone: '123' }, { password: '12345' }, { password: 'x'.repeat(65) }, { agreedTerms: 'true' }]) {
    await call('auth/register', 400, '', { ...registration, ...invalid });
  }
  const first = await register();
  assert.match(first.setCookie, /^mf_session=[a-f0-9]{64}; HttpOnly; SameSite=Lax; Path=\/; Max-Age=2592000$/);
  const user = first.body.user;
  assert.equal(user.role, 'admin');
  assert.equal(user.maskedPhone, '138****0001');
  assert.equal(user.credits, 100);
  assert.equal(first.body.welcomeCredits, 100);
  const credentials = db.prepare('SELECT password_hash, password_salt FROM users').get()!;
  assert.match(String(credentials.password_salt), /^[0-9a-f]{32}$/);
  assert.notEqual(credentials.password_hash, password);
  assert.equal(db.prepare('SELECT token_hash FROM sessions').get()!.token_hash,
    createHash('sha256').update(first.cookie.split('=')[1]).digest('hex'));
  assert.deepEqual((await call('auth/me', 200, first.cookie)).body.user, user);
  await call('auth/register', 409, '', registration);
  assert.equal((await register(other)).body.user.role, 'member');
  const logout = await call('auth/logout', 200, first.cookie, {});
  assert.match(logout.setCookie, /^mf_session=; .*Max-Age=0$/);
  assert.equal((await call('auth/me', 200, first.cookie)).body.user, null);
  await call('auth/login', 401, '', { phone, password: '错误的登录密码' });
  const login = await call('auth/login', 200, '', { phone, password });
  assert.deepEqual(login.body.user, user);
  assert.notEqual(login.cookie, first.cookie);
  db.exec('UPDATE sessions SET expires_at = 0');
  assert.equal((await call('auth/me', 200, login.cookie)).body.user, null);
  assert.equal(db.prepare('SELECT count(*) AS n FROM credit_ledger WHERE user_id = ?').get(user.id)!.n, 1);
});

test('来源校验拦截跨站、错误协议和空来源，允许指定来源并设置安全 Cookie', async t => {
  const { call, db } = await fixture(t);
  for (const origin of ['https://evil.example', 'null', '']) {
    await call('auth/register', 403, '', registration, 'POST', origin);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM users').get()!.n, 0);
  process.env.MYSTIC_ALLOWED_ORIGINS = 'http://localhost:5173, https://app.example';
  process.env.MYSTIC_COOKIE_SECURE = '1';
  await call('auth/register', 403, '', registration);
  const first = await call('auth/register', 201, '', registration, 'POST', 'https://app.example');
  assert.match(first.setCookie, /; Secure$/);
  await call('assets/id?expectedUpdatedAt=1', 403, first.cookie, undefined, 'DELETE', 'https://evil.example');
  await call('projects/id', 403, first.cookie, {}, 'PATCH', 'https://app.example.attacker.example');
});

test('默认环境拒绝未接入短信且不生成凭证；显式开启演示模式时限频、防暴力猜解且禁止绕过密码账号', async t => {
  const { db, call, register } = await fixture(t);
  // 1. 默认环境：严禁回显或生成任何可用验证码
  await call('auth/sms-code', 503, '', { phone });
  await call('auth/login-sms', 503, '', { phone, code: '123456', agreedTerms: true });
  assert.equal(db.prepare('SELECT count(*) AS n FROM sms_codes').get()!.n, 0);

  // 2. 先创建一个带密码的管理员账号
  await register(phone);

  // 3. 显式开启隔离演示模式：禁止用演示短信进入已有密码账号
  process.env.MYSTIC_SMS_DEMO_MODE = '1';
  assert.equal((await call('auth/me')).body.smsEnabled, true);
  await call('auth/sms-code', 400, '', { phone });

  // 4. 新手机号在演示模式下支持冷却、单次消费、连续失败作废和防重复赠送
  const issue = async () => (await call('auth/sms-code', 200, '', { phone: other })).body;
  const code = await issue();
  assert.equal(code.demoMode, true);
  assert.equal(code.cooldownSeconds, 60);
  assert.match(code.demoCode, /^\d{6}$/);
  const row = db.prepare('SELECT code_hash, created_at, expires_at FROM sms_codes').get()!;
  assert.notEqual(row.code_hash, code.demoCode);
  assert.equal(Number(row.expires_at) - Number(row.created_at), 300000);
  await call('auth/sms-code', 429, '', { phone: other });

  // 连续 5 次输错验证码后，即使第 6 次输对也必须失效
  const wrongCode = code.demoCode === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) {
    await call('auth/login-sms', 400, '', { phone: other, code: wrongCode, agreedTerms: true });
  }
  await call('auth/login-sms', 400, '', { phone: other, code: code.demoCode, agreedTerms: true });

  // 重新发码并正常登录
  db.exec('UPDATE sms_codes SET created_at = created_at - 61000');
  const fresh = await issue();
  const input = { phone: other, code: fresh.demoCode, agreedTerms: true };
  await call('auth/login-sms', 400, '', { ...input, agreedTerms: false });
  const first = await call('auth/login-sms', 200, '', input);
  assert.equal(first.body.isNewUser, true);
  assert.equal(first.body.user.role, 'member');
  assert.equal(first.body.welcomeCredits, 100);
  await call('auth/login-sms', 400, '', input);

  // 老用户再次短信登录不再赠送
  db.exec('UPDATE sms_codes SET created_at = created_at - 61000');
  const again = await call('auth/login-sms', 200, '', { ...input, code: (await issue()).demoCode });
  assert.equal(again.body.isNewUser, false);
  assert.equal(again.body.welcomeCredits, 0);
  assert.deepEqual(again.body.user, first.body.user);

  // 过期码拒绝
  db.exec('UPDATE sms_codes SET created_at = created_at - 61000');
  const expired = await issue();
  db.exec('UPDATE sms_codes SET expires_at = 0');
  await call('auth/login-sms', 400, '', { ...input, code: expired.demoCode });
});

test('新人入账失败时，用户、验证码消费、账户和会话一并回滚', async t => {
  const { db, call } = await fixture(t);
  process.env.MYSTIC_SMS_DEMO_MODE = '1';
  const { demoCode } = (await call('auth/sms-code', 200, '', { phone })).body;
  db.exec("CREATE TRIGGER fail_insert BEFORE INSERT ON credit_ledger BEGIN SELECT RAISE(ABORT, '测试入账失败'); END");
  const input = { phone, code: demoCode, agreedTerms: true };
  const errorLog = t.mock.method(console, 'error', () => {});
  const { body } = await call('auth/login-sms', 500, '', input);
  assert.equal(errorLog.mock.callCount(), 1);
  assert.doesNotMatch(body.error, /测试入账失败/);
  for (const table of ['users', 'sessions', 'credit_accounts', 'credit_ledger']) {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n, 0);
  }
  assert.equal(db.prepare('SELECT consumed_at FROM sms_codes').get()!.consumed_at, null);
  db.exec('DROP TRIGGER fail_insert');
  assert.equal((await call('auth/login-sms', 200, '', input)).body.user.credits, 100);
});

test('按上海自然日签到，跨零点发放一次，重复请求返回当前余额', async t => {
  const { db, call, register } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T15:59:59.000Z') });
  const { body: { user }, cookie } = await register();
  assert.equal((await call('credits', 200, cookie)).body.checkedInToday, false);
  const checkin = async () => (await call('credits/checkin', 200, cookie, {})).body;
  const results = await Promise.all([checkin(), checkin(), checkin()]);
  assert.deepEqual(results.map(result => result.awarded).sort(), [0, 0, 20]);
  assert.equal((await call('credits', 200, cookie)).body.checkedInToday, true);
  assert.equal(db.prepare("SELECT idempotency_key FROM credit_ledger WHERE biz_type = 'daily_checkin'").get()!.idempotency_key,
    `checkin:${user.id}:2026-01-01`);
  t.mock.timers.tick(1000);
  assert.equal(getCreditsOverview(db, user.id).checkedInToday, false);
  assert.equal((await checkin()).balance, 140);
  const replay = applyCreditChange(db, {
    userId: user.id, delta: 100, bizType: 'welcome', idempotencyKey: `welcome:${user.id}`, note: '重试',
  });
  assert.equal(replay.applied, false);
  assert.equal(replay.entry.balanceAfter, 100);
  assert.equal(replay.balance, 140);
  assert.equal(getCreditsOverview(db, user.id).ledger.length, 3);
});

test('管理员调账必传幂等键、防超限与重复扣款、非管理员拒绝、总额与最近 50 笔流水', async t => {
  const { db, call, register } = await fixture(t);
  const admin = await register();
  const member = await register(other);
  const userId = member.body.user.id;
  const grant = { targetPhone: other, delta: 30, note: '补发', idempotencyKey: 'grant-1' };
  await call('credits', 401);
  await call('credits/checkin', 401, '', {});
  await call('credits/admin-users', 403, member.cookie);
  await call('credits/admin-adjust', 403, member.cookie, grant);
  const users = (await call('credits/admin-users', 200, admin.cookie)).body.users;
  assert.equal(users.length, 2);
  assert.ok(users.every((user: object) => !('password_hash' in user)));
  const adjust = async (data: object, status = 200) => (await call('credits/admin-adjust', status, admin.cookie, data)).body;

  // 缺幂等键或超单笔上限必须 400 拒绝
  await adjust({ targetPhone: other, delta: -30, note: '无键扣减' }, 400);
  await adjust({ targetPhone: other, delta: MAX_CREDIT_DELTA + 1, note: '超大金额', idempotencyKey: 'over-1' }, 400);

  const added = await adjust(grant);
  assert.equal(added.targetUser.credits, 130);
  assert.equal(added.entry.bizType, 'admin_grant');
  // 同一幂等键重试不重复入账
  assert.deepEqual(await adjust(grant), added);
  await adjust({ ...grant, targetPhone: phone }, 409);
  await adjust({ ...grant, delta: 1.2 }, 400);
  await adjust({ ...grant, idempotencyKey: 'deduct', delta: -131 }, 409);

  // 同键重试扣款只扣一次
  const deductPayload = { targetPhone: other, delta: -130, note: '扣减', idempotencyKey: 'deduct-130' };
  const removed = await adjust(deductPayload);
  assert.equal(removed.targetUser.credits, 0);
  assert.equal(removed.entry.bizType, 'admin_deduct');
  assert.deepEqual(await adjust(deductPayload), removed);

  assert.throws(() => applyCreditChange(db, {
    userId, delta: -1, bizType: 'consume', note: '超额扣减', idempotencyKey: 'extra',
  }), InsufficientCreditsError);
  for (let i = 0; i < 52; i++) {
    applyCreditChange(db, { userId, delta: 1, bizType: 'refund', note: `退回${i}`, idempotencyKey: `r${i}` });
  }
  const overview = (await call('credits', 200, member.cookie)).body;
  assert.equal(overview.ledger.length, 50);
  assert.equal(overview.ledger[0].note, '退回51');
  assert.equal(overview.totalEarned, 182);
  assert.equal(overview.totalSpent, 130);
  assert.equal(overview.balance, 52);
  assert.equal(overview.rules.length, 5);
  assert.equal((await call('credits', 200, admin.cookie)).body.balance, 100);
});

test('工作区用户隔离、项目与资产严格版本保护、防旧回收站误删已恢复或再入回收站记录', async t => {
  const { call, register } = await fixture(t);
  const owner = (await register()).cookie;
  const stranger = (await register(other)).cookie;
  await call('projects', 401);
  await call('assets', 401);
  await call('projects', 400, owner, { name: '项目', kind: '其他' });
  await call('projects', 400, owner, { name: '项目', canvasData: { nodes: [] } });

  const original = (await call('projects', 201, owner, { name: '项目' })).body.project;
  assert.deepEqual(original.canvasData, defaultCanvasDocument());
  assert.equal(original.kind, 'canvas');
  const url = `projects/${original.id}`;

  // 缺版本基线的普通 PATCH 必须 400 拒绝
  await call(url, 400, owner, { name: '无基线' }, 'PATCH');
  const data = { name: '新项目', style: '写实', expectedUpdatedAt: original.updatedAt };
  const changed = (await call(url, 200, owner, data, 'PATCH')).body.project;
  assert.ok(changed.updatedAt > original.updatedAt);
  const conflict = await call(url, 409, owner, { ...data, name: '冲突', force: 'true' }, 'PATCH');
  assert.deepEqual(conflict.body.latest, changed);
  const canvasData = { nodes: [], viewport: { x: 5, y: 2, zoom: 0.6 } };
  const forced = (await call(url, 200, owner, { ...data, canvasData, force: true }, 'PATCH')).body.project;
  assert.deepEqual(forced.canvasData, canvasData);
  assert.equal(forced.style, '写实');

  const assetData = { name: '动作', category: '站位' };
  const asset = (await call('assets', 201, owner, { ...assetData, preview: validPng })).body.asset;
  assert.equal(asset.preview, validPng);
  const assetUrl = `assets/${asset.id}`;
  for (const preview of [
    null, 'https://example.org', 'data:image/svg+xml;base64,QQ==', 'data:image/png;base64,?',
    'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==',
    'data:image/jpeg;base64,A', 'data:image/png;base64,' + 'A'.repeat(2 ** 21), validPng.replace('png', 'jpeg'),
  ]) {
    await call('assets', 400, owner, { ...assetData, preview });
    await call(assetUrl, 400, owner, { preview, expectedUpdatedAt: asset.updatedAt }, 'PATCH');
  }
  // 资产同样强制校验 expectedUpdatedAt，双标签并发编辑后第二次返回 409
  await call(assetUrl, 400, owner, { name: '缺基线资产' }, 'PATCH');
  const edited = (await call(assetUrl, 200, owner, {
    name: '配音', category: '音频', expectedUpdatedAt: asset.updatedAt,
  }, 'PATCH')).body.asset;
  assert.equal(edited.category, '音频');
  assert.equal(edited.preview, validPng);
  await call(assetUrl, 409, owner, {
    name: '过期编辑', expectedUpdatedAt: asset.updatedAt,
  }, 'PATCH');

  // 逐一验证项目与资产的隔离、回收站恢复防误删、再次入回收站旧版本删除拦截
  for (const [item, latestVersion] of [[url, forced.updatedAt], [assetUrl, edited.updatedAt]] as const) {
    const collection = item.split('/')[0];
    const key = collection.slice(0, -1);
    assert.deepEqual((await call(collection, 200, stranger)).body[collection], []);
    await call(item, 404, stranger, { name: '越权', expectedUpdatedAt: latestVersion }, 'PATCH');
    await call(item + '/trash', 404, stranger, {});
    await call(item + '/restore', 404, stranger, {});
    await call(`${item}?expectedUpdatedAt=${latestVersion}`, 404, stranger, undefined, 'DELETE');

    // 未在回收站的正常记录不能被 DELETE
    await call(`${item}?expectedUpdatedAt=${latestVersion}`, 409, owner, undefined, 'DELETE');

    // 1. 移入回收站 -> 记录版本 vTrashed1
    const trashed1 = (await call(item + '/trash', 200, owner, { expectedUpdatedAt: latestVersion })).body[key];
    assert.ok(trashed1.deletedAt);
    // 已在回收站的记录不可被 PATCH 编辑
    await call(item, 409, owner, { name: '编辑已删', expectedUpdatedAt: trashed1.updatedAt }, 'PATCH');

    // 2. 另一标签页恢复记录 -> 旧回收站页拿 vTrashed1 发起永久删除必须 409 拦截，不能删掉已恢复内容
    const restored = (await call(item + '/restore', 200, owner, { expectedUpdatedAt: trashed1.updatedAt })).body[key];
    assert.equal(restored.deletedAt, null);
    await call(`${item}?expectedUpdatedAt=${trashed1.updatedAt}`, 409, owner, undefined, 'DELETE');

    // 3. 再次移入回收站（新版本 vTrashed2）-> 旧页仍用 vTrashed1 发起删除也必须 409 拦截
    const trashed2 = (await call(item + '/trash', 200, owner, { expectedUpdatedAt: restored.updatedAt })).body[key];
    await call(`${item}?expectedUpdatedAt=${trashed1.updatedAt}`, 409, owner, undefined, 'DELETE');
    // 缺 expectedUpdatedAt 的 DELETE 必须 400
    await call(item, 400, owner, undefined, 'DELETE');

    // 4. 仅持最新回收站版本 vTrashed2 才允许永久删除
    assert.equal((await call(`${item}?expectedUpdatedAt=${trashed2.updatedAt}`, 200, owner, undefined, 'DELETE')).body.ok, true);
    await call(item + '/restore', 404, owner, {});
    assert.deepEqual((await call(collection, 200, owner)).body[collection], []);
  }
});
