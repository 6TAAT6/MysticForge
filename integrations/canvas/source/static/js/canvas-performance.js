/* 画布显示层的节点复用与预览分档。状态只留在 DOM/WeakMap，不写入画布或媒体。 */
(function(root){
    'use strict';
    function positive(value, fallback){
        const number = Number(value);
        return Number.isFinite(number) && number > 0 ? number : fallback;
    }
    function previewTier(width, scale, pixelRatio, maximum=1024){
        const limit = Math.min(2048, positive(maximum, 1024));
        const required = positive(width, 360) * positive(scale, 1) * positive(pixelRatio, 1);
        return Math.min(limit, [128,256,512,768,1024,2048].find(tier => tier >= required) || 2048);
    }
    function isOutsideViewport(rect, viewport, frame, padding=320){
        if(!(frame.width > 0 && frame.height > 0)) return false;
        const scale = positive(viewport.scale, 1);
        const left = Number(rect.x || 0) * scale + Number(viewport.x || 0);
        const top = Number(rect.y || 0) * scale + Number(viewport.y || 0);
        return left > frame.width + padding || top > frame.height + padding
            || left + rect.w * scale < -padding || top + rect.h * scale < -padding;
    }
    function createNodeRenderer(options){
        const {root, describe, create, decorate} = options;
        const records = new WeakMap();
        const deferred = new Set();
        function resolve(node, current=null, force=false){
            const description = describe(node);
            const previous = current && records.get(current);
            if(current && options.keepCurrent?.(current, node)){
                if(force || !previous || previous.node !== node || previous.key !== description.key || previous.compact !== description.compact) deferred.add(node.id);
                decorate(current, node, description);
                return current;
            }
            let element = current;
            if(force || !previous || previous.node !== node || previous.key !== description.key || previous.compact !== description.compact){
                element = create(node, description);
                if(current && element !== current) options.beforeReplace?.(current, element, node);
                // 原有节点构造可能归一比例/宽度，记录归一后的输入，避免下一次无变化重建。
                const settled = describe(node);
                records.set(element, {node, key:settled.key, compact:description.compact});
            }
            decorate(element, node, description);
            return element;
        }
        function draw(nodes){
            const current = new Map(Array.from(root.children, el => [el.dataset.id, el]));
            const retained = new Set();
            const mounted = [];
            let cursor = root.firstElementChild;
            for(const node of nodes){
                try {
                    const old = current.get(node.id);
                    const element = resolve(node, old);
                    if(element !== old) mounted.push(element);
                    if(old && element !== old){
                        if(cursor === old) cursor = element;
                        old.replaceWith(element);
                    }
                    if(element !== cursor) root.insertBefore(element, cursor);
                    else cursor = cursor.nextElementSibling;
                    retained.add(element);
                } catch(error) {
                    if(!options.onError) throw error;
                    options.onError(error, node);
                    const old = current.get(node.id);
                    if(old){retained.add(old);if(cursor === old) cursor = cursor.nextElementSibling;}
                }
            }
            for(const child of Array.from(root.children)) if(!retained.has(child)) child.remove();
            return mounted;
        }
        return {draw, resolve, record:element => records.get(element),
            takeDeferred(){const ids=Array.from(deferred);deferred.clear();return ids;}};
    }
    const api = {previewTier, isOutsideViewport, createNodeRenderer};
    if(typeof module === 'object' && module.exports) module.exports = api;
    else root.CanvasRenderPerformance = api;
})(typeof window === 'object' ? window : globalThis);
