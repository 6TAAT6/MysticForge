// 直接执行生产脚本；DOM 和网络仅使用内存替身，不访问真实平台或密钥。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}
function response(data, ok = true) {
    return { ok, json: async () => data };
}
function harness(filename) {
    const elements = new Map();
    function element(id) {
        if (elements.has(id)) return elements.get(id);
        const listeners = new Map();
        const item = {
            value: '', textContent: '', innerHTML: '', style: {}, dataset: {},
            classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
            addEventListener(type, listener) { listeners.set(type, listener); },
            dispatchEvent(event) { listeners.get(event.type)?.(event); },
            querySelector(selector) { return element(`${id} ${selector}`); },
            querySelectorAll() { return []; },
            click() {}, setAttribute() {}, removeAttribute() {}, getBoundingClientRect() { return { width: 800, height: 600 }; },
        };
        elements.set(id, item);
        return item;
    }
    const requests = [];
    const context = vm.createContext({
        console: { error() {}, log() {}, warn() {} },
        document: { getElementById: element, createElement: tag => element(`created:${tag}`), querySelector: element, querySelectorAll: () => [], addEventListener() {}, body: element('body') },
        window: { addEventListener() {}, parent: { postMessage() {} }, top: { postMessage() {} } },
        Event: class { constructor(type) { this.type = type; } },
        URL: { revokeObjectURL() {}, createObjectURL: file => `blob:${file.name}` },
        FormData: class { append() {} },
        BroadcastChannel: class { postMessage() {} },
        alert() {}, confirm: () => true,
        setTimeout() {}, requestAnimationFrame() {},
        fetch(url, options = {}) { const pending = deferred(); requests.push({ url, options, ...pending }); return pending.promise; },
    });
    const root = process.env.SETTINGS_SOURCE_ROOT || path.join(__dirname, '..');
    vm.runInContext(fs.readFileSync(path.join(root, 'static/js', filename), 'utf8'), context, { filename });
    return { run: code => vm.runInContext(code, context), elements, element, requests };
}
function comfy() {
    const env = harness('comfyui-settings.js');
    // 图形绘制不参与目标绑定，保留真实加载、保存、删除与状态更新函数。
    env.run('renderEditor = () => {}; renderPreview = () => {}; renderWorkspaceView = () => {}; graphFit = () => {};');
    return env;
}
function workflow(title) {
    return { workflow: { '1': { class_type: 'Note', inputs: { text: title } } }, config: { title, fields: [] }, builtin: false };
}
async function load(env, name, title) {
    const pending = env.run(`selectWorkflow(${JSON.stringify(name)})`);
    env.requests.at(-1).resolve(response(workflow(title)));
    await pending;
}
function setupProviders(env) {
    env.run(`providers = [
        {id:'other', name:'其他平台', base_url:'https://other.example/v1', protocol:'openai', image_models:[], chat_models:[], video_models:[]},
        {id:'runninghub', name:'RunningHub', base_url:'https://www.runninghub.cn', protocol:'runninghub', image_models:[], chat_models:[], video_models:[]}
    ]; selectedId = 'other'; renderEditor();`);
}

test('RunningHub 推荐保存精确写入 RunningHub，其他可见平台不接收其 Key 或协议', async () => {
    const env = harness('api-settings.js');
    setupProviders(env);
    const index = env.run('RECOMMENDED_APIS.findIndex(api => api.id === "runninghub")');
    env.element(`recommendPanel [data-recommend-key="${index}"]`).value = 'synthetic-runninghub-key';
    const pending = env.run(`saveRecommendedApi(${index})`);
    const request = env.requests.at(-1);
    assert.equal(request.url, '/api/providers');
    const payload = JSON.parse(request.options.body);
    assert.equal(payload.find(p => p.id === 'runninghub').api_key, 'synthetic-runninghub-key');
    assert.equal(payload.find(p => p.id === 'other').api_key, undefined);
    assert.equal(payload.find(p => p.id === 'other').protocol, 'openai');
    assert.equal(env.run('visibleProviders().some(item => item.id === "runninghub")'), false);
    request.resolve(response({ providers: payload.map(({ api_key, ...item }) => item) }));
    await pending;
});

