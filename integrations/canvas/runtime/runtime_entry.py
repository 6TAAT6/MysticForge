"""独立运行适配层：复用副本成员会话，沿用原有权限和模型调用。"""
import json
import os
import stat
import fcntl
import html
import re
import secrets
import tempfile
import threading
import uuid
from pathlib import Path
from urllib.parse import urlsplit

import main
from fastapi import HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

main.AUTH_COOKIE_NAME = 'tiangong_canvas_session'


def bootstrap_accounts():
    if main.load_users():
        return
    path = Path(os.environ.get('TIANGONG_BOOTSTRAP_FILE', '/run/secrets/canvas-bootstrap.json'))
    if stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise RuntimeError('副本初始化凭据文件必须仅由文件所有者读取')
    bootstrap = json.loads(path.read_text())
    accounts = bootstrap.get('accounts')
    if not isinstance(accounts, list) or len(accounts) != 2:
        raise RuntimeError('副本初始化账号配置不完整')
    users = []
    for account in accounts:
        if account.get('role') not in {'super_admin', 'member'}:
            raise RuntimeError('副本初始化账号角色无效')
        users.append({
            'id': uuid.uuid4().hex,
            'username': main.normalize_auth_username(account['username']),
            'display_name': account['display_name'],
            'role': account['role'],
            'enabled': True,
            'created_at': main.now_ms(),
            'session_version': 0,
            'password_hash': main.hash_auth_password(account['password']),
        })
    if {user['role'] for user in users} != {'super_admin', 'member'}:
        raise RuntimeError('副本初始化需要一个管理员和一个创作者')
    admin_id = next(user['id'] for user in users if user['role'] == 'super_admin')
    for user in users:
        if user['role'] == 'member':
            user['created_by'] = admin_id
    main.save_users(users)
    for user in users:
        main.ensure_default_project(user['id'])


bootstrap_accounts()
app = main.app
allowed_origins = {origin.strip().rstrip('/') for origin in os.environ.get('TIANGONG_ALLOWED_ORIGINS', '').split(',') if origin.strip()}
for middleware in app.user_middleware:
    if middleware.cls is main.CORSMiddleware:
        middleware.kwargs['allow_origins'] = sorted(allowed_origins)


@app.middleware('http')
async def protect_runtime_writes(request: Request, call_next):
    if request.url.path in {'/login', '/workbench/project.html'} and request.headers.get('sec-fetch-site') == 'cross-site':
        return JSONResponse({'detail': '请从工作台打开画布项目'}, status_code=403)
    if request.method not in {'GET', 'HEAD', 'OPTIONS'}:
        origin = request.headers.get('origin', '').rstrip('/')
        same_origin = f'{request.url.scheme}://{request.url.netloc}'
        if origin and origin != same_origin and origin not in allowed_origins:
            return JSONResponse({'detail': '副本拒绝来自其他站点的修改请求'}, status_code=403)
        if request.headers.get('sec-fetch-site') == 'cross-site' and origin not in allowed_origins:
            return JSONResponse({'detail': '副本拒绝跨站修改请求'}, status_code=403)
    response = await call_next(request)
    response.headers['X-Content-Type-Options'] = 'nosniff'
    response.headers['Referrer-Policy'] = 'no-referrer'
    ancestors = "'self' http://192.168.10.52:18076" if request.url.path == '/static/gpt-chat.html' else 'http://192.168.10.52:18076'
    policies = [part.strip() for part in response.headers.get('Content-Security-Policy', '').split(';')
                if part.strip() and not part.strip().lower().startswith('frame-ancestors')]
    response.headers['Content-Security-Policy'] = '; '.join([*policies, 'frame-ancestors ' + ancestors])
    if 'X-Frame-Options' in response.headers:
        del response.headers['X-Frame-Options']
    return response


