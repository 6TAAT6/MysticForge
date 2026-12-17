"""以真实旧版目录与临时 JSON 验证升级，不启动应用或读取业务资料。"""
import ast
import copy
import importlib
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import unittest
import uuid


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'main.py'
LEGACY = json.loads((Path(__file__).parent / 'fixtures/prompt-catalog-v2.1.json').read_text())
TREE = ast.parse(SOURCE.read_text())


def chinese_catalog():
    result = copy.deepcopy(LEGACY)
    for item in result:
        item['positive'] = '中文画面描述：' + item['name']
        item['negative'] = '避免多余文字、错位和模糊。'
        item['scene'] = '适用于静态画面构图参考。'
        item['params'] = {'使用建议': '先选择画布中的图片模型。'}
    for number in range(11, 35):
        result.append({'id': f'builtin_md_{number}', 'name': f'中文新增模板{number}',
                       'category': 'product', 'scene': '静态图片创作',
                       'positive': '按照参考图表现主体和构图。', 'negative': '避免无关元素。', 'params': {}})
    return result


def namespace(folder, catalog=None):
    names = {'prompt_template_category', 'extract_prompt_template_section', 'parse_prompt_template_markdown',
             'normalize_prompt_category_id', 'normalize_prompt_library_item', 'seed_system_prompt_library',
             'default_prompt_libraries', 'defaultPromptTemplateCategories', 'normalize_prompt_template_categories',
             'normalize_prompt_libraries', 'load_prompt_libraries', 'save_prompt_libraries',
             'public_prompt_libraries', 'sanitize_asset_name'}
    nodes = [copy.deepcopy(n) for n in TREE.body if isinstance(n, ast.FunctionDef) and n.name in names]
    env = {'os': os, 're': re, 'json': json, 'uuid': uuid, 'now_ms': lambda: 200,
           'DATA_DIR': str(folder), 'PROMPT_LIBRARY_PATH': str(Path(folder) / 'prompt_libraries.json'),
           'PROMPT_TEMPLATE_EN': {}, 'builtin_prompt_templates': lambda: copy.deepcopy(catalog if catalog is not None else chinese_catalog())}
    # 仅加载产品自己的纯升级模块，旧实现未引用它时不替换任何旧行为。
    if (ROOT / 'prompt_catalog.py').exists():
        sys.path.insert(0, str(ROOT))
        module = importlib.import_module('prompt_catalog')
        env.update({name: getattr(module, name) for name in ('PROMPT_CATALOG_VERSION', 'upgrade_system_prompt_catalog')})
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(SOURCE), 'exec'), env)
    return env


