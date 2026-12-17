(function(root) {
    'use strict';
    function normalizeNotice(value) {
        if(!value || value.enabled === false || typeof value.id !== 'string' || !value.id.trim() || value.id.length > 96) return null;
        const title = typeof value.title === 'string' ? value.title.trim().slice(0, 100) : '';
        const items = Array.isArray(value.items) ? value.items.filter(item => typeof item === 'string' && item.trim()).slice(0, 3).map(item => item.trim().slice(0, 160)) : [];
        const image = typeof value.image === 'string' && /^\/static\/images\/[A-Za-z0-9][A-Za-z0-9._-]{0,160}$/.test(value.image) ? value.image : '';
        const image_alt = typeof value.image_alt === 'string' ? value.image_alt.trim().slice(0, 160) : '';
        if(!title || !items.length) return null;
        return { id:value.id.trim(), title, items, date:typeof value.date === 'string' ? value.date.slice(0, 32) : '', image, image_alt };
    }
    function noticeKey(userId, noticeId) {
        return 'jubao_release_notice:' + encodeURIComponent(userId) + ':' + encodeURIComponent(noticeId);
    }
    function createNoticeState({ local, session } = {}) {
        const seen = new Set();
        const receipt = Date.now().toString(36) + ':' + Math.random().toString(36).slice(2);
        return {
            claim(userId, value, present = () => {}) {
                const notice = normalizeNotice(value);
                if(typeof userId !== 'string' || !userId || !notice) return false;
                const key = noticeKey(userId, notice.id);
                if(seen.has(key)) return false;
                for(const storage of [local, session]) {
                    try { if(storage?.getItem(key)) return false; } catch(e) {}
                }
                present();
                seen.add(key);
                for(const storage of [local, session]) {
                    try { storage?.setItem(key, receipt); } catch(e) {}
                }
                return true;
            },
            shouldDismiss(userId, notice, event) {
                const key = noticeKey(userId, notice.id);
                if(event.key !== key || !event.newValue || event.newValue === receipt) return false;
                // 忽略自身同步和迟到事件，只让最新领取公告的标签保留卡片。
                try { return local?.getItem(key) === event.newValue; } catch(e) { return false; }
            }
        };
    }
    if(typeof module === 'object' && module.exports) module.exports = { createNoticeState, normalizeNotice };
    if(!root?.document) return;

    function safeStorage(name) {
        try { return root[name]; } catch(e) { return null; }
    }
    const state = createNoticeState({ local:safeStorage('localStorage'), session:safeStorage('sessionStorage') });
    let loading = false;
    let dismissCurrent = null;
    function mount(userId, notice) {
        if(!root.document.body) return;
        const document = root.document;
        const card = document.createElement('aside');
        card.className = 'release-notice';
        card.setAttribute('aria-label', '版本更新公告');
        const header = document.createElement('div');
        header.className = 'release-notice-header';
        const logo = document.createElement('img');
        logo.src = '/static/images/jubao-mark.png';
        logo.alt = '';
        logo.width = 30;
        logo.height = 30;
        const label = document.createElement('span');
        label.className = 'release-notice-label';
        label.textContent = '版本更新';
        const date = document.createElement('span');
        date.className = 'release-notice-date';
        date.textContent = notice.date;
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'release-notice-close';
        close.setAttribute('aria-label', '关闭版本更新公告');
        close.textContent = '×';
        header.append(logo, label, date, close);
        const content = document.createElement('div');
        content.setAttribute('aria-live', 'polite');
        const title = document.createElement('h2');
        title.textContent = notice.title;
        const list = document.createElement('ul');
        for(const text of notice.items) {
            const item = document.createElement('li');
            item.textContent = text;
            list.append(item);
        }
        if(notice.image) {
            const imageWrap = document.createElement('div');
            imageWrap.className = 'release-notice-image-wrap';
            const image = document.createElement('img');
            image.className = 'release-notice-image';
            image.src = notice.image;
            image.alt = notice.image_alt || '公告配图';
            image.loading = 'lazy';
            image.decoding = 'async';
            image.addEventListener('error', () => imageWrap.remove(), { once:true });
            imageWrap.append(image);
            content.append(title, imageWrap, list);
        } else {
            content.append(title, list);
        }
        const footer = document.createElement('div');
        footer.className = 'release-notice-footer';
        const hint = document.createElement('span');
        hint.textContent = '继续安心创作';
        const done = document.createElement('button');
        done.type = 'button';
        done.className = 'release-notice-done';
        done.textContent = '知道了';
        footer.append(hint, done);
        const dismiss = () => { card.remove(); root.removeEventListener('storage', onStorage); };
        const onStorage = event => { if(state.shouldDismiss(userId, notice, event)) dismiss(); };
        close.addEventListener('click', dismiss);
        done.addEventListener('click', dismiss);
        card.append(header, content, footer);
        state.claim(userId, notice, () => {
            document.body.append(card);
            dismissCurrent?.();
            dismissCurrent = dismiss;
            root.addEventListener('storage', onStorage);
        });
    }
    async function show(user) {
        if(loading || !user?.id) return;
        loading = true;
        const controller = new AbortController();
        const timeout = root.setTimeout(() => controller.abort(), 8000);
        try {
            const response = await root.fetch('/static/release-notice.json', { cache:'no-store', signal:controller.signal });
            if(!response.ok) return;
            const notice = normalizeNotice(await response.json());
            if(!notice) return;
            const display = () => mount(String(user.id), notice);
            if(root.navigator?.locks?.request) {
                await root.navigator.locks.request(noticeKey(String(user.id), notice.id), display);
            } else {
                display();
            }
        } catch(e) {
            // 公告加载或存储受限时保持安静，不影响画布使用。
        } finally {
            root.clearTimeout(timeout);
            loading = false;
        }
    }
    root.StudioReleaseNotice = { show };
})(typeof window === 'undefined' ? null : window);
