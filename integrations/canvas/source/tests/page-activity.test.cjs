const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
function harness(){
    const listeners=new Map(),messages=[],resumed=[];
    const parent={postMessage:(...args)=>messages.push(args)};
    const frame={id:'frame-canvas',classList:{contains:()=>false}};
    const window={parent,frameElement:frame,location:{origin:'https://canvas.test'},
        document:{hidden:false},addEventListener(type,fn){listeners.set(type,fn);}};
    const file=path.join(__dirname,'../static/js/page-activity.js');
    vm.runInNewContext(fs.existsSync(file)?fs.readFileSync(file,'utf8'):'',{window});
    assert.ok(window.StudioPageActivity,'生产活动状态模块应已安装');
    window.StudioPageActivity.subscribe(()=>resumed.push(true));
    return {window,parent,listeners,messages,resumed,send(event){listeners.get('message')(event);}};
}
test('CSS非活动iframe默认暂停，只有同源父窗口的活动通知能恢复',()=>{
    const h=harness(),api=h.window.StudioPageActivity;
    assert.equal(api.isActive(),false);
    const message={type:'studio-frame-activity',active:true};
    h.send({origin:'https://foreign.test',source:h.parent,data:message});
    h.send({origin:'https://canvas.test',source:{},data:message});
    assert.equal(api.isActive(),false);assert.equal(h.resumed.length,0);
    h.send({origin:'https://canvas.test',source:h.parent,data:message});
    assert.equal(api.isActive(),true);assert.equal(h.resumed.length,1);
    h.send({origin:'https://canvas.test',source:h.parent,data:message});
    assert.equal(h.resumed.length,1,'重复活动通知不重复唤醒');
    h.window.document.hidden=true;assert.equal(api.isActive(),false);
});
test('活动请求只发给精确同源父窗口，停用通知不会触发恢复',()=>{
    const h=harness();assert.equal(h.messages.length,1);
    assert.equal(h.messages[0][0].type,'studio-frame-activity-request');
    assert.equal(h.messages[0][1],'https://canvas.test');
    h.send({origin:'https://canvas.test',source:h.parent,data:{type:'studio-frame-activity',active:false}});
    assert.equal(h.resumed.length,0);
});
test('父页面只响应自己持有的同源iframe，不信任其他窗口的活动请求',()=>{
    const source=fs.readFileSync(path.join(__dirname,'../static/index.html'),'utf8'),posted=[];
    const child={postMessage:(...args)=>posted.push(args)};
    const frame={src:'https://canvas.test/static/canvas.html',contentWindow:child,classList:{contains:()=>true}};
    const c={location:{origin:'https://canvas.test'},document:{hidden:false,querySelectorAll:()=>[frame]}};
    vm.createContext(c);
    for(const name of ['syncStudioFrameActivity','handleStudioFrameActivityRequest']){
        const start=source.indexOf(`        function ${name}(`),end=source.indexOf('\n        }',start);
        assert.ok(start>=0);vm.runInContext(source.slice(start,end+10),c);
    }
    const data={type:'studio-frame-activity-request'};
    c.handleStudioFrameActivityRequest({origin:'https://foreign.test',source:child,data});
    c.handleStudioFrameActivityRequest({origin:'https://canvas.test',source:{},data});assert.equal(posted.length,0);
    c.handleStudioFrameActivityRequest({origin:'https://canvas.test',source:child,data});
    assert.equal(posted.length,1);assert.equal(posted[0][0].active,true);assert.equal(posted[0][1],'https://canvas.test');
});
