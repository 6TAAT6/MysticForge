// 仅收集固定诊断字段；业务内容、异常原文和凭据不进入上报。
(function () {
    'use strict';
    if (window.__jubaoDiagnosticsInstalled || typeof window.fetch !== 'function') return;
    window.__jubaoDiagnosticsInstalled = true;

    const originalFetch = window.fetch;
    const endpoint = '/api/diagnostics/client-events';
    const queue = [];
    const seen = new Set();
    let timer = null;
    let periodStart = Date.now();
    let accepted = 0;

    // 固定路由先匹配，资源名称和未知路径一律转换为模板。
    const fixedRoutes = new Set([
        '/api/ai/import-local-image', '/api/ai/upload', '/api/ai/upload-base64',
        '/api/angle/generate', '/api/angle/poll_status', '/api/app-info',
        '/api/asset-classification-prompt', '/api/asset-library', '/api/asset-library/categories',
        '/api/asset-library/items', '/api/asset-library/items/batch', '/api/asset-library/items/classify',
        '/api/asset-library/items/crop', '/api/asset-library/items/delete', '/api/asset-library/items/move',
        '/api/asset-library/libraries', '/api/asset-library/workflows/upload',
        '/api/auth/login', '/api/auth/logout', '/api/auth/me', '/api/canvas-assets',
        '/api/canvas-assets/check', '/api/canvas-assets/download', '/api/canvas-comfy-tasks',
        '/api/canvas-image-tasks', '/api/canvas-llm', '/api/canvas-video',
        '/api/canvas-workflows/export', '/api/canvas-workflows/export-to-library',
        '/api/canvas-workflows/import', '/api/canvases', '/api/canvases/trash',
        '/api/chat', '/api/chat/agent', '/api/chat/stream', '/api/check-update',
        '/api/cloud-video/upload', '/api/codex/help', '/api/codex/status',
        '/api/comfyui/instances', '/api/comfyui/upload-base64', '/api/config', '/api/config/token',
        '/api/conversations', '/api/download-output', '/api/gemini-cli/help', '/api/gemini-cli/status',
        '/api/generate', '/api/history', '/api/history/delete', '/api/image-jpeg', '/api/image-params',
        '/api/image-task-query', '/api/jimeng/credit', '/api/jimeng/help', '/api/jimeng/login/start',
        '/api/jimeng/login/status', '/api/jimeng/logout', '/api/jimeng/query-media', '/api/jimeng/status',
        '/api/local-assets', '/api/local-assets/caption', '/api/local-assets/classify',
        '/api/local-assets/delete', '/api/local-assets/folders', '/api/local-assets/import-urls',
        '/api/local-assets/items', '/api/local-assets/move', '/api/local-assets/upload',
        '/api/media-preview', '/api/models', '/api/ms/generate', '/api/online-image', '/api/projects',
        '/api/prompt-libraries', '/api/prompt-libraries/categories', '/api/prompt-libraries/items',
        '/api/prompt-libraries/items/delete', '/api/providers', '/api/providers/fetch-models',
        '/api/providers/probe-async', '/api/providers/test-connection', '/api/queue_status',
        '/api/runninghub/app-info', '/api/runninghub/query', '/api/runninghub/submit',
        '/api/runninghub/upload-asset', '/api/runninghub/workflow-info', '/api/runninghub/workflow-submit',
        '/api/runninghub/workflows', '/api/runninghub/workflows/fetch', '/api/shared-folders',
        '/api/shared-folders/import', '/api/smart-canvas/group-export', '/api/smart-canvas/prompt-templates',
        '/api/storage-files', '/api/storage-files/delete', '/api/storage-settings', '/api/temp-sh/upload',
        '/api/update-backups', '/api/update-connectivity', '/api/update-connectivity/probe',
        '/api/update-from-github', '/api/update-rollback', '/api/upload', '/api/users', '/api/view', '/api/workflows',
    ]);
    const resourceRoutes = [
        [/^\/api\/canvases\/[^/]+\/(meta|touch|restore|purge)\/?$/, match => '/api/canvases/{id}/' + match[1]],
        [/^\/api\/canvases\/[^/]+\/?$/, () => '/api/canvases/{id}'],
        [/^\/api\/(canvas-image-tasks|canvas-comfy-tasks)\/[^/]+\/?$/, match => '/api/' + match[1] + '/{id}'],
        [/^\/api\/workflows\/.+\/(config|run)\/?$/, match => '/api/workflows/{id}/' + match[1]],
        [/^\/api\/workflows\/.+$/, () => '/api/workflows/{id}'],
        [/^\/api\/runninghub\/workflows\/.+$/, () => '/api/runninghub/workflows/{id}'],
        [/^\/api\/providers\/[^/]+\/fetch-models\/?$/, () => '/api/providers/{id}/fetch-models'],
        [/^\/api\/shared-folders\/[^/]+\/(tree|file)\/?$/, match => '/api/shared-folders/{id}/' + match[1]],
        [/^\/api\/shared-folders\/[^/]+\/?$/, () => '/api/shared-folders/{id}'],
        [/^\/api\/asset-library\/items\/[^/]+\/(register-avatar|avatar-status)\/?$/, match => '/api/asset-library/items/{id}/' + match[1]],
        [/^\/api\/(asset-library|prompt-libraries)\/(items|categories|libraries)\/[^/]+\/?$/, match => '/api/' + match[1] + '/' + match[2] + '/{id}'],
        [/^\/api\/(users|projects|conversations|prompt-libraries)\/[^/]+\/?$/, match => '/api/' + match[1] + '/{id}'],
        [/^\/api\/storage-files\/.+$/, () => '/api/storage-files/{id}/{id}'],
    ];
    const pages = new Set(['angle', 'api-settings', 'asset-manager', 'canvas-list', 'canvas',
        'comfyui-settings', 'enhance', 'gpt-chat', 'index', 'klein', 'online', 'smart-canvas',
        'user-management', 'video-stylize', 'zimage'].map(name => '/static/' + name + '.html'));
    // 只记录仓库内已知脚本路径；任意文件名也可能藏有凭据，不能仅检查后缀。
    const scriptPaths = new Set([...pages, '/static/login.html',
        ...['admin-live-stats', 'api-settings', 'asset-manager', 'canvas-list', 'canvas',
            'comfyui-settings', 'diagnostics', 'history-bulk-manager', 'i18n-core', 'i18n',
            'image-preview', 'ltx-director-timeline', 'release-notice', 'smart-canvas',
            'theme', 'touch-mouse', 'video-stylize'].map(name => '/static/js/' + name + '.js'),
        ...['api-settings', 'canvas', 'comfyui-settings', 'common', 'smart-canvas', 'studio',
            'validate-i18n'].map(name => '/static/js/i18n/' + name + '.js'),
        ...['lucide', 'tailwindcss-cdn', 'three-0.160.0.module'].map(name => '/static/vendor/js/' + name + '.js'),
    ]);
    const errorTypes = new Set(['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError',
        'URIError', 'EvalError', 'AggregateError', 'DOMException', 'AbortError', 'DataCloneError',
        'InvalidStateError', 'NetworkError', 'QuotaExceededError', 'NotAllowedError', 'NotFoundError',
        'SecurityError', 'TimeoutError', 'OperationError', 'NotSupportedError']);

    function safeScriptPath(value) {
        if (typeof value !== 'string' || value.length > 2048) return '';
        try {
            const url = new URL(value, location.href);
            return url.origin === location.origin && scriptPaths.has(url.pathname) ? url.pathname : '';
        } catch (_) { return ''; }
    }
    function sourcePosition(value) {
        return Number.isInteger(value) && value > 0 && value <= 10000000 ? value : 0;
    }
    function rejectionDetails(reason) {
        const details = { error_type: typeof reason === 'string' ? 'StringRejection' : 'UnknownRejection' };
        if (!reason || (typeof reason !== 'object' && typeof reason !== 'function')) return details;
        // 不调用 toString，也不读取 message、cause 或局部变量；访问器失败仍保留固定分类。
        try {
            const name = reason.name;
            if (errorTypes.has(name)) details.error_type = name;
        } catch (_) {}
        let stack;
        try { stack = reason.stack; } catch (_) { return details; }
        if (typeof stack !== 'string') return details;
        const frames = [];
        for (let line of stack.slice(0, 8192).split('\n').slice(0, 32)) {
            line = line.trim();
            if (line.startsWith('at ')) {
                line = line.slice(3);
                if (line.endsWith(')') && line.includes('(')) line = line.slice(line.lastIndexOf('(') + 1, -1);
                else if (line.startsWith('async ')) line = line.slice(6);
            } else if (line.includes('@')) line = line.slice(line.lastIndexOf('@') + 1);
            else continue;
            const match = line.match(/^((?:https?:\/\/|\/static\/)[^\s()]+):([0-9]{1,8}):([0-9]{1,8})$/);
            if (!match) continue;
            const script = safeScriptPath(match[1]), lineno = sourcePosition(Number(match[2])), column = sourcePosition(Number(match[3]));
            if (!script || !lineno || !column) continue;
            frames.push({ script, line: lineno, column });
            if (frames.length === 8) break;
        }
        if (frames.length) Object.assign(details, frames[0], { frames });
        return details;
    }

    function route(pathname) {
        const path = pathname.replace(/\/$/, '');
        if (fixedRoutes.has(path)) return path;
        for (const [pattern, template] of resourceRoutes) {
            const match = path.match(pattern);
            if (match) return template(match);
        }
        return '/api/{unknown}';
    }
    function pageRoute() { return pages.has(location.pathname) ? location.pathname : '/'; }
    function canvasId() {
        if (!/^\/static\/(?:smart-)?canvas\.html$/.test(location.pathname)) return '';
        const value = new URLSearchParams(location.search).get('id') || '';
        return /^[A-Za-z0-9_-]{1,80}$/.test(value) && !/^(?:sk-|bearer|eyj)/i.test(value) ? value : '';
    }
    function operationId() {
        if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
        const bytes = new Uint8Array(16);
        if (window.crypto && typeof window.crypto.getRandomValues === 'function') window.crypto.getRandomValues(bytes);
        else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
        bytes[6] = (bytes[6] & 15) | 64;
        bytes[8] = (bytes[8] & 63) | 128;
        const value = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
        return value.slice(0, 8) + '-' + value.slice(8, 12) + '-' + value.slice(12, 16) + '-' + value.slice(16, 20) + '-' + value.slice(20);
    }
    function enqueue(event) {
        try {
            const now = Date.now();
            if (now - periodStart >= 60000 || now < periodStart) { periodStart = now; accepted = 0; seen.clear(); }
            if (accepted >= 10 || queue.length >= 20) return;
            const key = JSON.stringify(event);
            if (seen.has(key)) return;
            seen.add(key); accepted++; queue.push(event);
            if (timer === null) timer = setTimeout(flush, 3000);
        } catch (_) { /* 诊断不可影响操作结果。 */ }
    }
    function flush() {
        try {
            if (timer !== null) clearTimeout(timer);
            timer = null;
            if (!queue.length) return;
            const body = JSON.stringify({ events: queue.splice(0, 10) });
            // 所有字段均为受限 ASCII 字符；长度同时也是 UTF-8 字节数。
            if (body.length > 16384) return;
            const pending = originalFetch.call(window, endpoint, {
                method: 'POST', credentials: 'same-origin', keepalive: true,
                headers: { 'Content-Type': 'application/json' }, body,
            });
            Promise.resolve(pending).catch(() => {});
            if (queue.length) timer = setTimeout(flush, 3000);
        } catch (_) { /* 上报失败即丢弃，不重试生成或保存请求。 */ }
    }

    window.fetch = function (input, init) {
        let details, requestInit = init;
        try {
            const isRequest = typeof Request !== 'undefined' && input instanceof Request;
            if (!isRequest && typeof input !== 'string' && !(input instanceof URL)) return originalFetch.apply(this, arguments);
            const url = new URL(isRequest ? input.url : input, location.href);
            if (url.origin !== location.origin || !url.pathname.startsWith('/api/') || url.pathname.replace(/\/$/, '') === endpoint) return originalFetch.apply(this, arguments);
            if (init !== undefined && init !== null && typeof init !== 'object') return originalFetch.apply(this, arguments);
            const originalInit = init || {};
            const suppliedHeaders = originalInit.headers;
            const headers = new Headers(suppliedHeaders === undefined && isRequest ? input.headers : suppliedHeaders);
            const id = operationId();
            headers.set('X-Client-Operation-ID', id);
            const currentCanvasId = canvasId();
            if (currentCanvasId) headers.set('X-Canvas-ID', currentCanvasId);
            const suppliedMethod = originalInit.method;
            // 只替换 headers；不复制、读取或克隆上传 body，也保留继承的 RequestInit 字段。
            requestInit = new Proxy({}, {
                get(_target, key) {
                    if (key === 'headers') return headers;
                    if (key === 'method') return suppliedMethod;
                    return Reflect.get(originalInit, key, originalInit);
                },
            });
            const method = String(suppliedMethod === undefined ? (isRequest ? input.method : 'GET') : suppliedMethod).toUpperCase();
            details = { operation_id: id, method: /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(method) ? method : 'OTHER', route: route(url.pathname), canvas_id: currentCanvasId };
        } catch (_) {
            return originalFetch.apply(this, arguments);
        }
        // 原生同步异常、Response 和 rejection reason 均原样交还调用者。
        const pending = originalFetch.call(this, input, requestInit);
        return pending.then(response => {
            try {
                if (response.status >= 400) {
                    const requestId = response.headers.get('X-Request-ID') || '';
                    enqueue({ event: 'http_error', ...details, status: response.status,
                        request_id: /^(?:[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.test(requestId) ? requestId : '' });
                }
            } catch (_) { /* 不读取响应体。 */ }
            return response;
        }, error => {
            try { if (!error || error.name !== 'AbortError') enqueue({ event: 'network_error', ...details }); } catch (_) {}
            throw error;
        });
    };

    window.addEventListener('error', event => {
        try {
            const script = safeScriptPath(event.filename).split('/').pop();
            enqueue({ event: 'javascript_error', route: pageRoute(), canvas_id: canvasId(), script,
                line: sourcePosition(event.lineno), column: sourcePosition(event.colno) });
        } catch (_) {}
    });
    window.addEventListener('unhandledrejection', event => {
        try {
            const details = rejectionDetails(event.reason);
            if (details.error_type === 'AbortError') return;
            enqueue({ event: 'unhandled_rejection', route: pageRoute(), canvas_id: canvasId(), ...details });
        } catch (_) {}
    });
    window.addEventListener('pagehide', flush);
})();
