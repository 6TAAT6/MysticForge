"""空闲核验与完整备份后，仅切换本任务的 18081 画布副本。"""
import datetime
import hashlib
import http.cookiejar
import json
import os
import sys
import urllib.parse
from pathlib import Path
import subprocess
import tarfile
import tempfile
import time
import urllib.error
import urllib.request

os.umask(0o077)
root = Path('/home/admin/services/tiangong-workbench/integrations/canvas-runtime')
state = root / 'state'
name = 'tiangong-canvas-runtime-candidate'
rollback_name = 'tiangong-canvas-runtime-r4-rollback'
failed_name = 'tiangong-canvas-runtime-r5-failed'
image = 'tiangong-canvas-runtime:20261023-r5-embedded'
base = 'http://192.168.10.52:18081'
expected_before = 'sha256:85a96a30ee3bdde32634c1cbcfee23fe514c6c12b22de40d45619f973fe1bb98'
expected_target = sys.argv[1]
assert expected_target == 'sha256:fa3d85d415d3e72775c5658490d54152ab2339e426436b73434c862c5b624664'


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, new_url):
        return None


jar = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(jar), NoRedirect())


def request(path, payload=None):
    data = None if payload is None else json.dumps(payload).encode()
    req = urllib.request.Request(base + path, data=data, headers={'Content-Type':'application/json'})
    try:
        response = opener.open(req, timeout=15)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        return response.status, dict(response.headers), response.read()


def inspect(container):
    return json.loads(subprocess.check_output(['docker', 'inspect', container]))[0]


def hashes():
    paths = ['data/users.json', 'data/auth_secret', 'data/api_providers.json', 'API/.env',
             'private/bootstrap.json', 'assets/output/online_c5b72fce60.png', 'data/projects.json', 'history.json', 'global_config.json']
    paths += [str(path.relative_to(state)) for path in sorted((state / 'data/canvases').glob('*.json'))]
    mapping = state / 'data/workbench-project-canvases.json'
    if mapping.exists():
        paths.append(str(mapping.relative_to(state)))
    return {path:hashlib.sha256((state / path).read_bytes()).hexdigest() for path in paths}


def idle_scan():
    status, _, body = request('/api/queue_status?client_id=canvas-r5-cutover')
    assert status == 200
    queue = json.loads(body)
    assert queue['total'] == 0, '队列非空，停止切换'
    events = []
    for path in (state / 'data/diagnostic-logs').glob('events.jsonl*'):
        for line in path.read_text().splitlines():
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if event.get('task_id') and event.get('event', '').startswith('task.'):
                events.append(event)
    tasks = {}
    for event in sorted(events, key=lambda event:event.get('timestamp', '')):
        tasks[event['task_id']] = event['event']
    assert all(event in {'task.succeeded', 'task.failed', 'task.partial_failure'} for event in tasks.values()), '仍有未完成后台任务，停止切换'
    network_code = "from pathlib import Path;import json;rows=[line.split() for p in ['/proc/net/tcp','/proc/net/tcp6'] if Path(p).exists() for line in Path(p).read_text().splitlines()[1:]];print(json.dumps({'established_outbound':sum(row[3]=='01' and int(row[1].split(':')[-1],16)!=3000 for row in rows)}))"
    connections = json.loads(subprocess.check_output(['docker', 'exec', name, 'python', '-c', network_code], text=True))
    assert connections['established_outbound'] == 0, '副本存在出站连接，停止切换'
    return {'queue_total':queue['total'], 'registered_task_states':tasks,
            'established_outbound':connections['established_outbound'], 'protected_hashes':hashes()}


