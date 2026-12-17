// 快照应隔离可变数据且只进行一次完整 JSON 复制，避免每节点重复序列化设置。
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(process.env.SMART_CANVAS_SOURCE || path.join(__dirname,'../static/js/smart-canvas.js'),'utf8');
function functions(names){return names.map(name=>{const match=new RegExp(`^(?:async )?function ${name}\\(`,'m').exec(source);return source.slice(match.index,source.indexOf('\n}',match.index)+2);}).join('\n');}
function harness(count=4){
 const metrics={copies:0},nodes=Array.from({length:count},(_,i)=>({id:'node-'+i,runSettings:{mode:'image',nested:{quality:'原图'},videoTempShLinks:[{manual:true,url:'/manual'},{manual:false,url:'/temp'}]},images:[{url:'/original.png',natural_w:4096,cloudUrl:'temporary',_inlineVideoActive:true,extra:{keep:1}}]}));
 const canvas={id:'canvas-a',title:'测试',updated_at:10,nodes,connections:[{from:'node-0',to:'node-1',kind:'input'}],logs:[{text:'保留'}],viewport:{x:1,y:2,scale:1},extra:{keep:'完整保留'}};
 const ctx={canvas,canvasDefaultSmartSettings:{engine:'api',videoTempShLinks:[{manual:true,url:'/manual'},{manual:false,url:'/temp'}]},initialSmartSettings:{},SMART_LOG_PREVIEW_NODE_ID:'temporary-preview',JSON:{...JSON,stringify(value,...args){metrics.copies++;return JSON.stringify(value,...args);},parse:JSON.parse}};
 vm.createContext(ctx);vm.runInContext(functions(['canvasForStorage','settingsForStorage','cloneSmartSettings','mediaItemForStorage']),ctx);return{ctx,metrics};
}
test('一百个节点快照只复制一次，设置、扩展字段和原图保持一致',()=>{
 const h=harness(100);const result=h.ctx.canvasForStorage();assert.equal(h.metrics.copies,1);
 assert.equal(result.nodes.length,100);assert.equal(result.nodes[0].runSettings.nested.quality,'原图');assert.equal(result.nodes[0].images[0].url,'/original.png');
 assert.equal(result.nodes[0].images[0].natural_w,4096);assert.equal(result.nodes[0].images[0].cloudUrl,undefined);assert.equal(result.nodes[0].images[0]._inlineVideoActive,undefined);
 assert.equal(result.nodes[0].runSettings.videoTempShLinks.length,1);assert.equal(result.settings.videoTempShLinks.length,1);assert.equal(result.extra.keep,'完整保留');
});
test('快照不改运行中的图片与设置，后续编辑不会改变已排队保存内容',()=>{
 const h=harness();h.ctx.canvas.nodes.push({id:'temporary-preview',images:[{url:'/log.png'}]});
 const before=JSON.stringify(h.ctx.canvas),result=h.ctx.canvasForStorage();assert.equal(JSON.stringify(h.ctx.canvas),before);assert.equal(result.nodes.length,4);
 h.ctx.canvas.nodes[0].images[0].extra.keep=2;h.ctx.canvas.nodes[0].runSettings.nested.quality='后续输入';h.ctx.canvas.connections[0].kind='flow';
 assert.equal(result.nodes[0].images[0].extra.keep,1);assert.equal(result.nodes[0].runSettings.nested.quality,'原图');assert.equal(result.connections[0].kind,'input');
});
