const test = require('node:test');
const assert = require('node:assert/strict');
const { createNoticeState, normalizeNotice } = require('../static/js/release-notice.js');

function storage() {
    const values = new Map();
    return { getItem: key => values.get(key) || null, setItem: (key, value) => values.set(key, value) };
}
const notice = { id: 'release-one', title: '本次更新', items: ['导出更稳妥'] };

test('公告接受受限的同源图片字段并拒绝外部地址', () => {
    const withImage = normalizeNotice({
        ...notice,
        image: '/static/images/gemini-3.1-flash-image.png',
        image_alt: 'gemini-3.1-flash-image 模型入口截图'
    });
    assert.equal(withImage.image, '/static/images/gemini-3.1-flash-image.png');
    assert.equal(withImage.image_alt, 'gemini-3.1-flash-image 模型入口截图');
    assert.equal(normalizeNotice({ ...notice, image: 'https://example.com/image.png' }).image, '');
});

test('首次展示后同页和刷新后的同账号都不再提醒', () => {
    const local = storage();
    const first = createNoticeState({ local });
    assert.equal(first.claim('member-a', notice), true);
    assert.equal(first.claim('member-a', notice), false);
    assert.equal(createNoticeState({ local }).claim('member-a', notice), false);
});

test('不同账号或新公告各自可以提醒，回到旧公告不重复', () => {
    const state = createNoticeState({ local: storage() });
    assert.equal(state.claim('member-a', notice), true);
    assert.equal(state.claim('member-b', notice), true);
    assert.equal(state.claim('member-a', { ...notice, id: 'release-two' }), true);
    assert.equal(state.claim('member-a', notice), false);
});

test('同账号第二标签读共享记录时不再提醒', () => {
    const local = storage();
    const tabA = createNoticeState({ local });
    const tabB = createNoticeState({ local });
    assert.equal(tabA.claim('member-a', notice), true);
    assert.equal(tabB.claim('member-a', notice), false);
});

test('持久存储失败时在会话内去重，所有存储失败也不抛异常', () => {
    const blocked = { getItem() { throw new Error('禁用存储'); }, setItem() { throw new Error('禁用存储'); } };
    const session = storage();
    assert.equal(createNoticeState({ local: blocked, session }).claim('member-a', notice), true);
    assert.equal(createNoticeState({ local: blocked, session }).claim('member-a', notice), false);
    const state = createNoticeState({ local: blocked, session: blocked });
    assert.equal(state.claim('member-a', notice), true);
    assert.equal(state.claim('member-a', notice), false);
});

test('未登录、禁用或空内容不会显示或消费公告', () => {
    const state = createNoticeState({ local: storage() });
    assert.equal(state.claim('', notice), false);
    assert.equal(state.claim('member-a', { ...notice, enabled: false }), false);
    assert.equal(state.claim('member-a', { ...notice, items: [] }), false);
    assert.equal(state.claim('member-a', { ...notice, id: '' }), false);
    assert.equal(state.claim('member-a', notice), true);
});

test('卡片未能实际展示时不记已读，下次仍有机会提醒', () => {
    const local = storage();
    const state = createNoticeState({ local });
    assert.throws(() => state.claim('member-a', notice, () => { throw new Error('插入失败'); }), /插入失败/);
    assert.equal(createNoticeState({ local }).claim('member-a', notice), true);
});

test('自己的存储同步不收起卡片，其他标签的新记录只收起旧卡片', () => {
    const local = storage();
    const state = createNoticeState({ local });
    state.claim('member-a', notice);
    const key = 'jubao_release_notice:member-a:release-one';
    const ownEvent = { key, newValue:local.getItem(key) };
    assert.equal(state.shouldDismiss('member-a', notice, ownEvent), false);
    local.setItem(key, 'newer-tab');
    assert.equal(state.shouldDismiss('member-a', notice, ownEvent), false);
    assert.equal(state.shouldDismiss('member-a', notice, { key, newValue:'newer-tab' }), true);
    assert.equal(state.shouldDismiss('member-a', notice, { key:'unrelated', newValue:'newer-tab' }), false);
});
