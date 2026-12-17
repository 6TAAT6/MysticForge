"""验证 ASGI 日志接入，不启动网站或调用真实平台。"""
import asyncio
import importlib
import json
import sys
import types
import unittest
from unittest.mock import patch


class DiagnosticHttpTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        import contextlib
        from diagnostics import safe_client_error_fields
        self.records=[]
        fake=types.ModuleType('diagnostics')
        fake.log_event=lambda event, **fields:self.records.append({'event':event,**fields})
        fake.diagnostic_context=lambda **fields:contextlib.nullcontext()
        fake.safe_client_error_fields=safe_client_error_fields
        self.patcher=patch.dict(sys.modules, {'diagnostics':fake})
        self.patcher.start()
        sys.modules.pop('diagnostic_http',None)
        self.module=importlib.import_module('diagnostic_http')

    def tearDown(self):
        sys.modules.pop('diagnostic_http',None)
        self.patcher.stop()

    async def invoke(self, app, path='/api/canvases/A', headers=None, method='PUT'):
        scope={'type':'http','path':path,'method':method,'headers':headers or [],'state':{},
               'query_string':b'api_key=NEVER_LOG_SECRET'}
        messages=[]
        async def receive():
            return {'type':'http.request','body':b'{"prompt":"PRIVATE_PROMPT"}','more_body':False}
        async def send(message):messages.append(message)
        await self.module.DiagnosticMiddleware(app)(scope,receive,send)
        return scope,messages

    async def test_request_number_and_actor_without_body_or_query(self):
        async def app(scope,receive,send):
            scope['state']['user']={'id':'user_1'}
            scope['route']=types.SimpleNamespace(path='/api/canvases/{canvas_id}')
            scope['path_params']={'canvas_id':'A'}
            await send({'type':'http.response.start','status':409,'headers':[]})
            await send({'type':'http.response.body','body':b'{"detail":"original"}'})
        _,messages=await self.invoke(app,headers=[(b'x-client-operation-id',b'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa')])
        request_id=dict(messages[0]['headers'])[b'x-request-id'].decode()
        self.assertEqual(len(request_id),32)
        self.assertEqual(messages[1]['body'],b'{"detail":"original"}')
        entry=self.records[-1]
        self.assertEqual(entry['request_id'],request_id)
        self.assertEqual(entry['user_id'],'user_1')
        self.assertEqual(entry['canvas_id'],'A')
        self.assertEqual(entry['status'],409)
        self.assertNotIn('PRIVATE_PROMPT',json.dumps(entry))
        self.assertNotIn('NEVER_LOG_SECRET',json.dumps(entry))

    async def test_unhandled_exception_returns_correlatable_safe_500(self):
        async def app(scope,receive,send):raise ValueError('token=SECRET_PROMPT')
        _,messages=await self.invoke(app)
        self.assertEqual(messages[0]['status'],500)
        self.assertIn(b'x-request-id',dict(messages[0]['headers']))
        self.assertNotIn(b'SECRET_PROMPT',messages[1]['body'])
        self.assertEqual(self.records[-1]['event'],'request.failed')

    async def test_polling_success_is_quiet_but_failure_and_slow_requests_are_recorded(self):
        async def ok(scope,receive,send):
            await send({'type':'http.response.start','status':200,'headers':[]})
            await send({'type':'http.response.body','body':b'{}'})
        await self.invoke(ok,path='/api/canvases/A/meta',method='GET')
        self.assertEqual(self.records,[])
        async def fail(scope,receive,send):
            await send({'type':'http.response.start','status':500,'headers':[]})
            await send({'type':'http.response.body','body':b'{}'})
        await self.invoke(fail,path='/api/canvases/A/meta',method='GET')
        self.assertEqual(self.records[-1]['status'],500)
        with patch.object(self.module.time,'monotonic',side_effect=[1,4]):
            await self.invoke(ok,path='/api/canvases/A/meta',method='GET')
        self.assertEqual(self.records[-1]['duration_ms'],3000)

    async def test_streaming_is_forwarded_without_buffering(self):
        async def app(scope,receive,send):
            await send({'type':'http.response.start','status':200,'headers':[]})
            for body,more in [(b'one',True),(b'two',False)]:
                await send({'type':'http.response.body','body':body,'more_body':more})
        _,messages=await self.invoke(app,path='/api/chat/stream',method='POST')
        self.assertEqual([m['body'] for m in messages[1:]],[b'one',b'two'])

    async def test_stream_failure_does_not_leak_raw_exception_to_server_console(self):
        import traceback
        async def app(scope,receive,send):
            await send({'type':'http.response.start','status':200,'headers':[]})
            await send({'type':'http.response.body','body':b'chunk','more_body':True})
            raise ValueError('token=PRIVATE_SECRET')
        try:await self.invoke(app)
        except Exception as exc:
            self.assertNotIn('PRIVATE_SECRET',''.join(traceback.format_exception(exc)))
        else:self.fail('流失败必须继续终止连接')

    async def test_client_event_input_is_allowlisted_and_bounded(self):
        valid={'event':'http_error','method':'POST','route':'/api/canvases/{id}',
               'operation_id':'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa','status':500,
               'message':'SECRET_PROMPT','stack':'Cookie=SECRET','canvas_id':'A'}
        clean=self.module.validate_client_events({'events':[valid]})
        self.assertEqual(clean[0]['status'],500)
        self.assertNotIn('message',clean[0]);self.assertNotIn('stack',clean[0])
        with self.assertRaises(ValueError):self.module.validate_client_events({'events':[valid]*11})
        with self.assertRaises(ValueError):self.module.validate_client_events({'events':[dict(valid,route='/api/x?key=SECRET')]})

    async def test_client_rate_limit_is_bounded_and_recovers(self):
        limiter=self.module.ClientEventLimiter(max_users=2,max_events=10,window=60)
        self.assertTrue(limiter.allow('user-1',10,now=0))
        self.assertFalse(limiter.allow('user-1',1,now=30))
        self.assertTrue(limiter.allow('user-2',1,now=30))
        self.assertFalse(limiter.allow('user-3',1,now=30))
        self.assertTrue(limiter.allow('user-1',1,now=61))


if __name__=='__main__':unittest.main()
