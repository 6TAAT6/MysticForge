const test = require('node:test');
const assert = require('node:assert/strict');
const { createLiveStatsController } = require('../static/js/admin-live-stats.js');

const admin = { id:'admin-id', username:'admin', can_view_live_stats:true };
const payload = { online_users:3, active_tasks:7, updated_at:1789099200, presence_window_seconds:60, task_scope:'server_inflight' };
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
    const pending = [];
    const views = [];
    const timers = new Map();
    let nextTimer = 0;
    const events = new EventTarget();
    const controller = createLiveStatsController({
        fetch(url, options) {
            return new Promise((resolve, reject) => {
                pending.push({ url, options, resolve: (data = payload, status = 200) => resolve({ ok:status < 400, status, json:async () => data }), reject });
                options.signal.addEventListener('abort', () => reject(new Error('请求已取消')), { once:true });
            });
        },
        render(view) { views.push(view); },
        setTimeout(fn, delay) { const id = ++nextTimer; timers.set(id, { fn, delay }); return id; },
        clearTimeout(id) { timers.delete(id); },
        eventTarget:events,
    });
    return { controller, pending, views, timers, events,
        last:() => views.at(-1),
        run(delay) {
            const entry = [...timers].find(([, value]) => value.delay === delay);
            assert.ok(entry, `应安排 ${delay}ms 定时器`);
            timers.delete(entry[0]);
            entry[1].fn();
        },
    };
}

test('只有 admin 账号和专用权限同时满足时才读取统计', async () => {
    const f = fixture();
    for(const user of [null, { ...admin, username:'member' }, { ...admin, can_view_live_stats:false }, { username:'admin' }]) {
        f.controller.start(user);
        assert.equal(f.last().visible, false);
    }
    assert.equal(f.pending.length, 0);
    f.controller.start(admin);
    assert.equal(f.pending.length, 1);
    assert.equal(f.pending[0].url, '/api/admin/live-stats');
    assert.equal(f.pending[0].options.cache, 'no-store');
    f.pending[0].resolve();
    await flush();
    assert.equal(f.last().visible, true);
    assert.equal(f.last().online, 3);
    assert.equal(f.last().active, 7);
});

test('慢请求未完成时不重复轮询，完成两秒后才发起下一轮', async () => {
    const f = fixture();
    f.controller.start(admin);
    f.controller.start(admin);
    assert.equal(f.pending.length, 1);
    assert.equal([...f.timers.values()].filter(timer => timer.delay === 2000).length, 0);
    f.pending[0].resolve();
    await flush();
    f.run(2000);
    assert.equal(f.pending.length, 2);
    assert.equal([...f.timers.values()].filter(timer => timer.delay === 2000).length, 0);
    f.controller.stop();
});

test('失败或异常响应清空旧数字，恢复后可正确显示零', async () => {
    const f = fixture();
    f.controller.start(admin);
    f.pending[0].resolve();
    await flush();
    f.run(2000);
    f.pending[1].reject(new Error('网络中断'));
    await flush();
    assert.equal(f.last().online, null);
    assert.equal(f.last().active, null);
    assert.equal(f.last().status, 'offline');
    f.run(2000);
    f.pending[2].resolve({ ...payload, active_tasks:'7' });
    await flush();
    assert.equal(f.last().status, 'offline');
    f.run(2000);
    f.pending[3].resolve({ ...payload, online_users:0, active_tasks:0 });
    await flush();
    assert.equal(f.last().online, 0);
    assert.equal(f.last().active, 0);
    assert.equal(f.last().status, 'ready');
    f.controller.stop();
});

test('401 和 403 隐藏数据并停止轮询', async () => {
    for(const status of [401, 403]) {
        const f = fixture();
        f.controller.start(admin);
        f.pending[0].resolve({}, status);
        await flush();
        assert.equal(f.last().visible, false);
        assert.equal(f.last().online, null);
        assert.equal(f.timers.size, 0);
    }
});

test('超时取消请求并显示不可用，下一轮仍可恢复', async () => {
    const f = fixture();
    f.controller.start(admin);
    f.run(8000);
    await flush();
    assert.equal(f.pending[0].options.signal.aborted, true);
    assert.equal(f.last().status, 'offline');
    assert.equal(f.last().online, null);
    f.run(2000);
    f.pending[1].resolve();
    await flush();
    assert.equal(f.last().online, 3);
    f.controller.stop();
});

test('换为普通账号后丢弃已收到但尚未解析的管理员数据', async () => {
    const f = fixture();
    f.controller.start(admin);
    f.pending[0].resolve();
    f.controller.start({ id:'member-id', username:'member', can_view_live_stats:false });
    await flush();
    assert.equal(f.last().visible, false);
    assert.equal(f.last().online, null);
    assert.equal(f.timers.size, 0);
});

test('离开页面取消在途请求与定时器，迟到响应不重新显示', async () => {
    const f = fixture();
    f.controller.start(admin);
    f.events.dispatchEvent(new Event('pagehide'));
    await flush();
    assert.equal(f.pending[0].options.signal.aborted, true);
    assert.equal(f.timers.size, 0);
    assert.equal(f.last().visible, false);
    f.pending[0].resolve();
    await flush();
    assert.equal(f.last().visible, false);
});

test('从页面缓存恢复已授权管理员时重新读取统计，普通 pageshow 不额外请求', async () => {
    const f = fixture();
    f.controller.start(admin);
    f.pending[0].resolve();
    await flush();
    f.events.dispatchEvent(new Event('pagehide'));
    assert.equal(f.last().visible, false);
    f.events.dispatchEvent(new Event('pageshow'));
    assert.equal(f.pending.length, 1);
    f.events.dispatchEvent(Object.assign(new Event('pageshow'), { persisted:true }));
    assert.equal(f.pending.length, 2);
    assert.equal(f.last().online, null);
    f.pending[1].resolve({ ...payload, online_users:5 });
    await flush();
    assert.equal(f.last().visible, true);
    assert.equal(f.last().online, 5);
    f.controller.stop();
});

test('权限拒绝后清除页面恢复资格，不能借缓存恢复重新启用统计', async () => {
    for(const status of [401, 403]) {
        const f = fixture();
        f.controller.start(admin);
        f.events.dispatchEvent(new Event('pagehide'));
        await flush();
        f.events.dispatchEvent(Object.assign(new Event('pageshow'), { persisted:true }));
        assert.equal(f.pending.length, 2);
        f.pending[1].resolve({}, status);
        await flush();
        f.events.dispatchEvent(new Event('pagehide'));
        f.events.dispatchEvent(Object.assign(new Event('pageshow'), { persisted:true }));
        assert.equal(f.pending.length, 2);
        assert.equal(f.last().visible, false);
        assert.equal(f.timers.size, 0);
    }
});
