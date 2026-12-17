"""从受控管道初始化全新的副本模型配置，不覆盖已有运行目录。"""
import hashlib
import json
import os
from pathlib import Path
import secrets
import sys

root = Path('/home/admin/services/tiangong-workbench/integrations/canvas-runtime')
state = root / 'state'
if state.exists():
    raise SystemExit('副本状态目录已存在，停止避免覆盖')
payload = json.load(sys.stdin)
providers = payload.get('providers')
values = payload.get('env')
if not isinstance(providers, list) or not providers or not isinstance(values, dict):
    raise SystemExit('模型配置格式无效')
os.umask(0o077)
for folder in ['data', 'API', 'assets', 'output', 'private']:
    (state / folder).mkdir(parents=True, exist_ok=False)
def write_private(path, value):
    path.write_text(value)
    path.chmod(0o600)
write_private(state / 'data/api_providers.json', json.dumps(providers, ensure_ascii=False, indent=2))
write_private(state / 'API/.env', ''.join(f'{name}={value}\n' for name, value in values.items()))
write_private(state / 'history.json', '[]\n')
write_private(state / 'global_config.json', '{}\n')
accounts = [
    {'username': 'canvas-admin', 'display_name': '副本管理员', 'role': 'super_admin', 'password': secrets.token_urlsafe(32)},
    {'username': 'canvas-creator', 'display_name': '副本创作者', 'role': 'member', 'password': secrets.token_urlsafe(32)},
]
write_private(state / 'private/bootstrap.json', json.dumps({'accounts': accounts}, ensure_ascii=False, indent=2))
receipt = {'source_host': '192.168.10.45', 'destination_host': '192.168.10.52', 'provider_ids': [item['id'] for item in providers], 'migrated_credential_names': sorted(values), 'formal_accounts_copied': False, 'formal_data_copied': False, 'new_accounts': [item['username'] for item in accounts]}
write_private(state / 'private/migration-receipt.json', json.dumps(receipt, ensure_ascii=False, indent=2))
print(json.dumps({'state_directory': str(state), 'providers': len(providers), 'credential_count': len(values), 'new_accounts': len(accounts), 'formal_data_copied': False}, ensure_ascii=False))
