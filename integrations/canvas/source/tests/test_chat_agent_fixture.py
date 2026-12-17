"""完整应用接口验收：流式、普通聊天和助手路由均使用合成上游。"""
import asyncio
import json
from pathlib import Path
import sys

import httpx

ORIGINAL_CLIENT = httpx.AsyncClient
import serve_experience_fixture as fixture

async def run():
    source = Path(__file__).absolute().parents[1]
    app, _upstream = fixture.build_experience_app(source)
    credentials = json.loads((source / 'fixture-credentials.json').read_text())
    evidence = []
    async with app.router.lifespan_context(app):
        async with ORIGINAL_CLIENT(transport=httpx.ASGITransport(app=app), base_url='http://127.0.0.1:13021') as client:
            assert (await client.post('/api/auth/login', json=credentials)).status_code == 200
            initial = (await client.get('/api/fixture/status')).json()
            for route, mode in [('/api/chat/stream', 'chat'), ('/api/chat', 'chat'), ('/api/chat/agent', 'agent')]:
                response = await client.post(route, json={'message': '合成测试：请给出画面构图建议', 'mode': mode, 'model': 'gpt-6-astra', 'provider': 'custom-api-6', 'reference_images': [{'url':'/assets/fixture-reference.png', 'kind':'image', 'name':'合成参考图.png'}]}, headers={'X-User-ID':'fixture-admin'})
                assert response.status_code == 200, response.text
                if route.endswith('/stream'):
                    events = [json.loads(line[5:]) for line in response.text.splitlines() if line.startswith('data:')]
                    assert [e['type'] for e in events] == ['meta', 'delta', 'done'], events
                    conversation = events[-1]['conversation']
                else:
                    data = response.json()
                    if mode == 'agent': assert data['agent']['decision']['action'] == 'chat'
                    conversation = data['conversation']
                assert conversation['messages'][-1]['content'] == '测试成功', conversation
                assert conversation['messages'][0]['attachments'][0]['url'] == '/assets/fixture-reference.png'
                saved = await client.get('/api/conversations/' + conversation['id'], headers={'X-User-ID':'fixture-admin'})
                assert saved.status_code == 200
                assert saved.json()['conversation']['messages'][-1]['content'] == '测试成功'
                evidence.append({'route':route, 'status':response.status_code, 'saved_reply':True, 'reference_preserved':True})
                await client.delete('/api/conversations/' + conversation['id'], headers={'X-User-ID':'fixture-admin'})
            final = (await client.get('/api/fixture/status')).json()
            assert final['synthetic_chat_calls'] - initial['synthetic_chat_calls'] == 4, final
            assert final['synthetic_agent_router_calls'] - initial['synthetic_agent_router_calls'] == 1, final
            assert final['synthetic_image_calls'] == initial['synthetic_image_calls'], final
    print(json.dumps({'passed':evidence,'synthetic_chat_calls':4,'synthetic_agent_router_calls':1,'real_model_calls':0},ensure_ascii=False))

if __name__ == '__main__':
    asyncio.run(run())
