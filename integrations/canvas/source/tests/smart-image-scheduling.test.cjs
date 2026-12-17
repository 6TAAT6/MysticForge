// 验证原图地址、可见范围与解码上限；Image 是可控网络边界，不进行真实下载。
const test=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path'), vm=require('node:vm');
const {JSDOM}=require(process.env.JUBAO_DOM_MODULE || 'jsdom');
const source=fs.readFileSync(process.env.SMART_CANVAS_SOURCE || path.join(__dirname,'../static/js/smart-canvas.js'),'utf8');
function functions(names){return names.map(name=>{const match=new RegExp(`^(?:async )?function ${name}\\(`,'m').exec(source);return match ? source.slice(match.index,source.indexOf('\n}',match.index)+2):'';}).join('\n');}
function harness(count=10){
    const dom=new JSDOM('<body><main id="shell"><div id="world"><div class="image-node selected" data-id="group"><div class="thumb-grid" data-thumb-scroll="1"></div></div></div></main></body>');
    const {document}=dom.window,world=document.getElementById('world'),shell=document.getElementById('shell'),grid=world.querySelector('.thumb-grid');
    const rectangle=(top=0,bottom=100)=>({left:0,right:100,top,bottom,width:100,height:bottom-top});
    shell.getBoundingClientRect=()=>({...rectangle(0,800),right:1200,width:1200});grid.getBoundingClientRect=()=>rectangle(0,500);
    const imgs=Array.from({length:count},(_,i)=>{const img=document.createElement('img');img.src=`/preview/${i}.png`;img.dataset.previewSrc=`/preview/${i}.png`;img.dataset.originalSrc=`/original/${i}.png`;img.getBoundingClientRect=()=>rectangle(0,100);grid.append(img);return img;});
    const timers=new Map(),loads=[];let timerId=0;
    class Image {constructor(){this.naturalWidth=4096;this.naturalHeight=2048;this.decode=()=>Promise.resolve();loads.push(this);}set src(value){this.url=value;}get src(){return this.url;}removeAttribute(){}}
    const ctx={window:dom.window,document,world,shell,Image,SMART_SELECTED_HIGH_RES_DELAY:320,SMART_ORIGINAL_IMAGE_CONCURRENCY:3,
        smartSelectedHighResTimer:0,smartSelectedHighResSeq:0,smartSelectedHighResNodeIds:new Set(),smartSelectedHighResLoaded:new Set(),smartSelectedHighResLoading:new Map(),
        smartOriginalImageQueue:[],smartOriginalImageJobs:new Map(),smartOriginalImageSizes:new Map(),smartOriginalImageActive:0,
        selectedNodeIds:()=>['group'],isNodeSelected:id=>id==='group',smartImageEditorIsOpen:()=>false,displayMediaUrl:item=>item.url,smartOriginalMediaUrl:item=>typeof item==='string'?item:item.url,
        setTimeout(fn,delay){const id=++timerId;timers.set(id,{fn,delay});return id;},clearTimeout:id=>timers.delete(id),
    };
    vm.createContext(ctx);vm.runInContext(functions(['smartImageIsVisible','queueSmartOriginalImage','pumpSmartOriginalImageQueue','loadSmartOriginalImageDimensions','preloadSmartSelectedHighRes','smartNodeElementsByIds','smartNodeElementsForHighResSync','syncSmartSelectedImageResolution','smartPreviewImgHtml']),ctx);
    const runDelay=()=>{const item=[...timers].find(([,timer])=>timer.delay===320);if(!item)return null;timers.delete(item[0]);return item[1].fn();};
    return {ctx,loads,timers,imgs,dom,grid,rectangle,runDelay};
}
const settle=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
test('选择大量图片最多同时开始三张原图，单图完成后立即变清晰且完整地址不变',async()=>{
    const h=harness(12);h.ctx.syncSmartSelectedImageResolution(h.ctx.world);h.runDelay();await settle();
    assert.equal(h.loads.length,3,'原图网络和解码应有并发上限');
    await h.loads[0].onload();await settle();assert.equal(h.loads.length,4);assert.equal(h.imgs[0].getAttribute('src'),'/original/0.png');
    assert.equal(h.imgs[1].getAttribute('src'),'/preview/1.png');
});
test('分组滚动区和画布外的图不预载原图，滚入可见范围才加载',async()=>{
    const h=harness(3);h.imgs[1].getBoundingClientRect=()=>h.rectangle(700,800);h.imgs[2].getBoundingClientRect=()=>h.rectangle(1000,1100);
    h.ctx.syncSmartSelectedImageResolution(h.ctx.world);h.runDelay();await settle();assert.equal(h.loads.length,1);
    h.imgs[1].getBoundingClientRect=()=>h.rectangle(200,300);h.ctx.syncSmartSelectedImageResolution(h.ctx.world);h.runDelay();await settle();assert.equal(h.loads.length,2);
    assert.equal(h.loads[1].src,'/original/1.png');
});
test('取消选择后排队原图不再启动，已在途请求完成不覆盖预览',async()=>{
    const h=harness(9);h.ctx.syncSmartSelectedImageResolution(h.ctx.world);h.runDelay();await settle();assert.equal(h.loads.length,3);
    h.ctx.selectedNodeIds=()=>[];h.ctx.isNodeSelected=()=>false;h.ctx.syncSmartSelectedImageResolution(h.ctx.world);
    await Promise.all(h.loads.map(img=>img.onload()));await settle();assert.equal(h.loads.length,3);assert.ok(h.imgs.every(img=>img.getAttribute('src').startsWith('/preview/')));
});
test('尺寸测量与选中清晰图共享同一原图请求与解码队列',async()=>{
    const h=harness();const size=h.ctx.loadSmartOriginalImageDimensions('/original/0.png');const selected=h.ctx.preloadSmartSelectedHighRes('/original/0.png');
    assert.equal(h.loads.length,1);await h.loads[0].onload();assert.equal(await selected,true);assert.deepEqual(JSON.parse(JSON.stringify(await size)),{w:4096,h:2048});
    await h.ctx.loadSmartOriginalImageDimensions('/original/0.png');assert.equal(h.loads.length,1);
});
test('预览使用浏览器可见加载和异步解码，原图元数据保持原 URL',()=>{
    const h=harness();h.ctx.smartMediaPreviewUrl=()=>'/api/media-preview?w=512&url=%2Foriginal.png';h.ctx.escapeHtml=String;h.ctx.escapeAttr=String;
    const markup=h.ctx.smartPreviewImgHtml('/original.png');assert.match(markup,/loading="lazy"/);assert.match(markup,/decoding="async"/);assert.match(markup,/data-original-src="\/original.png"/);
});
test('原图尺寸迟到时更新当前同 ID 图片，旧目标被替换后不污染新图片',async()=>{
    const h=harness(1);const original={id:'group',images:[{url:'/original/0.png'}]};h.ctx.nodes=[original];let finish;
    Object.assign(h.ctx,{isSmartPreviewImage:()=>true,bindImageProxyFallback(){},loadSmartOriginalImageDimensions:()=>new Promise(resolve=>{finish=resolve;}),applyThumbDisplaySizeToElement(){},updateImageResolutionBadgeElement(){},isSmartGroupNode:()=>true,updateNodeElementDuringResize(){},updateComposer(){},scheduleSave(){}});
    vm.runInContext(functions(['measureSmartNodeImages']),h.ctx);h.ctx.measureSmartNodeImages(h.ctx.world);
    const latest={...original,images:original.images.map(img=>({...img}))};h.ctx.nodes=[latest];finish({w:4096,h:2048});await settle();assert.equal(latest.images[0].natural_w,4096);
    latest.images=[{url:'/original/0.png'}];h.ctx.measureSmartNodeImages(h.ctx.world);latest.images=[{url:'/new.png'}];finish({w:1024,h:1024});await settle();assert.equal(latest.images[0].natural_w,undefined);
});
for(const change of ['排序','删除前一项'])test(`同一图片DOM${change}后，预览与原图迟到尺寸写入当前序号`,async()=>{
    const h=harness(1),image={url:'/original/0.png'},other={url:'/other.png'};
    const node={id:'group',type:'smart-group',images:change==='排序'?[image,other]:[other,image]};
    const item=h.dom.window.document.createElement('div');item.className='thumb-item';item.dataset.imageIndex=change==='排序'?'0':'1';
    h.grid.appendChild(item);item.appendChild(h.imgs[0]);
    let finish,width=0,height=0;
    Object.defineProperties(h.imgs[0],{complete:{get:()=>false},naturalWidth:{get:()=>width},naturalHeight:{get:()=>height}});
    Object.assign(h.ctx,{nodes:[node],isSmartPreviewImage:()=>true,bindImageProxyFallback(){},
        loadSmartOriginalImageDimensions:()=>new Promise(resolve=>{finish=resolve;}),
        applyThumbDisplaySizeToElement(){},updateImageResolutionBadgeElement(){},isSmartGroupNode:()=>true,
        updateNodeElementDuringResize(){},updateComposer(){},scheduleSave(){}});
    vm.runInContext(functions(['measureSmartNodeImages']),h.ctx);h.ctx.measureSmartNodeImages(h.ctx.world);
    node.images=change==='排序'?[other,image]:[image];item.dataset.imageIndex=change==='排序'?'1':'0';
    h.ctx.measureSmartNodeImages(h.ctx.world);
    width=512;height=256;h.imgs[0].dispatchEvent(new h.dom.window.Event('load'));
    assert.equal(image.layout_w,512,'复用图片的load监听器应跟随当前DOM序号');assert.equal(other.layout_w,undefined);
    finish({w:4096,h:2048});await settle();
    assert.equal(image.natural_w,4096);assert.equal(image.natural_h,2048);assert.equal(other.natural_w,undefined);
});
