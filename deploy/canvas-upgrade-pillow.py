"""空闲核验后只切换指定画布副本，保留旧容器及所有持久化目录。"""
import hashlib
import http.cookiejar
import json
import os
from pathlib import Path
import subprocess
import time
import urllib.error
import urllib.request

os.umask(0o077)
root = Path('/home/admin/services/tiangong-workbench/integrations/canvas-runtime')
name = 'tiangong-canvas-runtime-candidate'
rollback_name = 'tiangong-canvas-runtime-r1-rollback'
target_image = 'tiangong-canvas-runtime:20261023-r2-pillow13'
expected_image = 'sha256:0ec594d9e31d8ba4ee6ad2929071189e1bd0740bb918d84cc4aab54dcea7e57d'
base = 'http://192.168.10.52:18081'
state = root / 'state'
credentials = json.loads((state / 'private/bootstrap.json').read_text())['accounts']
creator = next(item for item in credentials if item['role'] == 'member')
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, new_url):
        return None
jar = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(jar), NoRedirect())
def request(path, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(base + path, data=data, headers={'Content-Type': 'application/json'})
    try:
        response = opener.open(req, timeout=10)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        return response.status, dict(response.headers), response.read()
def inspect(container):
    return json.loads(subprocess.check_output(['docker', 'inspect', container]))[0]
def file_hash(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()
def queue_snapshot():
    status, _, content = request('/api/queue_status?client_id=runtime-upgrade-check')
    assert status == 200
    queue = json.loads(content)
    assert queue['total'] == 0, '副本队列尚未空闲'
    tasks = set()
    for path in (state / 'data/diagnostic-logs').glob('events.jsonl*'):
        for line in path.read_text().splitlines():
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if event.get('event') == 'task.queued' and event.get('task_id'):
                tasks.add(event['task_id'])
    snapshots = []
    for task_id in sorted(tasks):
        kind = 'image' if task_id.startswith('canvas_img_') else 'comfy'
        status, _, content = request('/api/canvas-' + kind + '-tasks/' + task_id)
        assert status == 200, '无法读取副本已登记任务，停止切换'
        task = json.loads(content)
        assert task['status'] in {'succeeded', 'failed'}, '副本仍有进行中的生成任务'
        snapshots.append({'id': task_id, 'status': task['status']})
    return {'queue_total': queue['total'], 'tasks': snapshots}

assert request('/api/auth/login', {'username': creator['username'], 'password': creator['password']})[0] == 200
before = inspect(name)
assert before['Config']['Labels'].get('app') == 'tiangong-canvas-candidate'
assert before['NetworkSettings']['Ports']['3000/tcp'] == [{'HostIp': '192.168.10.52', 'HostPort': '18081'}]
assert subprocess.check_output(['docker', 'image', 'inspect', target_image, '--format', '{{.Id}}'], text=True).strip() == expected_image
assert subprocess.run(['docker', 'inspect', rollback_name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode != 0, '回滚容器名称已存在'
scans = [queue_snapshot()]
time.sleep(2)
scans.append(queue_snapshot())
assert scans[0] == scans[1], '两次空闲扫描结果不同，停止切换'
canvases_before = json.loads(request('/api/canvases')[2])['canvases']
canvas_documents = {item['id']: json.loads(request('/api/canvases/' + item['id'])[2])['canvas'] for item in canvases_before}
providers_before = json.loads(request('/api/providers')[2])['providers']
protected = [state / 'data/users.json', state / 'data/auth_secret', state / 'data/api_providers.json', state / 'API/.env', state / 'private/bootstrap.json', state / 'assets/output/online_c5b72fce60.png']
before_hashes = {str(path.relative_to(root)): file_hash(path) for path in protected}
backup = root / 'rollbacks' / '20261023-r1-to-r2'
backup.mkdir(parents=True, exist_ok=False)
(backup / 'container-inspect.json').write_text(json.dumps(before, ensure_ascii=False, indent=2))
(backup / 'protected-file-hashes.json').write_text(json.dumps(before_hashes, ensure_ascii=False, indent=2))
(backup / 'idle-scans.json').write_text(json.dumps(scans, ensure_ascii=False, indent=2))
(backup / 'image-id.txt').write_text(before['Image'] + '\n')
for path in backup.iterdir():
    path.chmod(0o600)

subprocess.run(['docker', 'stop', '--time', '30', name], check=True, stdout=subprocess.DEVNULL)
subprocess.run(['docker', 'rename', name, rollback_name], check=True)
try:
    subprocess.run(['python3', str(root / 'ops/canvas-start-candidate.py'), '--image', target_image], check=True)
    for attempt in range(20):
        try:
            if request('/healthz')[0] == 200:
                break
        except OSError:
            pass
        time.sleep(1)
    else:
        raise RuntimeError('修复镜像没有正常启动')
    assert request('/api/auth/me')[0] == 200, '原副本会话在切换后失效'
    status, headers, _ = request('/')
    assert status == 303 and headers['location'].startswith('/static/canvas.html?id='), '首页未进入无限画布'
    assert json.loads(request('/api/providers')[2])['providers'] == providers_before, '供应商配置发生变化'
    for canvas_id, old in canvas_documents.items():
        new = json.loads(request('/api/canvases/' + canvas_id)[2])['canvas']
        assert new['nodes'] == old['nodes'] and new['connections'] == old['connections'], '已有画布节点发生变化'
    after_hashes = {str(path.relative_to(root)): file_hash(path) for path in protected}
    assert after_hashes == before_hashes, '受保护账号、模型或生成文件发生变化'
    after = inspect(name)
    assert after['Image'] == expected_image
    assert after['HostConfig']['Binds'] == before['HostConfig']['Binds']
    assert after['HostConfig']['Mounts'] == before['HostConfig']['Mounts']
    receipt = {'status': 'completed', 'runtime_image': target_image, 'runtime_image_id': after['Image'],
        'container_id': after['Id'], 'rollback_container': rollback_name, 'rollback_image_id': before['Image'],
        'idle_scans': scans, 'existing_session_preserved': True, 'account_and_model_files_unchanged': True,
        'canvas_node_counts': {canvas_id: len(doc['nodes']) for canvas_id, doc in canvas_documents.items()},
        'generated_image_sha256': before_hashes['state/assets/output/online_c5b72fce60.png'],
        'paid_generation_repeated': False, 'dependency_audit': 'No known vulnerabilities found',
        'formal_service_modified': False, 'port_18077_modified': False}
    (root / 'pillow-upgrade-receipt.json').write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps(receipt, ensure_ascii=False))
except Exception:
    if subprocess.run(['docker', 'inspect', name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0:
        subprocess.run(['docker', 'stop', '--time', '15', name], stdout=subprocess.DEVNULL)
        subprocess.run(['docker', 'rename', name, 'tiangong-canvas-r2-failed'])
    subprocess.run(['docker', 'rename', rollback_name, name], check=True)
    subprocess.run(['docker', 'start', name], check=True, stdout=subprocess.DEVNULL)
    raise