before = inspect(name)
assert before['Image'] == expected_before and before['State']['Running']
assert before['NetworkSettings']['Ports']['3000/tcp'] == [{'HostIp':'192.168.10.52', 'HostPort':'18081'}]
assert all(item['Type'] == 'bind' and Path(item['Source']).resolve().is_relative_to(state.resolve()) for item in before['Mounts'])
assert subprocess.run(['docker', 'inspect', rollback_name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode != 0, '回滚名已存在，停止'
assert subprocess.run(['docker', 'inspect', failed_name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode != 0, '失败容器名称已存在，停止'
target_id = subprocess.check_output(['docker', 'image', 'inspect', image, '--format', '{{.Id}}'], text=True).strip()
assert target_id == expected_target, '候选标签不再指向已通过测试的镜像，停止'
creator = next(item for item in json.loads((state / 'private/bootstrap.json').read_text())['accounts'] if item['role'] == 'member')
assert request('/api/auth/login', {'username':creator['username'], 'password':creator['password']})[0] == 200
providers_before = json.loads(request('/api/providers')[2])['providers']
assert len(providers_before) == 6
home_headers = request('/')[1]
home_before = home_headers.get('location', home_headers.get('Location',''))
scans = [idle_scan()]
time.sleep(3)
scans.append(idle_scan())
assert scans[0] == scans[1], '两次扫描不一致，停止切换'
canvas_before = {path.stem:json.loads(path.read_text()) for path in (state / 'data/canvases').glob('*.json')}
assert len(canvas_before['9880afc51eb9422aa38fcdfaaf58512f']['nodes']) == 2, '原画布节点数变化，停止复核'
backup = root / 'rollbacks/20261023-r4-to-r5'
backup.mkdir(parents=True, exist_ok=False)
(backup / 'container-inspect.json').write_text(json.dumps(before, ensure_ascii=False, indent=2))
(backup / 'idle-scans.json').write_text(json.dumps(scans, ensure_ascii=False, indent=2))
with tarfile.open(backup / 'state.tar.gz', 'x:gz') as archive:
    archive.add(state, arcname='state')
backup_digest = hashlib.sha256((backup / 'state.tar.gz').read_bytes()).hexdigest()
assert hashes() == scans[-1]['protected_hashes'], '备份期间数据发生变化，停止切换'
final_scan = idle_scan()
assert final_scan == scans[-1], '备份后出现活动或数据变化，停止切换'
scans.append(final_scan)

old_renamed = False
try:
    subprocess.run(['docker', 'stop', '--time', '30', name], check=True, stdout=subprocess.DEVNULL)
    subprocess.run(['docker', 'rename', name, rollback_name], check=True)
    old_renamed = True
    subprocess.run(['python3', str(root / 'ops/canvas-start-candidate.py'), '--image', expected_target], check=True, stdout=subprocess.DEVNULL)
    for attempt in range(45):
        after = inspect(name)
        if after['State'].get('Health', {}).get('Status') == 'healthy':
            break
        time.sleep(1)
    else:
        raise RuntimeError('新画布容器未转为 healthy')
    assert request('/healthz')[0] == 200
    assert request('/api/auth/me')[0] == 200, '旧会话失效'
    status, headers, _ = request('/')
    assert status == 303 and headers.get('location', headers.get('Location', '')) == home_before
    assert json.loads(request('/api/providers')[2])['providers'] == providers_before
    assert hashes() == scans[-1]['protected_hashes'], '已有画布或受保护配置发生变化'
    assert request('/workbench/project.html?project_id=deployment-readonly&title=deployment-check')[0] == 200
    assert hashes() == scans[-1]['protected_hashes'], '桥接 GET 不应创建画布'
    assert after['Image'] == target_id
    assert after['HostConfig']['Mounts'] == before['HostConfig']['Mounts']
    assert after['HostConfig']['NetworkMode'] == before['HostConfig']['NetworkMode']
    image_code = "from PIL import Image;import hashlib,json;from pathlib import Path;p=Path('/app/assets/output/online_c5b72fce60.png');im=Image.open(p);im.load();print(json.dumps({'format':im.format,'size':list(im.size),'sha256':hashlib.sha256(p.read_bytes()).hexdigest()}))"
    generated = json.loads(subprocess.check_output(['docker', 'exec', name, 'python', '-c', image_code], text=True))
    assert generated['sha256'] == '12b53e8c734ae4dcbeda89bbb18ddabf3ca8f9a5d33b602af160b819b0df9293'
    anonymous_jar = http.cookiejar.CookieJar()
    anonymous = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(anonymous_jar))
    with anonymous.open(base + '/', timeout=15) as response:
        anonymous_final = response.url
        anonymous_html = response.read().decode('utf-8')
        assert response.status == 200 and '/static/canvas.html?id=' in anonymous_final
        assert '<title' in anonymous_html.lower(), '自动进入未返回 HTML 页面'
    with anonymous.open(base + '/api/auth/me', timeout=15) as response:
        anonymous_user = json.load(response)['user']
        assert anonymous_user['role'] == 'member' and anonymous_user['username'] == 'canvas-creator'
        assert not anonymous_user['can_manage_api']
    try:
        anonymous.open(base + '/api/config/token', timeout=15)
        raise AssertionError('自动进入不应获得管理员权限')
    except urllib.error.HTTPError as error:
        assert error.code == 403
    assert hashes() == scans[-1]['protected_hashes'], '自动进入检查不应修改已有画布'
    page_status,page_headers,page_body=request(home_before)
    assert page_status==200 and b'/workbench/embed.js' in page_body
    csp=page_headers.get('content-security-policy',page_headers.get('Content-Security-Policy',''))
    assert 'frame-ancestors http://192.168.10.52:18076' in csp
    assert 'x-frame-options' not in {key.lower() for key in page_headers}
    assert request('/workbench/embed.js')[0]==200
    receipt = {'completed_at':datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8))).isoformat(),
        'status':'completed', 'runtime_image':image, 'runtime_image_id':after['Image'], 'container_id':after['Id'],
        'rollback_container':rollback_name, 'rollback_image_id':before['Image'], 'backup_directory':str(backup),
        'backup_sha256':hashlib.sha256((backup / 'state.tar.gz').read_bytes()).hexdigest(),
        'running':after['State']['Running'], 'health':after['State']['Health']['Status'],
        'idle_scans':[{key:value for key,value in scan.items() if key != 'protected_hashes'} for scan in scans],
        'existing_session_preserved':True, 'protected_files_unchanged':True,
        'canvas_before':{key:{'nodes':len(value['nodes']), 'sha256':scans[-1]['protected_hashes']['data/canvases/' + key + '.json']} for key,value in canvas_before.items()},
        'provider_count':len(providers_before), 'provider_response_unchanged':True, 'mounts_and_network_unchanged':True,
        'generated_image':generated, 'runtime_tests':int(sys.argv[2]), 'test_network':'none', 'bridge_get_did_not_create_canvas':True,
        'automatic_entry':True, 'embedding_csp':csp, 'embedded_script_status':200, 'anonymous_final_url':anonymous_final, 'automatic_role':'member', 'administrator_access_status':403, 'model_called':False, 'formal_tools_modified':False, 'port_18077_modified':False}
    (root / 'canvas-r5-embedded-receipt.json').write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps(receipt, ensure_ascii=False))
