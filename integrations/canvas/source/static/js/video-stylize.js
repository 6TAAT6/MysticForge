(function(){
    'use strict';

    const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
    const TASKS_KEY_PREFIX = 'video_stylize_tasks_v1';
    const PROJECTS_KEY_PREFIX = 'video_stylize_projects_v1';
    const PROJECT_PAGE_SIZE = 15;
    const STYLE_OPTIONS = {
        cinematic:{label:'欧美写实',prompt:'欧美写实主义短剧，电影级纪实画质，自然光影，真实人物表演，保留原视频动作时序、镜头运动和场景结构。'},
        anime:{label:'日系动画',prompt:'日系动画风格，清晰线稿与稳定角色造型，干净赛璐璐上色，保留原视频动作节奏、镜头运动和空间关系。'},
        illustration:{label:'手绘插画',prompt:'手绘插画动画风格，保留自然笔触与纸张质感，稳定主体轮廓、人物身份和空间关系。'},
        cg:{label:'三维 CG',prompt:'高品质三维 CG 动画风格，统一角色比例、材质和灯光，保持原视频动作连续性与镜头调度。'},
        ink:{label:'水墨动画',prompt:'中国水墨动画风格，墨色层次清晰，留白自然，保持主体动作、构图与场景连续。'},
        film:{label:'复古胶片',prompt:'复古胶片电影风格，自然颗粒、柔和高光和克制色偏，保留原片人物、内容与镜头节奏。'}
    };

    const state = {
        file:null,
        objectUrl:'',
        uploadedUrl:'',
        providers:[],
        providerId:'',
        model:'',
        results:[],
        tasks:[],
        projects:[],
        projectQuery:'',
        projectPage:1,
        currentProjectId:'',
        currentTaskId:'',
        currentSegmentId:'',
        userId:'',
        busy:false,
        importing:false,
        toastTimer:0
    };

    const byId = id => document.getElementById(id);
    const els = {
        projectListView:byId('projectListView'), editorView:byId('editorView'), detailView:byId('taskDetailView'),
        projectGrid:byId('projectGrid'), projectEmpty:byId('projectEmpty'), projectSearch:byId('projectSearchInput'),
        projectRange:byId('projectRange'), projectPageNumber:byId('projectPageNumber'), projectPrev:byId('projectPrevBtn'), projectNext:byId('projectNextBtn'),
        createProject:byId('createProjectBtn'), emptyCreateProject:byId('emptyCreateProjectBtn'), projectModal:byId('projectModal'),
        projectForm:byId('projectForm'), projectName:byId('projectNameInput'), projectStyle:byId('projectStyleInput'), closeProjectModal:byId('closeProjectModalBtn'), cancelProject:byId('cancelProjectBtn'),
        editorProjectTitle:byId('editorProjectTitle'), status:byId('pageStatus'), back:byId('backBtn'), refresh:byId('refreshModelsBtn'),
        input:byId('videoInput'), drop:byId('videoDropZone'), sourceEmpty:byId('sourceEmpty'), sourceVideo:byId('sourceVideo'), sourceMeta:byId('sourceMeta'),
        sourceName:byId('sourceName'), sourceInfo:byId('sourceInfo'), sourceRatio:byId('sourceRatioSummary'), styleSummary:byId('styleSummary'), uploadProgress:byId('uploadProgress'),
        taskGrid:byId('taskGrid'), taskHistory:byId('taskHistory'), taskEmpty:byId('taskEmpty'), taskCount:byId('taskCount'),
        detailBack:byId('detailBackBtn'), detailProjectTitle:byId('detailProjectTitle'), segmentRange:byId('segmentRangeLabel'), detailSourceVideo:byId('detailSourceVideo'),
        firstFrameBtn:byId('firstFrameBtn'), firstFrameInput:byId('firstFrameInput'), firstFramePreview:byId('firstFramePreview'),
        addReference:byId('addReferenceBtn'), referenceInput:byId('referenceInput'), referenceGrid:byId('referenceGrid'), recognizePrompt:byId('recognizePromptBtn'),
        form:byId('stylizeForm'), prompt:byId('promptInput'), modelPicker:byId('modelPicker'), modelButton:byId('modelPickerBtn'), modelLabel:byId('modelPickerLabel'), modelMenu:byId('modelPickerMenu'),
        apiSettings:byId('openApiSettingsBtn'), preset:byId('stylePreset'), ratio:byId('aspectRatio'), duration:byId('durationInput'), resolution:byId('resolutionSelect'), audio:byId('generateAudio'),
        reset:byId('resetBtn'), generate:byId('generateBtn'), outputEmpty:byId('outputEmpty'), outputVideo:byId('outputVideo'), download:byId('downloadResultBtn'),
        resultSwitcher:byId('resultSwitcher'), previewRecordCount:byId('previewRecordCount'), synthesize:byId('synthesizeBtn'), timeline:byId('storyboardTimeline'), timelineCount:byId('timelineCount'),
        toast:byId('toast')
    };

    function escapeHtml(value){
        return String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
    }

    function unique(list){
        const seen = new Set();
        return (list || []).map(item => String(item || '').trim()).filter(item => item && !seen.has(item) && seen.add(item));
    }

    function setStatus(text, tone='ready'){
        els.status.textContent = text || '就绪';
        els.status.dataset.tone = tone;
    }

    function showToast(message, error=false){
        window.clearTimeout(state.toastTimer);
        els.toast.textContent = message;
        els.toast.classList.toggle('error', error);
        els.toast.hidden = false;
        state.toastTimer = window.setTimeout(() => { els.toast.hidden = true; }, error ? 5200 : 2800);
    }

    function scrollPageTop(){
        document.body.scrollTop=0;
        document.documentElement.scrollTop=0;
        window.scrollTo(0,0);
    }

    async function responseMessage(response, fallback){
        try {
            const data = await response.json();
            return data?.detail || data?.error || data?.message || fallback;
        } catch(e) {
            return fallback;
        }
    }

    function formatBytes(bytes){
        if(bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
        return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    }

    function formatDuration(seconds){
        const value = Math.max(0, Number(seconds || 0));
        const mins = Math.floor(value / 60);
        const secs = Math.floor(value % 60);
        return `${mins}:${String(secs).padStart(2,'0')}`;
    }

    function formatTaskTime(value){
        const date = new Date(Number(value || 0));
        if(!Number.isFinite(date.getTime())) return '刚刚';
        return date.toLocaleString('zh-CN', {month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit'});
    }

    function formatProjectDate(value){
        const date = new Date(Number(value || 0));
        if(!Number.isFinite(date.getTime())) return '';
        return date.toLocaleDateString('zh-CN', {year:'numeric', month:'2-digit', day:'2-digit'}).replaceAll('/', '-');
    }

    function normalizeStyleKey(value){
        const key=String(value || '').trim();
        if(STYLE_OPTIONS[key]) return key;
        return Object.keys(STYLE_OPTIONS).find(item => STYLE_OPTIONS[item].label===key) || 'cinematic';
    }

    function styleInfo(value){
        return STYLE_OPTIONS[normalizeStyleKey(value)] || STYLE_OPTIONS.cinematic;
    }

    function aspectLabel(width, height){
        const w = Math.round(Number(width || 0));
        const h = Math.round(Number(height || 0));
        if(!w || !h) return '自动识别';
        let a=w, b=h;
        while(b){ const next=a%b; a=b; b=next; }
        const rw=w/(a||1), rh=h/(a||1);
        return rw <= 32 && rh <= 32 ? `${rw}:${rh}` : `${w} × ${h}`;
    }

    function shortModelName(value){
        return String(value || '').split('/').pop().split(':')[0] || 'Video Model';
    }

    function modelIcon(model, provider){
        const text=`${model || ''} ${provider?.name || ''} ${provider?.id || ''}`.toLowerCase();
        if(text.includes('seedance') || text.includes('doubao')) return 'audio-waveform';
        if(text.includes('kling') || text.includes('可灵')) return 'aperture';
        if(text.includes('veo') || text.includes('google')) return 'sparkles';
        return 'clapperboard';
    }

    function providerById(id){
        return state.providers.find(item => item.id === id) || null;
    }

    function renderModelMenu(){
        const available=state.providers.filter(provider => unique(provider.video_models).length);
        if(!available.length){
            state.providerId=''; state.model='';
            els.modelLabel.textContent='暂无视频模型';
            els.modelMenu.innerHTML='<div class="model-empty">请先在 API 设置中添加视频模型</div>';
            updateGenerateState();
            return;
        }
        const currentProvider=providerById(state.providerId);
        if(!currentProvider || !unique(currentProvider.video_models).includes(state.model)){
            state.providerId=available[0].id;
            state.model=unique(available[0].video_models)[0] || '';
        }
        const provider=providerById(state.providerId);
        els.modelLabel.textContent=shortModelName(state.model);
        els.modelMenu.innerHTML=available.map(item => {
            const providerName=item.name || item.id;
            const options=unique(item.video_models).map(model => {
                const active=item.id===state.providerId && model===state.model;
                return `<button class="model-option ${active ? 'active' : ''}" type="button" role="option" aria-selected="${active}" data-provider="${escapeHtml(item.id)}" data-model="${escapeHtml(model)}"><span class="model-option-icon"><i data-lucide="${modelIcon(model,item)}"></i></span><span class="model-option-copy"><strong>${escapeHtml(shortModelName(model))}</strong><small>${escapeHtml(providerName)}</small></span>${active ? '<i data-lucide="check"></i>' : '<span></span>'}</button>`;
            }).join('');
            return `<section class="model-group"><div class="model-group-title">${escapeHtml(providerName)}</div>${options}</section>`;
        }).join('');
        window.lucide?.createIcons();
        updateGenerateState();
    }

    async function loadModels(){
        setStatus('正在加载模型','busy');
        els.refresh.disabled=true;
        try {
            const response=await fetch('/api/config',{cache:'no-store'});
            if(!response.ok) throw new Error(await responseMessage(response,'模型加载失败'));
            const config=await response.json();
            state.providers=(config.api_providers || []).filter(item => item && item.enabled !== false && item.id !== 'modelscope');
            const preferred=state.providers.find(item => unique(item.video_models).includes(config.video_model));
            if(!state.providerId && preferred){ state.providerId=preferred.id; state.model=config.video_model; }
            renderModelMenu();
            setStatus(state.model ? '就绪' : '未配置视频模型',state.model ? 'ready' : 'error');
        } catch(error) {
            state.providers=[];
            renderModelMenu();
            setStatus('模型加载失败','error');
            showToast(error.message || '模型加载失败',true);
        } finally {
            els.refresh.disabled=false;
        }
    }

    function openModelPicker(force){
        const open=typeof force==='boolean' ? force : !els.modelPicker.classList.contains('open');
        els.modelPicker.classList.toggle('open',open);
        els.modelButton.setAttribute('aria-expanded',String(open));
    }

    function projectStorageKey(){ return state.userId ? `${PROJECTS_KEY_PREFIX}:${state.userId}` : ''; }
    function taskStorageKey(projectId=state.currentProjectId){ return state.userId && projectId ? `${TASKS_KEY_PREFIX}:${state.userId}:${projectId}` : ''; }
    function legacyTaskStorageKey(){ return state.userId ? `${TASKS_KEY_PREFIX}:${state.userId}` : ''; }

    function saveProjects(){
        const key=projectStorageKey();
        if(!key) return;
        try { localStorage.setItem(key,JSON.stringify(state.projects.slice(0,100))); } catch(e) {}
    }

    function saveTaskHistory(){
        const key=taskStorageKey();
        if(!key) return;
        try { localStorage.setItem(key,JSON.stringify(state.tasks.slice(0,20))); } catch(e) {}
    }

    function projectTaskCount(project){
        try {
            const tasks=JSON.parse(localStorage.getItem(taskStorageKey(project.id)) || '[]');
            return Array.isArray(tasks) ? tasks.length : Number(project.taskCount || 0);
        } catch(e) { return Number(project.taskCount || 0); }
    }

    function renderProjects(){
        const query=state.projectQuery.trim().toLowerCase();
        const filtered=state.projects.filter(project => !query || String(project.name || '').toLowerCase().includes(query));
        const pageCount=Math.max(1,Math.ceil(filtered.length/PROJECT_PAGE_SIZE));
        state.projectPage=Math.min(Math.max(1,state.projectPage),pageCount);
        const start=(state.projectPage-1)*PROJECT_PAGE_SIZE;
        els.projectGrid.innerHTML=filtered.slice(start,start+PROJECT_PAGE_SIZE).map(project => {
            const portrait=project.orientation !== 'landscape';
            const count=projectTaskCount(project);
            const style=styleInfo(project.style);
            return `<article class="project-card" tabindex="0" data-project-id="${escapeHtml(project.id)}" aria-label="进入项目 ${escapeHtml(project.name)}"><div class="project-card-head"><strong class="project-card-title">${escapeHtml(project.name)}</strong><span class="project-type">${escapeHtml(style.label)}</span></div><div class="project-card-meta"><span class="project-orientation ${portrait ? '' : 'landscape'}">${portrait ? '竖屏' : '横屏'}</span><span>·</span><span>${portrait ? '9:16' : '16:9'}</span><span>·</span><span>${count ? `${count} 个任务` : '暂无任务'}</span></div><footer class="project-card-foot"><span class="project-card-date">${escapeHtml(formatProjectDate(project.updatedAt || project.createdAt))}</span><span class="project-actions"><button class="project-action" type="button" data-edit-project="${escapeHtml(project.id)}"><i data-lucide="square-pen"></i><span>编辑</span></button><button class="project-action danger" type="button" data-delete-project="${escapeHtml(project.id)}"><i data-lucide="trash-2"></i><span>删除</span></button></span></footer></article>`;
        }).join('');
        els.projectEmpty.hidden=filtered.length>0;
        els.projectGrid.hidden=filtered.length===0;
        els.projectRange.textContent=query ? `找到 ${filtered.length} 个项目` : `共 ${filtered.length} 个项目`;
        els.projectPageNumber.textContent=String(state.projectPage);
        els.projectPrev.disabled=state.projectPage<=1;
        els.projectNext.disabled=state.projectPage>=pageCount;
        window.lucide?.createIcons();
    }

    function openProjectModal(){ els.projectForm.reset(); els.projectModal.hidden=false; window.setTimeout(() => els.projectName.focus(),0); }
    function closeProjectModal(){ els.projectModal.hidden=true; }

    function createProject(event){
        event.preventDefault();
        const name=String(els.projectName.value || '').trim();
        if(!name) return;
        const orientation=els.projectForm.elements.projectOrientation.value==='landscape' ? 'landscape' : 'portrait';
        const style=normalizeStyleKey(els.projectStyle.value);
        const now=Date.now();
        const project={id:`project-${now}-${Math.random().toString(16).slice(2,8)}`,name,orientation,style,createdAt:now,updatedAt:now,taskCount:0};
        state.projects=[project,...state.projects];
        saveProjects(); closeProjectModal(); renderProjects(); openProject(project.id);
    }

    function updateProjectSummary(){
        const project=currentProject();
        if(!project) return;
        project.updatedAt=Date.now();
        project.taskCount=state.tasks.length;
        saveProjects();
    }

    function makeSegments(duration,styleKey='cinematic'){
        const total=Math.max(1,Number(duration || 10));
        const prompt=styleInfo(styleKey).prompt;
        const target=total <= 30 ? 5 : 10;
        const count=Math.min(24,Math.max(1,Math.ceil(total/target)));
        const size=total/count;
        return Array.from({length:count},(_,index) => {
            const start=Number((index*size).toFixed(1));
            const end=Number((index===count-1 ? total : (index+1)*size).toFixed(1));
            return {id:`scene-${String(index+1).padStart(3,'0')}`,index:index+1,start,end,prompt:`${prompt}\n\n分镜 ${index+1}：保持原片人物、动作、构图与镜头运动，确保角色外观和场景连续。`,results:[]};
        });
    }

    function normalizeTask(task){
        const duration=Math.max(1,Number(task.duration || 10));
        const style=normalizeStyleKey(task.style || currentProject()?.style);
        const segments=Array.isArray(task.segments) && task.segments.length ? task.segments : makeSegments(duration,style);
        return {...task,style,duration,sourceUrl:task.sourceUrl || task.results?.[0] || '',segments,references:Array.isArray(task.references) ? task.references : [],results:Array.isArray(task.results) ? task.results : []};
    }

    function loadTasksForProject(){
        try {
            const stored=JSON.parse(localStorage.getItem(taskStorageKey()) || '[]');
            state.tasks=Array.isArray(stored) ? stored.filter(task => task && task.id).map(normalizeTask).slice(0,20) : [];
        } catch(e) { state.tasks=[]; }
        renderTaskHistory();
    }

    function currentProject(){ return state.projects.find(item => item.id===state.currentProjectId) || null; }
    function currentTask(){ return state.tasks.find(item => item.id===state.currentTaskId) || null; }
    function currentSegment(){ return currentTask()?.segments?.find(item => item.id===state.currentSegmentId) || null; }

    function openProject(id){
        const project=state.projects.find(item => item.id===id);
        if(!project) return;
        state.currentProjectId=project.id;
        state.currentTaskId=''; state.currentSegmentId=''; state.results=[];
        els.editorProjectTitle.textContent=project.name;
        els.styleSummary.textContent=styleInfo(project.style).label;
        els.projectListView.hidden=true; els.detailView.hidden=true; els.editorView.hidden=false;
        resetUploadPanel();
        loadTasksForProject();
        scrollPageTop();
        window.lucide?.createIcons();
    }

    function showProjectList(){
        resetUploadPanel(); updateProjectSummary();
        state.currentProjectId=''; state.currentTaskId=''; state.currentSegmentId='';
        els.editorView.hidden=true; els.detailView.hidden=true; els.projectListView.hidden=false;
        renderProjects();
        scrollPageTop();
    }

    async function loadProjects(){
        try {
            const response=await fetch('/api/auth/me',{cache:'no-store'});
            if(response.ok){ const data=await response.json(); state.userId=String(data.user?.id || ''); }
        } catch(e) {}
        if(!state.userId) state.userId='local';
        try {
            const stored=JSON.parse(localStorage.getItem(projectStorageKey()) || '[]');
            state.projects=Array.isArray(stored) ? stored.filter(project => project && project.id && project.name).map(project => ({...project,style:normalizeStyleKey(project.style)})).slice(0,100) : [];
        } catch(e) { state.projects=[]; }
        try {
            const legacy=JSON.parse(localStorage.getItem(legacyTaskStorageKey()) || '[]');
            if(!state.projects.length && Array.isArray(legacy) && legacy.length){
                const now=Date.now();
                const project={id:`project-${now}-legacy`,name:'视频转绘项目',orientation:'portrait',style:'cinematic',createdAt:now,updatedAt:now,taskCount:legacy.length};
                state.projects=[project];
                localStorage.setItem(taskStorageKey(project.id),JSON.stringify(legacy.map(normalizeTask).slice(0,20)));
                localStorage.removeItem(legacyTaskStorageKey());
                saveProjects();
            }
        } catch(e) {}
        renderProjects();
    }

    function renderTaskHistory(){
        els.taskHistory.innerHTML=state.tasks.map(task => {
            const segments=task.segments?.length || 0;
            const status=task.status==='processing' ? '处理中' : '已完成';
            return `<article class="task-card ${task.status==='processing' ? 'processing' : ''}" tabindex="0" data-task-id="${escapeHtml(task.id)}" aria-label="查看分镜任务 ${escapeHtml(task.title)}"><div class="task-preview">${task.sourceUrl ? `<video src="${escapeHtml(task.sourceUrl)}" muted playsinline preload="metadata"></video>` : '<span class="media-empty"><i data-lucide="film"></i></span>'}<span class="task-status">${status}</span></div><div class="task-card-body"><div class="task-title-row"><strong data-task-title="${escapeHtml(task.id)}" title="双击修改名称">${escapeHtml(task.title || '未命名视频')}</strong><span>${segments} 个分镜</span></div><div class="task-card-foot"><span>${escapeHtml(formatTaskTime(task.createdAt))}</span><button class="task-delete" type="button" data-delete-task="${escapeHtml(task.id)}"><i data-lucide="trash-2"></i><span>删除</span></button></div></div></article>`;
        }).join('');
        els.taskCount.textContent=state.tasks.length ? `共 ${state.tasks.length} 个任务 · 处理结果自动保存` : '暂无任务';
        els.taskEmpty.hidden=state.tasks.length>0;
        window.lucide?.createIcons();
    }

    function startTaskRename(titleElement){
        const task=state.tasks.find(item => item.id===titleElement.dataset.taskTitle);
        if(!task || titleElement.parentElement.querySelector('[data-rename-task]')) return;
        const input=document.createElement('input');
        input.className='task-title-input';
        input.dataset.renameTask=task.id;
        input.setAttribute('aria-label','修改任务名称');
        input.maxLength=60;
        input.value=task.title || '未命名视频';
        titleElement.replaceWith(input);
        input.focus();
        input.select();
    }

    function commitTaskRename(input){
        if(input.dataset.renameCommitting==='true') return;
        input.dataset.renameCommitting='true';
        const task=state.tasks.find(item => item.id===input.dataset.renameTask);
        if(!task){ renderTaskHistory(); return; }
        const name=String(input.value || '').trim();
        if(name) task.title=name.slice(0,60);
        task.updatedAt=Date.now();
        saveTaskHistory();
        updateProjectSummary();
        renderTaskHistory();
    }

    function clearSourceObjectUrl(){
        if(state.objectUrl){ URL.revokeObjectURL(state.objectUrl); state.objectUrl=''; }
    }

    function resetUploadPanel(){
        clearSourceObjectUrl();
        state.file=null; state.uploadedUrl=''; state.importing=false;
        els.input.value='';
        els.sourceVideo.removeAttribute('src'); els.sourceVideo.load(); els.sourceVideo.hidden=true;
        els.sourceEmpty.hidden=false; els.sourceMeta.hidden=true; els.uploadProgress.hidden=true;
        els.sourceRatio.textContent='自动识别';
        setStatus('就绪');
    }

    async function uploadFiles(files){
        const form=new FormData();
        files.forEach(file => form.append('files',file,file.name));
        const response=await fetch('/api/ai/upload',{method:'POST',body:form});
        if(!response.ok) throw new Error(await responseMessage(response,'文件上传失败'));
        const data=await response.json();
        return data.files || [];
    }

    async function createStoryboardTask(file,metadata){
        if(state.importing) return;
        state.importing=true;
        els.uploadProgress.hidden=false;
        els.sourceEmpty.hidden=true;
        setStatus('正在上传并建立分镜','busy');
        try {
            const uploads=await uploadFiles([file]);
            const uploaded=uploads.find(item => item.kind==='video') || uploads[0];
            if(!uploaded?.url) throw new Error('视频上传失败');
            state.uploadedUrl=uploaded.url;
            const now=Date.now();
            const title=String(file.name || '新视频').replace(/\.[^.]+$/,'') || '新视频';
            const style=normalizeStyleKey(currentProject()?.style);
            const task={
                id:`task-${now}-${Math.random().toString(16).slice(2,8)}`,
                title, sourceName:file.name, sourceUrl:uploaded.url, duration:metadata.duration,
                ratio:metadata.ratio, width:metadata.width, height:metadata.height,
                style, status:'completed', createdAt:now, updatedAt:now,
                references:[], firstFrameUrl:'', results:[], segments:makeSegments(metadata.duration,style)
            };
            state.tasks=[task,...state.tasks].slice(0,20);
            saveTaskHistory(); updateProjectSummary(); renderTaskHistory();
            setStatus('分镜建立完成');
            showToast(`已建立 ${task.segments.length} 个分镜`);
        } catch(error) {
            setStatus('上传失败','error');
            showToast(error.message || '上传失败',true);
        } finally {
            state.importing=false;
            els.uploadProgress.hidden=true;
        }
    }

    function chooseVideo(file){
        if(!file) return;
        const extensionOk=/\.(mp4|mov|webm|m4v)$/i.test(file.name || '');
        if(!String(file.type || '').startsWith('video/') && !extensionOk){ showToast('请选择视频文件',true); return; }
        if(file.size>MAX_VIDEO_BYTES){ showToast('视频超过 50MB，无法上传',true); return; }
        clearSourceObjectUrl();
        state.file=file; state.uploadedUrl=''; state.objectUrl=URL.createObjectURL(file);
        els.sourceVideo.src=state.objectUrl; els.sourceVideo.hidden=false; els.sourceEmpty.hidden=true; els.sourceMeta.hidden=false;
        els.sourceName.textContent=file.name || '源视频'; els.sourceInfo.textContent=formatBytes(file.size);
        let submitted=false;
        els.sourceVideo.onloadedmetadata=() => {
            if(submitted) return;
            submitted=true;
            const duration=Math.max(1,Number(els.sourceVideo.duration || 10));
            const width=Number(els.sourceVideo.videoWidth || 0), height=Number(els.sourceVideo.videoHeight || 0);
            const ratio=aspectLabel(width,height);
            els.sourceRatio.textContent=ratio;
            els.sourceInfo.textContent=`${formatDuration(duration)} · ${formatBytes(file.size)}`;
            createStoryboardTask(file,{duration,width,height,ratio});
        };
        els.sourceVideo.onerror=() => { if(!submitted) showToast('无法读取视频信息',true); };
    }

    function saveCurrentPrompt(){
        const segment=currentSegment();
        if(!segment) return;
        segment.prompt=String(els.prompt.value || '').trim();
        const task=currentTask();
        if(task) task.updatedAt=Date.now();
        saveTaskHistory();
    }

    function renderReferences(){
        const task=currentTask();
        const refs=task?.references || [];
        const labels=['主角参考','角色参考','服装参考','场景参考'];
        const placeholders=labels.slice(0,Math.max(0,4-refs.length)).map((label,index) => `<button class="reference-placeholder" type="button" data-add-reference><i data-lucide="image"></i><span>暂无图片</span><small>${escapeHtml(label)}</small><em>${index===3 ? '场景' : '角色'}</em></button>`).join('');
        els.referenceGrid.innerHTML=refs.map((ref,index) => `<article class="reference-card"><img src="${escapeHtml(ref.url)}" alt="${escapeHtml(ref.name || `参考资源 ${index+1}`)}"><span class="asset-enabled">已用</span><footer>${escapeHtml(ref.name || `参考资源 ${index+1}`)}<button type="button" data-remove-reference="${index}" aria-label="移除参考资源"><i data-lucide="x"></i></button></footer></article>`).join('') + placeholders + `<button class="reference-add-card" type="button" data-add-reference><i data-lucide="plus"></i><span>添加资源</span></button>`;
        window.lucide?.createIcons();
    }

    function renderTimeline(){
        const task=currentTask();
        const segments=task?.segments || [];
        els.timeline.innerHTML=segments.map(segment => `<button class="timeline-segment ${segment.id===state.currentSegmentId ? 'active' : ''}" type="button" data-segment-id="${escapeHtml(segment.id)}"><span class="timeline-index">#${segment.index}</span><span class="timeline-thumb"><i data-lucide="video"></i></span><span class="timeline-duration">${(segment.end-segment.start).toFixed(1)}s</span>${segment.results?.length ? '<span class="timeline-ready"><i data-lucide="check"></i></span>' : ''}</button>`).join('');
        els.timelineCount.textContent=`${segments.length} 镜`;
        window.lucide?.createIcons();
    }

    function clearResults(){
        state.results=[];
        els.outputVideo.removeAttribute('src'); els.outputVideo.load(); els.outputVideo.hidden=true;
        els.outputEmpty.hidden=false; els.download.hidden=true;
        els.resultSwitcher.innerHTML=''; els.previewRecordCount.textContent='暂无记录';
    }

    function showResult(index){
        const url=state.results[index];
        if(!url) return;
        els.outputVideo.src=url; els.outputVideo.hidden=false; els.outputEmpty.hidden=true;
        els.download.href=url; els.download.hidden=false;
        els.resultSwitcher.querySelectorAll('button').forEach((button,i) => button.classList.toggle('active',i===index));
    }

    function renderResults(urls){
        const safe=Array.isArray(urls) ? urls : [];
        state.results=safe;
        if(!safe.length){ clearResults(); return; }
        els.resultSwitcher.innerHTML=safe.map((url,index) => `<button type="button" data-result-index="${index}" class="${index===0 ? 'active' : ''}"><i data-lucide="play"></i><span>#${index+1}</span></button>`).join('');
        els.previewRecordCount.textContent=`${safe.length} 条记录`;
        showResult(0);
        window.lucide?.createIcons();
    }

    function selectSegment(id){
        saveCurrentPrompt();
        const task=currentTask();
        const segment=task?.segments?.find(item => item.id===id);
        if(!segment) return;
        state.currentSegmentId=segment.id;
        els.segmentRange.textContent=`#${segment.index} ${segment.start.toFixed(1)}s - ${segment.end.toFixed(1)}s (${(segment.end-segment.start).toFixed(1)}s)`;
        els.prompt.value=segment.prompt || styleInfo(task.style).prompt;
        els.duration.value=String(Math.max(1,Math.min(30,Math.ceil(segment.end-segment.start))));
        renderTimeline(); renderResults(segment.results || []); updateGenerateState();
        const seek=() => { try { els.detailSourceVideo.currentTime=segment.start; } catch(e) {} };
        if(els.detailSourceVideo.readyState>=1) seek(); else els.detailSourceVideo.onloadedmetadata=seek;
    }

    function openSavedTask(id){
        const task=state.tasks.find(item => item.id===id);
        if(!task?.sourceUrl){ showToast('该任务缺少源视频',true); return; }
        state.currentTaskId=task.id;
        state.currentSegmentId='';
        els.editorView.hidden=true; els.projectListView.hidden=true; els.detailView.hidden=false;
        els.detailProjectTitle.textContent=currentProject()?.name || task.title;
        els.detailSourceVideo.src=task.sourceUrl;
        els.firstFramePreview.hidden=!task.firstFrameUrl;
        if(task.firstFrameUrl) els.firstFramePreview.src=task.firstFrameUrl;
        renderReferences();
        selectSegment(task.segments[0]?.id || '');
        if(!state.providers.length) loadModels();
        scrollPageTop();
        window.lucide?.createIcons();
    }

    function showTaskList(){
        saveCurrentPrompt();
        state.currentTaskId=''; state.currentSegmentId=''; state.results=[];
        els.detailSourceVideo.removeAttribute('src'); els.detailSourceVideo.load();
        clearResults();
        els.detailView.hidden=true; els.projectListView.hidden=true; els.editorView.hidden=false;
        renderTaskHistory();
        scrollPageTop();
    }

    async function uploadTaskImages(files,kind){
        if(!files.length) return;
        const task=currentTask();
        if(!task) return;
        try {
            showToast('正在上传图片');
            const uploads=await uploadFiles(files);
            const images=uploads.filter(item => item?.url);
            if(!images.length) throw new Error('图片上传失败');
            if(kind==='first-frame'){
                task.firstFrameUrl=images[0].url;
                els.firstFramePreview.src=task.firstFrameUrl;
                els.firstFramePreview.hidden=false;
            } else {
                task.references=[...(task.references || []),...images.map((item,index) => ({url:item.url,name:item.name || files[index]?.name || '参考资源'}))].slice(0,8);
                renderReferences();
            }
            task.updatedAt=Date.now(); saveTaskHistory(); showToast('图片已添加');
        } catch(error) { showToast(error.message || '图片上传失败',true); }
    }

    function buildPrompt(){
        const details=String(els.prompt.value || '').trim();
        if(!details) throw new Error('请输入当前分镜的视频提示词');
        return details;
    }

    function collectVideoUrls(value,output=[]){
        if(!value) return output;
        if(typeof value==='string'){
            if(/^(https?:\/\/|\/output\/|\/assets\/)/.test(value) && !output.includes(value)) output.push(value);
            return output;
        }
        if(Array.isArray(value)){ value.forEach(item => collectVideoUrls(item,output)); return output; }
        if(typeof value==='object') ['videos','outputs','results','result','data','url','video_url','output_url','src'].forEach(key => collectVideoUrls(value[key],output));
        return output;
    }

    function setBusy(busy){
        state.busy=busy;
        els.generate.classList.toggle('busy',busy);
        els.generate.querySelector('span').textContent=busy ? '正在生成' : '生成视频';
        els.generate.disabled=busy;
        els.refresh.disabled=busy;
        updateGenerateState();
        window.lucide?.createIcons();
    }

    function updateGenerateState(){
        els.generate.disabled=state.busy || !currentTask()?.sourceUrl || !currentSegment() || !state.providerId || !state.model;
    }

    function recordCompletedTask(urls){
        const task=currentTask();
        const segment=currentSegment();
        if(!task || !segment) return;
        segment.results=urls.slice(0,8);
        segment.prompt=String(els.prompt.value || '').trim();
        task.results=task.segments.flatMap(item => item.results || []).slice(0,40);
        task.updatedAt=Date.now();
        saveTaskHistory(); updateProjectSummary(); renderTimeline();
    }

    async function generate(event){
        event.preventDefault();
        if(state.busy) return;
        const task=currentTask();
        if(!task?.sourceUrl) return;
        try {
            const prompt=buildPrompt();
            setBusy(true); setStatus('正在生成分镜视频','busy');
            const duration=Math.max(1,Math.min(30,Number.parseInt(els.duration.value,10) || 5));
            els.duration.value=String(duration);
            const images=[task.firstFrameUrl,...(task.references || []).map(item => item.url)].filter(Boolean);
            const response=await fetch('/api/canvas-video',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
                prompt,provider_id:state.providerId,model:state.model,duration,aspect_ratio:els.ratio.value,resolution:els.resolution.value,
                videos:[task.sourceUrl],images,audios:[],generate_audio:els.audio.checked,multimodal:true
            })});
            if(!response.ok) throw new Error(await responseMessage(response,'视频生成失败'));
            const data=await response.json();
            const urls=collectVideoUrls(data);
            if(!urls.length) throw new Error('生成完成，但没有返回视频');
            renderResults(urls); recordCompletedTask(urls); setStatus('生成完成'); showToast('当前分镜已生成');
        } catch(error) {
            setStatus('生成失败','error'); showToast(error.message || '视频生成失败',true);
        } finally { setBusy(false); }
    }

    function openApiSettings(){
        try { window.parent.document.querySelector('[onclick*="\'api-settings\'"]')?.click(); }
        catch(e) { window.parent.postMessage({type:'studio-open-page',page:'api-settings'},location.origin); }
    }

    els.drop.addEventListener('click',event => { if(!event.target.closest('video') && !state.importing) els.input.click(); });
    els.drop.addEventListener('keydown',event => { if((event.key==='Enter' || event.key===' ') && !state.importing){ event.preventDefault(); els.input.click(); } });
    els.input.addEventListener('change',() => chooseVideo(els.input.files?.[0]));
    ['dragenter','dragover'].forEach(type => els.drop.addEventListener(type,event => { event.preventDefault(); els.drop.classList.add('dragging'); }));
    ['dragleave','drop'].forEach(type => els.drop.addEventListener(type,event => { event.preventDefault(); els.drop.classList.remove('dragging'); }));
    els.drop.addEventListener('drop',event => chooseVideo(event.dataTransfer?.files?.[0]));

    els.modelButton.addEventListener('click',event => { event.stopPropagation(); openModelPicker(); });
    els.modelMenu.addEventListener('click',event => {
        const option=event.target.closest('.model-option');
        if(!option) return;
        state.providerId=option.dataset.provider || ''; state.model=option.dataset.model || '';
        renderModelMenu(); openModelPicker(false);
    });
    document.addEventListener('click',event => { if(!event.target.closest('.model-picker')) openModelPicker(false); });
    document.addEventListener('keydown',event => { if(event.key==='Escape'){ openModelPicker(false); if(!els.projectModal.hidden) closeProjectModal(); } });

    els.taskHistory.addEventListener('click',event => {
        if(event.target.closest('[data-task-title],[data-rename-task]')) return;
        const deleteButton=event.target.closest('[data-delete-task]');
        if(deleteButton){
            event.stopPropagation();
            const task=state.tasks.find(item => item.id===deleteButton.dataset.deleteTask);
            if(!task || !window.confirm(`删除分镜任务「${task.title}」？`)) return;
            state.tasks=state.tasks.filter(item => item.id!==task.id); saveTaskHistory(); updateProjectSummary(); renderTaskHistory(); return;
        }
        const card=event.target.closest('[data-task-id]');
        if(card) openSavedTask(card.dataset.taskId || '');
    });
    els.taskHistory.addEventListener('dblclick',event => {
        const title=event.target.closest('[data-task-title]');
        if(!title) return;
        event.preventDefault();
        event.stopPropagation();
        startTaskRename(title);
    });
    els.taskHistory.addEventListener('focusout',event => {
        const input=event.target.closest('[data-rename-task]');
        if(input && input.isConnected) commitTaskRename(input);
    });
    els.taskHistory.addEventListener('keydown',event => {
        const input=event.target.closest('[data-rename-task]');
        if(input){
            if(event.key==='Enter'){
                event.preventDefault();
                commitTaskRename(input);
            } else if(event.key==='Escape'){
                event.preventDefault();
                renderTaskHistory();
            }
            return;
        }
        if(event.key!=='Enter' && event.key!==' ') return;
        const card=event.target.closest('[data-task-id]');
        if(card && !event.target.closest('button')){ event.preventDefault(); openSavedTask(card.dataset.taskId || ''); }
    });

    els.timeline.addEventListener('click',event => {
        const button=event.target.closest('[data-segment-id]');
        if(button) selectSegment(button.dataset.segmentId || '');
    });
    els.resultSwitcher.addEventListener('click',event => {
        const button=event.target.closest('[data-result-index]');
        if(button) showResult(Number(button.dataset.resultIndex));
    });
    els.referenceGrid.addEventListener('click',event => {
        const remove=event.target.closest('[data-remove-reference]');
        if(remove){
            const task=currentTask();
            if(task){ task.references.splice(Number(remove.dataset.removeReference),1); saveTaskHistory(); renderReferences(); }
            return;
        }
        if(event.target.closest('[data-add-reference]')) els.referenceInput.click();
    });
    els.firstFrameBtn.addEventListener('click',() => els.firstFrameInput.click());
    els.addReference.addEventListener('click',() => els.referenceInput.click());
    els.firstFrameInput.addEventListener('change',() => uploadTaskImages([...els.firstFrameInput.files].slice(0,1),'first-frame'));
    els.referenceInput.addEventListener('change',() => uploadTaskImages([...els.referenceInput.files].slice(0,8),'reference'));
    els.recognizePrompt.addEventListener('click',() => {
        const segment=currentSegment();
        if(!segment) return;
        els.prompt.value=`${styleInfo(currentTask()?.style).prompt}\n\n分镜 ${segment.index}（${segment.start.toFixed(1)}s-${segment.end.toFixed(1)}s）：识别原片主体动作、景别与镜头运动，保持人物身份、服装、空间位置和光线方向连续。`;
        saveCurrentPrompt(); showToast('已生成分镜提示词');
    });
    els.synthesize.addEventListener('click',() => {
        const task=currentTask();
        const completed=task?.segments?.filter(item => item.results?.length) || [];
        if(!completed.length){ showToast('请先生成至少一个分镜视频',true); return; }
        showToast(`已完成 ${completed.length}/${task.segments.length} 个分镜，可逐段导出`);
    });

    els.back.addEventListener('click',showProjectList);
    els.detailBack.addEventListener('click',showTaskList);
    [els.createProject,els.emptyCreateProject].forEach(button => button.addEventListener('click',openProjectModal));
    [els.closeProjectModal,els.cancelProject].forEach(button => button.addEventListener('click',closeProjectModal));
    els.projectForm.addEventListener('submit',createProject);
    els.projectModal.addEventListener('click',event => { if(event.target===els.projectModal) closeProjectModal(); });
    els.projectSearch.addEventListener('input',() => { state.projectQuery=els.projectSearch.value || ''; state.projectPage=1; renderProjects(); });
    els.projectPrev.addEventListener('click',() => { state.projectPage=Math.max(1,state.projectPage-1); renderProjects(); });
    els.projectNext.addEventListener('click',() => { state.projectPage+=1; renderProjects(); });
    els.projectGrid.addEventListener('click',event => {
        const edit=event.target.closest('[data-edit-project]');
        if(edit){
            event.stopPropagation();
            const project=state.projects.find(item => item.id===edit.dataset.editProject);
            if(!project) return;
            const name=window.prompt('修改项目名称',project.name);
            if(name!=null && name.trim()){ project.name=name.trim().slice(0,40); project.updatedAt=Date.now(); saveProjects(); renderProjects(); }
            return;
        }
        const remove=event.target.closest('[data-delete-project]');
        if(remove){
            event.stopPropagation();
            const project=state.projects.find(item => item.id===remove.dataset.deleteProject);
            if(!project || !window.confirm(`删除项目「${project.name}」及其本地任务记录？`)) return;
            state.projects=state.projects.filter(item => item.id!==project.id);
            try { localStorage.removeItem(taskStorageKey(project.id)); } catch(e) {}
            saveProjects(); renderProjects(); return;
        }
        const card=event.target.closest('[data-project-id]');
        if(card) openProject(card.dataset.projectId || '');
    });
    els.projectGrid.addEventListener('keydown',event => {
        if(event.key!=='Enter' && event.key!==' ') return;
        const card=event.target.closest('[data-project-id]');
        if(card && !event.target.closest('button')){ event.preventDefault(); openProject(card.dataset.projectId || ''); }
    });

    els.refresh.addEventListener('click',loadModels);
    els.apiSettings.addEventListener('click',openApiSettings);
    els.form.addEventListener('submit',generate);
    window.addEventListener('beforeunload',clearSourceObjectUrl);
    window.addEventListener('message',event => { if(event.data?.type==='providers-changed' && !els.detailView.hidden) loadModels(); });

    window.lucide?.createIcons();
    loadProjects();
})();
