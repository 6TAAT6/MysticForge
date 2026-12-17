(() => {
  'use strict';
  const originalFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href);
    if (url.origin !== location.origin) return Promise.reject(new Error('副本预览禁止连接外部服务'));
    return originalFetch(input, init);
  };
  document.addEventListener('DOMContentLoaded', () => {
    const banner = document.createElement('aside');
    banner.textContent = '独立画布副本 · 修改仅在本次运行中保留 · 生成服务未接入';
    banner.setAttribute('role', 'status');
    banner.style.cssText = 'position:fixed;bottom:12px;left:50%;transform:translateX(-50%);z-index:2147483647;padding:8px 16px;border:1px solid #4b5563;border-radius:20px;background:#17191feF;color:#d1d5db;font:12px/1.5 system-ui,sans-serif;pointer-events:none;white-space:nowrap;max-width:95vw;text-align:center';
    document.body.append(banner);
  });
  document.addEventListener('click', event => {
    const link = event.target.closest?.('a[href]');
    if (link && new URL(link.href, location.href).origin !== location.origin) {
      event.preventDefault();
      alert('当前是独立副本预览，外部链接未开放。');
    }
  }, true);
})();
