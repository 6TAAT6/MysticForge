// 执行真实浏览器诊断脚本；仅网络和时钟使用内存替身。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const sourcePath = path.join(__dirname, '../static/js/diagnostics.js');
function harness(page = 'http://canvas.test/static/canvas.html?id=0123456789abcdef0123456789abcdef') {
    const requests = [], listeners = new Map(), timers = new Map();
    let now = 100000, timerId = 0;
    const context = vm.createContext({
        URL, URLSearchParams, Headers, Request, Response, Uint8Array, Proxy,
        crypto: webcrypto, location: new URL(page), Date: class extends Date { static now() { return now; } },
        fetch(input, init) {
            let resolve, reject;
            const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
            requests.push({ input, init, resolve, reject, promise });
            return promise;
        },
        addEventListener(type, callback) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(callback); },
        setTimeout(callback, delay) { timers.set(++timerId, { callback, due: now + delay }); return timerId; },
        clearTimeout(id) { timers.delete(id); },
        console: { error() {}, warn() {}, log() {} },
    });
    context.window = context;
    function install() { vm.runInContext(fs.existsSync(sourcePath) ? fs.readFileSync(sourcePath, 'utf8') : '', context, { filename: 'diagnostics.js' }); }
    install();
    return {
        context, requests, listeners, install,
        fetch: (...args) => context.fetch(...args),
        async tick(ms = 3000) {
            await Promise.resolve(); now += ms;
            for (const [id, timer] of Array.from(timers)) if (timer.due <= now) { timers.delete(id); timer.callback(); }
            await Promise.resolve();
        },
        dispatch(type, event) { for (const callback of listeners.get(type) || []) callback(event); },
        events() { return requests.filter(r => r.input === '/api/diagnostics/client-events').flatMap(r => JSON.parse(r.init.body).events); },
    };
}
function http(status = 500, requestId = '11111111-2222-4333-8444-555555555555') { return new Response(null, { status, headers: { 'X-Request-ID': requestId } }); }

test('同源请求关联操作编号，保留原 body、signal、headers 和 Response', async () => {
    const env = harness(), body = new Uint8Array([1, 2, 3]), signal = new AbortController().signal;
    const init = { method: 'POST', body, signal, headers: new Headers({ Authorization: 'Bearer synthetic-secret', 'X-Existing': 'kept' }), credentials: 'include' };
    const pending = env.fetch('/api/canvases/private-canvas?token=synthetic-query', init);
    const request = env.requests[0], response = http();
    assert.match(request.init.headers.get('X-Client-Operation-ID'), /^[0-9a-f-]{36}$/);
    assert.equal(request.init.headers.get('X-Canvas-ID'), '0123456789abcdef0123456789abcdef');
    assert.equal(request.init.body, body); assert.equal(request.init.signal, signal);
    assert.equal(request.init.credentials, 'include'); assert.equal(request.init.headers.get('X-Existing'), 'kept');
    assert.equal(init.headers.has('X-Client-Operation-ID'), false);
    request.resolve(response); assert.equal(await pending, response); await env.tick();
    assert.equal(env.events()[0].route, '/api/canvases/{id}');
    assert.equal(env.events()[0].request_id, '11111111-2222-4333-8444-555555555555');
    assert.equal(env.events()[0].operation_id, request.init.headers.get('X-Client-Operation-ID'));
    assert.doesNotMatch(JSON.stringify(env.events()), /synthetic|private-canvas|Authorization/);
});

test('Request 对象和继承的 RequestInit 字段不被重建或丢弃', async () => {
    const env = harness();
    const input = new Request('http://canvas.test/api/canvas-image-tasks', { method: 'POST', body: 'synthetic-image', headers: { 'X-Existing': 'from-request' } });
    const signal = new AbortController().signal;
    const init = Object.create({ signal, credentials: 'same-origin', cache: 'no-store' });
    const pending = env.fetch(input, init), request = env.requests[0];
    assert.equal(request.input, input); assert.equal(input.bodyUsed, false);
    assert.equal(request.init.signal, signal); assert.equal(request.init.cache, 'no-store');
    assert.equal(request.init.headers.get('X-Existing'), 'from-request');
    assert.ok(request.init.headers.get('X-Client-Operation-ID'));
    const effective = new Request(request.input, request.init);
    assert.equal(await effective.text(), 'synthetic-image'); assert.equal(effective.method, 'POST');
    request.resolve(http(200)); await pending;
});