WORKBENCH_EMBED_SCRIPT = r"""
(()=>{
  if(window.parent===window)return;
  const workbenchOrigin='http://192.168.10.52:18076';
  const notify=data=>window.parent.postMessage(data,workbenchOrigin);
  const pause=()=>new Promise(resolve=>setTimeout(resolve,60));
  let pending=null;
  async function flushChanges(){
    document.activeElement?.blur?.();
    if(typeof canvas==='undefined' || !canvas)return true;
    if(typeof saveCanvas!=='function' || typeof canvasSaveSessions==='undefined')return false;
    if(typeof saveLocalViewport==='function')saveLocalViewport();
    const wasInert=document.body?.inert;
    if(document.body)document.body.inert=true;
    const started=Date.now();
    async function bounded(task){
      let timer;
      try{return await Promise.race([task,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('保存确认超时')),Math.max(1,12000-(Date.now()-started)));})]);}
      finally{clearTimeout(timer);}
    }
    try{
      while(Date.now()-started<12000){
        if(typeof applyingRemoteCanvas!=='undefined' && applyingRemoteCanvas){await pause();continue;}
        if(localCanvasDirty || savingCanvasNow || saveTimer || saveCanvasAgain){if(!await bounded(saveCanvas()))return false;}
        const sessions=[...canvasSaveSessions.values()];
        const waiting=sessions.flatMap(session=>[session.promise,session.remoteSyncPromise,session.remoteMetaPromise]).filter(Boolean);
        if(waiting.length){await bounded(Promise.allSettled(waiting));continue;}
        if(sessions.some(session=>session.dirty))return false;
        if(sessions.some(session=>Object.keys(session.metadataPending||{}).length)){await pause();continue;}
        return !localCanvasDirty && !savingCanvasNow && !saveTimer && !saveCanvasAgain;
      }
      return false;
    }catch(error){return false;}
    finally{if(document.body)document.body.inert=wasInert;}
  }
  window.addEventListener('message',async event=>{
    if(event.origin!==workbenchOrigin || event.source!==window.parent)return;
    const data=event.data;
    if(!data || typeof data!=='object' || data.type!=='tiangong-canvas-prepare-exit' || Object.keys(data).length!==2 || typeof data.requestId!=='string' || !/^[A-Za-z0-9_-]{1,96}$/.test(data.requestId))return;
    if(!pending)pending=flushChanges().finally(()=>{pending=null;});
    const ok=await pending;
    notify({type:'tiangong-canvas-exit-result',requestId:data.requestId,ok});
  });
  const back=document.getElementById('backToManagerBtn');
  if(back){
    back.title='返回工作台';back.setAttribute('aria-label','返回工作台');
    back.addEventListener('click',event=>{event.preventDefault();event.stopImmediatePropagation();notify({type:'tiangong-canvas-back'});},true);
  }
  notify({type:'tiangong-canvas-ready'});
})();
"""


def runtime_static_html(filename):
    response = main.static_html_response(filename)
    body = response.body.decode('utf-8')
    body = body.replace('</body>', '<script src="/workbench/embed.js?v=20261023-r5"></script></body>')
    return HTMLResponse(body, headers={'Cache-Control': 'no-cache'})


@app.get('/workbench/embed.js', include_in_schema=False)
def workbench_embed_script():
    return Response(WORKBENCH_EMBED_SCRIPT, media_type='text/javascript', headers={'Cache-Control': 'no-cache'})


# 仅改变副本响应内容；原静态文件和正式来源文件保持原样。
def embedded_page_handler(filename):
    def page():
        return runtime_static_html(filename)
    return page


for runtime_page in Path(main.STATIC_DIR).glob('*.html'):
    if runtime_page.name == 'gpt-chat.html':
        continue
    app.add_api_route('/static/' + runtime_page.name, embedded_page_handler(runtime_page.name), methods=['GET'], include_in_schema=False)
    app.router.routes.insert(0, app.router.routes.pop())


DIRECT_ENTRY_PATHS = {'/', '/workbench/project.html'} | {
    '/static/' + path.name for path in Path(main.STATIC_DIR).glob('*.html')
    if path.name != 'login.html'
}


def direct_entry_target(value):
    if value is None:
        return '/'
    # 仅接受现有页面的精确路径；编码、归一化或嵌套登录路径都不参与猜测。
    if not value.startswith('/') or '\\' in value or any(ord(char) <= 32 or ord(char) == 127 for char in value):
        raise HTTPException(status_code=400, detail='返回画布的页面地址无效')
    try:
        target = urlsplit(value)
    except ValueError:
        raise HTTPException(status_code=400, detail='返回画布的页面地址无效') from None
    if value.startswith('//') or target.scheme or target.netloc or target.fragment or target.path not in DIRECT_ENTRY_PATHS:
        raise HTTPException(status_code=400, detail='返回画布的页面地址无效')
    return value


