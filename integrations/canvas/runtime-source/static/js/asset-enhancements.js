/* 参考套装及变量模板管理。只写新增元数据 API，不读写原图文件或生成设置。 */
(function (scope) {
    'use strict';
    const BASE = '/api/canvas-enhancements';
    const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
    const text = value => String(value == null ? '' : value);
    const clone = value => JSON.parse(JSON.stringify(value));
    const memberIdentity = member => JSON.stringify([member.library_id, member.category_id, member.item_id]);
    function assetCatalog(library, isImage) {
        const libraries = library?.libraries?.length ? library.libraries : [{id:'default', name:'默认资产库', categories:library?.categories || []}];
        const images = [];
        for (const lib of libraries) for (const category of lib.categories || []) {
            if ((category.type || 'image') !== 'image') continue;
            for (const item of category.items || []) {
                const image = isImage ? isImage(item) : (!item.kind || item.kind === 'image') && !/\.(mp4|webm|mov|mp3|wav|json)(?:[?#]|$)/i.test(item.url || '');
                if (!image || !item.url || !lib.id || !category.id || !item.id) continue;
                images.push({...item, library_id:lib.id, category_id:category.id, item_id:item.id,
                    library_name:lib.name || lib.id, category_name:category.name || category.id, role:'', available:true});
            }
        }
        return images;
    }
    function suitePayload(draft) {
        const name = text(draft.name).trim();
        if (!name) throw new Error('请填写套装名称');
        if (!['character', 'scene', 'prop'].includes(draft.kind)) throw new Error('请选择角色、场景或道具');
        const members = (draft.members || []).map(member => {
            if (![member.library_id, member.category_id, member.item_id].every(v => typeof v === 'string' && v.trim())) throw new Error('图片缺少完整素材来源，请重新选择');
            return {library_id:member.library_id, category_id:member.category_id, item_id:member.item_id, role:text(member.role).trim()};
        });
        if (!members.length) throw new Error('请至少选择一张图片');
        if (members.length > 32) throw new Error('每个套装最多 32 张图片');
        if (new Set(members.map(memberIdentity)).size !== members.length) throw new Error('套装中有重复图片，请保留一次');
        const aliases = [...new Set((Array.isArray(draft.aliases) ? draft.aliases : text(draft.aliases).split(/[,，\n]/)).map(v => text(v).trim()).filter(Boolean))];
        const payload = {name, kind:draft.kind, aliases, variant:text(draft.variant).trim(), members};
        if (draft.id && Number.isInteger(draft.revision)) payload.revision = draft.revision;
        return payload;
    }
    function bodyKeys(body) {
        return [...new Set([...text(body).matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)].map(match => match[1]))];
    }
    function variablesForBody(body, previous) {
        const old = new Map((previous || []).map(variable => [variable.key, variable]));
        return bodyKeys(body).map(key => ({key, label:text(old.get(key)?.label || key), default:text(old.get(key)?.default)}));
    }
    function templatePayload(draft) {
        const name = text(draft.name).trim(), body = text(draft.body);
        if (!name) throw new Error('请填写模板名称');
        if (!body.trim()) throw new Error('请填写模板正文');
        const variables = (draft.variables || []).map(variable => ({key:text(variable.key).trim(), label:text(variable.label || variable.key).trim(), default:text(variable.default)}));
        if (variables.some(variable => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable.key) || RESERVED_KEYS.has(variable.key))) throw new Error('变量名须为字母、数字和下划线，且不能使用保留变量名');
        if (new Set(variables.map(v => v.key)).size !== variables.length) throw new Error('存在重复变量名');
        const keys = bodyKeys(body);
        const missing = keys.filter(key => !variables.some(variable => variable.key === key));
        const extra = variables.filter(variable => !keys.includes(variable.key));
        if (missing.length || extra.length) throw new Error(`正文与变量不一致：${[...missing, ...extra.map(v => v.key)].join('、')}。请先按正文更新变量。`);
        const payload = {name, body, variables};
        if (draft.id && Number.isInteger(draft.revision)) payload.revision = draft.revision;
        return payload;
    }
    function safePreviewUrl(value) {
        const url = text(value);
        if (url.startsWith('/') && !url.startsWith('//')) return url;
        try { const parsed = new URL(url); return ['https:', 'http:'].includes(parsed.protocol) ? url : ''; }
        catch (_) { return ''; }
    }
    function createClient(fetcher) {
        async function request(path, init = {}) {
            const response = await fetcher(BASE + path, {credentials:'same-origin', ...init});
            const data = response.status === 204 ? {} : await response.json().catch(() => ({}));
            if (!response.ok) {
                const detail = typeof data.detail === 'string' ? data.detail : data.error || '操作失败，请稍后重试';
                const error = new Error(response.status === 409 ? '同事已修改此记录。你的草稿仍保留，可另存一份，或放弃草稿后重新加载。' : detail);
                error.status = response.status;
                throw error;
            }
            return data;
        }
        function collection(type) { if (!['suites','templates'].includes(type)) throw new Error('无效的管理类型'); return '/' + type; }
        return {
            load:() => request(''),
            save:(type, entity, payload) => request(collection(type) + (entity.id ? '/' + encodeURIComponent(entity.id) : ''), {
                method:entity.id ? 'PUT' : 'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload)
            }),
            remove:(type, entity) => request(collection(type) + '/' + encodeURIComponent(entity.id) + '?revision=' + encodeURIComponent(entity.revision), {method:'DELETE'})
        };
    }
    const api = {memberIdentity, assetCatalog, suitePayload, variablesForBody, templatePayload, safePreviewUrl, createClient};
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    if (!scope.document) return;
    const doc = scope.document;
    let currentDialog = null;
    function element(tag, className, value) {
        const node = doc.createElement(tag);
        if (className) node.className = className;
        if (value != null) node.textContent = value;
        return node;
    }
    function button(label, action, style = '') {
        const node = element('button', 'ae-btn ' + style, label);
        node.type = 'button';
        node.addEventListener('click', action);
        return node;
    }
    function field(label, value, onInput, options = {}) {
        const wrap = element('label', 'ae-field');
        wrap.append(element('span', '', label));
        const input = element(options.multiline ? 'textarea' : 'input');
        input.value = text(value);
        if (!options.multiline) input.type = options.type || 'text';
        if (options.maxLength) input.maxLength = options.maxLength;
        if (options.placeholder) input.placeholder = options.placeholder;
        if (options.readonly) input.readOnly = true;
        input.addEventListener('input', () => onInput(input.value));
        wrap.append(input);
        return wrap;
    }
    function imageThumb(member) {
        const url = member.available === false ? '' : safePreviewUrl(member.url);
        if (!url) return element('div', 'ae-thumb ae-missing', '图片不可用');
        const image = element('img', 'ae-thumb');
        image.src = url; image.alt = text(member.name || '参考图片'); image.loading = 'lazy';
        image.addEventListener('error', () => { image.replaceWith(element('div', 'ae-thumb ae-missing', '加载失败')); }, {once:true});
        return image;
    }
    function isReadonly(item) { return !!(item.readonly || item.read_only || item.builtin || item.is_builtin); }
    function open(options = {}) {
        if (currentDialog?.isConnected) { currentDialog.focus(); return; }
        const previousFocus = doc.activeElement;
        const dialog = element('dialog', 'ae-dialog');
        dialog.setAttribute('aria-label', '参考套装与模板管理');
        dialog.tabIndex = -1;
        currentDialog = dialog;
        const header = element('div', 'ae-header');
        header.append(element('strong', '', '参考套装与模板管理'));
        const close = () => { dialog.close(); };
        header.append(button('关闭', close));
        const hint = element('p', 'ae-hint', '与原素材库一样，已登录同事共享使用和编辑。套装只组织现有图片，不改变原图、下载与保存方式。');
        const nav = element('div', 'ae-tabs');
        const body = element('div', 'ae-body');
        const status = element('div', 'ae-status'); status.setAttribute('role','status'); status.setAttribute('aria-live','polite');
        dialog.append(header, hint, nav, status, body);
        doc.body.append(dialog);
        // 原页面的快捷键处理器不接收弹窗内输入；Tab 仍由原生 dialog 管理焦点。
        dialog.addEventListener('keydown', event => event.stopPropagation());
        dialog.addEventListener('click', event => event.stopPropagation());
        dialog.addEventListener('close', () => {
            dialog.remove();
            if (currentDialog === dialog) currentDialog = null;
            if (previousFocus?.isConnected) previousFocus.focus({preventScroll:true});
        }, {once:true});
        dialog.showModal();
        const client = createClient(scope.fetch.bind(scope));
        const catalog = clone(options.assets || []);
        let activeTab = options.tab === 'templates' ? 'templates' : 'suites';
        let data = {suites:[], templates:[]};
        let busy = false;
        let blockedControls = [];
        let viewVersion = 0;
        function message(value, bad = false) { status.textContent = value; status.classList.toggle('ae-error', bad); }
        function withBusy(value) {
            busy = value;
            if (value) {
                blockedControls = [...dialog.querySelectorAll('button,input,textarea,select')].map(control => [control, control.disabled]);
                blockedControls.forEach(([control]) => control.disabled = true);
                // 网络等待时允许关闭，迟到结果将由 isConnected 拦截。
                header.querySelector('button').disabled = false;
            } else {
                blockedControls.forEach(([control, disabled]) => { if (control.isConnected) control.disabled = disabled; });
                blockedControls = [];
            }
        }
        async function run(action, done) {
            if (busy) return;
            const version = viewVersion;
            withBusy(true); message('正在保存…');
            try {
                const result = await action();
                if (!dialog.isConnected || version !== viewVersion) return;
                if (done) await done(result);
            } catch (error) {
                if (dialog.isConnected && version === viewVersion) message(error.message || '操作失败', true);
            } finally { if (dialog.isConnected) withBusy(false); }
        }
        function drawNav() {
            nav.replaceChildren();
            for (const [key, label] of [['suites','参考套装'],['templates','模板变量']]) {
                nav.append(button(label, () => { if (!busy) { activeTab = key; drawList(); } }, activeTab === key ? 'active' : ''));
            }
        }
        function listControls() {
            const actions = element('div', 'ae-actions');
            actions.append(button(activeTab === 'suites' ? '新建参考套装' : '新建变量模板', () => {
                if (activeTab === 'suites') editSuite({name:'',kind:'character',aliases:[],variant:'',members:[]});
                else editTemplate({name:'',body:'',variables:[]});
            }, 'primary'));
            if (activeTab === 'suites' && options.selected?.length) actions.append(button(`用已选 ${options.selected.length} 张图建套装`, () => editSuite({name:'',kind:'character',aliases:[],variant:'',members:clone(options.selected)})));
            actions.append(button('刷新列表', () => run(() => client.load(), result => {
                data = {suites:result.suites || [],templates:result.templates || []}; drawList(); message('列表已刷新');
            })));
            return actions;
        }
        function drawList() {
            viewVersion++; drawNav(); body.replaceChildren(listControls());
            if (!data[activeTab].length) body.append(element('p','ae-hint',activeTab === 'suites' ? '还没有参考套装。选择现有图片即可建立角色、场景或道具套装。' : '还没有自定义模板，可以从内置预设另存。'));
            const list = element('div','ae-list');
            for (const item of data[activeTab]) {
                const card = element('section','ae-card');
                const title = element('div','ae-card-title');
                title.append(element('strong','', item.name || '未命名'));
                title.append(element('span','ae-tag',activeTab === 'suites' ? ({character:'角色',scene:'场景',prop:'道具'}[item.kind] || '套装') : isReadonly(item) ? '内置只读' : '共享模板'));
                card.append(title);
                if (activeTab === 'suites') {
                    card.append(element('p','ae-hint', [item.variant, (item.aliases || []).join('、'), `${item.members?.length || 0} 张参考`].filter(Boolean).join(' · ')));
                    const strip = element('div','ae-strip');
                    for (const member of (item.members || []).slice(0,6)) strip.append(imageThumb(member));
                    card.append(strip);
                } else card.append(element('p','ae-template-snippet',item.body));
                const actions = element('div','ae-actions');
                actions.append(button(isReadonly(item) ? '查看 / 另存' : '编辑', () => activeTab === 'suites' ? editSuite(clone(item)) : editTemplate(clone(item))));
                if (!isReadonly(item)) actions.append(button('删除', () => confirmDelete(item, card), 'danger'));
                card.append(actions); list.append(card);
            }
            body.append(list);
        }
        function confirmDelete(item, card) {
            if (card.querySelector('.ae-delete-confirm')) return;
            const group = element('div','ae-delete-confirm');
            group.append(element('p','',activeTab === 'suites' ? '仅删除此套装记录，所有原图仍保留在素材库。' : '删除此模板后，已经填入画布的提示词仍保留。'));
            const type = activeTab;
            group.append(button('确认删除', () => run(() => client.remove(type,item), () => {
                data[type] = data[type].filter(record => record.id !== item.id);
                drawList(); message('记录已删除');
            }), 'danger'), button('取消', () => group.remove()));
            card.append(group);
        }
        function formBase(title) {
            viewVersion++; nav.replaceChildren(); body.replaceChildren(); message('');
            const heading = element('div','ae-actions'); heading.append(element('strong','',title));
            heading.append(button('放弃修改，返回列表', () => { drawList(); message(''); })); body.append(heading);
            const form = element('div','ae-form'); body.append(form); return form;
        }
        function appendSave(form, type, draft, payload) {
            const actions = element('div','ae-actions ae-form-actions');
            const save = asCopy => {
                let value;
                const target = clone(draft);
                if (asCopy) { delete target.id; delete target.revision; target.name = text(target.name).trim().slice(0,94) + '（副本）'; }
                try { value = payload(target); }
                catch (error) { message(error.message,true); return; }
                run(() => client.save(type,target,value), result => {
                    // 使用写入回执更新列表，避免已保存后读取失败被误认为保存失败而重复创建。
                    const saved = result[type === 'suites' ? 'suite' : 'template'];
                    if (!saved?.id) { drawList(); message('保存请求已完成，但回执不完整。请刷新列表核对后再操作。', true); return; }
                    const index = data[type].findIndex(record => record.id === saved.id);
                    if (index >= 0) data[type][index] = saved;
                    else data[type].push(saved);
                    drawList(); message('已保存；可在画布提示词旁的参考与模板入口使用。');
                });
            };
            if (!isReadonly(draft)) actions.append(button('保存', () => save(false),'primary'));
            if (draft.id) actions.append(button('另存一份', () => save(true)));
            form.append(actions);
        }
        function editSuite(draft) {
            const form = formBase(draft.id ? '编辑参考套装' : '新建参考套装');
            const fields = element('div','ae-grid');
            fields.append(field('套装名称',draft.name,value => draft.name=value,{maxLength:100,placeholder:'例如：阿岚'}));
            const kindField = element('label','ae-field'); kindField.append(element('span','','资产类型'));
            const kind = element('select');
            for (const [value,label] of [['character','角色'],['scene','场景'],['prop','道具']]) { const option = element('option','',label); option.value=value; kind.append(option); }
            kind.value=draft.kind; kind.addEventListener('change',() => draft.kind=kind.value); kindField.append(kind); fields.append(kindField);
            fields.append(field('变体 / 服装版本',draft.variant,value => draft.variant=value,{maxLength:100,placeholder:'例如：黑衣版'}));
            fields.append(field('别名（逗号或换行分隔）',Array.isArray(draft.aliases) ? draft.aliases.join('，') : draft.aliases,value => draft.aliases=value,{maxLength:1200}));
            form.append(fields,element('p','ae-hint','参考图按以下顺序应用到画布；每张可填写立绘、脸部近景、三视图、表情、场景全景或细节等用途。'));
            const members = element('div','ae-members'); form.append(members);
            function drawMembers() {
                members.replaceChildren();
                if (!draft.members?.length) members.append(element('p','ae-hint','尚未选择图片，请在下方加入。'));
                (draft.members || []).forEach((member,index) => {
                    const row = element('div','ae-member'); row.append(imageThumb(member));
                    const info = element('div','ae-member-info');
                    info.append(element('strong','',`${index+1}. ${member.name || member.item_id}`));
                    info.append(element('small','ae-hint',member.available === false ? '原素材已删除或移走；此引用可保留，但应用时不可用。可移除后重新选择。' : [member.library_name,member.category_name].filter(Boolean).join(' / ')));
                    info.append(field('参考用途',member.role,value => member.role=value,{maxLength:60,placeholder:'例如：立绘'})); row.append(info);
                    const actions=element('div','ae-actions');
                    const up=button('上移',()=>{[draft.members[index-1],draft.members[index]]=[draft.members[index],draft.members[index-1]];drawMembers();}); up.disabled=index===0;
                    const down=button('下移',()=>{[draft.members[index+1],draft.members[index]]=[draft.members[index],draft.members[index+1]];drawMembers();}); down.disabled=index===draft.members.length-1;
                    actions.append(up,down,button('移除引用',()=>{draft.members.splice(index,1);drawMembers();drawCatalog();})); row.append(actions); members.append(row);
                });
            }
            const picker=element('details','ae-picker'); picker.open=!draft.members.length;
            picker.append(element('summary','',`从现有图片加入（${catalog.length} 张）`));
            const search=field('搜索素材', '',()=>drawCatalog(),{type:'search',placeholder:'名称、资产库或分组'}); picker.append(search);
            const results=element('div','ae-catalog'); picker.append(results); form.append(picker);
            let shownLimit=60;
            function drawCatalog() {
                results.replaceChildren();
                const query=search.querySelector('input').value.trim().toLowerCase();
                const used=new Set((draft.members||[]).map(memberIdentity));
                const filtered=catalog.filter(asset=>[asset.name,asset.library_name,asset.category_name].join(' ').toLowerCase().includes(query));
                for(const asset of filtered.slice(0,shownLimit)) {
                    const item=button('',()=>{
                        if(draft.members.length>=32){message('每个套装最多 32 张图片',true);return;}
                        if(!draft.members.some(member=>memberIdentity(member)===memberIdentity(asset)))draft.members.push(clone(asset));
                        drawMembers();drawCatalog();
                    },'ae-catalog-item');
                    item.disabled=used.has(memberIdentity(asset));
                    item.append(imageThumb(asset),element('span','',asset.name||asset.item_id),element('small','ae-hint',`${asset.library_name} / ${asset.category_name}`));
                    if(item.disabled)item.append(element('small','','已加入'));
                    results.append(item);
                }
                if(filtered.length>shownLimit)results.append(button(`再显示 ${Math.min(60,filtered.length-shownLimit)} 张`,()=>{shownLimit+=60;drawCatalog();}));
                if(!filtered.length)results.append(element('p','ae-hint','没有匹配的共享图片。可关闭本窗口，在原素材库上传后再选择。'));
            }
            drawMembers();drawCatalog(); appendSave(form,'suites',draft,suitePayload);
        }
        function editTemplate(draft) {
            const readonly=isReadonly(draft);
            const form=formBase(readonly?'内置变量模板（可另存）':draft.id?'编辑变量模板':'新建变量模板');
            form.append(field('模板名称',draft.name,value=>draft.name=value,{maxLength:100,readonly}));
            form.append(field('模板正文',draft.body,value=>{draft.body=value;updatePreview();},{multiline:true,maxLength:20000,readonly,placeholder:'例如：{{person}} 站在 {{scene}}，{{style}} 风格'}));
            form.append(element('p','ae-hint','用 {{person}} 这样的变量写正文，变量名使用英文字母、数字和下划线。模板只填提示词，生成仍由画布原按钮操作。'));
            const variables=element('div','ae-variables');form.append(variables);
            const preview=element('pre','ae-preview');
            function updatePreview(){
                const values=Object.fromEntries((draft.variables||[]).map(variable=>[variable.key,variable.default]));
                preview.textContent=text(draft.body).replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g,(match,key)=>Object.hasOwn(values,key)?values[key]:match);
            }
            function drawVariables(){
                variables.replaceChildren(element('strong','','变量定义'));
                if(!draft.variables?.length)variables.append(element('p','ae-hint','正文中还没有变量。普通固定文本也可以保存为模板。'));
                for(const variable of draft.variables||[]){
                    const row=element('div','ae-variable');row.append(element('code','',`{{${variable.key}}}`));
                    row.append(field('显示名称',variable.label,value=>variable.label=value,{maxLength:100,readonly}));
                    row.append(field('默认值',variable.default,value=>{variable.default=value;updatePreview();},{maxLength:2000,readonly}));variables.append(row);
                }
                updatePreview();
            }
            if(!readonly)form.append(button('按正文更新变量',()=>{draft.variables=variablesForBody(draft.body,draft.variables);drawVariables();message('变量定义已按正文更新，原有标签和默认值已保留。');}));
            form.append(element('strong','','填入默认值后的预览'),preview);
            drawVariables();appendSave(form,'templates',draft,templatePayload);
        }
        message('正在读取参考套装和模板…');
        client.load().then(result=>{
            if(!dialog.isConnected)return;
            data={suites:result.suites||[],templates:result.templates||[]};
            if(options.createSuite && options.selected?.length)editSuite({name:'',kind:'character',aliases:[],variant:'',members:clone(options.selected)});
            else {drawList();message('');}
        }).catch(error=>{if(dialog.isConnected){drawList();message(error.message||'读取失败，请刷新列表',true);}});
    }
    scope.AssetEnhancements={...api,open};
})(typeof window !== 'undefined' ? window : globalThis);
