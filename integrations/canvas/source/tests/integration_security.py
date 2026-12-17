"""在无业务数据的独立 app 副本执行安全接口集成；禁止真实出站。"""
import asyncio
import hashlib
import json
from pathlib import Path
import sys
import uuid
from unittest.mock import patch

import httpx
import serve_experience_fixture as fixture


async def verify(application, upstream, client_class, source):
    import main
    credentials = json.loads((source / 'fixture-credentials.json').read_text())
    base_url = 'http://127.0.0.1:13018'
    report = {}
    member_name = 'security-' + uuid.uuid4().hex[:12]
    async with application.router.lifespan_context(application):
        transport = httpx.ASGITransport(app=application)
        async with client_class(transport=transport, base_url=base_url) as admin, client_class(transport=transport, base_url=base_url) as member:
            assert (await member.get('/assets/fixture-reference.png')).status_code == 401
            assert (await admin.post('/api/auth/login', json=credentials)).status_code == 200
            created = await admin.post('/api/users', json={'username': member_name, 'display_name': '隔离成员',
                                                          'password': 'synthetic-password-1', 'role': 'member'})
            assert created.status_code == 200, created.text
            member_id = created.json()['user']['id']
            assert (await member.post('/api/auth/login', json={'username': member_name, 'password': 'synthetic-password-1'})).status_code == 200
            target = source.parent / 'not-a-storage-root'
            refused = await member.patch('/api/storage-settings', json={'generated': str(target)})
            assert refused.status_code == 403 and not target.exists()
            assert (await member.put('/api/comfyui/instances', json={'instances': ['127.0.0.1:9999']})).status_code == 403
            assert (await member.post('/api/update-from-github', json={})).status_code == 403
            report['member_management_denied'] = True

            # 真实上传和静态资源链路：活动文档下载，普通图片字节及 Range 保持。
            html = b'<!doctype html><script>document.title="SHOULD_NOT_EXECUTE"</script>'
            uploaded = await member.post('/api/ai/upload', files={'files': ('security-proof.html', html, 'text/html')})
            assert uploaded.status_code == 200, uploaded.text
            url = uploaded.json()['files'][0]['url']
            for method in ('GET', 'HEAD'):
                response = await member.request(method, url)
                assert response.status_code == 200
                assert response.headers['content-disposition'].startswith('attachment')
                assert 'sandbox' in response.headers['content-security-policy']
                assert response.headers['x-content-type-options'] == 'nosniff'
                if method == 'GET': assert response.content == html
            image = await member.get('/assets/fixture-reference.png')
            assert image.status_code == 200 and image.content == upstream.png
            ranged = await member.get('/assets/fixture-reference.png', headers={'Range': 'bytes=0-31'})
            assert ranged.status_code == 206 and ranged.content == upstream.png[:32]
            cached = await member.get('/assets/fixture-reference.png', headers={'If-None-Match': image.headers['etag']})
            assert cached.status_code == 304
            page = await member.get('/')
            assert page.status_code == 200 and 'content-security-policy' not in page.headers
            report['uploaded_document_isolated_and_images_unchanged'] = True

            class UpstreamHtml:
                status_code = 201
                headers = {'content-type': 'text/html'}
                closed = False
                def iter_content(self, **kwargs): yield html
                def close(self): self.closed = True

            remote = UpstreamHtml()
            with patch.object(main, 'open_remote_media', return_value=remote):
                response = await member.get('/api/download-output', params={'url': 'https://public.invalid/proof', 'inline': 'true'})
            assert response.status_code == 201 and response.content == html and remote.closed
            assert response.headers['content-disposition'].startswith('attachment')
            assert 'sandbox' in response.headers['content-security-policy']
            report['remote_inline_html_isolated'] = True

            # 只请求未配置的本机地址，安全策略必须在硬出站拦截之前拒绝。
            blocked_before = upstream.status()['blocked_network_count']
            response = await member.get('/api/download-output', params={'url': 'http://127.0.0.1:9/private'})
            assert response.status_code == 400, response.text
            response = await member.post('/api/local-assets/import-urls', json={'items': [{'url': 'http://127.0.0.1:9/private.png'}]})
            assert response.status_code == 200 and response.json()['count'] == 0
            assert upstream.status()['blocked_network_count'] == blocked_before
            report['private_media_denied_before_connect'] = True

            original_code = hashlib.sha256((source / 'main.py').read_bytes()).hexdigest()
            body = {'folder': str(source), 'group_name': '安全验证',
                    'items': [{'kind': 'image', 'name': 'main.py', 'url': '/assets/fixture-reference.png'}]}
            assert (await member.post('/api/smart-canvas/group-export', json=body)).status_code == 400
            assert hashlib.sha256((source / 'main.py').read_bytes()).hexdigest() == original_code
            export_root = Path(main.OUTPUT_DIR) / 'security-export' / member_name
            body['folder'] = str(export_root)
            body['items'][0]['name'] = 'image.png'
            for _ in range(2):
                response = await member.post('/api/smart-canvas/group-export', json=body)
                assert response.status_code == 200, response.text
            assert (export_root / 'image.png').read_bytes() == upstream.png
            assert (export_root / 'image-2.png').read_bytes() == upstream.png
            report['exports_bounded_and_do_not_overwrite'] = True

            changed = await admin.patch('/api/users/' + member_id, json={'password': 'synthetic-password-2'})
            assert changed.status_code == 200, changed.text
            assert (await member.get('/api/auth/me')).status_code == 401
            assert (await admin.get('/api/auth/me')).status_code == 200
            assert (await member.post('/api/auth/login', json={'username': member_name, 'password': 'synthetic-password-2'})).status_code == 200
            report['password_reset_revokes_old_session_only'] = True
    (source / 'security-integration-result.json').write_text(json.dumps(report, ensure_ascii=False, indent=2))
    print(json.dumps(report, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    original_client = httpx.AsyncClient
    root = Path(__file__).resolve().parents[1]
    app, upstream = fixture.build_experience_app(root)
    asyncio.run(verify(app, upstream, original_client, root))
