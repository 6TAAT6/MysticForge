const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const scriptPath = path.join(__dirname, '../static/js/quick-tooltip.js');
const cssPath = path.join(__dirname, '../static/css/quick-tooltip.css');

function setup(t, body = '<button id="first" title="提示词库"><span>图标</span></button>') {
    const dom = new JSDOM(`<!doctype html><html><head></head><body>${body}</body></html>`, { runScripts: 'outside-only', pretendToBeVisual: true });
    const { window } = dom;
    const { document } = window;
    let now = 0;
    let serial = 0;
    const pending = new Map();
    window.setTimeout = (callback, delay = 0) => { const id = ++serial; pending.set(id, { at: now + delay, callback }); return id; };
    window.clearTimeout = id => pending.delete(id);
    function tick(ms) {
        const until = now + ms;
        while (true) {
            const next = [...pending.entries()].filter(([, task]) => task.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
            if (!next) break;
            now = next[1].at;
            pending.delete(next[0]);
            next[1].callback();
        }
        now = until;
    }
    const rect = { x: 100, y: 100, left: 100, right: 140, top: 100, bottom: 130, width: 40, height: 30 };
    window.HTMLElement.prototype.getBoundingClientRect = function () {
        return this.getAttribute('role') === 'tooltip'
            ? { ...rect, width: 120, height: 32, right: 220, bottom: 132 }
            : rect;
    };
    if (fs.existsSync(cssPath)) {
        const style = document.createElement('style');
        style.textContent = fs.readFileSync(cssPath, 'utf8');
        document.head.append(style);
    }
    window.eval(fs.existsSync(scriptPath) ? fs.readFileSync(scriptPath, 'utf8') : '');
    function event(element, type, options = {}) {
        const e = type.startsWith('key') ? new window.KeyboardEvent(type, { bubbles: true, cancelable: true, ...options })
            : type.startsWith('focus') ? new window.FocusEvent(type, { bubbles: true, cancelable: true, ...options })
                : new window.MouseEvent(type, { bubbles: true, cancelable: true, ...options });
        if (options.pointerType) Object.defineProperty(e, 'pointerType', { value: options.pointerType });
        element.dispatchEvent(e);
        return e;
    }
    const visible = () => [...document.querySelectorAll('[role="tooltip"]')].find(el => !el.hidden) || null;
    t.after(() => dom.window.close());
    return { window, document, first: document.getElementById('first'), event, tick, visible };
}

test('悬停 150ms 显示快速提示并在离开后恢复原生标题', t => {
    const h = setup(t);
    h.event(h.first.firstElementChild, 'pointerover');
    assert.equal(h.first.hasAttribute('title'), false, '等待期间也要抑制慢速原生提示');
    h.tick(149);
    assert.equal(h.visible(), null);
    h.tick(1);
    assert.equal(h.visible()?.textContent, '提示词库');
    assert.equal(h.window.getComputedStyle(h.visible()).pointerEvents, 'none');
    h.event(h.first, 'pointerout');
    assert.equal(h.visible(), null);
    assert.equal(h.first.title, '提示词库');
});

test('键盘聚焦即时显示且结束时保留原有和新增的无障碍描述', t => {
    const h = setup(t, '<span id="help">说明</span><button id="first" title="下载" aria-label="保存图片" aria-describedby="help">图标</button>');
    h.event(h.first, 'focusin');
    const tooltip = h.visible();
    assert.equal(tooltip?.textContent, '下载');
    assert.equal(h.first.getAttribute('aria-label'), '保存图片');
    assert.equal(h.first.getAttribute('aria-describedby'), `help ${tooltip.id}`);
    h.first.setAttribute('aria-describedby', `${h.first.getAttribute('aria-describedby')} external-help`);
    h.event(h.first, 'focusout');
    assert.equal(h.first.getAttribute('aria-describedby'), 'help external-help');
});

test('切换目标和目标内部移动不会显示旧提示或重复计时', t => {
    const h = setup(t, '<button id="first" title="素材库"><span>A</span><span>B</span></button><button id="second" title="提示词库">C</button>');
    const second = h.document.getElementById('second');
    h.event(h.first.firstElementChild, 'pointerover');
    h.tick(100);
    h.event(h.first.firstElementChild, 'pointerout', { relatedTarget: h.first.lastElementChild });
    h.event(h.first.lastElementChild, 'pointerover', { relatedTarget: h.first.firstElementChild });
    h.tick(50);
    assert.equal(h.visible()?.textContent, '素材库');
    h.event(h.first, 'pointerout', { relatedTarget: second });
    h.event(second, 'pointerover', { relatedTarget: h.first });
    assert.equal(h.visible(), null);
    h.tick(150);
    assert.equal(h.visible()?.textContent, '提示词库');
    assert.equal(h.first.title, '素材库');
});

test('动态增加的按钮可显示，普通正文标题不加入操作提示', t => {
    const h = setup(t, '<p id="plain" title="正文解释">正文</p>');
    h.event(h.document.getElementById('plain'), 'pointerover');
    h.tick(150);
    assert.equal(h.visible(), null);
    const button = h.document.createElement('button');
    button.title = '打开助手';
    h.document.body.append(button);
    h.event(button, 'pointerover');
    h.tick(150);
    assert.equal(h.visible()?.textContent, '打开助手');
});

test('标题在悬停期间更新会同步显示并恢复最新值', async t => {
    const h = setup(t);
    h.event(h.first, 'pointerover');
    h.tick(150);
    h.first.title = '收起助手';
    await Promise.resolve();
    assert.equal(h.visible()?.textContent, '收起助手');
    assert.equal(h.first.hasAttribute('title'), false);
    h.event(h.first, 'pointerout');
    assert.equal(h.first.title, '收起助手');
});

test('标题更新与离开同一事件轮次时不会覆盖新标题', t => {
    const h = setup(t);
    h.event(h.first, 'pointerover');
    h.tick(150);
    assert.ok(h.visible());
    h.first.title = '收起助手';
    h.event(h.first, 'pointerout');
    assert.equal(h.first.title, '收起助手');
});

test('目标被移出页面后关闭提示并恢复标题和无障碍属性', async t => {
    const h = setup(t);
    h.event(h.first, 'pointerover');
    h.tick(150);
    assert.ok(h.visible());
    h.first.remove();
    await Promise.resolve();
    assert.equal(h.visible(), null);
    assert.equal(h.first.title, '提示词库');
    assert.equal(h.first.hasAttribute('aria-describedby'), false);
});

for (const type of ['pointerdown', 'scroll', 'wheel', 'resize']) {
    test(`${type} 关闭当前提示且不阻断原操作`, t => {
        const h = setup(t);
        h.event(h.first, 'pointerover');
        h.tick(150);
        assert.ok(h.visible());
        const e = h.event(type === 'resize' ? h.window : h.first, type);
        assert.equal(h.visible(), null);
        assert.equal(e.defaultPrevented, false);
        assert.equal(h.first.title, '提示词库');
    });
}

test('Escape 可关闭，输入法合成键和原快捷键均不被拦截', t => {
    const h = setup(t);
    h.event(h.first, 'pointerover');
    h.tick(150);
    const composing = h.event(h.first, 'keydown', { key: 'Escape', isComposing: true });
    assert.ok(h.visible());
    assert.equal(composing.defaultPrevented, false);
    assert.equal(h.event(h.first, 'keydown', { key: 'c', ctrlKey: true }).defaultPrevented, false);
    assert.ok(h.visible());
    assert.equal(h.event(h.first, 'keydown', { key: 'Escape' }).defaultPrevented, false);
    assert.equal(h.visible(), null);
});

test('鼠标点击导致的聚焦和触摸操作不抢先显示提示', t => {
    const h = setup(t);
    h.event(h.first, 'pointerover', { pointerType: 'touch' });
    h.tick(150);
    assert.equal(h.visible(), null);
    h.event(h.first, 'pointerdown');
    h.event(h.first, 'focusin');
    assert.equal(h.visible(), null);
    h.event(h.first, 'keydown', { key: 'Tab' });
    h.event(h.first, 'focusin');
    assert.equal(h.visible()?.textContent, '提示词库');
});

test('边缘提示翻转且始终保留视口边距，不盖住按钮', t => {
    const h = setup(t);
    Object.defineProperty(h.window, 'innerWidth', { value: 320 });
    Object.defineProperty(h.window, 'innerHeight', { value: 240 });
    h.first.getBoundingClientRect = () => ({ left: 290, right: 320, top: 210, bottom: 240, width: 30, height: 30 });
    h.event(h.first, 'pointerover');
    h.tick(150);
    const tooltip = h.visible();
    assert.ok(tooltip);
    assert.equal(tooltip.style.left, '192px');
    assert.equal(tooltip.style.top, '170px');
});

test('隐藏或视口外的目标不会残留悬浮说明', t => {
    const h = setup(t);
    h.event(h.first, 'pointerover');
    assert.equal(h.first.hasAttribute('title'), false);
    h.first.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
    h.tick(150);
    assert.equal(h.visible(), null);
    assert.equal(h.first.title, '提示词库');
});