test('工作流 A 的迟到响应不能替换 B 的配置或被保存到 B', async () => {
    const env = comfy();
    const first = env.run('selectWorkflow("A.json")');
    const second = env.run('selectWorkflow("B.json")');
    env.requests[1].resolve(response(workflow('B 配置')));
    await second;
    env.requests[0].resolve(response(workflow('A 配置')));
    await first;
    const saving = env.run('onSave()');
    const request = env.requests.at(-1);
    assert.equal(request.url, '/api/workflows/B.json/config');
    assert.equal(JSON.parse(request.options.body).title, 'B 配置');
    request.resolve(response({}, false));
    await saving;
});

test('加载 B 期间保存仍显示的 A 配置时，写入对象仍为 A', async () => {
    const env = comfy();
    await load(env, 'A.json', 'A 配置');
    const switching = env.run('selectWorkflow("B.json")');
    const saving = env.run('onSave()');
    const request = env.requests.at(-1);
    assert.equal(request.url, '/api/workflows/A.json/config');
    assert.equal(JSON.parse(request.options.body).title, 'A 配置');
    request.resolve(response({}, false));
    await saving;
    env.requests[1].resolve(response(workflow('B 配置')));
    await switching;
});

test('同名工作流连续重载时，较早请求不能覆盖较新的配置', async () => {
    const env = comfy();
    const first = env.run('selectWorkflow("A.json")');
    const second = env.run('selectWorkflow("A.json")');
    env.requests[1].resolve(response(workflow('较新配置')));
    await second;
    env.requests[0].resolve(response(workflow('较早配置')));
    await first;
    assert.equal(env.run('currentConfig.title'), '较新配置');
});

test('A 的迟到加载失败不能覆盖 B 的状态', async () => {
    const env = comfy();
    const first = env.run('selectWorkflow("A.json")');
    await load(env, 'B.json', 'B 配置');
    env.requests[0].reject(new Error('合成加载失败'));
    await first;
    assert.equal(env.element('status').textContent, '');
});

test('保存 A 的响应到达后不会把 B 的状态标记为已保存', async () => {
    const env = comfy();
    await load(env, 'A.json', 'A 配置');
    const saving = env.run('onSave()');
    const request = env.requests.at(-1);
    await load(env, 'B.json', 'B 配置');
    env.run('loadList = async () => {}; setStatus("B 尚未保存");');
    request.resolve(response({}));
    await saving;
    assert.equal(env.element('status').textContent, 'B 尚未保存');
});

test('删除 A 的响应到达后不会清空已经打开的 B', async () => {
    const env = comfy();
    await load(env, 'A.json', 'A 配置');
    const deleting = env.run('onDelete()');
    const request = env.requests.at(-1);
    await load(env, 'B.json', 'B 配置');
    env.run('loadList = async () => {};');
    request.resolve(response({}));
    await deleting;
    assert.equal(env.run('selectedName'), 'B.json');
    assert.equal(env.run('currentConfig.title'), 'B 配置');
});

test('平台 A 保存响应到达时保留用户刚在平台 B 输入的配置', async () => {
    const env = harness('api-settings.js');
    setupProviders(env);
    const saving = env.run('saveProviders()');
    const request = env.requests.at(-1);
    const payload = JSON.parse(request.options.body);
    env.run('selectedId = "runninghub"; renderEditor();');
    env.element('nameInput').value = 'B 的新名称';
    env.element('rhFreeKeyInput').value = 'synthetic-new-key';
    request.resolve(response({ providers: payload }));
    await saving;
    assert.equal(env.element('nameInput').value, 'B 的新名称');
    assert.equal(env.element('rhFreeKeyInput').value, 'synthetic-new-key');
    assert.equal(env.run('provider().id'), 'runninghub');
});

test('加载 B 期间运行仍显示的 A 配置时，任务发送给 A', async () => {
    const env = comfy();
    await load(env, 'A.json', 'A 配置');
    const switching = env.run('selectWorkflow("B.json")');
    const running = env.run('onRun()');
    const request = env.requests.at(-1);
    assert.equal(request.url, '/api/workflows/A.json/run');
    assert.equal(JSON.parse(request.options.body).config.title, 'A 配置');
    request.resolve(response({ images: ['A.png'] }));
    await running;
    env.requests[1].resolve(response(workflow('B 配置')));
    await switching;
});

