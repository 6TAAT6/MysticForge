"""认证存储失败须显式拒绝操作，不能伪装成正常空用户或覆盖撤权检查。"""
import ast
import base64
import contextlib
import hashlib
import hmac
import json
import os
from pathlib import Path
import tempfile
import threading
import time
import types
import unittest
from unittest.mock import patch
from fastapi import HTTPException
from fastapi.responses import JSONResponse

class AuthStorageFailureTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory();self.addCleanup(temp.cleanup)
        self.file=Path(temp.name)/'users.json'
        self.file.write_text(json.dumps({'users':[{'id':'member','username':'member','enabled':True}]}))
        secret=b'synthetic-only-secret-long-enough'
        self.events=[]
        self.env=dict(os=os,json=json,time=time,base64=base64,hmac=hmac,hashlib=hashlib,
            HTTPException=HTTPException,JSONResponse=JSONResponse,AUTH_LOCK=threading.Lock(),USERS_FILE=str(self.file),
            USERS_CACHE=None,USERS_CACHE_SIGNATURE=None,AUTH_COOKIE_NAME='session',_auth_secret=lambda:secret,
            log_event=lambda event,**fields:self.events.append((event,fields)))
        names={'_load_users_unlocked','load_users','auth_user_by_id','_auth_b64encode','_auth_b64decode',
            'auth_user_from_token','auth_request_user','application_auth_middleware','websocket_endpoint'}
        tree=ast.parse((Path(__file__).parents[1]/'main.py').read_text());nodes=[]
        for node in tree.body:
            if isinstance(node,(ast.FunctionDef,ast.AsyncFunctionDef)) and node.name in names:
                node.decorator_list=[];nodes.append(node)
        module=ast.Module(body=[ast.ImportFrom(module='__future__',names=[ast.alias(name='annotations')],level=0),*nodes],type_ignores=[])
        exec(compile(ast.fix_missing_locations(module),'main.py','exec'),self.env)
        body=self.env['_auth_b64encode'](json.dumps({'uid':'member','exp':int(time.time())+60}).encode())
        self.token=body+'.'+self.env['_auth_b64encode'](hmac.new(secret,body.encode(),hashlib.sha256).digest())

    def test_corrupt_users_are_503_and_do_not_poison_existing_cache(self):
        self.assertEqual(self.env['auth_user_from_token'](self.token)['id'],'member')
        cached=self.env['USERS_CACHE'];self.file.write_text('{broken')
        with self.assertRaises(HTTPException) as caught:self.env['auth_user_from_token'](self.token)
        self.assertEqual(caught.exception.status_code,503)
        self.assertIs(self.env['USERS_CACHE'],cached)
        self.assertEqual(self.file.read_text(),'{broken')

    def test_stat_io_failure_does_not_use_stale_permissions(self):
        self.env['load_users']()
        with patch.object(os,'stat',side_effect=OSError(5,'SENSITIVE SOURCE')):
            with self.assertRaises(HTTPException) as caught:self.env['auth_user_from_token'](self.token)
        self.assertEqual(caught.exception.status_code,503)
        self.assertNotIn('SENSITIVE',caught.exception.detail)

    def test_invalid_users_structure_cannot_be_treated_as_empty(self):
        self.file.write_text('{"users": "invalid"}')
        with self.assertRaises(HTTPException) as caught:self.env['load_users']()
        self.assertEqual(caught.exception.status_code,503)
        self.assertIsNone(self.env['USERS_CACHE'])

    def test_corrupt_signing_secret_is_storage_failure_without_rewriting(self):
        secret_file=self.file.parent/'auth_secret';secret_file.write_bytes(b'short')
        tree=ast.parse((Path(__file__).parents[1]/'main.py').read_text())
        node=next(node for node in tree.body if isinstance(node,ast.FunctionDef) and node.name=='_auth_secret')
        self.env.update(DATA_DIR=str(self.file.parent),AUTH_SECRET_FILE=str(secret_file),_AUTH_SECRET_CACHE=None)
        exec(compile(ast.Module(body=[node],type_ignores=[]),'main.py','exec'),self.env)
        with self.assertRaises(HTTPException) as caught:self.env['auth_user_from_token'](self.token)
        self.assertEqual(caught.exception.status_code,503)
        self.assertEqual(secret_file.read_bytes(),b'short')

    def test_missing_formerly_loaded_users_are_not_cached_as_empty(self):
        self.env['load_users']();self.file.unlink()
        with self.assertRaises(HTTPException) as caught:self.env['load_users']()
        self.assertEqual(caught.exception.status_code,503)
        self.assertEqual(self.env['USERS_CACHE'][0]['id'],'member')

    def test_invalid_user_row_is_not_silently_dropped_from_future_writes(self):
        self.file.write_text('{"users":[{"id":"member","username":"member"},{"id":"broken"}]}')
        before=self.file.read_bytes()
        with self.assertRaises(HTTPException) as caught:self.env['load_users']()
        self.assertEqual(caught.exception.status_code,503)
        self.assertIsNone(self.env['USERS_CACHE'])
        self.assertEqual(self.file.read_bytes(),before)

    async def test_authenticated_storage_failure_returns_503_without_dispatch(self):
        self.file.write_text('broken')
        request=types.SimpleNamespace(url=types.SimpleNamespace(path='/api/canvases/test'),cookies={'session':self.token})
        called=[]
        async def next_handler(request):called.append(True)
        self.env['_auth_html_request']=lambda *args:False
        response=await self.env['application_auth_middleware'](request,next_handler)
        self.assertEqual(response.status_code,503)
        self.assertEqual(called,[])
        self.assertIn('存储',json.loads(response.body)['detail'])

    async def test_websocket_storage_failure_is_temporary_unavailable(self):
        self.file.write_text('broken');closed=[]
        async def close(code):closed.append(code)
        socket=types.SimpleNamespace(cookies={'session':self.token},close=close)
        await self.env['websocket_endpoint'](socket)
        self.assertEqual(closed,[1013])

    def test_bad_token_stays_unauthorized_and_new_install_can_start_empty(self):
        self.assertIsNone(self.env['auth_user_from_token']('malformed'))
        self.file.unlink();self.assertEqual(self.env['load_users'](),[])

if __name__=='__main__':unittest.main()
