"""用合成模型验证长文的完整遍历、汇总和失败边界。"""
import importlib
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from workflow_backend import APIError, ProviderError, canonical_result, validate_job, load_stage_rules


def context(stage='synopsis', source='完整原文', episodes=1):
    return {'stage': stage, 'mode': 'novel', 'sourceKind': 'novel', 'projectId': 'synthetic',
            'title': '合成长文', 'source': source, 'sourceConfirmed': True, 'documents': {},
            'settings': {'episodeCount': episodes, 'episodeMinutes': 2, 'genre': '悬疑'}}


def report(stage, marker='合成证据', severity=None):
    if stage == 'score':
        return json.dumps({'overall': 8, 'summary': marker, 'dimensions': [
            {'id': key, 'score': 8, 'evidence': marker, 'suggestion': '核对原稿'}
            for key in ['hook', 'genre', 'character', 'relationship', 'plot']]})
    return json.dumps({'summary': marker, 'scope': '当前片段', 'coverage': [marker], 'incomplete': False,
                       'verdict': 'revise' if severity else 'pass', 'issues': [] if not severity else [
                           {'id': 'Q1', 'severity': severity, 'category': '连续性', 'location': marker,
                            'quote': marker, 'problem': marker, 'suggestion': '修复此问题'}]})


