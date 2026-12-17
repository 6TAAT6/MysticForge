"""仅在 xjh 启动新的独立候选容器，不替换任何现有服务。"""
import json
import os
import argparse
from pathlib import Path
import socket
import subprocess

root = Path('/home/admin/services/tiangong-workbench/integrations/canvas-runtime')
name = 'tiangong-canvas-runtime-candidate'
parser = argparse.ArgumentParser(description='只创建新的独立画布容器')
parser.add_argument('--image', default='tiangong-canvas-runtime:20261023-r2-pillow13')
options = parser.parse_args()
image = options.image
network = 'tiangong-canvas-candidate-net'
address, port = '192.168.10.52', 18081
if os.getuid() != 1001:
    raise SystemExit('当前用户 UID 与副本容器不符，停止')
if subprocess.run(['docker', 'container', 'inspect', name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0:
    raise SystemExit('同名候选已存在，停止；不要自动替换既有容器')
with socket.socket() as probe:
    probe.bind((address, port))
if subprocess.run(['docker', 'network', 'inspect', network], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode:
    subprocess.run(['docker', 'network', 'create', '--label', 'app=tiangong-canvas-candidate', network], check=True, stdout=subprocess.DEVNULL)
state = root / 'state'
bindings = [('data', '/app/data'), ('API', '/app/API'), ('assets', '/app/assets'), ('output', '/app/output'),
            ('history.json', '/app/history.json'), ('global_config.json', '/app/global_config.json'),
            ('private/bootstrap.json', '/run/secrets/canvas-bootstrap.json')]
command = ['docker', 'run', '-d', '--name', name, '--label', 'app=tiangong-canvas-candidate', '--init',
           '--restart', 'unless-stopped', '--network', network, '-p', f'{address}:{port}:3000',
           '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--memory', '4g', '--cpus', '2', '--pids-limit', '256',
           '--tmpfs', '/tmp:rw,nosuid,noexec,size=512m',
           '--env', 'TIANGONG_ALLOWED_ORIGINS=http://192.168.10.52:18081,http://192.168.10.52:18077,http://192.168.10.52:18076',
           '--health-cmd', "python -c \"import urllib.request;urllib.request.urlopen('http://127.0.0.1:3000/healthz',timeout=5)\"",
           '--health-interval', '30s', '--health-timeout', '8s', '--health-retries', '3']
for relative, container_path in bindings:
    local = state / relative
    if not local.exists():
        raise SystemExit('缺少副本运行文件：' + relative)
    binding = f'type=bind,src={local},dst={container_path}'
    if relative == 'private/bootstrap.json':
        binding += ',readonly'
    command += ['--mount', binding]
command += [image]
result = subprocess.run(command, check=True, capture_output=True, text=True)
print(json.dumps({'container': name, 'id': result.stdout.strip(), 'url': f'http://{address}:{port}/', 'state_directory': str(state)}, ensure_ascii=False))
