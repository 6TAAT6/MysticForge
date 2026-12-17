const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const file = path.join(__dirname, '../static/js/asset-enhancements.js');
const api = fs.existsSync(file) ? require(file) : {};

test('选图来源保留库/分组/素材三元身份，同名同 ID 不串库', () => {
    assert.equal(typeof api.assetCatalog, 'function', '需要精确素材来源目录');
    const library = {libraries:[
        {id:'L1', name:'甲库', categories:[{id:'C', name:'人物', items:[{id:'I', name:'阿岚', url:'/a.png', kind:'image'}]}]},
        {id:'L2', name:'乙库', categories:[{id:'C', name:'人物', items:[{id:'I', name:'阿岚', url:'/b.png', kind:'image'},{id:'V', url:'/v.mp4', kind:'video'}]}]}
    ]};
    const catalog = api.assetCatalog(library);
    assert.equal(catalog.length, 2);
    assert.deepEqual(catalog.map(api.memberIdentity), ['["L1","C","I"]','["L2","C","I"]']);
    assert.equal(catalog[1].url, '/b.png');
});
test('套装只提交引用与元数据，保留成员次序，不写图片 URL/文件名/尺寸', () => {
    assert.equal(typeof api.suitePayload, 'function');
    const input = {id:'S', revision:4, name:' 阿岚 ',kind:'character',aliases:'小岚，阿岚\n小岚',variant:'黑衣',members:[
        {library_id:'L',category_id:'C',item_id:'b',role:'脸部近景',url:'/b-original.png',width:2048},
        {library_id:'L',category_id:'C',item_id:'a',role:'立绘',name:'原名.png'}
    ]};
    const before = JSON.stringify(input);
    assert.deepEqual(api.suitePayload(input), {name:'阿岚',kind:'character',aliases:['小岚','阿岚'],variant:'黑衣',members:[
        {library_id:'L',category_id:'C',item_id:'b',role:'脸部近景'},
        {library_id:'L',category_id:'C',item_id:'a',role:'立绘'}
    ],revision:4});
    assert.equal(JSON.stringify(input), before);
});
test('套装拒绝空成员和重复精确素材引用', () => {
    assert.equal(typeof api.suitePayload, 'function');
    const m = {library_id:'L', category_id:'C', item_id:'I',role:''};
    assert.throws(() => api.suitePayload({name:'套装',kind:'character',members:[]}), /图片/);
    assert.throws(() => api.suitePayload({name:'套装',kind:'character',members:[m,m]}), /重复/);
});
test('根据正文重建变量定义，保留已有标签默认值而不递归展开', () => {
    assert.equal(typeof api.variablesForBody, 'function');
    assert.deepEqual(api.variablesForBody('角色 {{person}}，场景 {{place}}，{{person}}',[
        {key:'person',label:'人物',default:'{{place}}'}, {key:'removed',label:'旧项',default:'旧值'}
    ]), [{key:'person',label:'人物',default:'{{place}}'},{key:'place',label:'place',default:''}]);
});
test('模板正文与变量必须一致，恶意原型键和重复键不得提交', () => {
    assert.equal(typeof api.templatePayload, 'function');
    assert.throws(() => api.templatePayload({name:'错误',body:'{{person}}',variables:[]}), /person/);
    assert.throws(() => api.templatePayload({name:'错误',body:'{{__proto__}}',variables:[{key:'__proto__',label:'变量',default:''}]}), /变量/);
    assert.throws(() => api.templatePayload({name:'错误',body:'{{a}}',variables:[{key:'a'},{key:'a'}]}), /重复/);
    assert.deepEqual(api.templatePayload({id:'T',revision:8,name:'可复用',body:'{{a}}',variables:[{key:'a',label:'主体',default:'原图'}]}),
        {name:'可复用',body:'{{a}}',variables:[{key:'a',label:'主体',default:'原图'}],revision:8});
});
test('冲突保存保留原 revision 与草稿，禁止隐式覆盖或自动重试', async () => {
    assert.equal(typeof api.createClient, 'function');
    const seen = [];
    const client = api.createClient(async (url, init) => {
        seen.push([url, init]);
        return {ok:false,status:409,json:async()=>({detail:'已被同事更新'})};
    });
    const draft = {id:'a/b',revision:4,name:'我的未保存草稿'};
    await assert.rejects(client.save('suites', draft, {name:draft.name, revision:4}), e=>e.status === 409);
    assert.equal(seen.length, 1);
    assert.equal(seen[0][0], '/api/canvas-enhancements/suites/a%2Fb');
    assert.equal(seen[0][1].method, 'PUT');
    assert.equal(JSON.parse(seen[0][1].body).revision, 4);
    assert.equal(draft.name, '我的未保存草稿');
});
test('删除仅调用新增元数据 API，带 CAS revision，无原图写请求', async () => {
    assert.equal(typeof api.createClient, 'function');
    const calls=[];
    const client=api.createClient(async (url,init)=>{calls.push([url,init]);return {ok:true,status:200,json:async()=>({ok:true})};});
    await client.remove('suites',{id:'S',revision:7});
    assert.equal(calls.length,1);
    assert.equal(calls[0][0],'/api/canvas-enhancements/suites/S?revision=7');
    assert.equal(calls[0][1].method,'DELETE');
});
test('预览拒绝可执行协议，保留原始图片地址', () => {
    assert.equal(typeof api.safePreviewUrl,'function');
    assert.equal(api.safePreviewUrl('javascript:alert(1)'), '');
    assert.equal(api.safePreviewUrl('data:text/html,hello'), '');
    assert.equal(api.safePreviewUrl('/files/原图.png?x=1'), '/files/原图.png?x=1');
    assert.equal(api.safePreviewUrl('https://example.com/a.png'), 'https://example.com/a.png');
});