test('Request 的 init headers 覆盖保持原语义，用户取消原因原样返回', async () => {
    const env = harness();
    const input = new Request('http://canvas.test/api/upload', { headers: { 'X-Original': 'old' } });
    const pending = env.fetch(input, { headers: { 'X-Replacement': 'new' } });
    assert.equal(env.requests[0].init.headers.get('X-Original'), null);
    assert.equal(env.requests[0].init.headers.get('X-Replacement'), 'new');
    const aborted = new DOMException('synthetic secret', 'AbortError');
    env.requests[0].reject(aborted); await assert.rejects(pending, err => err === aborted); await env.tick();
    assert.equal(env.events().length, 0);
});

test('并发请求各自关联操作编号，页面切换后保留发起时画布', async () => {
    const env = harness(), a = env.fetch('/api/canvases/A'), b = env.fetch('/api/canvases/B');
    const aid = env.requests[0].init.headers.get('X-Client-Operation-ID'), bid = env.requests[1].init.headers.get('X-Client-Operation-ID');
    assert.notEqual(aid, bid);
    env.context.location.search = '?id=ffffffffffffffffffffffffffffffff';
    env.requests[1].resolve(http(409, 'bbbbbbbb-2222-4333-8444-555555555555')); await b;
    env.requests[0].resolve(http(500)); await a; await env.tick();
    assert.equal(env.events().length, 2);
    assert.equal(env.events()[0].operation_id, bid);
    assert.equal(env.events()[1].operation_id, aid);
    assert.equal(env.events()[0].canvas_id, '0123456789abcdef0123456789abcdef');
});

test('跨域、非 API 和诊断请求保持原输入，不添加头或递归上报', async () => {
    const env = harness();
    for (const url of ['https://other.test/api/upload', '/static/private.png', '/api/diagnostics/client-events']) {
        const init = { method: 'POST', body: 'synthetic-body' }, pending = env.fetch(url, init);
        const request = env.requests.at(-1);
        assert.equal(request.input, url); assert.equal(request.init, init);
        request.resolve(http()); await pending;
    }
    await env.tick(); assert.equal(env.requests.length, 3);
});

test('网络失败原对象返回，上报失败不重试也不影响业务', async () => {
    const env = harness(), original = new TypeError('Bearer synthetic-secret');
    const pending = env.fetch('/api/config?key=synthetic-key');
    env.requests[0].reject(original); await assert.rejects(pending, err => err === original); await env.tick();
    assert.equal(env.events()[0].event, 'network_error');
    assert.equal(env.events()[0].route, '/api/config');
    env.requests.at(-1).reject(new Error('synthetic diagnostics failure')); await env.tick(60000);
    assert.equal(env.requests.length, 2); assert.doesNotMatch(JSON.stringify(env.events()), /Bearer|synthetic|message|stack/);
});

test('脚本错误只上传本地脚本位置，拒绝外部 URL、错误原文和 stack', async () => {
    const env = harness();
    env.dispatch('error', { filename: 'http://canvas.test/static/js/canvas.js?token=secret', lineno: 42, colno: 8, message: 'synthetic-prompt', error: new Error('synthetic-key') });
    env.dispatch('error', { filename: 'https://other.test/static/js/private.js?secret=1', lineno: 3, message: 'synthetic-external' });
    env.dispatch('unhandledrejection', { reason: { message: 'synthetic-prompt', stack: 'synthetic-secret' } });
    await env.tick();
    assert.equal(env.events()[0].script, 'canvas.js'); assert.equal(env.events()[0].line, 42); assert.equal(env.events()[0].column, 8);
    assert.equal(env.events()[1].script || '', ''); assert.equal(env.events()[2].event, 'unhandled_rejection');
    assert.doesNotMatch(JSON.stringify(env.events()), /secret|synthetic|other\.test|message|stack/);
});

test('重复安装不会重复包裹或重复登记事件', async () => {
    const env = harness(), wrapped = env.context.fetch;
    env.install(); assert.equal(env.context.fetch, wrapped);
    assert.equal(env.listeners.get('error').length, 1);
    const pending = env.fetch('/api/providers'); env.requests[0].resolve(http()); await pending; await env.tick();
    assert.equal(env.events().length, 1);
});