class PromptCatalogTests(unittest.TestCase):
    def write_legacy(self, env, items=None, categories=None, extra=None):
        data = {'active_library_id': 'system', 'updated_at': 100, 'libraries': [{
            'id': 'system', 'name': '系统提示词库', 'type': 'prompt',
            'categories': copy.deepcopy(categories if categories is not None else [
                {'id': 'character', 'name': '角色'}, {'id': 'product', 'name': '产品'}]),
            'items': copy.deepcopy(LEGACY if items is None else items),
        }]}
        if extra:
            data['libraries'].append(copy.deepcopy(extra))
            data['active_library_id'] = extra['id']
        for library in data['libraries']:
            for item in library['items']:
                item.setdefault('created_at', 50)
                item.setdefault('updated_at', 100)
        # 用真实旧规范生成 JSON，升级需兼容已经落盘的条目格式。
        data = env['normalize_prompt_libraries'](data)
        Path(env['PROMPT_LIBRARY_PATH']).write_text(json.dumps(data, ensure_ascii=False))
        return data

    def test_legacy_json_translates_pristine_content_and_persists_upgrade_once(self):
        with tempfile.TemporaryDirectory() as folder:
            env = namespace(folder)
            old = self.write_legacy(env)
            result = env['load_prompt_libraries']()
            system = result['libraries'][0]
            self.assertEqual(len(system['items']), 34)
            self.assertEqual(system['items'][0]['positive'], '中文画面描述：多机位九宫格')
            self.assertEqual(system['items'][0]['negative'], '避免多余文字、错位和模糊。')
            self.assertEqual(system['items'][0]['id'], 'builtin_md_1')
            self.assertEqual(system['items'][0]['name'], '多机位九宫格')
            self.assertEqual(system['items'][0]['created_at'], old['libraries'][0]['items'][0]['created_at'])
            self.assertEqual(system['items'][0]['updated_at'], 200)
            self.assertEqual(system['items'][0]['scene'], '适用于静态画面构图参考。')
            self.assertEqual(system['items'][0]['params'], {'使用建议': '先选择画布中的图片模型。'})
            self.assertEqual(system['catalog_version'], 1)
            file = Path(env['PROMPT_LIBRARY_PATH'])
            written, mtime = file.read_bytes(), file.stat().st_mtime_ns
            for _ in range(3):
                self.assertEqual(env['load_prompt_libraries'](), result)
            self.assertEqual(file.read_bytes(), written)
            self.assertEqual(file.stat().st_mtime_ns, mtime)
            self.assertEqual(env['public_prompt_libraries']()['libraries'][0]['catalog_version'], 1)

    def test_user_renames_categories_and_descriptions_are_preserved(self):
        with tempfile.TemporaryDirectory() as folder:
            env = namespace(folder)
            items = copy.deepcopy(LEGACY)
            items[0].update(name='我的常用机位', category='pcat_team', scene='仅供室内方案评审', params={'自定义': '原值'})
            categories = [{'id': 'pcat_team', 'name': '团队机位'}]
            self.write_legacy(env, items, categories)
            system = env['load_prompt_libraries']()['libraries'][0]
            first = system['items'][0]
            self.assertEqual(first['positive'], '中文画面描述：多机位九宫格')
            self.assertEqual(first['name'], '我的常用机位')
            self.assertEqual(first['category'], 'pcat_team')
            self.assertEqual(first['scene'], '仅供室内方案评审')
            self.assertEqual(first['params'], {'自定义': '原值'})
            self.assertEqual(system['categories'], categories)
            self.assertEqual(system['items'][-1]['category'], 'pcat_team')

    def test_any_user_prompt_edit_including_partial_chinese_is_preserved(self):
        with tempfile.TemporaryDirectory() as folder:
            env = namespace(folder)
            items = copy.deepcopy(LEGACY)
            items[0]['positive'] = '用户自己翻译的多机位描述'
            items[1]['negative'] = 'custom negative instructions'
            items[2]['positive'] += ' custom ending'
            previous = self.write_legacy(env, items)['libraries'][0]['items']
            system = env['load_prompt_libraries']()['libraries'][0]
            self.assertEqual(system['items'][:3], previous[:3])
            self.assertEqual(system['items'][3]['positive'], '中文画面描述：角色脸部三视图')
            self.assertEqual(len(system['items']), 34)
            # 修改后的旧条目仍存在，而官方目录始终可以提供最新中文副本。
            self.assertEqual(env['builtin_prompt_templates']()[0]['positive'], '中文画面描述：多机位九宫格')

    def test_deleted_old_and_new_items_stay_deleted_after_saving_and_reloading(self):
        with tempfile.TemporaryDirectory() as folder:
            env = namespace(folder)
            self.write_legacy(env, LEGACY[1:])
            result = env['load_prompt_libraries']()
            self.assertNotIn('builtin_md_1', {x['id'] for x in result['libraries'][0]['items']})
            self.assertEqual(len(result['libraries'][0]['items']), 33)
            result['libraries'][0]['items'] = [x for x in result['libraries'][0]['items'] if x['id'] != 'builtin_md_11']
            saved = env['save_prompt_libraries'](result)
            reloaded = env['load_prompt_libraries']()
            self.assertEqual(reloaded, saved)
            self.assertNotIn('builtin_md_11', {x['id'] for x in reloaded['libraries'][0]['items']})

    def test_empty_user_categories_do_not_restore_deleted_builtin_groups(self):
        with tempfile.TemporaryDirectory() as folder:
            env = namespace(folder)
            self.write_legacy(env, categories=[])
            result = env['load_prompt_libraries']()
            self.assertEqual(result['libraries'][0]['categories'], [])
            self.assertEqual(env['load_prompt_libraries']()['libraries'][0]['categories'], [])

    def test_custom_library_and_active_selection_are_untouched(self):
        with tempfile.TemporaryDirectory() as folder:
            env = namespace(folder)
            extra = {'id': 'lib_personal', 'name': '私人英文库', 'categories': [{'id': 'pcat_personal', 'name': '自建组'}],
                     'items': [dict(LEGACY[0], category='pcat_personal', name='My prompt')]}
            previous = self.write_legacy(env, extra=extra)
            result = env['load_prompt_libraries']()
            self.assertEqual(result['libraries'][1], previous['libraries'][1])
            self.assertEqual(result['active_library_id'], 'lib_personal')

    def test_new_install_contains_full_catalog_and_deletion_is_respected(self):
        with tempfile.TemporaryDirectory() as folder:
            env = namespace(folder)
            result = env['load_prompt_libraries']()
            self.assertEqual(len(result['libraries'][0]['items']), 34)
            self.assertEqual(result['libraries'][0].get('catalog_version'), 1)
            result['libraries'][0]['items'].pop()
            env['save_prompt_libraries'](result)
            self.assertEqual(len(env['load_prompt_libraries']()['libraries'][0]['items']), 33)

    def test_incomplete_catalog_is_not_marked_complete_or_partially_applied(self):
        with tempfile.TemporaryDirectory() as folder:
            env = namespace(folder, chinese_catalog()[:12])
            old = self.write_legacy(env)
            self.assertEqual(env['load_prompt_libraries'](), old)
            env['builtin_prompt_templates'] = chinese_catalog
            self.assertEqual(len(env['load_prompt_libraries']()['libraries'][0]['items']), 34)

    def test_existing_new_item_id_is_preserved_and_not_duplicated(self):
        with tempfile.TemporaryDirectory() as folder:
            env = namespace(folder)
            custom = {'id': 'builtin_md_11', 'name': '保留的模板', 'category': 'product', 'positive': '已编辑的中文', 'negative': ''}
            self.write_legacy(env, LEGACY + [custom])
            items = env['load_prompt_libraries']()['libraries'][0]['items']
            matches = [x for x in items if x['id'] == 'builtin_md_11']
            self.assertEqual(len(matches), 1)
            self.assertEqual(matches[0]['positive'], '已编辑的中文')
            self.assertEqual(len(items), 34)

    def test_future_version_is_not_downgraded_and_does_not_restore_new_items(self):
        with tempfile.TemporaryDirectory() as folder:
            env = namespace(folder)
            result = self.write_legacy(env, [])
            result['libraries'][0]['catalog_version'] = 2
            saved = env['save_prompt_libraries'](result)
            self.assertEqual(env['load_prompt_libraries'](), saved)
            self.assertEqual(env['public_prompt_libraries']()['libraries'][0]['catalog_version'], 2)
            self.assertEqual(env['load_prompt_libraries']()['libraries'][0]['items'], [])

    def test_old_library_with_no_category_field_receives_initial_default_groups(self):
        with tempfile.TemporaryDirectory() as folder:
            env = namespace(folder)
            result = self.write_legacy(env)
            del result['libraries'][0]['categories']
            Path(env['PROMPT_LIBRARY_PATH']).write_text(json.dumps(result, ensure_ascii=False))
            categories = env['load_prompt_libraries']()['libraries'][0]['categories']
            self.assertEqual([item['id'] for item in categories], ['view', 'storyboard', 'character', 'product', 'lighting', 'custom'])

    def test_markdown_chinese_category_overrides_heuristic_with_legacy_fallback(self):
        with tempfile.TemporaryDirectory() as folder:
            env = namespace(folder)
            md = '## 预设11：角色光影测试\n\n### 分类\n角色\n\n### 正向提示词\n保持角色一致。\n'
            item = env['parse_prompt_template_markdown'](md)[0]
            self.assertEqual(item['category'], 'character')
            self.assertEqual(item['id'], 'builtin_md_11')
            self.assertEqual(env['parse_prompt_template_markdown'](md.replace('### 分类\n角色\n', ''))[0]['category'], 'lighting')
            self.assertEqual(env['parse_prompt_template_markdown'](md.replace('### 分类\n角色\n', '### 分类\n未知\n'))[0]['category'], 'lighting')


if __name__ == '__main__':
    unittest.main()
