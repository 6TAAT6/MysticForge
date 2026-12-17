(function () {
    'use strict';

    // 只监听操作元素；动态节点不需要注册，也不扫描画布内容。
    const actions = 'button,a[href],input:not([type="hidden"]),select,textarea,summary,' +
        '[role="button"],[role="link"],[role="menuitem"],[tabindex],[onclick],[ondblclick],' +
        '[data-quick-tooltip],.prompt-resize,.preview-compare-handle,.minimap';
    let active = null;
    let bubble = null;
    let pointerFocus = false;

    function targetFor(target) {
        if (!(target instanceof Element)) return null;
        if (active && active.element.contains(target)) return active.element;
        const titled = target.closest('[title]');
        return titled && titled.matches(actions) && titled.title.trim() ? titled : null;
    }

    function ensureBubble() {
        if (bubble) return bubble;
        bubble = document.createElement('div');
        let id = 'jubao-quick-tooltip';
        for (let suffix = 1; document.getElementById(id); suffix += 1) id = `jubao-quick-tooltip-${suffix}`;
        bubble.id = id;
        bubble.className = 'jubao-quick-tooltip';
        bubble.setAttribute('role', 'tooltip');
        bubble.hidden = true;
        document.body.appendChild(bubble);
        return bubble;
    }

    function close() {
        const previous = active;
        if (!previous) return;
        active = null;
        clearTimeout(previous.timer);
        previous.titleObserver.disconnect();
        previous.treeObserver.disconnect();
        // 同一事件轮次里的新标题优先，不能被旧值覆盖。
        if (!previous.element.hasAttribute('title')) previous.element.setAttribute('title', previous.text);
        if (bubble) {
            bubble.hidden = true;
            const descriptions = (previous.element.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
            const remaining = descriptions.filter(id => id !== bubble.id);
            if (remaining.length) previous.element.setAttribute('aria-describedby', remaining.join(' '));
            else if (descriptions.includes(bubble.id)) previous.element.removeAttribute('aria-describedby');
        }
    }

    function position() {
        if (!active || !active.element.isConnected) { close(); return false; }
        const anchor = active.element.getBoundingClientRect();
        const width = window.innerWidth;
        const height = window.innerHeight;
        if (!anchor.width || !anchor.height || anchor.bottom <= 0 || anchor.top >= height || anchor.right <= 0 || anchor.left >= width) {
            close();
            return false;
        }
        const tip = bubble.getBoundingClientRect();
        const margin = 8;
        const below = anchor.bottom + margin;
        const above = anchor.top - margin - tip.height;
        let left = (anchor.left + anchor.right - tip.width) / 2;
        let top = below + tip.height <= height - margin ? below : above;
        // 纵向放不下时尝试左右空位，最后限制在视口边界内。
        if (top < margin) {
            if (anchor.right + margin + tip.width <= width - margin) left = anchor.right + margin;
            else if (anchor.left - margin - tip.width >= margin) left = anchor.left - margin - tip.width;
            top = (anchor.top + anchor.bottom - tip.height) / 2;
        }
        bubble.style.left = `${Math.max(margin, Math.min(left, width - tip.width - margin))}px`;
        bubble.style.top = `${Math.max(margin, Math.min(top, height - tip.height - margin))}px`;
        return true;
    }

    function show() {
        if (!active) return;
        if (!active.text.trim()) { close(); return; }
        const tooltip = ensureBubble();
        tooltip.textContent = active.text;
        tooltip.hidden = false;
        if (!position()) return;
        const descriptions = (active.element.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
        if (!descriptions.includes(tooltip.id)) descriptions.push(tooltip.id);
        active.element.setAttribute('aria-describedby', descriptions.join(' '));
    }

    function open(element, immediate) {
        if (!element) { close(); return; }
        if (active && active.element === element) {
            if (immediate) { clearTimeout(active.timer); show(); }
            return;
        }
        close();
        const text = element.getAttribute('title');
        if (!text || !text.trim()) return;
        element.removeAttribute('title');
        const state = { element, text, timer: null, titleObserver: null, treeObserver: null };
        state.titleObserver = new MutationObserver(() => {
            if (active !== state || !element.hasAttribute('title')) return;
            state.text = element.getAttribute('title');
            // 仅观察当前目标；暂时断开以免自己的 title 清除再次触发。
            state.titleObserver.disconnect();
            element.removeAttribute('title');
            state.titleObserver.observe(element, { attributes: true, attributeFilter: ['title'] });
            if (!state.text.trim()) close();
            else if (bubble && !bubble.hidden) show();
        });
        state.treeObserver = new MutationObserver(() => {
            if (active === state && !element.isConnected) close();
        });
        active = state;
        state.titleObserver.observe(element, { attributes: true, attributeFilter: ['title'] });
        // 只在提示有效期间检查连接状态，不遍历任何变化的子树。
        state.treeObserver.observe(document.documentElement, { childList: true, subtree: true });
        if (immediate) show();
        else state.timer = setTimeout(show, 150);
    }

    document.addEventListener('pointerover', event => {
        if (event.pointerType === 'touch' || event.buttons) return;
        open(targetFor(event.target), false);
    }, true);
    document.addEventListener('pointerout', event => {
        if (active && active.element.contains(event.target) && !(event.relatedTarget instanceof Node && active.element.contains(event.relatedTarget))) close();
    }, true);
    document.addEventListener('pointerdown', () => { pointerFocus = true; close(); }, true);
    document.addEventListener('focusin', event => {
        if (!pointerFocus) open(targetFor(event.target), true);
    }, true);
    document.addEventListener('focusout', event => {
        if (active && active.element.contains(event.target) && !(event.relatedTarget instanceof Node && active.element.contains(event.relatedTarget))) close();
    }, true);
    document.addEventListener('keydown', event => {
        if (event.isComposing || event.keyCode === 229) return;
        pointerFocus = false;
        if (event.key === 'Escape') close();
    }, true);
    document.addEventListener('scroll', close, { capture: true, passive: true });
    document.addEventListener('wheel', close, { capture: true, passive: true });
    document.addEventListener('visibilitychange', () => { if (document.hidden) close(); });
    window.addEventListener('resize', close, { passive: true });
    window.addEventListener('blur', close);
    window.addEventListener('pagehide', close);
}());
