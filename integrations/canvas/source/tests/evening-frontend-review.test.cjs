const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const classic = fs.readFileSync(process.env.CANVAS_SOURCE || path.join(__dirname, '../static/js/canvas.js'), 'utf8');
const smart = fs.readFileSync(process.env.SMART_SOURCE || path.join(__dirname, '../static/js/smart-canvas.js'), 'utf8');
function functions(source, names) {
    return names.map(name => {
        const start = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(source);
        if (!start) return '';
        const line = source.slice(start.index, source.indexOf('\n', start.index));
        if(line.endsWith('}')) return line;
        return source.slice(start.index, source.indexOf('\n}', start.index) + 2);
    }).join('\n');
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return {promise, resolve}; }
const tick = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const plain = value => JSON.parse(JSON.stringify(value));
const operations = ['applyImageCrop', 'applyImageOutpaint', 'applyImageBrush', 'applyImageResize', 'applyImageMask', 'applyImageGridSplit'];
function editorHarness(isSmart = false) {
    const upload = deferred(), drawCalls = [];
    const img = {naturalWidth:200, naturalHeight:100, clientWidth:200, clientHeight:100};
    const draw = {drawImage(...args) { drawCalls.push(args); }, fillRect() {}};
    const c = vm.createContext({console, canvas:{id:'canvas-A', connections:[]}, canvasId:'canvas-A', nodes:[],
        cropState:{nodeId:'A', imageIndex:0, x:0, y:0, w:100, h:100}, selectedId:'A', selectedIds:[],
        selectedImage:{nodeId:'A', index:0}, selected:new Set(['A']), connections:[], undoStack:[], redoStack:[],
        UNDO_MAX:30, UNDO_LIMIT:40, undoSuppressed:false, redoCurrentSnapshot:null, pendingUndoSnapshot:null,
        activeComposerSubject:null, lastComposerNodeId:'',
        imageEditIdentity:Symbol('imageEditIdentity'), gridOperationMode:'split', gridJoinOutputSize:2048, gridJoinImageCache:new Map(),
        closeCount:0, saves:0, sequence:0,
        document:{getElementById:()=>img, createElement:()=>({getContext:()=>draw, toBlob:done=>done({})})},
        uploadCroppedBlob:()=>upload.promise, uploadImageBlobs:()=>upload.promise,
        closeImageEditor(){ c.closeCount++; c.cropState = null; }, render(){}, refreshNodes(){},
        scheduleSave(){ c.saves++; }, removeEditTextInlineEditor(){}, editCanvasHasPixels:()=>true,
        editDrawCanvas:()=>({}), editTextCanvas:()=>({}), clampOutpaint(){},
        maskCanvasFromDrawCanvas:()=>({toBlob:done=>done({})}),
        resizedImageBlobFromEditor:async()=>({blob:{}, scale:2, targetW:400, targetH:200}),
        gridSplitRects:()=>[{x:0,y:0,w:100,h:100,row:0,col:0},{x:100,y:0,w:100,h:100,row:0,col:1}],
        gridLayoutFromRects:()=>({rows:1, cols:2}), uid:prefix=>`${prefix}-${++c.sequence}`,
        appendOutputImages(out, urls){out.images.push(...urls);},
        serializableCanvasNodes:()=>plain(c.nodes), imageForDisplay:value=>value,
        safeExportFileName:value=>value, downloadNameForMediaItem:value=>value.name,
        imageLayout:()=>({width:200,height:100}), nodeScale:()=>1, mediaNodeDefaultScale:()=>1,
        MEDIA_GROUP_DEFAULT_SCALE:1, inheritNodeMetaFromImage(){}, nodeRect:node=>({x:node.x||0,y:node.y||0,width:200,height:100}),
        currentGridJoinItems:()=>c.nodes[0].images.map((item,index)=>({item,index})),
        ensureGridJoinLayout:()=>({items:[{index:0,x:0,y:0,w:100,h:100},{index:1,x:100,y:0,w:100,h:100}]}),
        gridJoinCanvasSize:()=>({w:200,h:100}), loadGridJoinImage:async()=>img,
        drawImageCover(){}, toast(){}, tr:value=>value,
    });
    c.nodes = ['A','B'].map(id => ({id, type:isSmart?'smart-image':'image', x:0,y:0,
        ...(isSmart?{images:[{url:`/${id}.png`,name:`${id}.png`},{url:`/${id}-2.png`,name:`${id}-2.png`}]}:{url:`/${id}.png`,name:`${id}.png`,natural_w:200,natural_h:100})}));
    const names = isSmart ? ['currentEditImage','captureImageEditTarget','resolveImageEditTarget','imageEditTargetIsCurrent',
        'snapshotForUndo','pushUndo','capturePendingUndo','commitPendingUndo','restoreSmartHistorySnapshot',
        'performUndo','performRedo','syncSmartHistoryRuntime','createNode','createImageNodeAt','applyImageGridSplit','applyImageGridJoin'] :
        ['captureCanvasImageEditTarget','resolveCanvasImageEditTarget','canvasImageEditTargetIsCurrent','replaceCanvasEditedImage',
        'pushUndo','canvasHistorySnapshot','restoreCanvasHistoryState','performUndo','performRedo',
        'imageEditorOutputPoint','imageEditorOutputNode','addGeneratedImageNode',...operations];
    vm.runInContext(functions(isSmart?smart:classic,names),c);
    return {c,upload,img,drawCalls};
}

