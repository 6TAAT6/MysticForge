import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createServer } from 'node:http'
import { createStudioEdge } from '../source/apps/drama-studio/server/index.mjs'
import { staticBoundary } from '../source/apps/drama-studio/server/static-boundary.mjs'
import { AccountStore } from '../source/apps/drama-studio/server/accounts.mjs'

async function fixture(t, directAccess = true) {
 const root = await mkdtemp(path.join(os.tmpdir(), 'tiangong-agent-test-'))
 const dataDir = path.join(root, 'state/studio')
 let middleware
 const server = createServer((req,res)=>staticBoundary(req,res,()=>middleware(req,res,()=>{res.end('测试页面')}),{embeddedParentOrigin:'http://192.168.10.52:18076'}))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 const origin = `http://127.0.0.1:${server.address().port}`
 const edge = await createStudioEdge({repoRoot:root,hermesHome:path.join(root,'state'),dataDir,backend:'http://127.0.0.1:9',backendToken:'x'.repeat(48),publicOrigin:origin,directAccess,
  provisionProfile:async profile=>{await mkdir(path.join(root,'state/studio-workers',profile),{recursive:true,mode:0o700})}})
 edge.install({middlewares:{use(fn){middleware=fn}},httpServer:server})
 t.after(async()=>{await edge.close();await new Promise(resolve=>server.close(resolve));await rm(root,{recursive:true,force:true})})
 const request=(pathname,options={})=>fetch(origin+pathname,{...options,headers:{Origin:origin,'Content-Type':'application/json',...options.headers}})
 // v2.4.0 维护状态由运维写入 dataDir/maintenance.json（0600、本进程属主），删除即结束维护。
 const maintenanceFile=path.join(dataDir,'maintenance.json')
 const announce=async(id='m1')=>{await writeFile(maintenanceFile,JSON.stringify({phase:'announced',version:'2.4.1',message:'维护公告',id,deadline:null}),{mode:0o600});await chmod(maintenanceFile,0o600);await edge.maintenance.refresh()}
 const finish=async()=>{await rm(maintenanceFile,{force:true});await edge.maintenance.refresh()}
 return {root,dataDir,origin,request,edge,announce,finish}
}
const cookieOf=response=>response.headers.get('set-cookie').split(';')[0]
const savedUsers=async f=>JSON.parse(await readFile(path.join(f.dataDir,'accounts.json'),'utf8')).users

