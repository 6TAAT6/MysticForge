"""核验真实副本登录、模型目录和磁盘保存；绝不调用生成接口。"""
import copy
import http.cookiejar
import json
from pathlib import Path
import urllib.error
import urllib.parse
import urllib.request

root = Path('/home/admin/services/tiangong-workbench/integrations/canvas-runtime')
base = 'http://192.168.10.52:18081'
credentials = json.loads((root / 'state/private/bootstrap.json').read_text())
creator = next(account for account in credentials['accounts'] if account['role'] == 'member')
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, new_url):
        return None
jar = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(jar), NoRedirect())
def request(path, method='GET', payload=None, headers=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(base + path, data=data, method=method, headers={'Content-Type': 'application/json', **(headers or {})})
    try:
        response = opener.open(req, timeout=15)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        return response.status, response.headers, response.read()

assert request('/healthz')[0] == 200, '副本健康检查失败'
assert request('/api/canvases')[0] == 401, '未登录画布接口未受到保护'
assert request('/api/auth/login', 'POST', {'username': creator['username'], 'password': creator['password']})[0] == 200, '副本账号登录失败'
status, headers, _ = request('/')
assert status == 303 and headers['Location'].startswith('/static/canvas.html?id='), '首页没有进入无限画布'
location = headers['Location']
canvas_id = urllib.parse.parse_qs(urllib.parse.urlsplit(location).query)['id'][0]
assert request(location)[0] == 200, '画布页面不可用'
status, _, body = request('/api/providers')
assert status == 200, '模型目录不可用'
providers = json.loads(body)['providers']
expected = json.loads((root / 'state/data/api_providers.json').read_text())
assert [item['id'] for item in providers] == [item['id'] for item in expected], '供应商次序发生变化'
for actual, original in zip(providers, expected):
    for key in ['base_url', 'protocol', 'image_models', 'chat_models', 'video_models', 'primary', 'enabled']:
        assert actual.get(key) == original.get(key), '副本模型配置发生变化：' + key
secrets = [line.split('=', 1)[1] for line in (root / 'state/API/.env').read_text().splitlines() if '=' in line]
assert all(value.encode() not in body for value in secrets if value), '模型目录返回了凭据'
assert request('/api/providers', 'PUT', [])[0] == 403, '创作者能够修改模型配置'
assert request('/api/canvases', 'POST', {'title': '不应创建'}, {'Origin': 'https://example.com'})[0] == 403, '跨站写入未被拒绝'
canvas = json.loads(request('/api/canvases/' + canvas_id)[2])['canvas']
assert not canvas['nodes'], '初次验收画布不是空白，停止以保护已有内容'
changed = copy.deepcopy(canvas)
changed.update({'base_updated_at': canvas['updated_at'], 'client_id': 'isolated-runtime-verification',
    'nodes': [{'id': 'isolated-check-node', 'type': 'prompt', 'x': 0, 'y': 0, 'text': '独立副本持久化验收'}]})
assert request('/api/canvases/' + canvas_id, 'PUT', changed)[0] == 200, '画布保存失败'
saved = json.loads((root / 'state/data/canvases' / (canvas_id + '.json')).read_text())
assert saved['nodes'][0]['text'] == '独立副本持久化验收', '内容未落到副本磁盘'
restored = {**canvas, 'base_updated_at': saved['updated_at'], 'client_id': 'isolated-runtime-verification'}
assert request('/api/canvases/' + canvas_id, 'PUT', restored)[0] == 200, '验收后未能恢复空白画布'
result = {'url': base, 'canvas_id': canvas_id, 'canvas_path': location, 'auth_verified': True,
          'disk_save_verified': True, 'provider_definitions_unchanged': True,
          'providers': [{'id': item['id'], 'name': item['name'], 'has_key': item['has_key'], 'image_models': item['image_models']} for item in providers],
          'paid_generation_run': False, 'formal_data_copied': False}
(root / 'candidate-verification.json').write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
print(json.dumps(result, ensure_ascii=False))
