# 稳定性回归

在项目根目录执行。JavaScript 使用 Node.js 内置测试器；完整 Python 安全回归需要安装项目 `requirements.txt` 中的应用依赖，建议使用应用的虚拟环境和 Python 3.12：

```sh
node --test tests/*.test.cjs
python3 -m unittest discover -s tests -p 'test_*.py' -v
```

这些测试直接提取或执行生产代码，覆盖画布保存与撤销、配置对象绑定、异步图片与文档目标、保存失败补存、历史死锁、CLI 资源回收、Gemini 输出隔离与角度工具资源释放。

2026-09-15 新增侧栏、连线、节点复用及屏外显示的真实 DOM 回归。首次运行完整 JavaScript 套件前执行 `npm ci --prefix tests --ignore-scripts`，按 `tests/package-lock.json` 安装测试专用 jsdom；它不进入正式应用或浏览器运行依赖。也可用 `JUBAO_DOM_MODULE` 指向已有的同版本 jsdom。新增检查覆盖原图地址、输入焦点、拖动中回包、分组成员恢复和旧连接ID兼容。

网络、浏览器 DOM、Three.js 和 Photoshop 宿主使用合成替身；后端文件操作在临时目录中执行，进程清理使用本地短期合成 Python 进程。测试不启动应用、不读写生产配置、不执行真实生成。

远程媒体安全测试额外在随机本机端口启动短期合成 HTTPS 服务，验证固定 IP、TLS SNI 与证书校验；证书由本机 `openssl` 创建在自动清理的临时目录中。测试不会访问生产内网或外部模型。

`test_failed_writer_allows_next_save` 中的“模拟写入失败”是主动覆盖的预期异常。

可通过 `CANVAS_SOURCE`、`SETTINGS_SOURCE_ROOT`、`ANGLE_SOURCE_ROOT`、`CANVAS_TEST_SOURCE` 指定修复前源码做缺陷对照。测试通过的范围和人工验收限制见 [首批修复记录](../docs/2026-09-09-首批稳定性修复与验证.md)。

2026-09-10 新增批量部分成功、任务 GET 查询恢复、元数据与保存并发、素材迁组文件保护回归，见 [第一批体验修复](../docs/2026-09-10-体验修复第一批.md)。

`serve_experience_fixture.py` 是需要 FastAPI 等应用依赖的独立浏览器夹具，不在上述单元回归命令中启动。仅在无业务数据、无链接的 `/private/tmp/jubao-retry-fixture-任意标识/app` 源码副本中设置 `JUBAO_RETRY_FIXTURE=1` 后运行；使用 `--self-test` 验证认证、任务、合成图片和出站拦截，正常运行监听 `127.0.0.1:13018`。可用 `JUBAO_FIXTURE_LAST_POST_DELAY=20` 注入第三项提交延迟。普通画布选择已配置节点后输入合成提示词生成；智能画布可双击空白、点“上传”创建空图片节点，再直接输入提示词生成，无需上传真实文件。登录信息仅保存在隔离副本 `fixture-credentials.json`。

`integration_security.py` 同样只在上述独立副本运行，须复制 `media_security.py`、`remote_media.py` 和两个 fixture 脚本。设置 `JUBAO_RETRY_FIXTURE=1` 后执行，完整应用在导入前禁止真实出站；通过 ASGI 传输验证成员权限、上传文档安全头、图片 Range、下载隔离、导出边界和密码撤销。该脚本不启动可访问的 HTTP 服务，结果保存在副本 `security-integration-result.json`。
