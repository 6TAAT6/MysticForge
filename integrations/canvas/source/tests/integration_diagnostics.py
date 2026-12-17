"""只在完整源码的隔离副本运行，使用合成账号与任务验证真实 FastAPI 链路。"""
import asyncio
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import time


def main():
    source=Path(__file__).resolve().parents[1]
    with tempfile.TemporaryDirectory(prefix='canvas-log-integration-') as temporary:
        root=Path(temporary)
        for name in ['main.py','diagnostics.py','diagnostic_http.py','upstream_retry.py','VERSION']:
            shutil.copy2(source/name,root/name)
        for name in ['static','workflows']:
            shutil.copytree(source/name,root/name)
        sys.path.insert(0,str(root))
        sys.modules.pop('diagnostics',None)
        sys.modules.pop('diagnostic_http',None)
        import main as app_module
        import diagnostics
        from fastapi.testclient import TestClient
        users=[{'id':'synthetic_admin','username':'synthetic.admin','role':'super_admin','password_hash':app_module.hash_auth_password('synthetic-password'),'enabled':True},
               {'id':'synthetic_member','username':'synthetic.member','role':'member','password_hash':app_module.hash_auth_password('synthetic-password'),'enabled':True}]
        app_module.save_users(users)
        async def synthetic_failure(payload):
            raise RuntimeError('PRIVATE_PROMPT Bearer SYNTHETIC_SECRET')
        app_module.build_online_image_result=synthetic_failure
        with TestClient(app_module.app,raise_server_exceptions=False) as client:
            assert client.get('/api/diagnostics').status_code==401
            assert client.post('/api/auth/login',json={'username':'synthetic.member','password':'synthetic-password'}).status_code==200
            assert client.get('/api/diagnostics').status_code==403
            assert client.post('/api/diagnostics/client-events',content=b'x'*20000).status_code==413
            response=client.post('/api/diagnostics/client-events',json={'events':[{'event':'javascript_error','route':'/static/canvas.html','script':'canvas.js','line':1,'message':'SYNTHETIC_SECRET'}]})
            assert response.status_code==200,response.text
            operation_id='aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
            response=client.post('/api/canvas-image-tasks',json={'prompt':'PRIVATE_PROMPT','provider_id':'custom-api-9','model':'gpt-image-2.5-sunburst'},headers={'X-Client-Operation-ID':operation_id,'X-Canvas-ID':'synthetic_canvas'})
            assert response.status_code==200,response.text
            task_id=response.json()['task_id'];request_id=response.headers['X-Request-ID']
            deadline=time.monotonic()+3
            while time.monotonic()<deadline:
                result=client.get('/api/canvas-image-tasks/'+task_id).json()
                if result.get('status')=='failed':break
                time.sleep(0.01)
            assert result['status']=='failed'
            assert client.post('/api/auth/login',json={'username':'synthetic.admin','password':'synthetic-password'}).status_code==200
            records=[]
            while time.monotonic()<deadline:
                response=client.get('/api/diagnostics',params={'request_id':request_id})
                assert response.status_code==200,response.text
                records=response.json()['events']
                if any(r['event']=='task.failed' for r in records):break
                time.sleep(0.01)
            task_records=[r for r in records if r.get('task_id')==task_id]
            assert {r['event'] for r in task_records}=={'task.queued','task.started','task.failed'},records
            assert all(r['user_id']=='synthetic_member' and r['canvas_id']=='synthetic_canvas' and r['operation_id']==operation_id for r in task_records),records
            assert client.get('/api/diagnostics?limit=99999').status_code==400
            assert response.json()['logging']['enabled']
        text=''.join(p.read_text() for p in (root/'diagnostic-logs').glob('events.jsonl*'))
        assert 'SYNTHETIC_SECRET' not in text and 'PRIVATE_PROMPT' not in text
        print(json.dumps({'verified':True,'real_fastapi_auth':True,'member_query_status':403,'oversized_report_status':413,'background_task_events':len(task_records),'request_operation_actor_canvas_linked':True,'secret_markers_absent':True},ensure_ascii=False))


if __name__=='__main__':main()
