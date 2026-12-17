"""仅向受控管道输出当前模型配置；不要直接在终端运行。"""
import json
import re
import subprocess
import sys
from pathlib import Path

if sys.stdout.isatty():
    raise SystemExit('此命令只允许输出到副本导入管道，禁止终端展示凭据')
root = Path('/home/zimmo/apps/jubao-canvas-2')
providers = json.loads((root / 'data/api_providers.json').read_text())
if not isinstance(providers, list) or not providers:
    raise SystemExit('模型配置为空，停止')
special = {'comfly': 'COMFLY_API_KEY', 'modelscope': 'MODELSCOPE_API_KEY', 'runninghub': 'RUNNINGHUB_API_KEY', 'volcengine': 'ARK_API_KEY'}
names = {special.get(item['id'], 'API_PROVIDER_' + re.sub(r'[^A-Za-z0-9]', '_', item['id']).upper() + '_KEY') for item in providers}
if any(item['id'] == 'runninghub' for item in providers):
    names.add('RUNNINGHUB_WALLET_API_KEY')
if any(item['id'] == 'volcengine' for item in providers):
    names.update({'VOLCENGINE_ACCESS_KEY_ID', 'VOLCENGINE_SECRET_ACCESS_KEY'})
values = {}
for line in (root / 'API/.env').read_text().splitlines():
    if not line.lstrip().startswith('#') and '=' in line:
        key, value = line.split('=', 1)
        if key.strip() in names:
            values[key.strip()] = value.strip().strip('"').strip("'")
pid = subprocess.check_output(['systemctl', '--user', 'show', 'jubao-canvas-2.service', '-p', 'MainPID', '--value'], text=True).strip()
for item in (Path('/proc') / pid / 'environ').read_bytes().split(b'\0'):
    if b'=' in item:
        key, value = item.split(b'=', 1)
        name = key.decode()
        if name in names and value:
            values[name] = value.decode()
json.dump({'providers': providers, 'env': values}, sys.stdout, ensure_ascii=False)
