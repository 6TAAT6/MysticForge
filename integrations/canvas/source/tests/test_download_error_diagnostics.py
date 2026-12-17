"""下载失败记录可追查类别，保留流式关闭并避免暴露签名地址。"""
import ast
import json
import os
from pathlib import Path
import types
import unittest
import urllib
from fastapi import HTTPException
from fastapi.responses import StreamingResponse
from remote_media import RemoteMediaError

class DownloadDiagnosticTests(unittest.IsolatedAsyncioTestCase):
    def env(self,opener):
        events=[]
        env=dict(os=os,urllib=urllib,HTTPException=HTTPException,StreamingResponse=StreamingResponse,
            RemoteMediaError=RemoteMediaError,rewrite_runninghub_file_url=lambda value:value,
            output_file_from_url=lambda value:None,filename_from_media_url=lambda *args:'test.png',
            local_media_file_by_basename=lambda value:None,remote_media_trusted_origins=lambda:(),
            open_remote_media=opener,sanitize_export_filename=lambda value,fallback:value,
            log_event=lambda event,**fields:events.append({'event':event,**fields}))
        tree=ast.parse((Path(__file__).parents[1]/'main.py').read_text())
        nodes=[node for node in tree.body if isinstance(node,ast.FunctionDef) and node.name=='download_output']
        for node in nodes:node.decorator_list=[]
        body=[ast.ImportFrom(module='__future__',names=[ast.alias(name='annotations')],level=0),*nodes]
        exec(compile(ast.fix_missing_locations(ast.Module(body=body,type_ignores=[])),'main.py','exec'),env)
        return env,events

    async def test_open_error_keeps_safe_upstream_status_and_no_signed_url(self):
        def opener(*args,**kwargs):raise RemoteMediaError('远程文件暂时不可用',reason='upstream_http_error',upstream_status=403)
        env,events=self.env(opener)
        with self.assertRaises(HTTPException) as caught:
            env['download_output'](types.SimpleNamespace(headers={}),url='https://media.invalid/a?signature=PRIVATE')
        self.assertEqual(caught.exception.status_code,502)
        self.assertEqual(len(events),1)
        self.assertEqual(events[0]['reason'],'upstream_http_error')
        self.assertEqual(events[0]['upstream_status'],403)
        self.assertEqual(events[0]['stage'],'open')
        self.assertNotIn('PRIVATE',json.dumps(events))

    async def test_partial_stream_error_logs_and_closes_without_replaying(self):
        class Upstream:
            status_code=200;headers={'content-type':'image/png'};closed=False
            def iter_content(self,chunk_size):
                yield b'ORIGINAL_FIRST_BYTES'
                raise RemoteMediaError('远程文件下载中断',reason='read_timeout')
            def close(self):self.closed=True
        upstream=Upstream();opened=[]
        def opener(*args,**kwargs):opened.append(True);return upstream
        env,events=self.env(opener)
        response=env['download_output'](types.SimpleNamespace(headers={}),url='https://media.invalid/a?signature=PRIVATE')
        chunks=[]
        with self.assertRaises(RemoteMediaError):
            async for chunk in response.body_iterator:chunks.append(chunk)
        self.assertEqual(chunks,[b'ORIGINAL_FIRST_BYTES'])
        self.assertTrue(upstream.closed)
        self.assertEqual(len(opened),1)
        self.assertEqual(len(events),1)
        self.assertEqual(events[0]['stage'],'stream')
        self.assertEqual(events[0]['reason'],'read_timeout')
        self.assertNotIn('PRIVATE',json.dumps(events))

if __name__=='__main__':unittest.main()