async def direct_entry(request: Request):
    if len(request.query_params.getlist('next')) > 1:
        raise HTTPException(status_code=400, detail='返回画布的页面地址无效')
    target = direct_entry_target(request.query_params.get('next'))
    headers = {'Cache-Control': 'no-store'}
    if request.query_params.get('admin') == '1':
        response = runtime_static_html('login.html')
        response.headers.update(headers)
        return response
    user = main.auth_request_user(request)
    response = RedirectResponse(target, status_code=303, headers=headers)
    if user:
        return response
    creator = main.auth_user_by_username('canvas-creator')
    if not creator or creator.get('enabled') is not True or creator.get('role') != 'member':
        raise HTTPException(status_code=503, detail='画布创作者入口暂时不可用，请联系管理员')
    response.set_cookie(
        main.AUTH_COOKIE_NAME,
        main.auth_issue_token(creator),
        max_age=main.AUTH_SESSION_SECONDS,
        httponly=True,
        secure=request.url.scheme == 'https',
        samesite='lax',
        path='/',
    )
    return response


# 仅覆盖独立副本的页面入口；密码登录、认证中间件和管理权限保持原实现。
app.router.routes[:] = [route for route in app.router.routes if getattr(route, 'path', None) != '/login']
app.add_api_route('/login', direct_entry, methods=['GET'], include_in_schema=False)


async def enter_canvas():
    actor = main.current_auth_user()
    records = [record for record in main.iter_canvas_records(include_deleted=False)
               if record.get('owner_id') == actor['id'] and record.get('kind', 'classic') == 'classic']
    if records:
        canvas = max(records, key=lambda record: int(record.get('updated_at') or 0))
    else:
        canvas = main.new_canvas('我的无限画布', kind='classic')
    return RedirectResponse('/static/canvas.html?id=' + canvas['id'], status_code=303)


# 只替换副本的首页入口，账号校验和业务接口继续由原应用处理。
app.router.routes[:] = [route for route in app.router.routes if getattr(route, 'path', None) != '/']
app.add_api_route('/', enter_canvas, methods=['GET'], include_in_schema=False)


class WorkbenchProjectPayload(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    project_id: str = Field(min_length=1, max_length=128, pattern=r'^[A-Za-z0-9_-]+$')
    title: str = Field(min_length=1, max_length=80)

    @field_validator('title')
    @classmethod
    def nonempty_title(cls, value):
        if not value.strip():
            raise ValueError('项目名称不能为空')
        return value.strip()


WORKBENCH_LINKS_FILE = Path(main.DATA_DIR) / 'workbench-project-canvases.json'
WORKBENCH_LINK_LOCK = threading.Lock()


def read_workbench_links():
    if not WORKBENCH_LINKS_FILE.exists():
        return {}
    try:
        data = json.loads(WORKBENCH_LINKS_FILE.read_text())
        if not isinstance(data, dict) or data.get('version') != 1 or not isinstance(data.get('links'), dict):
            raise ValueError('映射结构无效')
        if any(not isinstance(key, str) or not isinstance(value, str) or not re.fullmatch(r'[a-f0-9]{32}', value)
               for key, value in data['links'].items()):
            raise ValueError('映射标识无效')
        return data['links']
    except (OSError, ValueError):
        raise HTTPException(status_code=503, detail='画布项目关联暂时无法读取，请保留当前页面') from None


def write_workbench_links(links):
    fd, temporary = tempfile.mkstemp(prefix='.workbench-links-', dir=WORKBENCH_LINKS_FILE.parent)
    try:
        with os.fdopen(fd, 'w') as stream:
            json.dump({'version': 1, 'links': links}, stream, ensure_ascii=False)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, WORKBENCH_LINKS_FILE)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def linked_canvas(canvas_id, owner_id, project_id):
    try:
        canvas = main.load_canvas_any(canvas_id)
    except HTTPException:
        raise HTTPException(status_code=409, detail='项目关联的画布不存在，请先检查画布回收站') from None
    if (not isinstance(canvas, dict) or canvas.get('id') != canvas_id or canvas.get('owner_id') != owner_id
            or canvas.get('kind', 'classic') != 'classic' or canvas.get('workbench_project_id') != project_id):
        raise HTTPException(status_code=409, detail='项目关联不一致，请保留数据并联系管理员')
    if canvas.get('deleted_at'):
        raise HTTPException(status_code=409, detail='项目画布已在回收站，请先恢复该画布')
    return canvas


