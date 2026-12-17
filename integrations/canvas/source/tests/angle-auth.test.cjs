// 执行原页面云端函数；网络、文件读取和界面使用替身，不发真实生成请求。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {spawnSync} = require('node:child_process');
const page = fs.readFileSync(process.env.ANGLE_AUTH_SOURCE || path.join(__dirname, '../static/angle.html'), 'utf8');
const start = page.indexOf('        async function runCloudTask() {');
assert.ok(start >= 0);
const production = page.slice(start, page.indexOf('\n        }', start) + 10);
function harness(responses){
    const requests = [];
    const c = {
        uploadedFile:{name:'synthetic.png'},promptInput:{value:'向右旋转30度'},
        window:{parent:{CID:'synthetic-client',openTokenModal(){throw Error('生成不能要求普通成员新增设置步骤');}}},
        localStorage:{getItem:()=>'',removeItem(){}},console:{log(){},warn(){}},
        FileReader:class{readAsDataURL(){this.result='data:image/png;base64,c3ludGhldGlj';queueMicrotask(()=>this.onload());}},
        document:{getElementById:()=>({classList:{add(){}},style:{},innerText:''})},
        confirm:()=>true,updateCloudProgress(){},
        async fetch(url,options){
            const body=options?.body?JSON.parse(options.body):null;requests.push({url,method:options?.method||'GET',body});
            if(url==='/api/config/token')return {ok:false,status:403};
            return {ok:true,status:200,json:async()=>responses.shift()};
        }
    };
    vm.createContext(c);vm.runInContext(production,c);return {c,requests};
}
test('普通成员无需读取管理员明文Token即可提交原角度生成请求',async()=>{
    const {c,requests}=harness([{url:'/output/angle.png'}]);const result=await c.runCloudTask();
    assert.deepEqual([...result.images],['/output/angle.png']);assert.equal(requests.length,1);
    assert.deepEqual(requests[0],{url:'/api/angle/generate',method:'POST',body:{prompt:'向右旋转30度',api_key:'',type:'angle',model:'Qwen/Qwen-Image-Edit-2511',image_urls:['data:image/png;base64,c3ludGhldGlj'],client_id:'synthetic-client'}});
});
test('角度超时后按原任务ID续查，生成和查询都由后端选取Key',async()=>{
    const {c,requests}=harness([{status:'timeout',task_id:'accepted-angle'},{url:'/output/angle.png'}]);
    await c.runCloudTask();assert.equal(requests.length,2);
    assert.deepEqual(requests[1],{url:'/api/angle/poll_status',method:'POST',body:{task_id:'accepted-angle',api_key:'',client_id:'synthetic-client'}});
});
test('没有上传图像时维持原校验且不发请求',async()=>{
    const {c,requests}=harness([]);c.uploadedFile=null;await assert.rejects(c.runCloudTask(),/upload an image/);assert.equal(requests.length,0);
});
test('前端实际请求体进入生产角度生成和续查函数时使用服务端Key',async()=>{
    const {c,requests}=harness([{status:'timeout',task_id:'accepted-angle'},{url:'/output/angle.png'}]);await c.runCloudTask();
    const script = String.raw`
import ast, asyncio, copy, json, re, sys
from types import SimpleNamespace
tree=ast.parse(open(sys.argv[1], encoding='utf-8').read())
bodies=json.load(sys.stdin)
class StopAtNetwork(BaseException): pass
class HTTPException(Exception): pass
calls=[]
class Client:
    def __init__(self,*args,**kwargs): pass
    async def __aenter__(self): return self
    async def __aexit__(self,*args): return False
    async def post(self,url,**kwargs):
        calls.append({'method':'POST','url':url,'headers':kwargs['headers'],'body':kwargs.get('json')})
        raise StopAtNetwork()
    async def get(self,url,**kwargs):
        calls.append({'method':'GET','url':url,'headers':kwargs['headers']})
        raise StopAtNetwork()
async def no_sleep(*args): pass
env={'re':re,'HTTPException':HTTPException,'httpx':SimpleNamespace(AsyncClient=Client),'asyncio':SimpleNamespace(sleep=no_sleep),
     'provider_env_key_value':lambda identity:'synthetic-server-key','MODELSCOPE_API_KEY':'',
     'modelscope_image_api_root':lambda:'https://modelscope.invalid/v1',
     'selected_model':lambda value,fallback:value or fallback,'modelscope_image_url':lambda value,**kwargs:value,
     'modelscope_size':lambda value:value,'print':lambda *args,**kwargs:None}
names={'strip_auth_scheme','modelscope_api_key','generate_angle_cloud','poll_angle_cloud'}
functions=[copy.deepcopy(node) for node in tree.body if isinstance(node,(ast.FunctionDef,ast.AsyncFunctionDef)) and node.name in names]
for node in functions: node.decorator_list=[]
module=ast.Module(body=[ast.ImportFrom(module='__future__',names=[ast.alias(name='annotations')],level=0),*functions],type_ignores=[])
exec(compile(ast.fix_missing_locations(module),sys.argv[1],'exec'),env)
for schema,handler,body in [('CloudGenRequest','generate_angle_cloud',bodies[0]),('CloudPollRequest','poll_angle_cloud',bodies[1])]:
    fields=next(node for node in tree.body if isinstance(node,ast.ClassDef) and node.name==schema)
    defaults={field.target.id:ast.literal_eval(field.value) for field in fields.body if isinstance(field,ast.AnnAssign) and field.value is not None}
    values={**defaults,**body}
    try: asyncio.run(env[handler](SimpleNamespace(**values)))
    except StopAtNetwork: pass
print(json.dumps({'calls':calls,'explicit':env['modelscope_api_key']('Bearer synthetic-explicit-key')}))
`;
    const result=spawnSync('python3',['-c',script,path.join(__dirname,'../main.py')],{input:JSON.stringify(requests.map(item=>item.body)),encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);const data=JSON.parse(result.stdout);
    assert.equal(data.calls.length,2);assert.equal(data.calls[0].headers.Authorization,'Bearer synthetic-server-key');
    assert.equal(data.calls[1].headers.Authorization,'Bearer synthetic-server-key');assert.ok(data.calls[1].url.endsWith('/tasks/accepted-angle'));
    assert.deepEqual(data.calls[0].body,{model:'Qwen/Qwen-Image-Edit-2511',prompt:'向右旋转30度',image_url:['data:image/png;base64,c3ludGhldGlj'],size:'1024x1024'});
    assert.equal(data.explicit,'synthetic-explicit-key');
});
