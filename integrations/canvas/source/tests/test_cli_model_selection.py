"""运行正式平台合并函数，验证模型清理不会在下一次配置读取时失效。"""
import ast
import copy
import os
from pathlib import Path
import unittest


SOURCE = Path(os.environ.get('CANVAS_TEST_SOURCE', Path(__file__).resolve().parents[1] / 'main.py'))


def merge(providers):
    names = {'merge_default_api_providers', 'model_list_from_values'}
    nodes = [copy.deepcopy(node) for node in ast.parse(SOURCE.read_text()).body
             if isinstance(node, ast.FunctionDef) and node.name in names]
    env = {
        'default_api_providers': lambda: [], 'load_static_runninghub_provider': lambda: None,
        'is_jimeng_provider': lambda item: False, 'selected_model': lambda *args: None,
        'CODEX_DEFAULT_IMAGE_MODELS': ['gpt-image-2'], 'CODEX_DEFAULT_CHAT_MODELS': ['gpt-5.5'],
        'GEMINI_CLI_DEFAULT_IMAGE_MODELS': ['auto'], 'GEMINI_CLI_DEFAULT_CHAT_MODELS': ['auto'],
    }
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(SOURCE), 'exec'), env)
    return env['merge_default_api_providers'](copy.deepcopy(providers))


class CliModelSelectionTests(unittest.TestCase):
    def test_清空模型后再次读取仍保持为空(self):
        for protocol in ('codex', 'gemini-cli'):
            with self.subTest(protocol=protocol):
                result = merge([{'id':'local-cli', 'protocol':protocol, 'image_models':[], 'chat_models':[]}])[0]
                self.assertEqual(result['image_models'], [])
                self.assertEqual(result['chat_models'], [])

    def test_只保留用户明确选择的自定义模型(self):
        result = merge([{'id':'local-cli', 'protocol':'codex',
                         'image_models':['custom-image'], 'chat_models':['custom-chat']}])[0]
        self.assertEqual(result['image_models'], ['custom-image'])
        self.assertEqual(result['chat_models'], ['custom-chat'])

    def test_停用平台不复活且不影响其他平台的模型(self):
        rows = [
            {'id':'custom-api-3', 'protocol':'apimart', 'enabled':False,
             'image_models':[], 'chat_models':[], 'video_models':[]},
            {'id':'other', 'protocol':'openai', 'enabled':True,
             'image_models':['supported-custom'], 'chat_models':['gpt-6-astra']},
        ]
        self.assertEqual(merge(rows), rows)


if __name__ == '__main__':
    unittest.main()