test('相同脚本异常去重，错误风暴每分钟最多上报 10 条且批次小于 16KB', async () => {
    const env = harness();
    for (let i = 0; i < 50; i++) env.dispatch('error', { filename: 'http://canvas.test/static/js/canvas.js', lineno: 1, colno: 2 });
    for (let i = 2; i < 50; i++) env.dispatch('error', { filename: 'http://canvas.test/static/js/canvas.js', lineno: i, colno: 2 });
    await env.tick(); assert.equal(env.events().length, 10);
    for (const request of env.requests) assert.ok(Buffer.byteLength(request.init.body) <= 16384);
    env.requests.at(-1).resolve(http(204)); await env.tick(60000);
    env.dispatch('error', { filename: 'http://canvas.test/static/js/canvas.js', lineno: 1, colno: 2 });
    await env.tick(); assert.equal(env.events().length, 11);
});

test('未知资源路径、工作流文件名和非画布页 id 不进入上报', async () => {
    const env = harness('http://canvas.test/static/api-settings.html?id=synthetic-api-key');
    for (const [url, route] of [['/api/private-secret/secret', '/api/{unknown}'], ['/api/workflows/private-name.json/config?key=secret', '/api/workflows/{id}/config']]) {
        const pending = env.fetch(url); env.requests.at(-1).resolve(http()); await pending; await env.tick();
        assert.equal(env.events().at(-1).route, route);
        assert.ok(!env.events().at(-1).canvas_id);
        assert.equal(env.requests.find(request => request.input === url).init.headers.get('X-Canvas-ID'), null);
    }
    assert.doesNotMatch(JSON.stringify(env.events()), /private|secret|api-key/);
});

test('离开页面时尽力发送小批次，不阻止原事件', async () => {
    const env = harness();
    env.dispatch('error', { filename: 'http://canvas.test/static/js/canvas.js', lineno: 15 });
    env.dispatch('pagehide', { preventDefault() { throw new Error('不得阻止离开页面'); } });
    assert.equal(env.requests.length, 1); assert.equal(env.requests[0].init.keepalive, true);
    assert.equal(env.requests[0].init.credentials, 'same-origin');
});

test('冻结的 RequestInit 仍能上传，并且原 headers 不被修改', async () => {
    const env = harness(), headers = Object.freeze({ 'Content-Type': 'text/plain' });
    const init = Object.freeze({ method: 'POST', body: 'synthetic-body', headers });
    const pending = env.fetch('/api/upload', init), actual = env.requests[0];
    const effective = new Request('http://canvas.test/api/upload', actual.init);
    assert.equal(await effective.text(), 'synthetic-body');
    assert.ok(effective.headers.get('X-Client-Operation-ID'));
    assert.equal(headers['X-Client-Operation-ID'], undefined);
    actual.resolve(http(200)); await pending;
});

