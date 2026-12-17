(function(root) {
    'use strict';
    function createLiveStatsController({ fetch, render, setTimeout, clearTimeout, eventTarget }) {
        let currentUser = '';
        let resumeUser = null;
        let generation = 0;
        let pollTimer = null;
        let requestTimer = null;
        let request = null;
        const emptyView = status => ({ visible:status !== 'hidden', online:null, active:null, status });
        function stop() {
            generation++;
            currentUser = '';
            resumeUser = null;
            clearTimeout(pollTimer);
            clearTimeout(requestTimer);
            pollTimer = requestTimer = null;
            request?.abort();
            request = null;
            render(emptyView('hidden'));
        }
        async function poll(run) {
            if(run !== generation || !currentUser) return;
            const controller = new AbortController();
            request = controller;
            const timeout = setTimeout(() => controller.abort(), 8000);
            requestTimer = timeout;
            try {
                const response = await fetch('/api/admin/live-stats', { cache:'no-store', signal:controller.signal });
                if(run !== generation) return;
                if(response.status === 401 || response.status === 403) { stop(); return; }
                if(!response.ok) throw new Error('统计请求失败');
                const data = await response.json();
                if(run !== generation) return;
                if(!Number.isSafeInteger(data?.online_users) || data.online_users < 0 ||
                   !Number.isSafeInteger(data?.active_tasks) || data.active_tasks < 0 ||
                   data?.task_scope !== 'server_inflight') throw new Error('统计响应格式无效');
                render({ visible:true, online:data.online_users, active:data.active_tasks, status:'ready' });
            } catch(e) {
                if(run === generation && currentUser) render(emptyView('offline'));
            } finally {
                clearTimeout(timeout);
                if(request === controller) { request = null; requestTimer = null; }
                // 等待本轮结束后再计时，慢请求不会与下一轮重叠。
                if(run === generation && currentUser) pollTimer = setTimeout(() => poll(run), 2000);
            }
        }
        function start(user) {
            if(user?.username !== 'admin' || user.can_view_live_stats !== true || !user.id) { stop(); return; }
            if(currentUser === String(user.id)) return;
            stop();
            currentUser = String(user.id);
            resumeUser = { id:currentUser, username:'admin', can_view_live_stats:true };
            render(emptyView('loading'));
            poll(generation);
        }
        eventTarget?.addEventListener('pagehide', () => {
            const user = resumeUser;
            stop();
            resumeUser = user;
        });
        eventTarget?.addEventListener('pageshow', event => {
            // 页面缓存恢复不会再执行认证初始化；新请求仍由后端核验权限。
            if(event.persisted && resumeUser) start(resumeUser);
        });
        return { start, stop };
    }
    if(typeof module === 'object' && module.exports) module.exports = { createLiveStatsController };
    if(!root?.document) return;
    const tooltip = '在线：近 1 分钟保持联系的账号，同账号多标签只计 1 人。\n处理中：本服务排队或执行中的生成和对话请求，不含脱离服务、等待手动续查的云端任务。';
    function render(view) {
        root.document.querySelectorAll('[data-admin-live-stats]').forEach(widget => {
            widget.hidden = !view.visible;
            widget.dataset.status = view.status;
            widget.title = (view.status === 'offline' ? '统计暂不可用，正在重试。\n' : '') + tooltip;
            widget.querySelector('[data-live-online]').textContent = view.online === null ? '—' : String(view.online);
            widget.querySelector('[data-live-active]').textContent = view.active === null ? '—' : String(view.active);
            widget.setAttribute('aria-label', view.status === 'offline' ? '在线与处理统计暂不可用' : `在线 ${view.online === null ? '待获取' : view.online}，处理中 ${view.active === null ? '待获取' : view.active}`);
        });
    }
    root.StudioAdminLiveStats = createLiveStatsController({
        fetch:root.fetch.bind(root), render,
        setTimeout:root.setTimeout.bind(root), clearTimeout:root.clearTimeout.bind(root), eventTarget:root,
    });
})(typeof window === 'undefined' ? null : window);
