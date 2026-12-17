"""对真实保存函数做同机合成对照；不代表线上故障盘或 HTTP 总耗时。"""
import argparse
import ast
import copy
import hashlib
import json
import os
from pathlib import Path
import statistics
import tempfile
import threading
import time


def writer(source, destination):
    tree = ast.parse(Path(source).read_text())
    function = next(copy.deepcopy(item) for item in tree.body if isinstance(item, ast.FunctionDef) and item.name == 'write_canvas_file')
    env = dict(json=json, os=os, time=time, canvas_path=lambda _: str(destination),
               CANVAS_LOCK=threading.RLock(), CANVAS_RECORD_CACHE={},
               cache_canvas_metadata=lambda *args: None, update_canvas_index=lambda *args: None,
               log_event=lambda *args, **kwargs: None)
    exec(compile(ast.Module(body=[function], type_ignores=[]), str(source), 'exec'), env)
    return env['write_canvas_file']


def metrics(samples):
    ordered = sorted(samples)
    return {'p50_ms': round(statistics.median(samples), 3),
            'p95_ms': round(ordered[max(0, __import__('math').ceil(len(samples) * .95)-1)], 3),
            'min_ms': round(min(samples), 3), 'max_ms': round(max(samples), 3),
            'samples_ms': [round(value, 3) for value in samples]}


def run(before, after, rounds=9):
    results = []
    with tempfile.TemporaryDirectory() as folder:
        paths = [Path(folder) / 'before.json', Path(folder) / 'after.json']
        functions = [writer(before, paths[0]), writer(after, paths[1])]
        for count in (100, 500, 1300):
            canvas = {'id': 'synthetic', 'kind': 'smart', 'nodes': [], 'connections': [], 'settings': {}}
            for index in range(count):
                canvas['nodes'].append({'id': f'node-{index}', 'type': 'smart-prompt',
                    'x': index * 30, 'y': index % 50 * 100, 'w': 316, 'h': 240,
                    'text': '合成中文提示词与画布内容，用于保存性能对照。' * 30,
                    'runSettings': {'count': 8, 'quality': 'high', 'resolution': '4k'},
                    'images': [{'url': f'/output/synthetic-{index}.png', 'natural_w': 4096, 'natural_h': 4096}]})
                if index:
                    canvas['connections'].append({'from': f'node-{index-1}', 'to': f'node-{index}'})
            samples = [[], []]
            for function in functions: function(canvas)
            for iteration in range(rounds):
                for version in ((0, 1) if iteration % 2 == 0 else (1, 0)):
                    started = time.perf_counter()
                    functions[version](canvas)
                    samples[version].append((time.perf_counter() - started) * 1000)
            original, changed = (path.read_bytes() for path in paths)
            assert original == changed
            results.append({'nodes': count, 'bytes': len(original), 'sha256_equal': True,
                            'sha256': hashlib.sha256(original).hexdigest(),
                            'before': metrics(samples[0]), 'after': metrics(samples[1])})
    return {'scope': '本机健康临时目录、真实 write_canvas_file；不含读取、索引、网络和故障盘等待',
            'rounds_per_variant': rounds, 'results': results}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--before', required=True)
    parser.add_argument('--after', required=True)
    parser.add_argument('--output', required=True)
    args = parser.parse_args()
    report = run(args.before, args.after)
    Path(args.output).write_text(json.dumps(report, ensure_ascii=False, indent=2))
    print(json.dumps(report, ensure_ascii=False))
