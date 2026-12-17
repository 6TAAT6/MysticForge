/* 画布增强纯函数：只处理元数据，不访问网络、不提交生成、不改写图片。 */
(function(root){
    'use strict';
    const text = value => String(value ?? '');
    const clone = value => value == null ? null : JSON.parse(JSON.stringify(value));
    function templateKeys(body){
        return [...new Set([...text(body).matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)].map(match => match[1]))];
    }
    function fillTemplate(template, values={}){
        const defaults = Object.fromEntries((template.variables || []).map(item => [item.key, text(item.default)]));
        const missing=[];
        const result=text(template.body).replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_,key) => {
            const value=text(Object.hasOwn(values,key) ? values[key] : defaults[key]);
            if(!value.trim() && !missing.includes(key)) missing.push(key);
            return value;
        });
        return {text:result,missing};
    }
    function matchSuites(prompt,suites,limit=4){
        const haystack=text(prompt).toLocaleLowerCase();
        if(!haystack.trim()) return [];
        return (suites || []).filter(suite => (suite.members || []).some(member => member.available && member.url)
            && [suite.name,...(suite.aliases || [])].some(name => text(name).trim() && haystack.includes(text(name).trim().toLocaleLowerCase()))).slice(0,limit);
    }
    function memberKey(member){ return [member.library_id,member.category_id,member.item_id].map(text).join('\u001f'); }
    function suiteReferences(suite,selected){
        const selectedKeys=new Set((selected || []).map(memberKey));
        return (suite.members || []).filter(member => selectedKeys.has(memberKey(member)) && member.available && member.url).map(member => ({
            url:member.url,name:member.name || suite.name,kind:'image',width:member.width,height:member.height,
            referenceSuite:{id:suite.id,revision:suite.revision,name:suite.name,kind:suite.kind,variant:suite.variant || '',
                library_id:member.library_id,category_id:member.category_id,item_id:member.item_id,role:member.role || ''}
        }));
    }
    function sourceSnapshot(run={}){
        return {schema_version:1,referenceNote:text(run.referenceNote),prompt:text(run.prompt),model:text(run.model),provider:text(run.provider),createdAt:Number(run.createdAt) || 0,
            template:run.template ? clone({id:run.template.id,revision:run.template.revision,name:run.template.name,values:run.template.values}) : null,
            refs:(run.refs || []).filter(ref => ref?.url).map(ref => ({url:text(ref.url),name:text(ref.name),referenceSuite:clone(ref.referenceSuite)}))};
    }
    function captureTarget(canvas,node,prompt){return {canvas,node,prompt:text(prompt)};}
    function targetMatches(target,canvas,node,prompt){return Boolean(target && target.canvas===canvas && target.node===node && target.prompt===text(prompt));}
    const api={templateKeys,fillTemplate,matchSuites,memberKey,suiteReferences,sourceSnapshot,captureTarget,targetMatches};
    if(typeof module==='object' && module.exports) module.exports=api;
    root.CanvasEnhancementsCore=api;
})(typeof window==='object' ? window : globalThis);
