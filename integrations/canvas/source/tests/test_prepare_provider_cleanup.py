"""离线准备模型清理配置，不访问服务、不覆盖输入和其他平台。"""
import importlib.util
from pathlib import Path
import unittest


TOOL = Path(__file__).resolve().parents[1] / 'tools/prepare_provider_cleanup.py'


class ProviderCleanupTests(unittest.TestCase):
    def test_只清理指定平台和不可用CLI能力并保留输入(self):
        spec = importlib.util.spec_from_file_location('cleanup', TOOL)
        tool = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(tool)
        rows = [
            {'id':'custom-api-3', 'enabled':True, 'primary':False, 'protocol':'apimart',
             'image_models':['gemini-image'], 'chat_models':['gemini-chat'], 'video_models':[], 'custom':{'preserved':True}},
            {'id':'custom-api-9', 'enabled':True, 'primary':True, 'protocol':'openai',
             'image_models':['gpt-image-2.5-sunburst', 'valid-custom'], 'chat_models':[], 'video_models':[]},
            {'id':'local-codex', 'enabled':True, 'protocol':'codex',
             'image_models':['gpt-image-2'], 'chat_models':['available-chat'], 'video_models':[]},
            {'id':'local-agy', 'enabled':True, 'protocol':'gemini-cli',
             'image_models':['auto'], 'chat_models':['auto'], 'video_models':[]},
        ]
        result, changes = tool.prepare(rows, {'custom-api-3'}, True)
        self.assertTrue(rows[0]['enabled'])
        self.assertEqual(rows[0]['image_models'], ['gemini-image'])
        self.assertFalse(result[0]['enabled'])
        self.assertEqual(result[0]['image_models'], [])
        self.assertEqual(result[0]['chat_models'], [])
        self.assertEqual(result[0]['custom'], {'preserved':True})
        self.assertEqual(result[1], rows[1])
        self.assertEqual(result[2]['image_models'], [])
        self.assertEqual(result[2]['chat_models'], ['available-chat'])
        self.assertTrue(result[2]['enabled'])
        self.assertFalse(result[3]['enabled'])
        self.assertEqual(result[3]['chat_models'], [])
        self.assertEqual(len(changes), 3)
        again, second_changes = tool.prepare(result, {'custom-api-3'}, True)
        self.assertEqual(again, result)
        self.assertEqual(second_changes, [])


if __name__ == '__main__':
    unittest.main()
