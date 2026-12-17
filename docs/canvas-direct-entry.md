# 独立画布默认成员自动进入

主流程已于 `2026-10-23 12:17:18 +08:00` 将 `18081` 切换为 r4 默认成员自动进入版本，实际回执为 `docs/canvas-r4-direct-entry-receipt.json`。服务为 `running / healthy`，HTTP 验证确认新会话可自动进入已有画布并取得 `member` 权限，管理访问返回 `403`。本文件同时保留构建测试证据；浏览器交互验收由主流程单独记录。

## 已发布版本

- 标签：`tiangong-canvas-runtime:20261023-r4-direct-entry`。
- 固定镜像 ID：`sha256:85a96a30ee3bdde32634c1cbcfee23fe514c6c12b22de40d45619f973fe1bb98`。
- 基础镜像 ID：`sha256:2028d46f8d81064ca693bcbae99abc7bf83bbbaaf67072b694c9bf7c1c293cf0`，每次构建前核对 r3 标签仍指向该镜像。
- 构建目录：`xjh-near:/home/admin/services/tiangong-workbench/integrations/canvas-runtime/builds/20261023-r4-direct-entry`。
- Dockerfile：`integrations/canvas/runtime/Dockerfile.direct-entry`，仅复制 `runtime_entry.py` 与 `test_runtime.py`，无网络构建，不安装新依赖。
- `runtime_entry.py` SHA-256：`ff51f05258348e9a32b7bbebe058530175025889906f2c5c453c30058ee1cbac`。
- `test_runtime.py` SHA-256：`2448bbd7627ac1356fd80d8c6520c81825d9564f3e9bd4021be4e10fea2e042a`。
- `main.py` 保持 r3 的 `8dbf1dbef710a21d54aa055c630791cb820001d41f943d4431fbdaaefa172bec`，本轮没有修改业务源码。

以上三个镜像内文件与本地文件逐一核对一致。初始构建后补入重复 `next` 防护和对应测试，实际发布使用上述最终固定 ID。

## 行为与边界

匿名访问首页、已有画布或工作台项目桥接页时，原认证中间件仍先跳到 `/login?next=...`。新的默认 `/login` 为固定 `canvas-creator` 签发原格式 Cookie，然后继续到原页面，全程无需展示登录表单。固定账号必须存在、明确 `enabled=true` 且角色严格等于 `member`；否则返回 `503`。账号存储读取失败原样返回 `503`，不会创建替代账号。

有效已有 Cookie 保持原账号，包括管理员，不刷新 Cookie、不降级、不切换 owner。新默认浏览器共用既有创作者账号及其画布；现有账号 ID、认证密钥、画布、工作台绑定和模型配置不迁移。普通 API 仍需要 Cookie，原管理权限和 WebSocket 认证继续生效。

`/login?admin=1` 显示原密码登录表单，原 `POST /api/auth/login` 验证保持不变。Cookie 使用独立名称 `tiangong_canvas_session`，HttpOnly、SameSite=Lax、Path=/、原 7 天有效期，HTTPS 请求带 Secure。令牌仅通过 Cookie 传递，不放入 URL 或页面正文。

自动入口和工作台桥接页拒绝浏览器标记的跨站导航；工作台同站不同端口跳转仍可用。`next` 只允许 `/`、`/workbench/project.html` 和已存在的静态 HTML 精确路径，排除登录页；拒绝外站、API、控制字符、反斜杠、路径编码和归一化绕过、片段及重复 `next`。重复参数在默认入口、已有会话和管理员入口中均先行拒绝。原桥接页同源 POST、项目分离、幂等和恢复逻辑保持有效。

## 验证证据

新增功能先在旧 r3 镜像运行：23 项测试出现 48 项断言失败及 2 项因缺少自动会话导致的错误，日志为 `integrations/canvas/runtime/direct-entry-red.log`。实现后 23 项全部通过。随后针对重复 `next` 补定向测试，先复现 `303 != 400`，日志为 `direct-entry-duplicate-next-red.log`，再补拒绝逻辑与 8 种组合覆盖。

最终固定镜像在 `--network none`、全新 `/app/data` tmpfs 内执行真实应用测试，23/23 通过，6.152 秒；完整日志为 `integrations/canvas/runtime/direct-entry-image-tests.log`。测试容器未挂载现有 state。覆盖首次直入、旧画布逐字节保留、深链与中文项目名、Cookie 属性、管理员会话、密码维护入口、缺失/禁用/异常角色账号、损坏存储、跳转及跨站防护，并保留 r3 的 14 项项目关联与故障恢复回归。测试日志有 FastAPI 对现有 httpx 测试客户端的弃用提示，不影响通过结果，本轮未更改依赖。

构建交接时的历史只读复核确认原容器 `e4a6e002ceb3bf38f34715f5d6ce055467c601744ea68268b6525be3071e9d6c` 运行 r3 且 `running / healthy`。构建代理只构建和测试，没有自行切换或调用模型；后续切换由主流程完成。

## 实际切换结果

实际回执记录新容器为 `f8755f14d2e8bbefc83f6ede2033c507954c5f9eec0736562cfbb5a7a7152f4a`，旧版本保留为 `tiangong-canvas-runtime-r3-rollback`。切换前完成 3 次空闲扫描：队列均为 0、已有生成任务已成功、出站连接为 0。完整备份位于 `/home/admin/services/tiangong-workbench/integrations/canvas-runtime/rollbacks/20261023-r3-to-r4`，归档 SHA-256 为 `c2e80db17762de9e98fe4b40689925ae8c08a64fd22a7dea1cde799c6f5c1393`。

切换后旧会话仍有效，受保护文件、挂载和网络不变，3 张已有画布均保留；原画布仍有 2 节点，另外 2 张项目画布为空。6 个供应商完整响应保持一致，原生成 PNG 仍可解码为 1254×1254，SHA-256 仍为 `12b53e8c734ae4dcbeda89bbb18ddabf3ca8f9a5d33b602af160b819b0df9293`。

HTTP 验证的新匿名会话最终进入 `/static/canvas.html?id=9880afc51eb9422aa38fcdfaaf58512f`，身份为 `member`；管理访问为 `403`，仅 GET 桥接页不创建画布。此次没有调用模型，没有修改正式工具或 `18077`。这些结果证明本次服务切换和所列接口、文件检查通过，不替代全部画布功能或后续浏览器交互验收。
