import hashlib
import importlib.util
from pathlib import Path
import unittest


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('workflow_index', ROOT / 'scripts/workflow_index.py')
INDEX = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(INDEX)


def content(label):
    return f'{label}的正文，保留人物行动、故事顺序以及原有空行。\n' * 5


class WorkflowIndexTests(unittest.TestCase):
    def result(self, text):
        try:
            value = INDEX.index_source(text)
        except NotImplementedError:
            self.fail('应调用副本原索引算法并返回章节。')
        self.assertEqual(set(value), {'chapters', 'warnings', 'sourceSha256'})
        self.assertEqual(value['sourceSha256'], hashlib.sha256(text.encode('utf-8')).hexdigest())
        return value

    def test_剔除目录重复但保留前言及正文(self):
        preface = '作者前言，必须保留。\n\n'
        body = ''.join(f'第{n}章 第{n}段\n{content(str(n))}\n' for n in range(1, 4))
        text = preface + '目录\n第1章 第1段\n第2章 第2段\n第3章 第3段\n\n' + body
        result = self.result(text)
        self.assertEqual([c['title'] for c in result['chapters']], ['前言', '第1章 第1段', '第2章 第2段', '第3章 第3段'])
        self.assertIn(preface, result['chapters'][0]['body'])
        self.assertNotIn('目录', result['chapters'][0]['body'])
        for number, chapter in enumerate(result['chapters'][1:], 1):
            self.assertEqual(chapter['body'], content(str(number)) + '\n')
        self.assertEqual(result['warnings'], [])

    def test_分卷重新从第一章编号时保留六章(self):
        text = ''.join(f'第{n}章 第{volume}卷\n{content(f"{volume}-{n}")}\n' for volume in [1, 2] for n in [1, 2, 3])
        result = self.result(text)
        self.assertEqual(len(result['chapters']), 6)
        self.assertEqual([c['number'] for c in result['chapters']], list(range(1, 7)))
        self.assertEqual(len({c['id'] for c in result['chapters']}), 6)
        self.assertEqual(result['warnings'], [])

    def test_以主要章单位拆分并保留章内节标题(self):
        text = '第一章 开始\n' + content('一') + '第1节 章内小节\n' + content('小节') + '第2章 转折\n' + content('二') + '第三章 收束\n' + content('三')
        result = self.result(text)
        self.assertEqual([c['title'] for c in result['chapters']], ['第一章 开始', '第2章 转折', '第三章 收束'])
        self.assertIn('第1节 章内小节\n', result['chapters'][0]['body'])

    def test_缺章报告警告且无标题全文不丢失(self):
        result = self.result('第一章\n' + content('一') + '第三章\n' + content('三'))
        self.assertTrue(any('跳号' in message for message in result['warnings']))
        raw = '\ufeff  无标题原文。\r\n\r\n结尾保留空行。\r\n'
        whole = self.result(raw)
        self.assertEqual(whole['chapters'][0]['body'], raw)
        self.assertTrue(whole['warnings'])

    def test_拒绝空文本(self):
        for text in ['', ' \n\t']:
            with self.subTest(length=len(text)), self.assertRaises(ValueError):
                INDEX.index_source(text)

    def test_超过十MiB的原文完整保留(self):
        text = '字' * (10 * 1024 * 1024 // 3 + 1) + '\n尾部证据'
        self.assertEqual(INDEX.index_source(text)['chapters'][0]['body'], text)

    def test_剧本与大纲按集分段并保留所有字符(self):
        for kind in ['script', 'outline']:
            text = '前言\n\n第1集 开始\n人物：甲\n\n第2集 转折\n结尾保留\n'
            result = INDEX.index_source(text, kind)
            self.assertEqual(''.join(chapter['body'] for chapter in result['chapters']), text)
            self.assertEqual(len(result['chapters']), 3)
            self.assertEqual(INDEX.index_source('无标题完整原文\n', kind)['chapters'][0]['body'], '无标题完整原文\n')


if __name__ == '__main__':
    unittest.main()