@app.post('/api/workbench/project-canvas')
def open_workbench_project(payload: WorkbenchProjectPayload, request: Request):
    actor = main.current_auth_user()
    if request.headers.get('origin') != f'{request.url.scheme}://{request.url.netloc}':
        raise HTTPException(status_code=403, detail='请从画布项目页面打开项目')
    key = actor['id'] + ':' + payload.project_id
    try:
        with WORKBENCH_LINK_LOCK, open(str(WORKBENCH_LINKS_FILE) + '.lock', 'a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            links = read_workbench_links()
            if key in links:
                canvas = linked_canvas(links[key], actor['id'], payload.project_id)
            else:
                # 关联文件写入失败后可找回刚创建的画布；不复用未关联的旧画布。
                recovered = []
                for path in Path(main.CANVAS_DIR).glob('*.json'):
                    if path.is_symlink() or not re.fullmatch(r'[a-f0-9]{32}', path.stem):
                        continue
                    candidate = json.loads(path.read_text())
                    if not isinstance(candidate, dict):
                        raise ValueError('画布文件格式无效')
                    if candidate.get('owner_id') == actor['id'] and candidate.get('workbench_project_id') == payload.project_id:
                        recovered.append(path.stem)
                if len(recovered) > 1:
                    raise HTTPException(status_code=409, detail='该项目存在多个画布关联，请保留数据并联系管理员')
                if recovered:
                    canvas = linked_canvas(recovered[0], actor['id'], payload.project_id)
                else:
                    canvas = main.new_canvas(payload.title, kind='classic', workbench_project_id=payload.project_id)
                links[key] = canvas['id']
                write_workbench_links(links)
    except (OSError, ValueError):
        raise HTTPException(status_code=503, detail='画布项目暂时无法保存，请稍后重试；已有画布会保留') from None
    return {'canvas_id': canvas['id'], 'title': canvas['title'], 'url': '/static/canvas.html?id=' + canvas['id']}


@app.get('/workbench/project.html', response_class=HTMLResponse)
def workbench_project_page(project_id: str, title: str):
    main.current_auth_user()
    try:
        payload = WorkbenchProjectPayload(project_id=project_id, title=title)
    except ValidationError:
        raise HTTPException(status_code=422, detail='工作台项目标识或名称无效') from None
    nonce = secrets.token_urlsafe(18)
    page = '''<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>打开画布项目</title><style>body{margin:0;background:#17151b;color:#f5f3f7;font:16px system-ui;display:grid;min-height:100vh;place-items:center}main{max-width:580px;padding:32px;overflow-wrap:anywhere}h1{font-size:24px}p{color:#b6afbf;line-height:1.8}button{border:0;border-radius:8px;padding:12px 24px;background:#c9eaa3;color:#182110;cursor:pointer}a{color:#c9eaa3}</style>
<main><h1>__TITLE__</h1><p id="message">正在打开此项目的独立画布…</p><button id="retry" hidden>重试打开</button><p><a href="/static/canvas-list.html">查看已有画布</a></p></main>
<script nonce="__NONCE__">
const query=new URLSearchParams(location.search), message=document.getElementById('message'), retry=document.getElementById('retry');
async function openProject(){retry.hidden=true;message.textContent='正在打开此项目的独立画布…';try{
const response=await fetch('/api/workbench/project-canvas',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({project_id:query.get('project_id'),title:query.get('title')})});
if(response.status===401){location.replace('/login?next='+encodeURIComponent(location.pathname+location.search));return;}
const result=await response.json();if(!response.ok)throw new Error(typeof result.detail==='string'?result.detail:'画布项目暂时无法打开');
if(!/^\\/static\\/canvas\\.html\\?id=[a-f0-9]{32}$/.test(result.url))throw new Error('画布返回的项目地址无效');location.replace(result.url);
}catch(error){message.textContent=error.message||'画布项目暂时无法打开，请稍后重试';retry.hidden=false;}}
retry.addEventListener('click',openProject);openProject();
</script><script nonce="__NONCE__">__EMBED_SCRIPT__</script></html>'''.replace('__TITLE__', html.escape(payload.title)).replace('__NONCE__', nonce).replace('__EMBED_SCRIPT__', WORKBENCH_EMBED_SCRIPT)
    return HTMLResponse(page, headers={'Cache-Control':'no-store', 'X-Frame-Options':'DENY',
        'Content-Security-Policy':"default-src 'none'; script-src 'nonce-" + nonce + "'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"})


if __name__ == '__main__':
    import uvicorn
    uvicorn.run(app, host='0.0.0.0', port=3000, ws_ping_interval=None, ws_ping_timeout=None, access_log=False)
