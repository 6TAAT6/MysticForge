"""执行生产生图分支，验证单项重试、图片重放和未知结果保护。"""
import ast
import asyncio
import io
import json
from pathlib import Path
import tempfile
import types
import unittest
from unittest.mock import patch

import upstream_retry

TREE=ast.parse((Path(__file__).resolve().parents[1]/'main.py').read_text())


class HTTPError(Exception):pass
class ConnectError(HTTPError):pass
class ConnectTimeout(HTTPError):pass
class PoolTimeout(HTTPError):pass
class ReadTimeout(HTTPError):pass
class HTTPStatusError(HTTPError):pass
class HTTPException(Exception):
    def __init__(self,status_code,detail):self.status_code=status_code;self.detail=detail


class Response:
    def __init__(self,status=200,payload=None):
        self.status_code=status;self.content=json.dumps(payload or {'data':[{'url':'https://output.invalid/image.png'}]}).encode();self.headers={}
    @property
    def text(self):return self.content.decode()
    def json(self):return json.loads(self.content)
    async def aclose(self):pass
    def raise_for_status(self):
        if self.status_code>=400:raise HTTPStatusError(self.status_code)


def namespace(send):
    class Client:
        async def __aenter__(self):return self
        async def __aexit__(self,*args):pass
        async def post(self,url,**kwargs):return await send(url,kwargs)
        async def request(self,method,url,**kwargs):return await send(url,kwargs)
    provider={'id':'custom-api-9','base_url':'https://gateway.invalid/v1','chat_models':['gpt-5.6-sol','gpt-6-astra']}
    env=dict(asyncio=asyncio,json=json,io=io,os=__import__('os'),re=__import__('re'),time=__import__('time'),
        httpx=types.SimpleNamespace(AsyncClient=lambda **kw:Client(),Timeout=lambda **kw:None,HTTPError=HTTPError,
            HTTPStatusError=HTTPStatusError,ConnectError=ConnectError,ConnectTimeout=ConnectTimeout,PoolTimeout=PoolTimeout,
            ReadTimeout=ReadTimeout,RemoteProtocolError=ReadTimeout,ReadError=ReadTimeout),HTTPException=HTTPException,
        request_with_safe_retries=upstream_retry.request_with_safe_retries,
        is_concurrency_rejection=upstream_retry.is_concurrency_rejection,
        get_api_provider=lambda _:provider,is_codex_provider=lambda _:False,is_gemini_cli_provider=lambda _:False,
        is_jimeng_provider=lambda _:False,is_runninghub_provider=lambda _:False,is_volcengine_provider=lambda _:False,
        effective_protocol=lambda *a:'openai',is_gpt_image_2_model=lambda _:True,is_apimart_provider=lambda _:False,
        is_midjourney_image_model=lambda _:False,normalize_gpt_image_2_size=lambda s:s,effective_image_request_mode=lambda *a:'openai',
        AI_BASE_URL='',AI_REQUEST_TIMEOUT=30,CHAT_MODEL='gpt-5.6-sol',
        provider_endpoint_url=lambda p,key,default:'https://gateway.invalid'+default,
        api_headers=lambda **kw:{},images_api_unsupported=lambda r:False,extract_image=lambda data:data['data'][0],
        ONLINE_IMAGE_REFERENCE_MAX=20,output_file_from_url=lambda url:url,
        openai_edit_upload_file_payload=lambda path,*a:('reference.png',None,'image/png'),
        log_event=lambda *a,**kw:None,urllib=__import__('urllib'))
    names={'generate_ai_image','post_image_with_retries','httpx_request_with_transient_retries','preferred_chat_model','ai_config','image_moderation_error_detail','raise_image_moderation_error','image_moderation_for_provider'}
    nodes=[]
    for node in TREE.body:
        if isinstance(node,ast.Assign) and any(isinstance(t,ast.Name) and t.id=='RESPONSES_REJECT_STATUSES' for t in node.targets):
            nodes.append(node)
        if isinstance(node,(ast.FunctionDef,ast.AsyncFunctionDef)) and node.name in names:
            node.decorator_list=[];nodes.append(node)
    exec(compile(ast.Module(body=nodes,type_ignores=[]),'main.py','exec'),env)
    return env


class ImageRetryTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.sleep=patch.object(upstream_retry.asyncio,'sleep',new=lambda _:self.immediate())
        self.sleep.start()
    def tearDown(self):self.sleep.stop()
    async def immediate(self):pass

    async def test_generation_retries_three_rejections_then_accepts_once(self):
        calls=[]
        async def send(url,kwargs):
            calls.append(kwargs)
            return Response(429,{'error':{'code':'gateway_concurrency_limit'}}) if len(calls)<=3 else Response()
        env=namespace(send)
        result,_=await env['generate_ai_image']('合成测试','1024x1024','high','gpt-image-2.5-sunburst',provider_id='custom-api-9')
        self.assertEqual(len(calls),4)
        self.assertEqual(result['url'],'https://output.invalid/image.png')
        self.assertTrue(all(call['json']==calls[0]['json'] for call in calls))

    async def test_image_edit_replays_complete_reference_bytes_and_preserves_mask(self):
        bodies=[];handles=[]
        async def send(url,kwargs):
            self.assertTrue(url.endswith('/images/edits'))
            values=[]
            for key,(filename,file,mime) in kwargs['files']:
                handles.append(file);values.append((key,file.read()))
            bodies.append(values)
            return Response(429,{'error':{'code':'gateway_concurrency_limit'}}) if len(bodies)==1 else Response()
        with tempfile.TemporaryDirectory() as folder:
            image=Path(folder)/'image.png';mask=Path(folder)/'image_mask.png';image.write_bytes(b'FULL_REFERENCE');mask.write_bytes(b'FULL_MASK')
            env=namespace(send)
            await env['generate_ai_image']('合成测试','1024x1024','high','gpt-image-2.5-sunburst',
                reference_images=[{'url':str(image)},{'url':str(mask),'role':'mask'}])
            self.assertEqual(bodies,[[('image',b'FULL_REFERENCE'),('mask',b'FULL_MASK')]]*2)
            self.assertTrue(all(handle.closed for handle in handles))

    async def test_exhausted_limit_remains_429_and_does_not_fall_back_to_generation(self):
        calls=[]
        async def send(url,kwargs):calls.append(url);return Response(429,{'error':{'code':'gateway_concurrency_limit'}})
        env=namespace(send)
        with self.assertRaises(HTTPException) as error:
            await env['generate_ai_image']('合成测试','1024x1024','high','gpt-image-2.5-sunburst')
        self.assertEqual(error.exception.status_code,429)
        self.assertIn('并发',error.exception.detail)
        self.assertEqual(len(calls),4)

    async def test_accepted_but_read_timeout_is_not_resubmitted(self):
        calls=[]
        async def send(url,kwargs):calls.append(url);raise ReadTimeout('已受理但响应丢失')
        env=namespace(send)
        with self.assertRaises(ReadTimeout):await env['generate_ai_image']('合成测试','1024x1024','high','gpt-image-2.5-sunburst')
        self.assertEqual(len(calls),1)

    async def test_generic_post_retry_also_rejects_unknown_result_replay(self):
        calls=[]
        async def send(url,kwargs):calls.append(url);raise ReadTimeout('已受理但响应丢失')
        env=namespace(send);client=env['httpx'].AsyncClient()
        with self.assertRaises(ReadTimeout):await env['httpx_request_with_transient_retries'](client,'POST','https://gateway.invalid/v1/videos',attempts=9)
        self.assertEqual(len(calls),1)

    async def test_backend_chat_default_prefers_available_astra(self):
        env=namespace(None)
        self.assertEqual(env['preferred_chat_model']({'chat_models':['gpt-5.6-sol','gpt-6-astra']}),'gpt-6-astra')
        self.assertEqual(env['preferred_chat_model']({'chat_models':['other-model']}),'other-model')
        env.update(CHAT_MODELS=['gpt-5.6-sol'],IMAGE_MODEL='gpt-image-2.5-sunburst',IMAGE_MODELS=['gpt-image-2.5-sunburst'],VIDEO_MODELS=[],COMFYUI_INSTANCES=[],AI_API_KEY='',
            public_api_providers=lambda:[{'id':'custom-api-6','enabled':True,'chat_models':['gpt-5.6-sol','gpt-6-astra']}])
        self.assertEqual((await env['ai_config']())['chat_model'],'gpt-6-astra')
        env['public_api_providers']=lambda:[{'id':'modelscope','enabled':True,'chat_models':['gpt-6-astra']},
            {'id':'other','enabled':True,'chat_models':['other-model']}]
        self.assertEqual((await env['ai_config']())['chat_model'],'other-model')

    async def test_parallel_success_is_not_repeated_when_other_item_is_limited(self):
        calls={'立即成功':0,'稍后成功':0}
        async def send(url,kwargs):
            prompt=kwargs['json']['prompt'];calls[prompt]+=1
            if prompt=='稍后成功' and calls[prompt]<=3:
                return Response(429,{'error':{'code':'gateway_concurrency_limit'}})
            return Response()
        env=namespace(send)
        await asyncio.gather(*(env['generate_ai_image'](prompt,'1024x1024','high','gpt-image-2.5-sunburst') for prompt in calls))
        self.assertEqual(calls,{'立即成功':1,'稍后成功':4})

    async def test_explicit_unsupported_edit_preserves_existing_compatibility_fallback(self):
        calls=[]
        async def send(url,kwargs):
            calls.append(url)
            return Response(415,{'error':{'message':'不支持multipart'}}) if len(calls)==1 else Response()
        with tempfile.TemporaryDirectory() as folder:
            image=Path(folder)/'reference.png';image.write_bytes(b'IMAGE')
            env=namespace(send);env.update(is_gpt_image_2_model=lambda _:False,reference_to_data_url=lambda *a,**kw:'data:image/png;base64,SU1BR0U=')
            result,_=await env['generate_ai_image']('合成测试','1024x1024','high','other-model',reference_images=[{'url':str(image)}])
            self.assertEqual(result['url'],'https://output.invalid/image.png')
            self.assertEqual(calls,['https://gateway.invalid/v1/images/edits','https://gateway.invalid/v1/images/generations'])


if __name__=='__main__':unittest.main()
