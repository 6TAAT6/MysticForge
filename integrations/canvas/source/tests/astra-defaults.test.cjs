// 执行真实的模型解析和节点创建函数；配置、存储及网络仅使用合成数据。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = process.env.ASTRA_SOURCE_ROOT || path.join(__dirname, '..');
const providers = () => [
    {id:'comfly', enabled:true, chat_models:['legacy-chat'], image_models:['gpt-image-2.5-sunburst']},
    {id:'disabled', enabled:false, chat_models:['gpt-6-astra']},
    {id:'custom-api-6', name:'GPT-6.0', enabled:true, chat_models:['gpt-5.6', 'gpt-5.6-sol', 'gpt-6', 'gpt-6-astra']},
];
function functionsFrom(source, names, indent='') {
    return names.map(name => {
        const start = new RegExp(`^${indent}(?:async )?function ${name}\\(`, 'm').exec(source);
        assert.ok(start, `找不到生产函数 ${name}`);
        const rest = source.slice(start.index);
        const end = new RegExp(`^${indent}\\}`, 'm').exec(rest);
        assert.ok(end, `找不到函数结尾 ${name}`);
        return rest.slice(0, end.index + indent.length + 1);
    }).join('\n');
}
function canvasHarness(smart=false, apiProviders=providers()) {
    const source = fs.readFileSync(path.join(root, smart ? 'static/js/smart-canvas.js' : 'static/js/canvas.js'), 'utf8');
    const ctx = {
        apiProviders, nodes:[], chatModels:[], localChatModels:[], hasManagedChatModels:false,
        uid: value => value, addNode: node => node, pushUndo(){}, render(){}, scheduleSave(){},
        nextReferenceNodeNumber: () => 1, defaultPoint: () => ({x:0,y:0}),
        llmInputImages: () => [], llmInputVideos: () => [],
        cascadeFetch: async (url, options) => {ctx.sent = {url, body:JSON.parse(options.body)};return {ok:true, json:async () => ({text:'合成完成'})};},
    };
    vm.createContext(ctx);
    const constant = source.match(/^const DEFAULT_CHAT_MODEL = .*;$/m)?.[0] || '';
    const names = smart
        ? ['chatApiProviders', 'resolveChatProviderId', 'providerChatModels', 'resolveChatModel', 'createPromptNode']
        : ['uniqueModels', 'defaultApiProviders', 'chatApiProviders', 'resolveChatProviderId', 'providerChatModels', 'defaultChatProviderId', 'allChatModels', 'resolveChatModel', 'addLLMNode', 'addReferenceTextNode', 'callCanvasLLM'];
    vm.runInContext(constant + '\n' + functionsFrom(source, names), ctx);
    return ctx;
}
test('普通画布新建 LLM 和文本节点从可用平台选择 Astra，不受列表顺序影响', async () => {
    const ctx = canvasHarness();
    for(const create of ['addLLMNode', 'addReferenceTextNode']) {
        const node = ctx[create]({x:1,y:2});
        assert.equal(node.llmProvider, 'custom-api-6');
        assert.equal(node.model, 'gpt-6-astra');
        await ctx.callCanvasLLM(node, '合成请求');
        assert.equal(ctx.sent.body.provider, 'custom-api-6');
        assert.equal(ctx.sent.body.model, 'gpt-6-astra');
    }
});
test('普通画布原有节点的显式模型继续发往原平台', async () => {
    const ctx = canvasHarness();
    await ctx.callCanvasLLM({llmProvider:'custom-api-6', model:'gpt-5.6-sol'}, '合成请求');
    assert.equal(ctx.sent.body.model, 'gpt-5.6-sol');
    assert.equal(ctx.sent.body.provider, 'custom-api-6');
});
test('普通画布缺失 Astra 时选用可用平台实际模型', () => {
    const ctx = canvasHarness(false, [providers()[0]]);
    assert.equal(ctx.addLLMNode({x:0,y:0}).model, 'legacy-chat');
});
test('智能画布新建提示词节点默认 Astra，保留已有模型且缺失时正确回退', () => {
    const ctx = canvasHarness(true);
    const node = ctx.createPromptNode(1, 2);
    assert.equal(node.llmProvider, 'custom-api-6');
    assert.equal(node.llmModel, 'gpt-6-astra');
    assert.equal(ctx.resolveChatModel('gpt-5.6-sol', 'custom-api-6'), 'gpt-5.6-sol');
    assert.equal(ctx.resolveChatModel('', 'comfly'), 'legacy-chat');
    const fallback = canvasHarness(true, [providers()[0]]).createPromptNode(1, 2);
    assert.equal(fallback.llmModel, 'legacy-chat');
});
function chatHarness(saved={}, apiProviders=providers()) {
    const source = fs.readFileSync(path.join(root, 'static/gpt-chat.html'), 'utf8');
    const storage = new Map([['gpt_chat_settings_v1', JSON.stringify(saved)]]);
    const ctx = {
        localStorage:{getItem:k=>storage.get(k)||null, setItem:(k,v)=>storage.set(k,v)},
        uuid:()=> '合成用户', normalizeChatCustomSize:()=>'',
        fetch:async () => ({ok:true,status:200,json:async () => ({api_providers:apiProviders, chat_model:'gpt-5.6-sol', chat_models:['legacy-chat','gpt-5.6-sol','gpt-6-astra'], image_model:'gpt-image-2.5-sunburst'})}),
        document:{getElementById:()=>null},
        setMode(){}, updateModelLabel(){},
    };
    vm.createContext(ctx);
    const setup = source.slice(source.indexOf('        const USER_KEY'), source.indexOf('        let refs = []'));
    const initialConfig = source.match(/^        let config = .*;$/m)[0];
    const names = ['uniqueModels','chatProviders','imageProviders','providerById','validateSavedProviderState','loadConfig','saveChatSettings','readChatResponse','chatRequestError','chatSubmissionError','setChatConnectionStatus'];
    vm.runInContext(setup + '\n' + initialConfig + '\n' + functionsFrom(source, names, '        '), ctx);
    return {ctx, storage, run:code=>vm.runInContext(code, ctx)};
}
test('内置聊天首次加载选择 Astra 平台，保存后的刷新也使用相同默认', async () => {
    const h = chatHarness();
    await h.ctx.loadConfig();
    assert.equal(h.run('provider'), 'custom-api-6');
    assert.equal(h.run('activeChatModel'), 'gpt-6-astra');
    const again = chatHarness(JSON.parse(h.storage.get('gpt_chat_settings_v1')));
    await again.ctx.loadConfig();
    assert.equal(again.run('activeChatModel'), 'gpt-6-astra');
});
test('内置聊天保留用户已选择的其他有效平台和模型', async () => {
    const h = chatHarness({defaultChatModelVersion:1, provider:'custom-api-6', activeChatModel:'gpt-6', chatProviderModels:{'custom-api-6':'gpt-6'}});
    await h.ctx.loadConfig();
    assert.equal(h.run('provider'), 'custom-api-6');
    assert.equal(h.run('activeChatModel'), 'gpt-6');
});
test('内置聊天仅迁移含 Astra 平台的旧默认，并在用户再次选择旧模型后保持选择', async () => {
    const h = chatHarness({defaultChatModelVersion:1, provider:'custom-api-6', activeChatModel:'gpt-5.6-sol', chatProviderModels:{'custom-api-6':'gpt-5.6-sol'}});
    await h.ctx.loadConfig();
    assert.equal(h.run('activeChatModel'), 'gpt-6-astra');
    h.run("activeChatModel='gpt-5.6-sol'; chatProviderModels[provider]=activeChatModel; saveChatSettings();");
    await h.ctx.loadConfig();
    assert.equal(h.run('activeChatModel'), 'gpt-5.6-sol');
    const again = chatHarness(JSON.parse(h.storage.get('gpt_chat_settings_v1')));
    await again.ctx.loadConfig();
    assert.equal(again.run('activeChatModel'), 'gpt-5.6-sol');
});
test('内置聊天不迁移未提供 Astra 的其他平台旧模型', async () => {
    const h = chatHarness({defaultChatModelVersion:1, provider:'other', activeChatModel:'gpt-5.6-sol'}, [...providers(), {id:'other', chat_models:['gpt-5.6-sol']}]);
    await h.ctx.loadConfig();
    assert.equal(h.run('provider'), 'other');
    assert.equal(h.run('activeChatModel'), 'gpt-5.6-sol');
});
test('内置聊天未配置 Astra 时不向平台传入不存在的模型', async () => {
    const h = chatHarness({}, [providers()[0]]);
    await h.ctx.loadConfig();
    assert.equal(h.run('provider'), 'comfly');
    assert.equal(h.run('activeChatModel'), 'legacy-chat');
});
