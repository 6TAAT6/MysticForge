"""共享参考套装与变量模板；仅维护独立元数据，不写入图片或调用模型。"""
import asyncio
from contextlib import contextmanager
import copy
import json
import os
from pathlib import Path
import re
import sqlite3
import time
from urllib.parse import unquote, urlsplit
import uuid

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse

MAX_BODY_BYTES = 65536
MAX_DOCUMENTS = 500
MAX_STORAGE_BYTES = 8 * 1024 * 1024
ID_PATTERN = re.compile(r'[A-Za-z0-9_-]{1,128}\Z')
KEY_PATTERN = re.compile(r'[A-Za-z_][A-Za-z0-9_]{0,39}\Z')
PLACEHOLDER_PATTERN = re.compile(r'\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}')
RESERVED_KEYS = {'__proto__', 'constructor', 'prototype'}
BUILTIN_TEMPLATES = (
    {'id': 'builtin_character', 'name': '角色设定',
     'body': '角色：{{character}}。服装：{{outfit}}。表现：{{view}}。保持所选角色参考的外貌特征。',
     'variables': [{'key': 'character', 'label': '角色描述', 'default': ''},
                   {'key': 'outfit', 'label': '服装', 'default': ''},
                   {'key': 'view', 'label': '视图', 'default': '全身立绘'}]},
    {'id': 'builtin_scene', 'name': '同场景景别',
     'body': '场景：{{scene}}。人物：{{character}}。景别：{{framing}}。保持所选场景参考的空间布局。',
     'variables': [{'key': 'scene', 'label': '场景描述', 'default': ''},
                   {'key': 'character', 'label': '人物', 'default': ''},
                   {'key': 'framing', 'label': '景别', 'default': '中景'}]},
    {'id': 'builtin_product', 'name': '产品参考',
     'body': '产品：{{product}}。背景：{{background}}。角度：{{angle}}。保持所选参考的外形和材质。',
     'variables': [{'key': 'product', 'label': '产品描述', 'default': ''},
                   {'key': 'background', 'label': '背景', 'default': ''},
                   {'key': 'angle', 'label': '观察角度', 'default': '正面'}]},
)
BUILTIN_IDS = frozenset(row['id'] for row in BUILTIN_TEMPLATES)


def invalid(detail):
    raise HTTPException(422, detail)


def text_value(value, label, limit, required=False):
    if not isinstance(value, str) or len(value) > limit or '\x00' in value:
        invalid(f'{label}格式无效或超过长度限制')
    value = value.strip()
    if required and not value:
        invalid(f'请填写{label}')
    return value


def object_fields(value, allowed):
    if not isinstance(value, dict) or set(value) - allowed:
        invalid('字段格式无效或包含不支持的字段')


def revision_value(value):
    if type(value) is not int or not 1 <= value < 2 ** 53:
        invalid('请提供有效的记录版本')
    return value


def identity(value):
    if not isinstance(value, str) or not ID_PATTERN.fullmatch(value):
        invalid('素材或记录编号格式无效')
    return value


