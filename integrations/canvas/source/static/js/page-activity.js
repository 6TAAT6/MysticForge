// 仅管理低价值后台查询的活动状态，不取消生成、任务查询或保存。
(function(window){
    'use strict';
    if(window.StudioPageActivity) return;
    const embedded = window.parent && window.parent !== window;
    let frameActive = true;
    try {
        const frame = window.frameElement;
        if(embedded && frame?.id?.startsWith('frame-')) frameActive = frame.classList.contains('active');
    } catch(e) {}
    const listeners = new Set();
    const isActive = () => !window.document.hidden && frameActive;
    window.StudioPageActivity = {isActive, subscribe(callback){ listeners.add(callback); }};
    if(!embedded) return;
    window.addEventListener('message', event => {
        if(event.origin !== window.location.origin || event.source !== window.parent) return;
        if(event.data?.type !== 'studio-frame-activity' || typeof event.data.active !== 'boolean') return;
        const changed = frameActive !== event.data.active;
        frameActive = event.data.active;
        if(changed && isActive()) for(const callback of listeners){
            try { callback()?.catch?.(() => {}); } catch(e) {}
        }
    });
    try { window.parent.postMessage({type:'studio-frame-activity-request'}, window.location.origin); } catch(e) {}
})(window);
