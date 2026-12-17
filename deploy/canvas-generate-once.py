"""一次真实小图验收。先写提交标记，失败不换模型、不再次提交。"""
import hashlib
import http.cookiejar
import io
import json
import os
from pathlib import Path
import re
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request

root = Path('/home/admin/services/tiangong-workbench/integrations/canvas-runtime')
marker = root / 'generation-single-run.json'
if marker.exists():
    raise SystemExit('本次单图验收已存在提交记录，拒绝重复生成')
os.umask(0o077)
base = 'http://192.168.10.52:18081'
accounts = json.loads((root / 'state/private/bootstrap.json').read_text())['accounts']
actor = next(account for account in accounts if account['role'] == 'member')
secrets = [line.split('=', 1)[1] for line in (root / 'state/API/.env').read_text().splitlines() if '=' in line]
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
def request(path, payload=None):
    req = urllib.request.Request(base + path, data=json.dumps(payload).encode() if payload is not None else None, headers={'Content-Type': 'application/json'})
    with opener.open(req, timeout=45) as response:
        return response.read(), response.headers.get('Content-Type', '')
def save(receipt):
    marker.write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + '\n')
def safe_error(value):
    text = str(value)
    for secret in secrets + [actor['password']]:
        if secret:
            text = text.replace(secret, '[凭据已隐藏]')
    return re.sub(r'https?://[^\s"<>]+', '[外部地址已隐藏]', text)[:1000]

request('/api/auth/login', {'username': actor['username'], 'password': actor['password']})
providers = json.loads(request('/api/providers')[0])['providers']
provider = next(item for item in providers if item['id'] != 'modelscope' and item.get('enabled') is not False and item.get('image_models'))
if not provider.get('has_key'):
    raise SystemExit('当前默认图片供应商没有凭据，停止且不切换供应商')
payload = {'provider_id': provider['id'], 'model': provider['image_models'][0], 'n': 1, 'size': '1024x1024', 'quality': 'low',
           'prompt': '纯白背景，一盏简洁的绿色台灯，产品静物摄影，无文字', 'reference_images': []}
receipt = {'status': 'submitting', 'started_at': time.strftime('%Y-%m-%dT%H:%M:%S%z'), 'candidate_url': base,
           'provider_id': payload['provider_id'], 'provider_name': provider['name'], 'model': payload['model'],
           'selection': '沿用真实无限画布新增图片节点的第一个启用供应商及第一个模型',
           'requested_size': payload['size'], 'quality': payload['quality'], 'count': 1, 'prompt': payload['prompt'],
           'submission_count': 1, 'provider_fallback': False, 'formal_service_modified': False}
save(receipt)
started = time.monotonic()
try:
    created = json.loads(request('/api/canvas-image-tasks', payload)[0])
    task_id = created['task_id']
    receipt.update({'status': created['status'], 'task_id': task_id})
    save(receipt)
    print(json.dumps({'status': receipt['status'], 'task_id': task_id, 'model': payload['model']}, ensure_ascii=False), flush=True)
    last_status = ''
    deadline = time.monotonic() + 1800
    while time.monotonic() < deadline:
        task = json.loads(request('/api/canvas-image-tasks/' + urllib.parse.quote(task_id, safe=''))[0])
        status = task.get('status')
        if status != last_status:
            print(json.dumps({'status': status, 'elapsed_seconds': round(time.monotonic() - started, 1)}, ensure_ascii=False), flush=True)
            last_status = status
        if status == 'failed':
            receipt.update({'status': 'failed', 'error': safe_error(task.get('error', '生成失败')), 'status_code': task.get('status_code')})
            break
        if status == 'succeeded':
            images = (task.get('result') or {}).get('images') or []
            if len(images) != 1:
                raise RuntimeError('生成结果数量不是一张')
            parsed = urllib.parse.urlsplit(images[0])
            if parsed.scheme or parsed.netloc or not parsed.path.startswith(('/assets/', '/output/', '/api/storage-files/')) or parsed.query:
                raise RuntimeError('返回地址不是无令牌的副本本地图片地址')
            content, content_type = request(parsed.path)
            magic = 'PNG' if content.startswith(b'\x89PNG\r\n\x1a\n') else 'JPEG' if content.startswith(b'\xff\xd8\xff') else 'WEBP' if content[:4] == b'RIFF' and content[8:12] == b'WEBP' else ''
            if not magic:
                raise RuntimeError('返回文件没有受支持的图片 magic')
            inspection = subprocess.run(['docker', 'exec', '-i', 'tiangong-canvas-runtime-candidate', 'python', '-c',
                "import io,json,sys;from PIL import Image; data=sys.stdin.buffer.read(); im=Image.open(io.BytesIO(data)); im.load(); print(json.dumps({'format':im.format,'width':im.width,'height':im.height}))"], input=content, capture_output=True, check=True)
            dimensions = json.loads(inspection.stdout)
            suffix = {'PNG': '.png', 'JPEG': '.jpg', 'WEBP': '.webp'}[magic]
            artifact = root / 'artifacts' / ('canvas-generated-lamp' + suffix)
            artifact.parent.mkdir(exist_ok=True)
            artifact.write_bytes(content)
            artifact.chmod(0o600)
            receipt.update({'status': 'succeeded', 'image_path': parsed.path, 'artifact_filename': artifact.name,
                            'content_type': content_type, 'magic': magic, **dimensions, 'bytes': len(content),
                            'sha256': hashlib.sha256(content).hexdigest(), 'download_verified': True})
            break
        time.sleep(3)
    else:
        receipt.update({'status': 'polling_timeout', 'error': '单次任务观察超过30分钟，未再次提交；原任务可能仍在运行'})
except Exception as error:
    if isinstance(error, urllib.error.HTTPError):
        receipt['http_status'] = error.code
        receipt['error'] = safe_error(error.read().decode(errors='replace'))
    else:
        receipt['error'] = safe_error(error)
    receipt['status'] = 'verification_failed'
receipt['elapsed_seconds'] = round(time.monotonic() - started, 1)
receipt['completed_at'] = time.strftime('%Y-%m-%dT%H:%M:%S%z')
save(receipt)
print(json.dumps(receipt, ensure_ascii=False), flush=True)
if receipt['status'] != 'succeeded':
    raise SystemExit(1)