def validate_document(payload, kind, updating):
    allowed = {'name', 'kind', 'aliases', 'variant', 'members'} if kind == 'suite' else {'name', 'body', 'variables'}
    object_fields(payload, allowed | ({'revision'} if updating else set()))
    if updating:
        revision_value(payload.get('revision'))
    result = {'name': text_value(payload.get('name'), '名称', 100, True)}
    if kind == 'suite':
        if payload.get('kind') not in ('character', 'scene', 'prop'):
            invalid('套装类型必须是角色、场景或道具')
        aliases = payload.get('aliases', [])
        if not isinstance(aliases, list) or len(aliases) > 10:
            invalid('别名最多 10 个')
        result.update(kind=payload['kind'], variant=text_value(payload.get('variant', ''), '版本说明', 100),
                      aliases=list(dict.fromkeys(text_value(item, '别名', 100, True) for item in aliases)))
        members = payload.get('members')
        if not isinstance(members, list) or not 1 <= len(members) <= 32:
            invalid('参考套装需要 1 至 32 张图片')
        result['members'] = []
        seen = set()
        for member in members:
            object_fields(member, {'library_id', 'category_id', 'item_id', 'role'})
            entry = {key: identity(member.get(key)) for key in ('library_id', 'category_id', 'item_id')}
            entry['role'] = text_value(member.get('role', ''), '参考用途', 60)
            key = member_key(entry)
            if key in seen:
                invalid('同一图片不能在套装内重复添加')
            seen.add(key)
            result['members'].append(entry)
    else:
        result['body'] = text_value(payload.get('body'), '模板正文', 20000, True)
        variables = payload.get('variables', [])
        if not isinstance(variables, list) or len(variables) > 24:
            invalid('模板变量最多 24 个')
        result['variables'] = []
        seen = set()
        for variable in variables:
            object_fields(variable, {'key', 'label', 'default'})
            key = variable.get('key')
            if (not isinstance(key, str) or not KEY_PATTERN.fullmatch(key)
                    or key in RESERVED_KEYS or key in seen):
                invalid('变量名格式无效、保留或重复')
            seen.add(key)
            result['variables'].append({'key': key, 'label': text_value(variable.get('label'), '变量标题', 100, True),
                                        'default': text_value(variable.get('default', ''), '变量默认值', 2000)})
        if set(PLACEHOLDER_PATTERN.findall(result['body'])) - seen:
            invalid('模板包含尚未定义的变量')
    return result


def member_key(member):
    return (member['library_id'], member['category_id'], member['item_id'])


def safe_library_url(value):
    """只展示已在公共素材中登记的本地图片路径，不进行 URL 读取。"""
    if not isinstance(value, str) or len(value) > 4096 or any(ord(c) < 32 for c in value):
        return ''
    parsed = urlsplit(value)
    decoded = unquote(parsed.path)
    if (parsed.scheme or parsed.netloc or not decoded.startswith('/assets/library/')
            or '\\' in decoded or any(part in ('.', '..') for part in decoded.split('/'))
            or re.search(r'%[0-9a-fA-F]{2}', decoded) or any(ord(c) < 32 for c in decoded)):
        return ''
    if Path(decoded).suffix.lower() not in {'.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'}:
        return ''
    # 公共本地图片无需签名参数；不把来源中的查询参数传播到新元数据响应。
    return parsed.path


def asset_index(library):
    result = {}
    for container in library.get('libraries', []) if isinstance(library, dict) else []:
        for category in container.get('categories', []):
            for item in category.get('items', []):
                key = (container.get('id'), category.get('id'), item.get('id'))
                url = safe_library_url(item.get('url'))
                if item.get('kind', 'image') == 'image' and url:
                    result[key] = {
                        'name': str(item.get('name') or '')[:200], 'url': url, 'kind': 'image',
                        'width': item.get('width') if type(item.get('width')) is int and item['width'] > 0 else None,
                        'height': item.get('height') if type(item.get('height')) is int and item['height'] > 0 else None,
                        'available': True,
                    }
    return result


def public_document(row, assets=None):
    payload = json.loads(row['payload'])
    result = dict(payload, id=row['id'], revision=row['revision'], created_at=row['created_at'], updated_at=row['updated_at'])
    if row['kind'] == 'suite':
        result['members'] = [dict(member, **(assets or {}).get(member_key(member), {
            'name': '', 'url': '', 'kind': 'image', 'width': None, 'height': None, 'available': False,
        })) for member in payload['members']]
    else:
        result.update(builtin=False, readonly=False)
    return result


