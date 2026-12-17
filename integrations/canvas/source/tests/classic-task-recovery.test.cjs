// 执行生产函数，网络、DOM 与时间使用内存替身；不会提交真实生成。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(process.env.CANVAS_SOURCE || path.join(__dirname, '../static/js/canvas.js'), 'utf8');
function productionFunction(name) {
    const match = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(source);
    return match ? source.slice(match.index, source.indexOf('\n}', match.index) + 2) : '';
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return {promise, resolve}; }
const tick = async () => { for(let i=0; i<30; i++) await Promise.resolve(); };
const ok = data => ({ok:true, status:200, async json(){ return data; }});
function harness() {
    let id = 0;
    const node = {id:'gen',type:'generator',count:3,model:'mock',apiProvider:'mock'};
    const out = {id:'out',type:'output',images:[],_pending:[]};
    const logs = [], errors = [], requests = [], sleeps = [];
    const c = {
        nodes:[node,out],canvas:{id:'A'},activeCanvasTaskPolls:new Set(),CANVAS_REFERENCE_IMAGE_MAX:10,
        tr:s=>s,langIsEn:()=>false,actionFailed:s=>s,nowMs:()=>100,uid:p=>`${p}-${++id}`,
        refreshRunNodes(){},scheduleSave(){},async saveCanvas(){},setStatus(){},showErrorModal:m=>errors.push(m),alert:m=>errors.push(m),
        setTimeout(){},async sleep(ms){sleeps.push(ms);if(sleeps.length>20)throw Error('测试检测到意外无限重试');},
        cascadeTargetIdFromOptions:o=>o.cascadeTargetId||'',ensureCascadeActive(){},
        isCascadeAbortError:e=>e?.isCascadeAbort,cascadeAbortError:m=>Object.assign(Error(m),{isCascadeAbort:true}),cascadeStopMessage:()=> '已停止',
        cascadeBackendRestartMessage:()=> '后端已重启，任务状态已丢失',
        async responseErrorMessage(r){return `HTTP ${r.status}`;},
        outputForNode:()=>out,orderedSources:(_,s)=>s,generatorSources:()=>[{prompt:'合成提示词',refs:[]}],imageRefsOnly:x=>x,
        apiGenerationCount:n=>n,resolveImageProviderId:x=>x,resolveImageModel:x=>x,generatorSizeForRun:async()=> '1024x1024',normalizedImageQuality:()=>'',
        rhSelectedEntryRef:()=>({id:'mock'}),rhMediaSources:()=>({prompt:'合成提示词',refs:[]}),
        MS_GEN_MODELS:{zimage:{endpoint:'/api/ms-image'}},currentMsModelId:()=> 'mock',modelscopeLorasForModel:()=>[],
        apiImageSize:()=> '1024x1024',parseSizeValue:()=>({width:1024,height:1024}),CLIENT_ID:'test',
        runSnapshot:n=>({node:{id:n.id},refs:[]}),makePendingForRun:(id,run,n,o,extra)=>({id,run,startedAt:100,...extra}),
        pendingById:(o,id)=>(o?._pending||[]).find(p=>p.id===id),collectRunMetas:()=>[],
        requestMetaFromResult:()=>({}),imageOutputsFromResult:r=>r.images||[],
        appendOutputImages:(o,images)=>{if(o)o.images.push(...images);},
        mergeGeneratedOutputs:(n,images,append)=>{n.generatedOutputs=append?[...(n.generatedOutputs||[]),...images]:images;},
        addGenerationLog:log=>logs.push(log),providerIdForPending:()=> 'mock',
        async cascadeFetch(url,init={}){requests.push({url,method:init.method||'GET'});return c.respond(url,init);},
        respond:async()=>ok({status:'succeeded',result:{images:['result.png']}})
    };
    c.fetch=c.cascadeFetch;
    vm.createContext(c);
    const names = ['findPendingTask','createCanvasImageTask','createCanvasComfyTask','readCanvasTaskStatus',
        'runCanvasSubmittedImageBatch','collectCanvasBatchResults','canvasResultPartialError','pollCanvasImageTask','waitCanvasImageTaskResult','waitCanvasComfyTaskResult',
        'runQueuedComfyGenerate','completeCanvasImageTask','failCanvasImageTask','resumeCanvasImageTasks',
        'extractUpstreamTaskId','normalizeCanvasTaskError','runGenerator','runRhModelNode','runGeneratorLegacy','runMsGenNode'];
    vm.runInContext(names.map(productionFunction).join('\n'),c);
    return {c,node,out,logs,errors,requests,sleeps};
}
for(const entry of ['runGeneratorLegacy','runMsGenNode']){
    test(`${entry} 直接结果批量部分失败保留成功图片及失败说明`,async()=>{
        const {c,node,out,logs,requests}=harness();let posts=0;
        c.respond=async()=>{const n=++posts;if(n===2)return {ok:false,status:503};return ok({images:[`image-${n}.png`],url:`image-${n}.png`});};
        await c[entry](node.id);
        assert.deepEqual([...out.images].sort(),['image-1.png','image-3.png']);
        assert.ok(logs.some(log=>log.outputs?.length===2&&log.error));
        assert.equal(requests.filter(r=>r.method==='POST').length,3);
    });
}
test('无独立 Output 的中间节点保留任务 ID，成功后仅更新生成内容',async()=>{
    const {c,node,out}=harness();c.outputForNode=()=>null;node.count=1;const response=deferred();
    c.respond=async(url,init)=>init.method==='POST'?ok({task_id:'accepted',status:'queued'}):response.promise;
    const running=c.runGenerator(node.id);await tick();assert.equal(node._pending?.[0]?.canvasTaskId,'accepted');
    response.resolve(ok({status:'succeeded',result:{images:['direct.png']}}));await running;
    assert.deepEqual([...node.generatedOutputs],['direct.png']);assert.deepEqual(out.images,[]);assert.equal(node.images,undefined);
});
test('重复恢复同一任务不会追加两次输出',async()=>{
    const {c,node,out}=harness();out._pending=[{id:'p',canvasTaskId:'accepted',run:{node:{id:node.id}}}];const response=deferred();
    c.respond=async()=>response.promise;const first=c.pollCanvasImageTask('accepted'),second=c.pollCanvasImageTask('accepted');
    response.resolve(ok({status:'succeeded',result:{images:['once.png']}}));await Promise.all([first,second]);assert.deepEqual(out.images,['once.png']);
});
test('图片查询鉴权失败暂停但保留本地任务 ID，恢复时仍查询本地任务',async()=>{
    const {c,node,out,requests}=harness();out._pending=[{id:'p',canvasTaskId:'accepted',canvasTaskType:'online-image',run:{node:{id:node.id}}}];
    c.respond=async()=>({ok:false,status:401});assert.equal(await c.pollCanvasImageTask('accepted'),'paused');
    assert.equal(out._pending[0].canvasTaskId,'accepted');assert.equal(out._pending[0].recoverTaskId,undefined);
    c.respond=async()=>ok({status:'succeeded',result:{images:['restored.png']}});await c.pollCanvasImageTask('accepted');
    assert.deepEqual(out.images,['restored.png']);assert.ok(requests.every(r=>r.url.includes('/canvas-image-tasks/')));
});
test('后端返回部分成功时图片保留且日志记录失败原因',async()=>{
    const {c,node,out,logs}=harness();out._pending=[{id:'p',canvasTaskId:'accepted',run:{node:{id:node.id}}}];
    c.respond=async()=>ok({status:'succeeded',result:{images:['partial.png'],partial_failure:true,failed_count:1,errors:[{index:1,status_code:503,message:'上游部分失败'}]}});
    await c.pollCanvasImageTask('accepted');assert.deepEqual(out.images,['partial.png']);
    assert.ok(logs.some(log=>log.outputs?.includes('partial.png')&&log.error?.includes('上游部分失败')));
});
test('同一批次先部分成功后完整成功，批次最终仍提示部分失败',async()=>{
    const {c,node,out}=harness();node.count=2;let posts=0;const late=deferred();
    c.respond=async(url,init)=>{
        if(init.method==='POST')return ok({task_id:`accepted-${++posts}`,status:'queued'});
        if(url.endsWith('/accepted-2'))return late.promise;
        return ok({status:'succeeded',result:{images:['partial.png'],partial_failure:true,failed_count:1,errors:[{message:'部分失败'}]}});
    };
    const running=c.runGenerator(node.id);await tick();late.resolve(ok({status:'succeeded',result:{images:['full.png']}}));await running;
    assert.equal(out.images.length,2);assert.equal(node.runStatus,'failed');assert.ok(node.runError);
});
test('没有输出卡的批次刷新恢复后保留先前已完成图片',async()=>{
    const {c,node}=harness();node.generatedOutputs=['previous.png'];
    node._pending=[{id:'p',canvasTaskId:'accepted',canvasTaskType:'online-image',directGenerated:true,directBatchStarted:true,referenceBatchId:'batch',run:{node:{id:node.id}}}];
    c.respond=async()=>ok({status:'succeeded',result:{images:['resumed.png']}});
    await c.pollCanvasImageTask('accepted');assert.deepEqual([...node.generatedOutputs],['previous.png','resumed.png']);
});
test('参考图片中间节点刷新恢复时不被参考批次分支再次清空首项图片',async()=>{
    const {c,node}=harness();node.referenceNodeKind='image';node.directCanvasBatchId='batch';node.generatedOutputs=['previous.png'];
    node._pending=[{id:'p',canvasTaskId:'accepted',canvasTaskType:'online-image',directGenerated:true,directBatchStarted:true,referenceBatchId:'batch',run:{node:{id:node.id}}}];
    c.respond=async()=>ok({status:'succeeded',result:{images:['resumed.png']}});
    await c.pollCanvasImageTask('accepted');assert.deepEqual([...node.generatedOutputs],['previous.png','resumed.png']);
});
test('中间节点首项完成后第二项才受理，批次结果仍完整',async()=>{
    const {c,node}=harness();node.count=2;c.outputForNode=()=>null;let posts=0;const late=deferred();
    c.respond=async(url,init)=>init.method==='POST'?(++posts===1?ok({task_id:'one',status:'queued'}):late.promise):ok({status:'succeeded',result:{images:[url.endsWith('/one')?'one.png':'two.png']}});
    const running=c.runGenerator(node.id);await tick();assert.deepEqual([...node.generatedOutputs],['one.png']);
    late.resolve(ok({task_id:'two',status:'queued'}));await running;assert.deepEqual([...node.generatedOutputs],['one.png','two.png']);
});
for(const fault of ['network',408,429,503,'json','shape']){
    test(`图片轮询遇 ${fault} 后保留已受理任务并恢复同一任务查询`,async()=>{
        const {c,node,out,requests}=harness();
        out._pending=[{id:'p',canvasTaskId:'accepted',run:{node:{id:node.id}}}];
        let queries=0;
        c.respond=async()=>{
            if(++queries===1){
                if(fault==='network')throw TypeError('Failed to fetch');
                if(fault==='json')return {ok:true,status:200,json:async()=>{throw SyntaxError('invalid JSON');}};
                if(fault==='shape')return ok({unexpected:'gateway response'});
                return {ok:false,status:fault};
            }
            assert.equal(out._pending[0]?.canvasTaskId,'accepted');
            return ok({status:'succeeded',result:{images:['result.png']}});
        };
        assert.equal(await c.pollCanvasImageTask('accepted'),'succeeded');
        assert.deepEqual(out.images,['result.png']);
        assert.ok(requests.every(r=>r.method==='GET'&&r.url.endsWith('/accepted')));
        assert.doesNotMatch(node.runError||'',/后端已重启/);
    });
}
for(const terminal of ['failed',404]){
    test(`图片任务真正终态 ${terminal} 仍结束追踪`,async()=>{
        const {c,node,out,requests}=harness();out._pending=[{id:'p',canvasTaskId:'accepted',run:{node:{id:node.id}}}];
        c.respond=async()=>terminal===404?{ok:false,status:404}:ok({status:'failed',error:'上游任务失败'});
        assert.equal(await c.pollCanvasImageTask('accepted'),'failed');
        assert.equal(out._pending.length,0);assert.equal(requests.length,1);
    });
}
for(const method of ['waitCanvasImageTaskResult','waitCanvasComfyTaskResult']){
    test(`${method} 查询断网后继续查询而不重新提交`,async()=>{
        const {c,requests}=harness();let queries=0;c.respond=async()=>{if(++queries===1)throw TypeError('Failed to fetch');return ok({status:'succeeded',result:{images:['done.png']}});};
        assert.deepEqual(await c[method]('accepted'),{images:['done.png']});assert.equal(requests.length,2);assert.ok(requests.every(r=>r.method==='GET'));
    });
}
for(const entry of ['runGenerator','runRhModelNode']){
    test(`${entry} 批量一项拒绝不丢其他结果，且迟到提交返回前已登记已受理项`,async()=>{
        const {c,node,out,requests,logs,errors}=harness();const late=deferred(), firstResult=deferred();let posts=0;
        c.respond=async(url,init)=>{
            if(init.method==='POST'){
                const n=++posts;if(n===2)return {ok:false,status:503};if(n===3)return late.promise;
                return ok({task_id:'accepted-1',status:'queued'});
            }
            if(url.endsWith('/accepted-1'))return firstResult.promise;
            return ok({status:'succeeded',result:{images:['third.png']}});
        };
        const running=entry==='runGenerator'?c.runGenerator(node.id):c.runRhModelNode(node);
        await tick();
        assert.ok(out._pending.some(p=>p.canvasTaskId==='accepted-1'),'其他提交尚未返回时已经保存任务 ID');
        assert.ok(requests.some(r=>r.method==='GET'),'已开始查询已受理项');
        firstResult.resolve(ok({status:'succeeded',result:{images:['first.png']}}));
        late.resolve(ok({task_id:'accepted-3',status:'queued'}));await running;
        assert.deepEqual([...out.images].sort(),['first.png','third.png']);
        assert.equal(posts,3);assert.ok(logs.some(log=>log.error)||errors.length>0,'保留部分失败反馈');
    });
}
