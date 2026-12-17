/* 共享只读选择器。openLibrary({tab,onApplySuite(suite,members),onApplyTemplate(text,template,values)})。
 * 管理入口由素材页实现。回调必须自行校验发起画布/节点，成功时返回；抛错保留面板。 */
(function(){
    'use strict';
    const core=window.CanvasEnhancementsCore;
    if(!core) return;
    let panel=null, panelOpener=null, panelEpoch=0, cache=null, cacheAt=0, loading=null, suggestions=null;
    function element(tag,cls,value){const el=document.createElement(tag);if(cls) el.className=cls;if(value!=null) el.textContent=value;return el;}
    function button(label,fn){const el=element('button','ce-button',label);el.type='button';el.addEventListener('click',fn);return el;}
    function safeUrl(value){try{const url=new URL(String(value || ''),location.href);return ['https:','http:'].includes(url.protocol) ? url.href : '';}catch(_){return '';}}
    function picture(url,name){const img=element('img','ce-thumb');img.alt=name || '';img.loading='lazy';img.decoding='async';const src=safeUrl(url);if(src) img.src=src;return img;}
    async function getData(force=false){
        if(!force && cache && Date.now()-cacheAt<30000) return cache;
        if(!force && loading) return loading;
        const request=fetch('/api/canvas-enhancements',{credentials:'same-origin',cache:'no-store'}).then(async response=>{
            if(!response.ok) throw new Error(response.status===401 ? '请先登录后使用参考套装。' : '参考套装暂时读取失败，请稍后重试。');
            const data=await response.json();
            if(!Array.isArray(data.suites) || !Array.isArray(data.templates)) throw new Error('参考套装数据不完整。');
            cache=data;cacheAt=Date.now();return data;
        });
        if(!force) loading=request;
        try{return await request;}finally{if(loading===request) loading=null;}
    }
    function close(){panelEpoch++;panel?.remove();panel=null;const opener=panelOpener;panelOpener=null;if(opener?.isConnected)opener.focus({preventScroll:true});}
    function shell(title){
        const opener=panel?.contains(document.activeElement)?panelOpener:document.activeElement;
        close();hideSuggestions();panelOpener=opener;
        panel=element('aside','ce-panel');panel.setAttribute('role','dialog');panel.setAttribute('aria-label',title);
        const head=element('div','ce-head'),closeButton=button('关闭',close);head.append(element('strong','',title),closeButton);panel.append(head);
        ['pointerdown','mousedown','click','dblclick','wheel'].forEach(type=>panel.addEventListener(type,event=>event.stopPropagation()));
        panel.addEventListener('keydown',event=>{event.stopPropagation();if(event.key==='Escape'&&!event.isComposing){event.preventDefault();close();}});
        document.body.append(panel);closeButton.focus({preventScroll:true});return panel;
    }
    async function freshSuite(suite,members){
        const data=await getData(true),fresh=data.suites.find(item=>item.id===suite.id);
        if(!fresh || fresh.revision!==suite.revision) throw new Error('这个套装刚被修改，请关闭并重新选择最新版本。');
        const wanted=new Set(members.map(core.memberKey));
        const resolved=fresh.members.filter(member=>wanted.has(core.memberKey(member)));
        if(resolved.length!==wanted.size || resolved.some(member=>!member.available || !member.url)) throw new Error('所选参考图已删除或不可用，请重新选择。');
        return {suite:fresh,members:resolved};
    }
    async function openLibrary(options={}){
        const host=shell('创作素材'),epoch=panelEpoch;
        const nav=element('div','ce-tabs'),body=element('div','ce-body');host.append(nav,body);
        let active=options.tab==='templates'?'templates':'suites',data;
        const search=element('input','ce-search');search.type='search';search.placeholder='按名称、别名、版本搜索';search.setAttribute('aria-label','搜索参考套装或变量模板');
        host.insertBefore(search,body);
        const draw=()=>{
            if(epoch!==panelEpoch) return;
            nav.replaceChildren();body.replaceChildren();
            [['suites','参考套装'],['templates','变量模板']].forEach(([key,label])=>{const tab=button(label,()=>{active=key;draw();});tab.classList.toggle('active',active===key);nav.append(tab);});
            const query=search.value.trim().toLocaleLowerCase();
            const items=data[active].filter(item=>[item.name,item.variant,...(item.aliases||[])].join(' ').toLocaleLowerCase().includes(query));
            body.append(element('p','ce-help',active==='suites'?'勾选本次需要的参考图，可保留不同服装与用途。套装在素材管理页维护。':'填写变量后应用到当前提示词。可在素材管理页维护自己的变量模板。'));
            if(!items.length) body.append(element('p','ce-empty',query?'没有符合条件的内容。':'暂无参考套装，请在素材管理页选择图片后保存为套装。'));
            items.forEach(item=>{
                const card=element('section','ce-card');card.append(element('strong','',item.name));
                if(active==='suites'){
                    card.append(element('p','ce-help',[{character:'角色',scene:'场景',prop:'道具'}[item.kind],item.variant,(item.aliases||[]).join('、')].filter(Boolean).join(' · ')));
                    const selected=new Set(item.members.filter(member=>member.available && member.url).map(core.memberKey));
                    const grid=element('div','ce-member-grid');card.append(grid);
                    item.members.forEach(member=>{
                        const row=element('label','ce-member'),input=element('input');input.type='checkbox';input.checked=selected.has(core.memberKey(member));input.disabled=!member.available || !member.url;
                        row.append(input,picture(member.url,member.name),element('span','',`${member.role || '参考'} · ${member.name || '原素材'}${input.disabled?'（源图不可用）':''}`));
                        input.addEventListener('change',()=>input.checked?selected.add(core.memberKey(member)):selected.delete(core.memberKey(member)));grid.append(row);
                    });
                    if(options.onApplySuite){
                        const notice=element('p','ce-notice');notice.setAttribute('role','status');
                        const apply=button('应用所选参考图',async()=>{
                            const members=item.members.filter(member=>selected.has(core.memberKey(member)));
                            if(!members.length){notice.textContent='请至少选择一张可用参考图。';return;}
                            apply.disabled=true;notice.textContent='正在核对参考图…';
                            try{const fresh=await freshSuite(item,members);if(epoch!==panelEpoch)return;await options.onApplySuite(fresh.suite,fresh.members);if(epoch===panelEpoch)close();}
                            catch(error){if(epoch===panelEpoch)notice.textContent=error.message || '应用失败，请重试。';}
                            finally{apply.disabled=false;}
                        });card.append(apply,notice);
                    }
                }else{
                    const values={},fields=element('div','ce-fields');card.append(fields);
                    const definitions=new Map((item.variables||[]).map(variable=>[variable.key,variable]));
                    const preview=element('textarea','ce-preview');preview.readOnly=true;preview.rows=5;preview.setAttribute('aria-label','合成后的提示词');
                    const refresh=()=>{preview.value=core.fillTemplate(item,values).text;};
                    core.templateKeys(item.body).forEach(key=>{
                        const variable=definitions.get(key)||{key,label:key,default:''};values[key]=String(variable.default || '');
                        const label=element('label','',variable.label || key),input=element('input');input.value=values[key];input.maxLength=4000;input.setAttribute('aria-label',variable.label || key);
                        input.addEventListener('input',()=>{values[key]=input.value;refresh();});label.append(input);fields.append(label);
                    });refresh();card.append(preview);
                    if(options.onApplyTemplate){
                        const notice=element('p','ce-notice');notice.setAttribute('role','status');
                        const apply=button('应用到提示词',async()=>{
                            const result=core.fillTemplate(item,values);
                            if(result.missing.length){notice.textContent=`请填写：${result.missing.map(key=>definitions.get(key)?.label||key).join('、')}`;return;}
                            apply.disabled=true;
                            try{const latest=await getData(true);const fresh=latest.templates.find(template=>template.id===item.id);if(!fresh || fresh.revision!==item.revision)throw new Error('模板已经变更，请重新打开后应用。');if(epoch!==panelEpoch)return;await options.onApplyTemplate(result.text,item,{...values});if(epoch===panelEpoch)close();}
                            catch(error){if(epoch===panelEpoch)notice.textContent=error.message || '模板应用失败。';}
                            finally{apply.disabled=false;}
                        });card.append(apply,notice);
                    }
                }
                body.append(card);
            });
        };
        body.textContent='正在读取…';
        try{data=await getData(true);if(epoch!==panelEpoch)return;draw();search.addEventListener('input',draw);}
        catch(error){if(epoch===panelEpoch){body.replaceChildren(element('p','ce-notice',error.message),button('重试',()=>openLibrary(options)));}}
    }
    function openSource(source){
        const host=shell('图片来源'),body=element('div','ce-body');host.append(body);
        if(!source){body.append(element('p','ce-empty','这张图片没有可核实的生成来源记录。原图片仍可照常预览和下载。'));return;}
        body.append(element('p','ce-help',[source.model?`模型：${source.model}`:'模型未记录',source.provider?`供应商：${source.provider}`:''].filter(Boolean).join(' · ')));
        body.append(element('p','ce-help',source.createdAt?`运行时间：${new Date(source.createdAt).toLocaleString('zh-CN')}`:'运行开始时间未记录'));
        if(source.template) body.append(element('p','ce-help',`变量模板：${source.template.name} · 版本 ${source.template.revision || '未记录'}`));
        const prompt=element('textarea','ce-preview');prompt.readOnly=true;prompt.value=source.prompt || '';prompt.rows=8;prompt.setAttribute('aria-label','本次实际提交的提示词');body.append(element('strong','','本次提示词'),prompt);
        body.append(element('strong','','本次参考图'));
        if(source.referenceNote)body.append(element('p','ce-help',source.referenceNote));
        else if(!source.refs?.length) body.append(element('p','ce-help','没有记录参考图。'));
        (source.refs||[]).forEach(ref=>{const row=element('div','ce-source-ref');row.append(picture(ref.url,ref.name));const details=element('div');details.append(element('p','',ref.name||'参考图'));if(ref.referenceSuite){const suite=ref.referenceSuite;details.append(element('p','ce-help',[suite.name,suite.variant,suite.role,`版本 ${suite.revision}`].filter(Boolean).join(' · ')));}row.append(details);body.append(row);});
    }
    function hideSuggestions(){suggestions?.remove();suggestions=null;}
    function bindSuggestions(field,options){
        if(!field || field.dataset.ceBound) return;
        field.dataset.ceBound='1';let composing=false,sequence=0,timer;
        const update=()=>{
            const seq=++sequence;clearTimeout(timer);hideSuggestions();
            if(composing || document.activeElement!==field || !options.isCurrent()) return;
            const value=options.getText(),apply=options.capture();
            if(!value.trim()) return;
            timer=setTimeout(async()=>{
                try{
                    const data=await getData();
                    if(seq!==sequence || composing || !field.isConnected || document.activeElement!==field || !options.isCurrent() || options.getText()!==value) return;
                    const matches=core.matchSuites(value,data.suites);
                    if(!matches.length)return;
                    const box=element('div','ce-suggestions');box.setAttribute('aria-label','名称引用建议');box.setAttribute('role','group');
                    const bounds=field.getBoundingClientRect();box.style.left=`${Math.max(8,Math.min(bounds.left,window.innerWidth-330))}px`;box.style.top=`${Math.max(8,Math.min(bounds.bottom+4,window.innerHeight-210))}px`;
                    box.addEventListener('pointerdown',event=>{event.preventDefault();event.stopPropagation();});
                    const label=element('div','ce-help','发现参考套装 · 点击引用');box.append(label);
                    matches.forEach(suite=>{
                        const available=suite.members.filter(member=>member.available&&member.url);
                        const accept=button(`${suite.name}${suite.variant?` · ${suite.variant}`:''}（${available.length} 张）`,async event=>{
                            event.preventDefault();event.stopPropagation();accept.disabled=true;
                            try{const fresh=await freshSuite(suite,available);if(seq!==sequence || !field.isConnected || !options.isCurrent() || options.getText()!==value)throw new Error('当前输入已经变化，请重新选择参考。');await apply(fresh.suite,fresh.members);hideSuggestions();}
                            catch(error){label.textContent=error.message || '引用失败，请重试。';accept.disabled=false;}
                        });box.append(accept);
                    });hideSuggestions();suggestions=box;document.body.append(box);
                }catch(_){/* 名称建议读取失败不打断原提示词输入。 */}
            },220);
        };
        field.addEventListener('compositionstart',()=>{composing=true;++sequence;hideSuggestions();});
        field.addEventListener('compositionend',()=>{composing=false;update();});
        field.addEventListener('input',update);field.addEventListener('focus',update);
        field.addEventListener('blur',()=>{++sequence;hideSuggestions();});
    }
    window.addEventListener('scroll',hideSuggestions,true);window.addEventListener('resize',hideSuggestions);
    window.CanvasEnhancements={openLibrary,openSource,close,bindSuggestions,getData,invalidate(){cache=null;cacheAt=0;},button};
})();
