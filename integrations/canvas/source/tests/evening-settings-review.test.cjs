// 同一工作流测试按钮重复触发只提交一次，不限制不同工作流并行测试。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(process.env.SETTINGS_SOURCE_ROOT || path.join(__dirname,'..'), 'static/js/comfyui-settings.js'),'utf8');
function harness(){
    const buttons = [0,1].map(()=>({disabled:false, label:{textContent:''},querySelector(){return this.label;}}));
    const calls=[];
    const c=vm.createContext({currentConfig:{fields:[]},loadedWorkflowName:'A.json',workflowLoadGeneration:1,
        runningWorkflowTests:new WeakSet(),workspaceMode:'canvas',previewValues:{},runResult:null,
        document:{getElementById:()=>buttons[0],querySelectorAll:()=>buttons},
        tr:x=>x,setStatus(){},alert(){},renderPreview(){},renderWorkspaceView(){},
        fieldsFromMiniCanvas:()=>({prompt:'本地合成'}),applyActiveRandomValues:x=>x,
        fetch(url){return new Promise(resolve=>calls.push({url,resolve}));}});
    for(const name of ['syncWorkflowTestRunButtons','onRun']){
        const start=new RegExp(`^(?:async )?function ${name}\\(`,'m').exec(source);
        if(start)vm.runInContext(source.slice(start.index,source.indexOf('\n}',start.index)+2),c);
    }
    const finish=async(index)=>{calls[index].resolve({ok:true,json:async()=>({images:['/assets/result.png']})});await Promise.resolve();await Promise.resolve();};
    return {c,buttons,calls,finish};
}
test('测试画布和参数预览按钮同步禁用，重复点击只提交一次',async()=>{
    const h=harness();const a=h.c.onRun();const b=h.c.onRun();
    assert.equal(h.calls.length,1);
    assert.ok(h.buttons.every(x=>x.disabled));
    await h.finish(0);await Promise.all([a,b]);
    assert.ok(h.buttons.every(x=>!x.disabled));
});
test('切换工作流仍能并行测试，迟到响应不启用新工作流的按钮',async()=>{
    const h=harness();const a=h.c.onRun();
    h.c.currentConfig={fields:[]};h.c.loadedWorkflowName='B.json';h.c.workflowLoadGeneration++;
    const b=h.c.onRun();assert.equal(h.calls.length,2);
    await h.finish(0);await a;
    assert.ok(h.buttons.every(x=>x.disabled));
    await h.finish(1);await b;assert.ok(h.buttons.every(x=>!x.disabled));
    assert.deepEqual(h.calls.map(x=>x.url),['/api/workflows/A.json/run','/api/workflows/B.json/run']);
});