except Exception:
    if old_renamed and subprocess.run(['docker', 'inspect', name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0:
        assert inspect(name)['Image'] == expected_target, '当前名称不属于本次候选，停止自动回滚'
        subprocess.run(['docker', 'stop', '--time', '15', name], check=True, stdout=subprocess.DEVNULL)
        assert not inspect(name)['State']['Running'], '候选未停止，保留现场，禁止置换数据'
        subprocess.run(['docker', 'rename', name, failed_name], check=True)
    if old_renamed:
        assert hashlib.sha256((backup / 'state.tar.gz').read_bytes()).hexdigest() == backup_digest, '回滚备份校验失败，保留停机状态与现场'
        failed_state = backup / 'failed-state'
        assert not failed_state.exists()
        with tempfile.TemporaryDirectory(prefix='restore-', dir=backup) as temporary:
            with tarfile.open(backup / 'state.tar.gz', 'r:gz') as archive:
                archive.extractall(temporary, filter='data')
            restored = Path(temporary) / 'state'
            assert restored.is_dir()
            os.rename(state, failed_state)
            os.rename(restored, state)
        assert hashes() == scans[-1]['protected_hashes'], '恢复后数据校验失败，保留停机状态与现场'
        subprocess.run(['docker', 'rename', rollback_name, name], check=True)
    subprocess.run(['docker', 'start', name], check=True, stdout=subprocess.DEVNULL)
    raise