test('直接进入创建独立低权限创作账号，刷新复用会话并保留原CSRF和管理边界',async t=>{
 const f=await fixture(t)
 const response=await f.request('/studio/auth/direct-entry',{method:'POST',body:'{}'})
 assert.equal(response.status,200)
 const body=await response.json();assert.equal(body.user.role,'employee');assert.match(body.user.profile,/^studio-[a-f0-9]{20}$/);assert.equal(body.user.activation_required,false)
 assert.equal('passwordHash' in body.user,false);assert.equal('token' in body,false)
 const cookie=response.headers.get('set-cookie');assert.match(cookie,/^tiangong_agent_session=/);assert.match(cookie,/HttpOnly/);assert.match(cookie,/SameSite=Strict/)
 const headers={Cookie:cookie.split(';')[0]}
 const repeat=await f.request('/studio/auth/direct-entry',{method:'POST',headers,body:'{}'});assert.equal(repeat.status,200);assert.equal((await repeat.json()).user.id,body.user.id)
 const me=await f.request('/studio/auth/me',{headers});assert.equal((await me.json()).user.id,body.user.id)
 assert.equal((await f.request('/studio/admin/users',{headers})).status,403)
 assert.equal((await f.request('/studio/auth/logout',{method:'POST',headers,body:'{}'})).status,403)
 const saved=JSON.parse(await readFile(path.join(f.dataDir,'accounts.json'),'utf8'));assert.equal(saved.users.length,1);assert.equal(saved.users[0].role,'employee')
 const reopened=await AccountStore.open(f.dataDir,async()=>{})
 assert.equal(reopened.authenticate(cookie.split(';')[0].split('=')[1]).user.id,body.user.id)
 const other=await f.request('/studio/auth/direct-entry',{method:'POST',body:'{}'});const otherUser=(await other.json()).user
 assert.notEqual(otherUser.id,body.user.id);assert.notEqual(otherUser.profile,body.user.profile)
})
test('直接进入必须显式启用且只接受同源请求',async t=>{
 const off=await fixture(t,false)
 assert.notEqual((await off.request('/studio/auth/direct-entry',{method:'POST',body:'{}'})).status,200)
 const on=await fixture(t)
 assert.equal((await on.request('/studio/auth/direct-entry',{method:'POST',headers:{Origin:'http://other.invalid'},body:'{}'})).status,403)
 assert.equal((await fetch(on.origin+'/studio/auth/direct-entry',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})).status,403)
})
test('内嵌边界仅开放工作台父页面，保留其余安全策略',async t=>{
 const f=await fixture(t)
 const response=await f.request('/')
 assert.match(response.headers.get('content-security-policy'),/frame-ancestors http:\/\/192\.168\.10\.52:18076;/)
 assert.equal(response.headers.get('x-frame-options'),null)
 assert.equal(response.headers.get('x-content-type-options'),'nosniff')
})
test('有效直接进入会话反复刷新不会消耗匿名新建限速',async t=>{
 const f=await fixture(t)
 const first=await f.request('/studio/auth/direct-entry',{method:'POST',body:'{}'})
 const headers={Cookie:first.headers.get('set-cookie').split(';')[0]}
 for(let index=0;index<25;index++)assert.equal((await f.request('/studio/auth/direct-entry',{method:'POST',headers,body:'{}'})).status,200)
})
test('独立创作账号不设置未经要求的数量上限',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'tiangong-account-count-'));t.after(()=>rm(root,{recursive:true,force:true}))
 const store=await AccountStore.open(root,async()=>{})
 for(let index=0;index<33;index++)await store.directEntry('')
 assert.equal(store.listUsers().length,33)
})
test('维护期间暂停免登录会话并拒绝新建账号，维护结束后同一浏览器回到原账号',async t=>{
 const f=await fixture(t)
 const first=await f.request('/studio/auth/direct-entry',{method:'POST',body:'{}'})
 const original=(await first.json()).user,headers={Cookie:cookieOf(first)}
 await f.edge.seedRoot('fixture-root-password')
 const rootLogin=await f.request('/studio/auth/login',{method:'POST',body:JSON.stringify({username:'root',password:'fixture-root-password'})})
 assert.equal(rootLogin.status,200)
 const rootHeaders={Cookie:cookieOf(rootLogin)}
 await f.announce()
 assert.equal((await (await f.request('/studio/auth/me',{headers})).json()).user,null)
 assert.equal((await f.request('/studio/bootstrap',{headers})).status,401)
 assert.equal((await f.request('/studio/auth/direct-entry',{method:'POST',headers,body:'{}'})).status,503)
 assert.equal((await f.request('/studio/auth/direct-entry',{method:'POST',body:'{}'})).status,503)
 await f.finish()
 const again=await f.request('/studio/auth/direct-entry',{method:'POST',headers,body:'{}'})
 assert.equal(again.status,200)
 const restored=(await again.json()).user
 assert.equal(restored.id,original.id);assert.equal(restored.profile,original.profile)
 assert.equal((await f.request('/studio/bootstrap',{headers})).status,200)
 // 正式版的密码账号仍按维护公告注销，只有免登录账号的会话被保留。
 assert.equal((await (await f.request('/studio/auth/me',{headers:rootHeaders})).json()).user,null)
 assert.deepEqual((await savedUsers(f)).filter(user=>user.workbench_direct).map(user=>user.id),[original.id])
})
test('建号途中进入维护时照常写入 Cookie，维护结束后回到这个账号，不留下无人可达的账号',async t=>{
 const f=await fixture(t)
 const original=f.edge.store.directEntry.bind(f.edge.store)
 f.edge.store.directEntry=async token=>{const result=await original(token);await f.announce('race');return result}
 const response=await f.request('/studio/auth/direct-entry',{method:'POST',body:'{}'})
 assert.equal(response.status,503)
 const headers={Cookie:cookieOf(response)}
 f.edge.store.directEntry=original
 await f.finish()
 const again=await f.request('/studio/auth/direct-entry',{method:'POST',headers,body:'{}'})
 assert.equal(again.status,200)
 const users=await savedUsers(f)
 assert.equal(users.length,1);assert.equal((await again.json()).user.id,users[0].id)
})
test('免登录账号不能退出登录或修改密码，原会话保持有效',async t=>{
 const f=await fixture(t)
 const response=await f.request('/studio/auth/direct-entry',{method:'POST',body:'{}'})
 const body=await response.json(),headers={Cookie:cookieOf(response),'X-Studio-CSRF':body.csrfToken}
 const logout=await f.request('/studio/auth/logout',{method:'POST',headers,body:'{}'})
 assert.equal(logout.status,403);assert.equal(logout.headers.get('set-cookie'),null)
 const password=await f.request('/studio/account/password',{method:'POST',headers,body:JSON.stringify({current_password:'fixture-current',password:'fixture-new-password'})})
 assert.equal(password.status,403);assert.equal(password.headers.get('set-cookie'),null)
 const again=await f.request('/studio/auth/direct-entry',{method:'POST',headers,body:'{}'})
 assert.equal((await again.json()).user.id,body.user.id)
 assert.equal((await savedUsers(f)).length,1)
})