class LongformTests(unittest.TestCase):
    def runner(self):
        try:
            return importlib.import_module('workflow_longform').run_workflow
        except ImportError:
            self.fail('需要完整长文处理器，不能沿用单次模型调用。')

    def run_stage(self, payload, provider):
        progress = []
        result = self.runner()(payload, '合成阶段规则', provider, canonical_result, progress.append)
        self.assertEqual(progress[-1]['current'], progress[-1]['total'])
        return result, progress

    def test_小输入保持单次模型调用(self):
        seen = []
        def provider(instructions, item):
            seen.append(item)
            return '完整小稿'
        result, _ = self.run_stage(context(), provider)
        self.assertEqual(result, '完整小稿')
        self.assertEqual(seen, [context()])

    def test_分片分析与成稿预览分别重置且逐集包含已完成正文(self):
        previews = []
        def provider(instructions, item, on_delta=None):
            operation = item.get('processing', {}).get('operation')
            text = f"## 第{item['processing']['episode']}集\n正文" if operation == 'generate_episode' else '准备摘要'
            if on_delta:
                on_delta(text[:3]); on_delta(text[3:])
            return text
        payload = context('script', source='原' * 61000, episodes=2)
        payload['documents']['outline'] = {'status': 'confirmed', 'text': '## 第1集 开始\n事件甲\n## 第2集 结尾\n事件乙'}
        result = self.runner()(payload, '规则', provider, canonical_result, lambda _: None, preview=previews.append)
        self.assertTrue(any(row['kind'] == 'preparation' and row['text'] == '准备摘要' for row in previews))
        self.assertTrue(any(row['kind'] == 'result' and row['text'] == '## 第1集\n正文\n\n## 第2集\n正文' for row in previews))
        self.assertEqual(previews[-1]['text'], result)
        self.assertTrue(all(a['sequence'] < b['sequence'] for a, b in zip(previews, previews[1:])))
        self.assertGreater(sum(not row['text'] for row in previews), 1)

    def test_审阅阶段不公开半截JSON且兼容旧provider签名(self):
        previews = []
        def provider(instructions, item, on_delta=None):
            if on_delta:
                on_delta('{"summary":"未完成')
            return report('score')
        payload = context('score')
        self.runner()(payload, '规则', provider, canonical_result, lambda _: None, preview=previews.append)
        self.assertEqual(previews, [])
        self.assertEqual(self.runner()(context(), '规则', lambda *_: '完整结果', canonical_result, lambda _: None), '完整结果')

    def test_长文多层合并覆盖全部片段且上下文有界(self):
        source = ''.join(f'第{i}段 独立证据\n' + '原' * 23970 + '\n' for i in range(90)) + '最终尾部'
        seen, leaves = [], []
        def provider(instructions, item):
            seen.append(item)
            operation = item.get('processing', {}).get('operation')
            if operation == 'analyze_chunk':
                leaves.append(item['source'])
                return f"片段{item['processing']['index']}已读取，保留人物和事件"
            return '综合结果'
        _, progress = self.run_stage(context(source=source), provider)
        self.assertEqual(''.join(leaves), source)
        self.assertTrue(any(item.get('processing', {}).get('level', 0) >= 2 for item in seen))
        merges = [item['processing'] for item in seen if item.get('processing', {}).get('operation') == 'merge_summaries']
        first_layer = [item for item in merges if item['level'] == 1]
        self.assertEqual([number for item in first_layer for number in range(item['first'], item['last'] + 1)], list(range(1, len(leaves) + 1)))
        self.assertEqual((merges[-1]['first'], merges[-1]['last']), (1, len(leaves)))
        self.assertTrue(all(len(json.dumps(item, ensure_ascii=False)) < 85000 for item in seen))
        self.assertGreater(len(progress), len(leaves))

    def test_片段失败不执行汇总或返回完成(self):
        seen, progress = [], []
        def provider(instructions, item):
            seen.append(item)
            if len(seen) == 2:
                raise ProviderError('合成分片失败')
            return '合成摘要'
        with self.assertRaises(ProviderError):
            self.runner()(context(source='原文' * 70000), '规则', provider, canonical_result, progress.append)
        self.assertEqual(len(seen), 2)
        self.assertLess(progress[-1]['current'], progress[-1]['total'])

    def test_剧本逐集生成保留完整集号并传递连续性(self):
        seen = []
        def provider(instructions, item):
            seen.append(item)
            operation = item.get('processing', {}).get('operation')
            if operation == 'generate_episode':
                episode = item['processing']['episode']
                return f'第{episode}集\n\n{episode}-1场  门口  日  外\n\n人物：甲\n\n△完整事件{episode}。'
            return '人物甲已拿到钥匙，下一集延续。'
        payload = context('script', episodes=3)
        payload['documents']['outline'] = {'status': 'confirmed', 'text': '## 第1集 开始\n第一集完整路线\n## 第2集 中段\n第二集关键细节\n## 第3集 结局\n尾部反转'}
        result, _ = self.run_stage(payload, provider)
        episodes = [item for item in seen if item.get('processing', {}).get('operation') == 'generate_episode']
        self.assertEqual([item['processing']['episode'] for item in episodes], [1, 2, 3])
        self.assertIn('钥匙', episodes[1]['continuity'])
        self.assertEqual(episodes[1]['episodeOutline'], '## 第2集 中段\n第二集关键细节\n')
        self.assertTrue(all(f'第{i}集' in result for i in range(1, 4)))
        self.assertTrue(all(f'## 第{i}集' in result for i in range(1, 4)), '逐集生成的标题须可被前端结构化编辑器识别。')

    def test_缺集或错误集号不能冒充完整剧本(self):
        payload = context('script', episodes=2)
        payload['documents']['outline'] = {'status': 'confirmed', 'text': '## 第1集\n完整起点\n## 第2集\n完整结局'}
        with self.assertRaisesRegex(ProviderError, '集号'):
            self.run_stage(payload, lambda *_: '第9集\n错误集号')
        payload['documents']['outline']['text'] = '没有逐集标题的大纲，不能冒称覆盖指定集数。'
        with self.assertRaisesRegex(ProviderError, '大纲'):
            self.run_stage(payload, lambda *_: self.fail('不完整大纲不能提交模型。'))

    def test_模型用中文数字书写集号时仍按对应集验收(self):
        payload = context('script', episodes=2)
        payload['documents']['outline'] = {'status': 'confirmed', 'text': '## 第1集 开始\n完整起点\n## 第2集 结局\n完整结局'}
        names = {1: '一', 2: '二'}
        def provider(instructions, item):
            if item.get('processing', {}).get('operation') == 'generate_episode':
                return f"## 第{names[item['processing']['episode']]}集 标题\n正文"
            return '连续性摘要'
        result, _ = self.run_stage(payload, provider)
        self.assertEqual(result, '## 第一集 标题\n正文\n\n## 第二集 标题\n正文')
        with self.assertRaisesRegex(ProviderError, '集号'):
            self.run_stage(payload, lambda *_: '## 第三集\n错误集号')

    def test_超长单集大纲分批完整传入不只使用摘要(self):
        outline = '## 第1集 开始\n' + '完整逐场证据\n' * 5000 + '第一集尾部关键细节\n'
        payload = context('script', episodes=2)
        payload['documents']['outline'] = {'status': 'confirmed', 'text': outline + '## 第2集 结局\n最后决定'}
        seen = []
        def provider(instructions, item):
            if item.get('processing', {}).get('operation') == 'generate_episode':
                seen.append(item)
                return f"## 第{item['processing']['episode']}集\n\n1-1场  房间  日  内\n\n△完整当前批次。"
            return '合成全局资料和连续性'
        result, _ = self.run_stage(payload, provider)
        self.assertEqual(''.join(item['episodeOutline'] for item in seen if item['processing']['episode'] == 1), outline)
        self.assertEqual(result.count('## 第1集'), 1)

    def test_过长中间摘要明确失败且不静默截取(self):
        with self.assertRaisesRegex(ProviderError, '未截取'):
            self.run_stage(context(source='长文' * 60000), lambda *_: '证据' * 3000)

    def test_评分保留各段证据且质检汇总不能遗漏高风险(self):
        source = '剧本原文\n' * 25000 + '最后一段关键证据'
        for stage in ['score', 'quality']:
            payload = context(stage, source)
            payload['mode'] = 'review'
            payload['documents'] = {'script': {'text': source, 'status': 'confirmed'}}
            leaves = []
            def provider(instructions, item):
                operation = item.get('processing', {}).get('operation')
                if operation == 'review_chunk':
                    leaves.append(item['source'])
                    return report(stage, f"证据{len(leaves)}", 'P0' if len(leaves) == 1 else None)
                if operation == 'finalize_review':
                    return report(stage, '汇总模型试图只说通过')
                return '完整分段报告摘要'
            result, _ = self.run_stage(payload, provider)
            merged = json.loads(result)
            self.assertEqual(''.join(leaves), source)
            self.assertEqual(len(merged['segmentReports']), len(leaves))
            self.assertEqual(merged['sourceCoverage']['processedCharacters'], len(source))
            if stage == 'quality':
                self.assertEqual(merged['verdict'], 'revise')
                self.assertTrue(any(issue['severity'] == 'P0' and issue['quote'] == '证据1' for issue in merged['issues']))

    def test_来源类型校验及专用原规则(self):
        payload = context(source='完整原文' * 30000)
        for source_kind in ['novel', 'script', 'outline']:
            payload['sourceKind'] = source_kind
            self.assertEqual(validate_job(payload)['sourceKind'], source_kind)
        payload['sourceKind'] = 'other'
        with self.assertRaises(APIError):
            validate_job(payload)
        del payload['sourceKind']
        self.assertEqual(validate_job(payload)['sourceKind'], 'novel')
        root = Path(__file__).resolve().parents[1] / 'docs/workflow-rules'
        self.assertIn('剧本总控', load_stage_rules(root, 'synopsis', 'script'))
        self.assertIn('大纲变剧本', load_stage_rules(root, 'script', 'outline'))
        compliance = (root / 'formal/extensions/jubao-drama/skills/jubao-skill-content-compliance/SKILL.md').read_text()
        for kind in ['script', 'outline']:
            self.assertTrue(compliance in load_stage_rules(root, 'quality', kind), '新来源类型仍需保留完整原内容合规规则。')


if __name__ == '__main__':
    unittest.main()
