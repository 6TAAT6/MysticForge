// 执行正式模型规范化函数，防止用户删除的模型在打开设置或保存时复活。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function normalize(item, seedDefaults = false) {
    const sourceRoot = process.env.SETTINGS_SOURCE_ROOT || path.join(__dirname, '..');
    const source = fs.readFileSync(path.join(sourceRoot, 'static/js/api-settings.js'), 'utf8');
    const sourceFunction = source.match(/function applyCliProtocolDefaults\([\s\S]*?\n\}/)[0];
    const env = vm.createContext({
        item: structuredClone(item), seedDefaults,
        unique: values => [...new Set(values)],
        CLI_PROTOCOLS: new Set(['codex', 'gemini-cli']),
        CODEX_DEFAULT_IMAGE_MODELS: ['gpt-image-2'], CODEX_DEFAULT_CHAT_MODELS: ['gpt-5.5'],
        GEMINI_CLI_DEFAULT_IMAGE_MODELS: ['auto'], GEMINI_CLI_DEFAULT_CHAT_MODELS: ['auto'],
    });
    vm.runInContext(sourceFunction + '\napplyCliProtocolDefaults(item, item.protocol, seedDefaults);', env);
    return JSON.parse(JSON.stringify(env.item));
}

test('已清空的 CLI 模型重新规范化后仍为空', () => {
    for (const protocol of ['codex', 'gemini-cli']) {
        const result = normalize({ protocol, image_models: [], chat_models: [], video_models: [] });
        assert.deepEqual(result.image_models, []);
        assert.deepEqual(result.chat_models, []);
    }
});

test('CLI 的自定义模型列表不会混入已删除的默认模型', () => {
    const result = normalize({ protocol:'codex', image_models:['custom-image'], chat_models:['custom-chat'] });
    assert.deepEqual(result.image_models, ['custom-image']);
    assert.deepEqual(result.chat_models, ['custom-chat']);
});

test('明确新建或恢复默认配置时仍能填入 CLI 默认模型', () => {
    const result = normalize({ protocol:'codex', image_models:[], chat_models:[] }, true);
    assert.deepEqual(result.image_models, ['gpt-image-2']);
    assert.deepEqual(result.chat_models, ['gpt-5.5']);
});
