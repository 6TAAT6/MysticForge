"""关键生产函数的诊断回归，真实日志写入临时目录。"""
import ast
import asyncio
import contextvars
import json
from pathlib import Path
import tempfile
import threading
import time
import types
import unittest
import uuid

import diagnostics

TREE=ast.parse((Path(__file__).resolve().parents[1]/'main.py').read_text())


class HTTPException(Exception):
    def __init__(self,status_code,detail):
        self.status_code=status_code;self.detail=detail


def functions(names, env):
    nodes=[]
    for n in TREE.body:
        if isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef)) and n.name in names:
            n.decorator_list=[]
            n.returns=None
            for arg in n.args.args:arg.annotation=None
            nodes.append(n)
    env.update(log_event=diagnostics.log_event,diagnostic_context=diagnostics.diagnostic_context,
        current_diagnostic_context=diagnostics.current_diagnostic_context,time=time,asyncio=asyncio)
    exec(compile(ast.Module(body=nodes,type_ignores=[]),'main.py','exec'),env)
    return env


class MainDiagnosticsTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.folder=tempfile.TemporaryDirectory()
        diagnostics.configure_diagnostics(self.folder.name)

    def tearDown(self):
        diagnostics.shutdown_diagnostics();self.folder.cleanup()

    def records(self):
        diagnostics.shutdown_diagnostics()
        return diagnostics.query_events(self.folder.name,limit=100)

    async def test_partial_batch_keeps_images_and_records_warning_counts(self):
        async def build(payload):
            return {'images':['PRIVATE_MEDIA_URL'], 'partial_failure':True, 'failed_count':1,
                    'errors':[{'message':'PRIVATE_PROMPT'}]}
        env=functions({'run_canvas_image_task'},dict(
            CANVAS_TASK_LOCK=threading.Lock(),CANVAS_TASKS={'task_partial':{}},
            build_online_image_result=build,JimengPendingError=type('JimengPendingError',(Exception,),{})))
        await env['run_canvas_image_task']('task_partial',types.SimpleNamespace(provider_id='provider_1',model='model_1'))
        records=self.records()
        warnings=[record for record in records if record['event']=='task.partial_failure']
        self.assertEqual(len(warnings),1,'部分成功需要可检索的失败数量，不能只记录全部成功')
        self.assertEqual(warnings[0]['failure_count'],1)
        self.assertEqual(warnings[0]['output_count'],1)
        self.assertEqual(warnings[0]['level'],'WARNING')
        self.assertEqual(env['CANVAS_TASKS']['task_partial']['result']['images'],['PRIVATE_MEDIA_URL'])
        self.assertNotIn('PRIVATE_PROMPT',json.dumps(records))

    async def test_generation_links_queued_started_success_to_request(self):
        async def build(payload):return {'images':['PRIVATE_MEDIA_URL']}
        env=functions({'create_canvas_image_task','run_canvas_image_task','validate_image_provider_available'},dict(
            get_api_provider=lambda _: {},is_jimeng_provider=lambda _: False,
            uuid=uuid,CANVAS_TASK_LOCK=threading.Lock(),CANVAS_TASKS={},prune_canvas_tasks_locked=lambda:None,
            build_online_image_result=build,JimengPendingError=type('JimengPendingError',(Exception,),{})))
        payload=types.SimpleNamespace(provider_id='provider_1',model='gpt-image-2.5-sunburst',prompt='PRIVATE_PROMPT')
        with diagnostics.diagnostic_context(request_id='request_1',user_id='user_1',canvas_id='canvas_1'):
            response=await env['create_canvas_image_task'](payload)
        await asyncio.sleep(0)
        records=self.records()
        self.assertEqual({r['event'] for r in records},{'task.queued','task.started','task.succeeded'})
        for record in records:
            self.assertEqual(record['request_id'],'request_1')
            self.assertEqual(record['task_id'],response['task_id'])
            self.assertEqual(record['canvas_id'],'canvas_1')
        self.assertNotIn('PRIVATE_',json.dumps(records))

    async def test_generation_failure_logs_error_location_without_prompt(self):
        async def build(payload):raise ValueError('PRIVATE_PROMPT Bearer SECRET_TOKEN')
        env=functions({'run_canvas_image_task'},dict(CANVAS_TASK_LOCK=threading.Lock(),CANVAS_TASKS={'task_1':{}},
            build_online_image_result=build,extract_task_id_from_text=lambda _: '',
            JimengPendingError=type('JimengPendingError',(Exception,),{})))
        await env['run_canvas_image_task']('task_1',types.SimpleNamespace(provider_id='provider_1',model='model_1'))
        records=self.records();failed=next(r for r in records if r['event']=='task.failed')
        self.assertEqual(failed['error']['class'],'ValueError')
        self.assertTrue(failed['error']['frames'])
        self.assertNotIn('PRIVATE_PROMPT',json.dumps(records))
        self.assertNotIn('SECRET_TOKEN',json.dumps(records))

    async def test_canvas_conflict_keeps_versions_and_identifiers_only(self):
        env=functions({'persist_canvas_update'},dict(CANVAS_LOCK=threading.RLock(),
            load_canvas=lambda _: {'id':'canvas_1','updated_at':10,'title':'PRIVATE_TITLE','nodes':[]},
            HTTPException=HTTPException))
        with self.assertRaises(HTTPException):
            env['persist_canvas_update']('canvas_1',types.SimpleNamespace(base_updated_at=5))
        records=self.records();entry=next(r for r in records if r['event']=='canvas.save_conflict')
        self.assertEqual(entry['expected_version'],5);self.assertEqual(entry['actual_version'],10)
        self.assertNotIn('PRIVATE_TITLE',json.dumps(records))

    async def test_query_route_checks_admin_before_reading_logs(self):
        touched=[]
        def denied():raise HTTPException(403,'无权查询')
        env=functions({'get_diagnostic_events'},dict(require_admin=denied,
            query_events=lambda **kwargs:touched.append(kwargs),diagnostics_status=lambda:{}))
        with self.assertRaises(HTTPException):await env['get_diagnostic_events']()
        self.assertEqual(touched,[])

    async def test_network_error_omits_proxy_credentials_and_upstream_body(self):
        import urllib.request
        env=functions({'log_net_error'},dict(urllib=__import__('urllib'),re=__import__('re')))
        try:raise OSError(5,'PRIVATE_ERROR https://user:SECRET@proxy/x?token=SECRET')
        except OSError as exc:env['log_net_error']('生图失败 provider=provider_1 model=gpt-image-2.5-sunburst',exc,'https://user:SECRET@provider.example/path?api_key=SECRET')
        records=self.records()
        self.assertTrue(any(r['event']=='upstream.failed' for r in records))
        self.assertNotIn('SECRET',json.dumps(records))

    async def test_comfy_failure_is_logged_with_task_id(self):
        env=functions({'run_canvas_comfy_task'},dict(CANVAS_TASK_LOCK=threading.Lock(),CANVAS_TASKS={'task_comfy':{}},
            generate=lambda _: {'error':'PRIVATE_INPUT'},))
        await env['run_canvas_comfy_task']('task_comfy',object())
        records=self.records()
        self.assertTrue(any(r['event']=='task.failed' and r['task_id']=='task_comfy' for r in records))
        self.assertNotIn('PRIVATE_INPUT',json.dumps(records))


if __name__=='__main__':unittest.main()
