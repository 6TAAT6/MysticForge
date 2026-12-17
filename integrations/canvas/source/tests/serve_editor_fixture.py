"""只在无生产数据的隔离副本验收编辑器；禁止真实网络和子进程生成。"""
import base64
import json
from pathlib import Path
import sys

import serve_retry_fixture as fixture
from serve_experience_fixture import install_socket_guard


class EditorUpstream(fixture.FixtureUpstream):
    async def handle(self, request):
        import httpx
        if request.url.host == fixture.FIXTURE_HOST and request.url.path in ('/v1/images/generations', '/v1/images/edits'):
            await request.aread()
            self.accepted_count += 1
            return httpx.Response(200, json={'data':[{'b64_json':base64.b64encode(self.png).decode()}]})
        return await super().handle(request)


def build():
    from PIL import Image, ImageDraw
    source = Path(__file__).absolute().parents[1]
    fixture.validate_directory(source)
    install_socket_guard()
    fixture.FixtureUpstream = EditorUpstream
    application = fixture.build_app(source, password='local-editor-check-20260911')
    app = sys.modules['main']
    actor = app.load_users()[0]
    token = app.AUTH_CURRENT_USER.set(actor)
    try:
        boot_path = source / 'editor-boot.json'
        if boot_path.exists():
            return application
        urls = []
        for name, dimensions in [('landscape', (800,600)), ('portrait',(600,800)), ('original',(1774,887))]:
            image = Image.new('RGB', dimensions, '#298edc')
            ImageDraw.Draw(image).rectangle((dimensions[0]//2,0,*dimensions), fill='#edcf37')
            location = source / 'assets' / f'editor-{name}.png'
            image.save(location)
            urls.append('/assets/' + location.name)
        ordinary = app.new_canvas('本地修复验收：普通画布')
        ordinary['nodes'] = [
            {'id':'editor-image','type':'generator','x':100,'y':100,'w':360,'title':'原图尺寸验收',
             'referenceNodeKind':'image','referenceUiVersion':3,'inlinePrompt':'仅本地合成验收',
             'apiProvider':'custom-api-9','model':fixture.IMAGE_MODEL,'ratio':'16:9','resolution':'2k','count':1,
             'generatedOutputs':[{'url':urls[2],'width':1774,'height':887,'natural_w':1774,'natural_h':887,
                                  'requested_width':2048,'requested_height':1152,'size_matched':False}],
             'runStatus':'done'},
            {'id':'editor-text','type':'prompt','referenceNodeKind':'text','referenceTextUiVersion':3,
             'title':'保存合并验收','x':550,'y':100,'w':260,'text':'本地初始文本','model':'gpt-6-astra','llmProvider':'custom-api-6'},
            {'id':'editor-ltx','type':'ltxDirector','x':100,'y':560,'w':1000,'durationFrames':120,'durationSeconds':5,
             'frameRate':24,'globalPrompt':'蓝色方块','noiseSeed':12,
             'ltxTimelineData':json.dumps({'segments':[{'id':'seg','start':0,'length':120,'prompt':'初始镜头','type':'text'}],'audioSegments':[]}),
             'ltxLocalPrompts':'初始镜头','ltxSegmentLengths':'120','ltxGuideStrength':''},
        ]
        ordinary['connections'] = []
        app.save_canvas(ordinary)
        smart = app.new_canvas('本地修复验收：智能画布', kind='smart')
        smart['nodes'] = []
        smart['settings'] = {'engine':'api','apiKind':'image','provider_id':'custom-api-9','model':fixture.IMAGE_MODEL,
                             'ratio':'square','resolution':'1k','quality':'auto','count':1}
        app.save_canvas(smart)
        lib = app.default_asset_library()
        lib['categories'][0]['items'] = [{'id':'fixture-asset','name':'本地合成素材.png','url':urls[0],
                                        'type':'image','kind':'image','created_at':app.now_ms()}]
        app.save_asset_library(lib)
        # 候选环境模拟被移除的失效平台，既有画布和凭据均不需要改写。
        providers = app.load_api_providers()
        providers += [{'id':'custom-api-3','name':'Gemini','base_url':fixture.FIXTURE_BASE_URL,'protocol':'apimart',
                       'enabled':False,'primary':False,'image_models':[],'chat_models':[],'video_models':[]},
                      {'id':'codex','name':'GPT CLI','protocol':'codex','enabled':False,
                       'image_models':[],'chat_models':[],'video_models':[]}]
        app.save_api_providers(providers)
        fixture.write_private_json(boot_path, {'base_url':'http://127.0.0.1:13028',
            'ordinary_id':ordinary['id'],'smart_id':smart['id'],
            'ordinary_url':'http://127.0.0.1:13028/static/canvas.html?id='+ordinary['id'],
            'smart_url':'http://127.0.0.1:13028/static/smart-canvas.html?id='+smart['id']})
    finally:
        app.AUTH_CURRENT_USER.reset(token)
    return application


if __name__ == '__main__':
    import uvicorn
    uvicorn.run(build(), host='127.0.0.1', port=13028, access_log=False, loop='asyncio')