test('内网 HTTP 不提供 randomUUID 时仍为并发请求分配独立 UUID', async () => {
    const env = harness();
    env.context.crypto = { getRandomValues: values => webcrypto.getRandomValues(values) };
    const a = env.fetch('/api/config'), b = env.fetch('/api/models');
    const ids = env.requests.map(request => request.init.headers.get('X-Client-Operation-ID'));
    assert.match(ids[0], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.notEqual(ids[0], ids[1]);
    for (const request of env.requests) request.resolve(http(200));
    await Promise.all([a, b]);
});

test('画布 URL 或响应请求编号混入凭据形状字符串时不会发送', async () => {
    const env = harness('http://canvas.test/static/canvas.html?id=sk-synthetic-private-key');
    const pending = env.fetch('/api/config');
    assert.equal(env.requests[0].init.headers.get('X-Canvas-ID'), null);
    env.requests[0].resolve(http(500, 'sk-synthetic-request-secret')); await pending; await env.tick();
    assert.doesNotMatch(JSON.stringify(env.events()), /sk-|synthetic/);
});

test('method 访问器只求值一次，诊断读取不能把原 POST 变为 GET', async () => {
    const env = harness();
    let reads = 0;
    const init = { get method() { return ++reads === 1 ? 'POST' : 'GET'; }, body: 'synthetic-body' };
    const pending = env.fetch('/api/upload', init), actual = env.requests[0];
    const effective = new Request('http://canvas.test/api/upload', actual.init);
    assert.equal(effective.method, 'POST'); assert.equal(reads, 1);
    assert.equal(await effective.text(), 'synthetic-body'); actual.resolve(http(200)); await pending;
});

test('异步错误保留类别和有界脚本帧，不上传消息、函数参数或 URL 凭据', async () => {
    const env = harness();
    const reason = {
        name: 'TypeError', message: 'PRIVATE_PROMPT Bearer PRIVATE_KEY',
        stack: 'TypeError: PRIVATE_PROMPT\n' +
            '    at runSnapshot (http://canvas.test/static/js/canvas.js?token=PRIVATE_TOKEN#PRIVATE_HASH:15112:42)\n' +
            'submit(PRIVATE_ARGUMENT)@http://canvas.test/static/js/ltx-director-timeline.js?key=PRIVATE_KEY:80:9\n' +
            '    at leak (https://external.invalid/static/js/canvas.js:20:3)\n' +
            '    at leak (http://canvas.test/static/js/PRIVATE_KEY.js:20:3)\n' +
            '    at leak (file:///Users/private/PRIVATE_LOCAL.js:20:3)\n' +
            Array.from({ length: 20 }, (_, i) => `    at caller (http://canvas.test/static/js/canvas.js:${i + 100}:8)`).join('\n'),
    };
    env.dispatch('unhandledrejection', { reason });
    await env.tick();
    const entry = env.events()[0];
    assert.equal(entry.error_type, 'TypeError');
    assert.equal(entry.script, '/static/js/canvas.js');
    assert.equal(entry.line, 15112); assert.equal(entry.column, 42);
    assert.equal(entry.frames.length, 8);
    assert.deepEqual(entry.frames.slice(0, 2), [
        { script: '/static/js/canvas.js', line: 15112, column: 42 },
        { script: '/static/js/ltx-director-timeline.js', line: 80, column: 9 },
    ]);
    assert.doesNotMatch(JSON.stringify(entry), /PRIVATE|external|Users|runSnapshot|submit|message|stack/);
});

test('字符串、未知对象和访问器异常使用固定类型，取消操作不误报', async () => {
    const env = harness();
    const dangerous = { get name() { throw new Error('PRIVATE_KEY'); }, get stack() { throw new Error('PRIVATE_STACK'); } };
    for (const reason of ['PRIVATE_PROMPT', { name: 'PRIVATE_KEY', stack: 'PRIVATE_STACK' }, dangerous, null, 123]) {
        assert.doesNotThrow(() => env.dispatch('unhandledrejection', { reason }));
    }
    env.dispatch('unhandledrejection', { reason: { name: 'AbortError', stack: 'PRIVATE_STACK' } });
    await env.tick();
    assert.deepEqual(env.events().map(entry => entry.error_type), ['StringRejection', 'UnknownRejection']);
    assert.ok(env.events().every(entry => !entry.frames || entry.frames.length === 0));
    assert.doesNotMatch(JSON.stringify(env.events()), /PRIVATE|message|stack/);
});

test('恶意长堆栈和循环 reason 保持有界上报，原业务请求仍立即完成', async () => {
    const env = harness();
    const reason = { name: 'RangeError' }; reason.cause = reason;
    reason.stack = 'RangeError: PRIVATE_KEY\n' + 'x'.repeat(100000) + '\n    at run (http://canvas.test/static/js/canvas.js:50:9)';
    env.dispatch('unhandledrejection', { reason });
    const pending = env.fetch('/api/models'); env.requests[0].resolve(http(200)); await pending;
    await env.tick();
    assert.equal(env.events()[0].error_type, 'RangeError');
    assert.ok(!env.events()[0].frames || env.events()[0].frames.length === 0);
    assert.ok(Buffer.byteLength(env.requests.at(-1).init.body) < 16384);
    assert.doesNotMatch(env.requests.at(-1).init.body, /PRIVATE|xxxxx/);
});

test('错误类别访问器只读一次，不能把第二次返回的正文送入日志', async () => {
    const env = harness();
    let reads = 0;
    env.dispatch('unhandledrejection', { reason: {
        get name() { return ++reads === 1 ? 'TypeError' : 'PRIVATE_KEY'; },
        stack: 'TypeError: PRIVATE_PROMPT\n    at run (http://canvas.test/static/js/canvas.js:10:2)',
    } });
    await env.tick();
    assert.equal(reads, 1);
    assert.equal(env.events()[0].error_type, 'TypeError');
    assert.doesNotMatch(JSON.stringify(env.events()), /PRIVATE/);
});
