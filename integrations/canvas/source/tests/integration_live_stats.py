"""仅在统计隔离副本执行完整接口验证，不连接生产或真实模型。"""
import asyncio
import json
from pathlib import Path
import time

import httpx
import serve_security_ui_fixture as fixture


async def verify(application, client_class, source):
    transport = httpx.ASGITransport(app=application)
    clients = [client_class(transport=transport, base_url='http://127.0.0.1:13023') for _ in range(4)]
    admin, other_admin, member, member_second_tab = clients
    report = {}
    async with application.router.lifespan_context(application):
        try:
            assert (await admin.get('/api/admin/live-stats')).status_code == 401
            report['匿名拒绝'] = True
            for client, filename, expected in [(admin, 'admin-credentials.json', True),
                                                (other_admin, 'fixture-credentials.json', False),
                                                (member, 'security-member-credentials.json', False),
                                                (member_second_tab, 'security-member-credentials.json', False)]:
                credentials = json.loads((source / filename).read_text())
                assert (await client.post('/api/auth/login', json=credentials)).status_code == 200
                identity = await client.get('/api/auth/me')
                assert identity.json()['user']['can_view_live_stats'] is expected
            for client in (other_admin, member):
                response = await client.get('/api/admin/live-stats?username=admin&role=super_admin')
                assert response.status_code == 403
                assert 'online_users' not in response.json()
            report['仅admin账号可读取且不能伪造查询参数'] = True
            response = await admin.get('/api/admin/live-stats')
            assert response.headers['cache-control'] == 'no-store'
            assert response.json()['online_users'] == 3
            assert response.json()['active_tasks'] == 0
            report['同账号两个会话在线数仍只计一次'] = True

            payload = {'provider_id': 'custom-api-9', 'model': 'gpt-image-2.5-sunburst',
                       'prompt': '隔离统计验证', 'size': '1024x1024', 'n': 1}
            submitted = await member.post('/api/canvas-image-tasks', json=payload)
            assert submitted.status_code == 200, submitted.text
            task_id = submitted.json()['task_id']
            during = (await admin.get('/api/admin/live-stats')).json()
            assert during['active_tasks'] == 1, during
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline:
                result = (await member.get('/api/canvas-image-tasks/' + task_id)).json()
                if result.get('status') in {'succeeded', 'failed'}:
                    break
                await asyncio.sleep(.2)
            assert result['status'] == 'succeeded', result
            assert (await admin.get('/api/admin/live-stats')).json()['active_tasks'] == 0
            report['真实后台生成计数0到1到0且轮询不重复计数'] = True

            pending = asyncio.create_task(member.post('/api/online-image', json=payload))
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                direct = (await admin.get('/api/admin/live-stats')).json()
                if direct['active_tasks'] == 1:
                    break
                await asyncio.sleep(.05)
            assert direct['active_tasks'] == 1
            completed = await pending
            assert completed.status_code == 200, completed.text
            assert (await admin.get('/api/admin/live-stats')).json()['active_tasks'] == 0
            report['独立生图请求计数0到1到0'] = True
        finally:
            for client in clients:
                await client.aclose()
    (source / 'live-stats-integration.json').write_text(json.dumps(report, ensure_ascii=False, indent=2))
    print(json.dumps(report, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    client_class = httpx.AsyncClient
    root = Path(__file__).resolve().parents[1]
    application = fixture.build(root)
    asyncio.run(verify(application, client_class, root))