test('A 的生成测试完成后不会把结果写到 B 的预览', async () => {
    const env = comfy();
    await load(env, 'A.json', 'A 配置');
    const running = env.run('onRun()');
    const request = env.requests.at(-1);
    await load(env, 'B.json', 'B 配置');
    request.resolve(response({ images: ['A.png'] }));
    await running;
    assert.equal(env.run('runResult'), null);
    assert.equal(env.element('status').textContent, '');
});

test('Key 保存期间继续输入的新 Key 不被旧保存回调清空', async () => {
    const env = harness('api-settings.js');
    setupProviders(env);
    env.element('keyInput').value = 'synthetic-first-key';
    const saving = env.run('saveKeyOnly()');
    const request = env.requests.at(-1);
    env.element('keyInput').value = 'synthetic-second-key';
    request.resolve(response({ providers: JSON.parse(request.options.body) }));
    await saving;
    assert.equal(env.element('keyInput').value, 'synthetic-second-key');
});

test('RunningHub Key 保存期间继续输入的新 Key 不被旧保存回调清空', async () => {
    const env = harness('api-settings.js');
    setupProviders(env);
    env.run('selectedId = "runninghub"; renderEditor();');
    env.element('rhFreeKeyInput').value = 'synthetic-first-key';
    const saving = env.run('saveRhKeyOnly("free")');
    const request = env.requests.at(-1);
    env.element('rhFreeKeyInput').value = 'synthetic-second-key';
    request.resolve(response({ providers: JSON.parse(request.options.body) }));
    await saving;
    assert.equal(env.element('rhFreeKeyInput').value, 'synthetic-second-key');
});

test('A 的图片上传迟到完成不会写入 B 的同名字段', async () => {
    const env = comfy();
    await load(env, 'A.json', 'A 配置');
    env.run('currentConfig.fields = [{id:"media", type:"image"}]; pickImage("media");');
    const input = env.element('created:input');
    input.files = [{ name: 'A.png' }];
    const uploading = input.onchange();
    const request = env.requests.at(-1);
    await load(env, 'B.json', 'B 配置');
    env.run('previewValues.media = "B.png";');
    request.resolve(response({ files: [{ comfy_name: 'uploaded-A.png' }] }));
    await uploading;
    assert.equal(env.run('previewValues.media'), 'B.png');
});

test('同一图片字段连续上传时，较早上传完成不会覆盖较新文件', async () => {
    const env = comfy();
    await load(env, 'A.json', 'A 配置');
    env.run('currentConfig.fields = [{id:"media", type:"image"}]; pickImage("media");');
    const input = env.element('created:input');
    input.files = [{ name: 'first.png' }];
    const first = input.onchange();
    const firstRequest = env.requests.at(-1);
    input.files = [{ name: 'second.png' }];
    const second = input.onchange();
    env.requests.at(-1).resolve(response({ files: [{ comfy_name: 'uploaded-second.png' }] }));
    await second;
    firstRequest.resolve(response({ files: [{ comfy_name: 'uploaded-first.png' }] }));
    await first;
    assert.equal(env.run('previewValues.media'), 'uploaded-second.png');
});

test('保存 A 期间原地修改配置后，旧响应不能把新内容标记为已保存', async () => {
    const env = comfy();
    await load(env, 'A.json', 'A 原配置');
    env.run('loadList = async () => {};');
    const saving = env.run('onSave()');
    const request = env.requests.at(-1);
    env.run('updateWorkflowTitle("A 后续修改");');
    request.resolve(response({}));
    await saving;
    assert.equal(JSON.parse(request.options.body).title, 'A 原配置');
    assert.equal(env.run('currentConfig.title'), 'A 后续修改');
    assert.equal(env.element('status').textContent, '');
});

test('加载 B 时删除仍显示的 A 不会取消 B 的合法加载', async () => {
    const env = comfy();
    await load(env, 'A.json', 'A 配置');
    const switching = env.run('selectWorkflow("B.json")');
    const loadingB = env.requests.at(-1);
    env.run('loadList = async () => {};');
    const deleting = env.run('onDelete()');
    const request = env.requests.at(-1);
    assert.equal(request.url, '/api/workflows/A.json');
    request.resolve(response({}));
    await deleting;
    loadingB.resolve(response(workflow('B 配置')));
    await switching;
    assert.equal(env.run('selectedName'), 'B.json');
    assert.equal(env.run('loadedWorkflowName'), 'B.json');
    assert.equal(env.run('currentConfig.title'), 'B 配置');
});