for (const operation of operations) {
    test(`普通画布 ${operation} 上传完成时保留用户随后打开的图片编辑器`, async()=>{
        const {c,upload}=editorHarness(); const pending=c[operation](); await tick();
        c.cropState={nodeId:'B'}; c.selected=new Set(['B']);
        upload.resolve(operation==='applyImageGridSplit'?[{url:'/edited.png'}]:{url:'/edited.png',name:'成品.png'});
        await pending;
        assert.equal(c.cropState?.nodeId,'B'); assert.equal(c.closeCount,0);
        assert.ok(c.saves>0); assert.equal(c.nodes[1].url,'/B.png');
        assert.deepEqual([...c.selected],['B']);
    });
    test(`普通画布 ${operation} 跨画布迟到结果不写入新画布或污染保存状态`, async()=>{
        const {c,upload}=editorHarness(); const pending=c[operation](); await tick();
        c.canvas={id:'canvas-B'}; c.nodes=[{id:'B',type:'image',url:'/B.png'}]; c.cropState={nodeId:'B'};
        upload.resolve(operation==='applyImageGridSplit'?[{url:'/edited.png'}]:{url:'/edited.png',name:'成品.png'});
        await pending;
        assert.equal(c.nodes.length,1); assert.equal(c.nodes[0].url,'/B.png'); assert.equal(c.saves,0);
        assert.equal(c.closeCount,0);
    });
}
test('普通画布裁剪单独登记撤销，恢复原图尺寸并可重做',async()=>{
    const {c,upload}=editorHarness();const pending=c.applyImageCrop();upload.resolve({url:'/cropped.png',name:'裁剪.png'});await pending;
    assert.equal(c.nodes[0].url,'/cropped.png');assert.equal(c.nodes[0].natural_w,100);assert.equal(c.nodes[0].natural_h,100);
    c.performUndo();assert.equal(c.nodes.length,2);assert.equal(c.nodes[0].url,'/A.png');assert.equal(c.nodes[0].natural_w,200);
    c.performRedo();assert.equal(c.nodes[0].url,'/cropped.png');
});
test('普通画布裁剪上传期间原图已被其他编辑替换，迟到结果不覆盖新图',async()=>{
    const {c,upload}=editorHarness();const pending=c.applyImageCrop();await tick();c.nodes[0].url='/newer.png';
    upload.resolve({url:'/old-crop.png',name:'旧裁剪.png'});await pending;
    assert.equal(c.nodes[0].url,'/newer.png');assert.equal(c.saves,0);
});
test('普通画布裁剪上传期间远端合并复制节点，仍更新当前原图对象',async()=>{
    const {c,upload}=editorHarness();const pending=c.applyImageCrop();await tick();c.nodes=plain(c.nodes);
    upload.resolve({url:'/crop.png',name:'裁剪.png'});await pending;assert.equal(c.nodes[0].url,'/crop.png');
});
for(const operation of ['applyImageGridSplit','applyImageGridJoin']){
    test(`智能画布 ${operation} 上传期间切换图片，不关闭新编辑器或抢选中项`,async()=>{
        const {c,upload}=editorHarness(true);const pending=c[operation]();await tick();
        c.cropState={nodeId:'B',imageIndex:0};c.selectedId='B';
        upload.resolve(operation==='applyImageGridSplit'?[{url:'/grid.png'}]:{url:'/join.png'});await pending;
        assert.equal(c.nodes.length,3);assert.equal(c.cropState?.nodeId,'B');assert.equal(c.selectedId,'B');
        assert.equal(c.undoStack.length,1);
    });
    test(`智能画布 ${operation} 原目标消失后不向新画布追加结果`,async()=>{
        const {c,upload}=editorHarness(true);const pending=c[operation]();await tick();
        c.canvasId='canvas-B';c.nodes=[];
        upload.resolve(operation==='applyImageGridSplit'?[{url:'/grid.png'}]:{url:'/join.png'});await pending;
        assert.equal(c.nodes.length,0);assert.equal(c.saves,0);
    });
}
test('宫格拼接旧图片的迟到加载不污染新编辑器的缓存',async()=>{
    const images=[];const c=vm.createContext({gridJoinImageCache:new Map(),
        Image:function(){this.dataset={};images.push(this);},displayMediaUrl:item=>item.url,proxiedMediaUrl:()=>''});
    vm.runInContext(functions(smart,['loadGridJoinImage']),c);
    const oldCache=c.gridJoinImageCache;const pending=c.loadGridJoinImage({index:0,item:{url:'/A.png'}});
    c.gridJoinImageCache=new Map();images[0].naturalWidth=200;images[0].onload();await pending;
    assert.equal(c.gridJoinImageCache.size,0);assert.equal(oldCache.get(0),images[0]);
});
for(const isSmart of [false,true]){
    test(`${isSmart?'智能':'普通'}画布宫格分片期间切换底图，所有分片仍来自原图`,async()=>{
        const {c,img}=editorHarness(isSmart);const firstBlob=deferred();let blobs=0,uploaded=[];
        img.pixel='原图 A';
        c.document.createElement=()=>{
            const canvas={pixel:'',getContext:()=>({drawImage(source){canvas.pixel=source.pixel;}}),
                toBlob(done){const result={pixel:canvas.pixel};if(++blobs===1)firstBlob.promise.then(()=>done(result));else done(result);}};
            return canvas;
        };
        c.uploadImageBlobs=async items=>{uploaded=items;return items.map((item,index)=>({url:`/part-${index}.png`}));};
        const pending=c.applyImageGridSplit();img.pixel='新图 B';firstBlob.resolve();await pending;
        assert.deepEqual(Array.from(uploaded,item=>item.blob.pixel),['原图 A','原图 A']);
    });
}
test('宫格拼接等待第一张图时切换编辑器，后续图片仍使用原拼接布局与缓存',async()=>{
    const {c,upload}=editorHarness(true);const loaded=[],drawn=[];
    const layout={items:[{index:0,x:0,y:0,w:100,h:100},{index:1,x:100,y:0,w:100,h:100}]};
    Object.assign(c,{gridJoinImageCache:new Map(),Image:function(){this.dataset={};loaded.push(this);},
        displayMediaUrl:item=>item.url,proxiedMediaUrl:()=>'',ensureGridJoinLayout:()=>layout,
        drawImageCover(ctx,img,x){drawn.push({url:img.src,x});}});
    vm.runInContext(functions(smart,['loadGridJoinImage']),c);
    const pending=c.applyImageGridJoin();
    c.cropState={nodeId:'B',imageIndex:0};
    c.gridJoinImageCache=new Map([[1,{complete:true,naturalWidth:200,src:'/B-2.png'}]]);
    layout.items[1].x=900;
    loaded[0].naturalWidth=200;loaded[0].onload();await tick();
    if(loaded[1]){loaded[1].naturalWidth=200;loaded[1].onload();}
    upload.resolve({url:'/join.png'});await pending;
    assert.deepEqual(drawn,[{url:'/A.png',x:0},{url:'/A-2.png',x:1024}]);
});
for(const operation of ['applyImageGridSplit','applyImageGridJoin']){
    test(`智能画布 ${operation} 在拖动未提交时完成，依次撤销拖动和成品可分别恢复`,async()=>{
        const {c,upload}=editorHarness(true);const pending=c[operation]();await tick();
        c.capturePendingUndo();c.nodes[1].x=50;
        upload.resolve(operation==='applyImageGridSplit'?[{url:'/grid.png'}]:{url:'/join.png'});await pending;
        const outputId=c.nodes[2].id;c.nodes[1].x=100;c.commitPendingUndo();
        c.performUndo();assert.equal(c.nodes[1].x,0);assert.ok(c.nodes.some(node=>node.id===outputId));
        c.performUndo();assert.equal(c.nodes[1].x,0);assert.equal(c.nodes.length,2);
        c.performRedo();assert.equal(c.nodes[1].x,0);assert.ok(c.nodes.some(node=>node.id===outputId));
        c.performRedo();assert.equal(c.nodes[1].x,100);assert.ok(c.nodes.some(node=>node.id===outputId));
    });
}
