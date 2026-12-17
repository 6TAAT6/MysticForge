"""从配置副本生成候选文件；只写新输出，不连接服务、不覆盖源文件。"""
import argparse
import copy
import hashlib
import json
import os
from pathlib import Path


def prepare(providers, disabled_ids, clear_unavailable_cli=False):
    result = copy.deepcopy(providers)
    changes = []
    for item in result:
        before = copy.deepcopy(item)
        protocol = str(item.get('protocol', '')).lower()
        if item.get('id') in disabled_ids or (clear_unavailable_cli and protocol == 'gemini-cli'):
            item.update(enabled=False, primary=False, image_models=[], chat_models=[], video_models=[])
        elif clear_unavailable_cli and protocol == 'codex':
            item['image_models'] = []
            if not item.get('chat_models') and not item.get('video_models'):
                item.update(enabled=False, primary=False)
        if item != before:
            changes.append({'id':item['id'], 'set':{key:value for key,value in item.items() if before.get(key) != value}})
    return result, changes


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--disable-provider', action='append', default=[])
    parser.add_argument('--clear-unavailable-cli', action='store_true', help='移除缺 helper 的 Codex 生图及未安装的 Antigravity 模型')
    args = parser.parse_args()
    if args.source.resolve() == args.output.resolve():
        parser.error('输出必须使用新文件，不能覆盖输入配置')
    raw = args.source.read_bytes()
    providers = json.loads(raw)
    if not isinstance(providers, list) or any(not isinstance(row, dict) or not row.get('id') for row in providers):
        parser.error('输入必须是含平台 ID 的配置数组')
    ids = [row['id'] for row in providers]
    if len(set(ids)) != len(ids) or set(args.disable_provider) - set(ids):
        parser.error('平台 ID 重复或待停用平台不存在，请先核对输入版本')
    result, changes = prepare(providers, set(args.disable_provider), args.clear_unavailable_cli)
    encoded = json.dumps(result, ensure_ascii=False, indent=2).encode('utf-8')
    descriptor = os.open(args.output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, 'wb') as output:
        output.write(encoded)
    print(json.dumps({'source_sha256':hashlib.sha256(raw).hexdigest(), 'output_sha256':hashlib.sha256(encoded).hexdigest(),
                      'changes':changes, 'applied_to_service':False}, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