class EnhancementStore:
    """每次请求独立连接并在线程执行，故障不持有旧素材或画布保存锁。"""
    def __init__(self, database_path, load_asset_library):
        self.database_path = Path(database_path)
        self.load_asset_library = load_asset_library

    @contextmanager
    def connection(self):
        self.database_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        try:
            descriptor = os.open(self.database_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            pass
        else:
            os.close(descriptor)
        conn = sqlite3.connect(str(self.database_path), timeout=2)
        conn.row_factory = sqlite3.Row
        try:
            version = conn.execute('PRAGMA user_version').fetchone()[0]
            if version not in (0, 1):
                raise RuntimeError('元数据结构版本不受支持')
            if version == 0:
                with conn:
                    conn.execute('BEGIN IMMEDIATE')
                    conn.execute('''CREATE TABLE IF NOT EXISTS documents (
                        id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('suite','template')),
                        payload TEXT NOT NULL, revision INTEGER NOT NULL,
                        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)''')
                    conn.execute('PRAGMA user_version=1')
            with conn:
                yield conn
        finally:
            conn.close()

    def listing(self):
        with self.connection() as conn:
            rows = conn.execute('SELECT * FROM documents ORDER BY created_at, id').fetchall()
        assets = asset_index(self.load_asset_library()) if any(row['kind'] == 'suite' for row in rows) else {}
        templates = [dict(copy.deepcopy(row), builtin=True, readonly=True, revision=1, created_at=0, updated_at=0)
                     for row in BUILTIN_TEMPLATES]
        suites = []
        for row in rows:
            (suites if row['kind'] == 'suite' else templates).append(public_document(row, assets))
        return {'schema_version': 1, 'suites': suites, 'templates': templates}

    def mutate(self, kind, payload=None, record_id=None, expected_revision=None, deleting=False):
        if record_id in BUILTIN_IDS:
            raise HTTPException(403, '内置模板只读，请另存为自己的模板')
        with self.connection() as conn:
            conn.execute('BEGIN IMMEDIATE')
            previous = None
            if record_id:
                previous = conn.execute('SELECT * FROM documents WHERE id=? AND kind=?', (record_id, kind)).fetchone()
                if not previous:
                    raise HTTPException(404, '记录不存在')
                if previous['revision'] != expected_revision:
                    raise HTTPException(409, '内容已由同事更新，请重新加载后再保存')
            if deleting:
                conn.execute('DELETE FROM documents WHERE id=? AND revision=?', (record_id, expected_revision))
                return {'schema_version': 1, 'ok': True}
            assets = asset_index(self.load_asset_library()) if kind == 'suite' else {}
            if kind == 'suite':
                previous_members = {member_key(member) for member in json.loads(previous['payload'])['members']} if previous else set()
                if any(member_key(member) not in assets and member_key(member) not in previous_members
                       for member in payload['members']):
                    invalid('请从现有公共素材库选择有效图片；部分参考已失效')
            encoded = json.dumps(payload, ensure_ascii=False, separators=(',', ':'))
            size = conn.execute('SELECT coalesce(sum(length(cast(payload AS BLOB))),0) FROM documents').fetchone()[0]
            prior_size = len(previous['payload'].encode('utf-8')) if previous else 0
            if size - prior_size + len(encoded.encode('utf-8')) > MAX_STORAGE_BYTES:
                raise HTTPException(409, '增强素材记录已达到存储上限，请清理不用的记录')
            now = int(time.time() * 1000)
            if previous:
                conn.execute('UPDATE documents SET payload=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?',
                             (encoded, now, record_id, expected_revision))
            else:
                count = conn.execute('SELECT count(*) FROM documents WHERE kind=?', (kind,)).fetchone()[0]
                if count >= MAX_DOCUMENTS:
                    raise HTTPException(409, '此类共享记录已达到 500 项上限，请清理不用的记录')
                record_id = kind + '_' + uuid.uuid4().hex
                conn.execute('INSERT INTO documents(id,kind,payload,revision,created_at,updated_at) VALUES(?,?,?,1,?,?)',
                             (record_id, kind, encoded, now, now))
            row = conn.execute('SELECT * FROM documents WHERE id=?', (record_id,)).fetchone()
            return {'schema_version': 1, kind: public_document(row, assets)}


def parsed_origin(value):
    try:
        parsed = urlsplit(value)
        if parsed.scheme not in ('http', 'https') or not parsed.hostname or parsed.username or parsed.password:
            return None
        return (parsed.scheme.lower(), parsed.hostname.lower(), parsed.port or (443 if parsed.scheme == 'https' else 80))
    except ValueError:
        return None


def require_same_origin(request):
    """采用 ASGI 已确认的 URL，不相信客户端自报的转发主机头。"""
    source = request.headers.get('origin')
    if source is None:
        source = request.headers.get('referer', '')
    expected = parsed_origin(str(request.url))
    if (not expected or parsed_origin(source) != expected
            or request.headers.get('sec-fetch-site', '').lower() == 'cross-site'):
        raise HTTPException(403, '请在本站页面内保存或删除增强素材')


async def read_payload(request):
    if request.headers.get('content-type', '').split(';', 1)[0].strip().lower() != 'application/json':
        raise HTTPException(415, '请使用 JSON 格式提交')
    content_length = request.headers.get('content-length')
    if content_length:
        try:
            if int(content_length) > MAX_BODY_BYTES:
                raise HTTPException(413, '提交内容超过 64 KiB 限制')
        except ValueError:
            raise HTTPException(400, '请求长度无效') from None
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAX_BODY_BYTES:
            raise HTTPException(413, '提交内容超过 64 KiB 限制')
        body.extend(chunk)
    try:
        return json.loads(body)
    except (ValueError, UnicodeError, RecursionError):
        raise HTTPException(400, '提交内容不是有效 JSON') from None


def configure_canvas_enhancements(app, *, load_asset_library, current_auth_user, database_path=None):
    """依赖注入注册新增路由；注册阶段不创建数据库或读取素材库。"""
    store = EnhancementStore(database_path or os.environ.get('CANVAS_ENHANCEMENTS_DB') or
                             Path(__file__).resolve().parent / 'state' / 'canvas_enhancements.sqlite3', load_asset_library)
    router = APIRouter(prefix='/api/canvas-enhancements')

    async def execute(operation, *args, **kwargs):
        try:
            result = await asyncio.to_thread(operation, *args, **kwargs)
            return JSONResponse(result, headers={'Cache-Control': 'no-store'})
        except HTTPException:
            raise
        except Exception:
            # 新增模块及素材依赖故障仅影响本路由，不回传路径、配置或底层异常。
            raise HTTPException(503, '画布增强素材暂时不可用，原画布和图片保存可继续使用') from None

    @router.get('')
    async def listing():
        if not current_auth_user():
            raise HTTPException(401, '请先登录')
        return await execute(store.listing)

    async def save(request, kind, record_id=None):
        if not current_auth_user():
            raise HTTPException(401, '请先登录')
        require_same_origin(request)
        if record_id:
            identity(record_id)
        payload = await read_payload(request)
        validated = validate_document(payload, kind, bool(record_id))
        response = await execute(store.mutate, kind, validated, record_id,
                                 payload.get('revision') if record_id else None)
        if not record_id:
            response.status_code = 201
        return response

    async def delete(request, kind, record_id):
        if not current_auth_user():
            raise HTTPException(401, '请先登录')
        require_same_origin(request)
        identity(record_id)
        try:
            revision = int(request.query_params.get('revision', ''))
        except ValueError:
            invalid('请提供有效的记录版本')
        revision_value(revision)
        return await execute(store.mutate, kind, record_id=record_id, expected_revision=revision, deleting=True)

    @router.post('/suites')
    async def create_suite(request: Request):
        return await save(request, 'suite')

    @router.put('/suites/{record_id}')
    async def update_suite(record_id: str, request: Request):
        return await save(request, 'suite', record_id)

    @router.delete('/suites/{record_id}')
    async def delete_suite(record_id: str, request: Request):
        return await delete(request, 'suite', record_id)

    @router.post('/templates')
    async def create_template(request: Request):
        return await save(request, 'template')

    @router.put('/templates/{record_id}')
    async def update_template(record_id: str, request: Request):
        return await save(request, 'template', record_id)

    @router.delete('/templates/{record_id}')
    async def delete_template(record_id: str, request: Request):
        return await delete(request, 'template', record_id)

    app.include_router(router)
