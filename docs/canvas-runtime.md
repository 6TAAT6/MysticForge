# 独立画布运行版

当前独立画布为 `20261023-r7`，发布回执时间为 `2026-10-23 10:25:11 UTC`，入口为 `http://192.168.10.52:18081/`，容器健康状态为 `healthy`。本次基于 r6 只更新 `static/gpt-chat.html`、`static/css/canvas.css`、`static/canvas.html` 三个静态文件；62 个受保护业务文件、既有会话、挂载和网络保持不变。工作台 `18076` 仍为 r8，智能体 `18085` 未随画布更新重启。见 [r7 发布回执](canvas-r7-receipt.json)。

文字节点默认加宽、紧凑输入区和窄屏布局沿用 r6；r7 进一步按视口高度约束选中文字的阅读区，正文保留内部滚动。普通聊天仅在 `custom-api-6 / gpt-6-astra` 组合直接使用既有非流式 `/api/chat`，其他供应商、模型及模式保持原路径，没有失败后回退或自动重发，工作台四个创作阶段的流式输出不受影响。发布后已完成实际布局、内嵌返回及一次聊天回复和历史恢复验证，证据见 [r7 浏览器回执](canvas-r7-browser-receipt.json) 与 [布局及兼容说明](canvas-layout-r7.md)。

浏览器实测 `1280×720` 时阅读区 `420×280`、输入区 `420×120`、底部约 `644.67`；`805×845` 时阅读区 `420×360`、输入区 `420×120`、底部约 `724.67`，两种视口均无横向溢出且输入完整可见。正文可滚到末尾，内嵌显示就绪并可返回工作台。一次合成聊天先显示“正在回复…”，随后收到“已收到，可以开始创作。”，刷新后从历史重开成功。本次没有重新生图；单次回复成功不代表供应商长期稳定。

CUA 对 iframe 点击报目标不可用，因此节点选择和滚动在同一副本原页完成，聊天在相同 `embed=agent` 助手页发送；内嵌渲染、就绪和父页返回均实际验证，不能声称全部操作都由 iframe 内点击完成。

原 `18077` 前端预览保留，正式画布 `192.168.10.45:3000` 不在本次部署范围。初次副本真实图片生成、r4 自动入口及 r5 内嵌接入均作为历史记录保留在下方，不代表 r7 已重新完成全部业务验收。

## 运行位置

- 服务器根目录：`/home/admin/services/tiangong-workbench/integrations/canvas-runtime`。
- 容器：`tiangong-canvas-runtime-candidate`。
- 当前发布版本：`20261023-r7`。
- 当前镜像 ID：`sha256:388925575ad7caef80474835e72bbdbe4a61440ed402396b03adf7105ccf98f8`。
- 当前容器 ID：`57492bbcc4d1fb825e4d0b34ae2f589a8572c4d65bdf23bf3098845a07620d00`。
- 对外监听：仅 `192.168.10.52:18081`，映射容器 `3000`。
- 独立 Docker 网络：`tiangong-canvas-candidate-net`，未使用宿主网络或其他业务网络。
- 容器用户：`canvas`，UID/GID `1001`，对应服务器 `admin` 的文件归属。
- 资源：2 CPU、4 GiB 内存、256 个 PID 上限、移除 capabilities、`no-new-privileges`、独立临时目录。
- 自启动：容器 `unless-stopped`；健康检查读取本容器 `/healthz`。

持久化文件全部位于该根目录的 `state/` 内：`data/`、`API/`、`assets/`、`output/`、`history.json` 和 `global_config.json`。容器没有挂载正式画布、正式智能体或其他现有项目的目录。

r7 切换前备份位于 `rollbacks/20261023-r6-to-r7/`，回滚容器为 `tiangong-canvas-runtime-r6-rollback`。切换前完成自然空闲扫描，发布过程未调用模型；109 个源码文件核对无差异。候选镜像在无网络、未挂载生产状态的环境通过 26 项运行测试和 3 项聊天测试。发布与隔离检查、后续一次浏览器聊天调用分别记录，浏览器结果见 [r7 回执](canvas-r7-browser-receipt.json)。

## 源码来源和适配

第一次的本地工作区副本仍保留于 `integrations/canvas/source/`。后续核对发现其 `main.py` 与线上正在运行的文件不同，因此本次真实接入采用另一个明确的运行源码副本：

- 只读来源：`server45:/home/zimmo/apps/jubao-canvas-2`。
- 本地目录：`integrations/canvas/runtime-source/`。
- 来源清单：`integrations/canvas/runtime-source-manifest.json`。
- 按白名单复制 109 个运行文件，包含主程序、依赖模块、静态编辑器、字体和内置工作流。没有递归复制整个正式目录。
- 正式 `main.py` SHA-256：`6b46c14dc4fd346f69a95c9aa257168f96f2829fd6dfc78300105d607d38add7`。
- 正式画布 JS SHA-256：`c47c1f64ebaf3b0170d17e2203d2055baedce39d648cee49dffabd5fce7767fa`。

r2 及之前的业务源码保持原样；额外入口位于 `integrations/canvas/runtime/runtime_entry.py`，初始化新的副本账号、使用独立会话 Cookie `tiangong_canvas_session`、限制跨来源写入，并将首页直接跳到该账号自己的无限画布。没有复制正式密码哈希。第一次进入时创建一张空白画布，后续进入复用自己的最近画布。r3 及此前默认要求原密码登录；r4 起启用自动成员入口并沿用至当前，其 API 权限检查仍由原认证中间件执行。

## r2 至 r6 历史发布记录

Python 依赖最初按正式运行环境构建，随后仅在副本中将 Pillow 升级为 `13.0.0` 修复审计发现的漏洞，其余依赖保持不变。当前完整解析结果冻结于 `runtime/requirements.lock.txt`，初始版本另保留于 `runtime/requirements.r1.lock.txt`。镜像使用官方 ECR Python 3.12 镜像并固定摘要。因为当前服务器无法连接 Docker Hub 与 Debian 默认源，构建只在新镜像内部使用官方 ECR 和清华 HTTPS Debian 镜像；未更改宿主机、其他容器或全局 Docker 配置。

初次依赖审计报告 Pillow `12.3.0` 存在 35 项已知漏洞；其余锁定依赖未报告漏洞。原始日志保存在 `integrations/canvas/runtime/dependency-audit.log`。Pillow 用于解析图片，属于副本可到达的代码路径，因此完成了图片库升级，没有改变供应商、模型或业务源码。

修复镜像 `tiangong-canvas-runtime:20261023-r2-pillow13` 的无网络鉴权／首页测试 3/3 通过；已生成原图成功解码，并验证 EXIF 归一化、256×256 缩略图以及 PNG/JPEG/WebP 编解码；修复锁文件的 `pip-audit` 返回 `No known vulnerabilities found`，日志位于 `runtime/dependency-audit-r2.log`。

随后按主流程授权，仅将本任务创建的画布副本切换到已验证修复镜像。切换前两次检查确认队列为零，唯一已登记生成任务处于 `succeeded`。切换后旧副本登录会话仍有效、首页正常进入无限画布、主线程新增的一个图片节点保留；账号、认证密钥、模型配置、初始化凭据和已生成台灯文件哈希全部不变，模型目录完整响应一致。旧容器保留为停止状态的 `tiangong-canvas-runtime-r1-rollback`；其 inspect、镜像 ID、文件哈希和空闲扫描记录存于服务器 `rollbacks/20261023-r1-to-r2/`，权限 `600`。切换回执为本地 `integrations/canvas/runtime/pillow-upgrade-receipt.json`。没有重复调用模型。

2026-10-23 11:42:59 +08:00 已将本副本切换为 `20261023-r3-projects`，修复不同工作台画布项目误打开同一最近画布的问题。`runtime-source/main.py` 只在原画布构造器增加服务端可选的工作台项目标记，并在首次落盘前写入；其余业务源码、依赖和模型不变，正式来源仍与 109 文件快照全部一致。`runtime_entry.py` 以已登录账号和工作台项目 ID 持久关联独立画布，严格检查真实画布 ID、所属账号和项目标记；首次进入老工作台项目也建立新空图，不认领已有画布。关联写入使用文件锁及原子替换；损坏、错绑或已删除画布明确拒绝。

切换前实际完成 2 次空闲扫描并完整备份 `state/`，保留停止的 `tiangong-canvas-runtime-r2-rollback`。新镜像 14 项无网络真实应用测试通过；切换后健康、旧会话、原两节点文件哈希、6 供应商完整响应与原生成图解码／哈希均通过，未调用模型。实际回执见 `docs/canvas-r3-receipt.json`，实现和回滚说明见 `docs/canvas-project-binding.md`。维护脚本随后补充“备份完成后再扫描”及固定镜像 ID 启动，未重新执行；回执保留当次实际 2 次扫描。

后续 r4 仅替换独立适配层和测试文件，沿用 r3 的 `main.py`、项目绑定与模型配置。最终镜像 23 项无网络真实应用回归全部通过。实际切换前完成 3 次空闲扫描并完整备份，旧 r3 保留为 `tiangong-canvas-runtime-r3-rollback`，备份目录为 `rollbacks/20261023-r3-to-r4/`。切换后旧会话、受保护文件、3 张画布、6 个供应商完整响应、挂载和网络均保持，原生成图片再次解码及哈希检查通过。匿名 HTTP 会话自动进入原两节点画布，权限为 `member`，管理访问返回 `403`；GET 桥接页没有创建画布。详细证据见 `docs/canvas-r4-direct-entry-receipt.json`。此次未调用模型、未修改正式工具或 `18077`。

r4 实际切换时间为 `2026-10-23 12:17:18 +08:00`，当时服务为 `running / healthy`，镜像标签 `tiangong-canvas-runtime:20261023-r4-direct-entry`，镜像 ID 为 `sha256:85a96a30ee3bdde32634c1cbcfee23fe514c6c12b22de40d45619f973fe1bb98`，容器 ID 为 `f8755f14d2e8bbefc83f6ede2033c507954c5f9eec0736562cfbb5a7a7152f4a`。该历史版本只覆盖独立适配层 `GET /login`：新浏览器无需填写账号，使用现有且明确启用的 `canvas-creator` 普通成员签发原格式会话；有效会话保持原账号和权限。管理员维护入口 `/login?admin=1` 仍需原密码。实现见 [自动入口说明](canvas-direct-entry.md)，切换回执见 [r4 历史回执](canvas-r4-direct-entry-receipt.json)。

r5 内嵌版于 `2026-10-23 14:10:31 +08:00` 发布，镜像为 `tiangong-canvas-runtime:20261023-r5-embedded`。它保留自动成员入口和项目独立画布，允许工作台来源 `http://192.168.10.52:18076` 内嵌，提供保存确认后返回。26 项无网络运行测试通过；旧会话、受保护文件、6 个供应商响应、挂载和网络保持不变，未调用模型。该历史镜像 ID 为 `sha256:fa3d85d415d3e72775c5658490d54152ab2339e426436b73434c862c5b624664`，容器 ID 为 `50eab38646fcb06befd0dd0664830f36b1ddeaca6980dec1f0506b47ad08ef1c`。见 [r5 内嵌回执](canvas-r5-embedded-receipt.json)。

r6 布局与错误处理版于 `2026-10-23 10:10:22 UTC` 发布，扩大默认文字节点并缩小输入区，取消窄屏 900 像素硬撑；聊天流内供应商错误使用安全分类文案，不伪造助手正文。57 个受保护业务文件、原会话、挂载和网络保持不变，109 文件核对无差异，发布过程未调用模型。其镜像 ID 为 `sha256:c3ab899c6ead968f04feec039bcd3674e78f6ed876f71c4f06c2a7c214cd1798`，已由 r7 替代并保留回滚。见 [r6 历史发布回执](canvas-r6-receipt.json)。

## 模型和账号隔离

只迁移了当前供应商配置和当前供应商引用的 4 个模型凭据字段。供应商共 6 个，其顺序、地址、协议、启用状态、首选标记和图片／文本／视频模型列表经副本接口逐项比对一致。

- `custom-api-9`：GPT Image，当前默认图片模型为 `gpt-image-2.5-sunburst`，另有 `gpt-image-2`。
- `custom-api-6`：GPT 文本模型。
- `gemini-direct`：`gemini-3.1-flash-image`。
- `custom-api`：`midjourney`。
- `runninghub` 和 `volcengine`：保留原配置；来源当前没有相应凭据，不宣称已接通。

正式用户、账号、密码哈希、会话、项目、画布、生成记录、上传素材和图片结果均未复制。副本新建管理员与创作者账号，分别使用随机密码。密码只存放在服务器 `state/private/bootstrap.json`，模型凭据只存放在 `state/API/.env`；两者均为 `600`。模型密钥不进入代码、镜像或聊天输出。用于主线程浏览器正常登录的创作者凭据另按要求写入本机 `.local/canvas-access.json`，权限 `600`，该目录已被主项目 `.gitignore` 排除。

r4 起沿用的免登录模式会使新浏览器共用上述既有创作者账号及其画布，不创建每访客账号，也不自动获得管理权限。固定创作者缺失、停用或角色不再是 `member` 时入口返回 `503`，不会选择其他账号。没有 Cookie 的 API 请求仍返回 `401`；管理接口仍按原权限返回 `403`。Cookie 使用 HttpOnly、SameSite=Lax、Path=/、原 7 天有效期，HTTPS 请求带 Secure；已有有效 Cookie 不刷新。页面入口拒绝跨站导航，返回地址仅允许现有站内页面精确路径；外站、登录循环、路径编码绕过和重复 `next` 均被拒绝。

`deploy/canvas-export-models.py` 和 `deploy/canvas-import-models.py` 仅用于受控 SSH 管道迁移配置；不要单独运行导出脚本并显示其 stdout。导入脚本拒绝覆盖已有 `state/`，启动脚本拒绝替换同名现有容器。

## 初次接入与 r2 历史验证

r2 阶段只读复核时间为 `2026-10-23 11:10:07 +08:00`：`18081` 容器为 `running / healthy`，`/healthz` 返回 `200`，当时镜像为上述 Pillow 13 修复版；7 个持久化挂载全部来自独立 `state/`，仅绑定 `192.168.10.52:18081` 并使用独立网络。6 个供应商与上述图片模型仍存在，供应商配置和模型凭据文件哈希与切换前记录一致，凭据文件权限仍为 `600`。同次只读复核正式画布服务为 `active`，白名单 109 个源码文件与复制快照全部一致；证据更新于 `integrations/canvas/runtime-formal-readonly-check.json`。本次复核没有调用模型、修改或重启容器。

无网络临时容器测试先出现预期失败，再完成适配，3/3 通过：

1. 未登录请求仍被拒绝，首页进入正常登录流程。
2. 独立创作者正常登录后直接进入无限画布；重复进入不重复建图；普通创作者不能修改模型配置。
3. 已登录用户的跨站写入返回 `403`。

初始候选服务额外验证了：HTTP 登录与 Cookie、真实画布 HTML、模型目录、模型定义不变、完整密钥不向普通接口返回、编辑节点实际写入独立磁盘、验收完成后恢复空白。健康状态已观察到 `healthy`。这部分没有调用模型。

用户随后明确授权一次真实小图验收。仅提交一个任务，使用源画布新增图片节点的默认供应商和模型：

- 模型：`custom-api-9 / gpt-image-2.5-sunburst`。
- 提示词：“纯白背景，一盏简洁的绿色台灯，产品静物摄影，无文字”。
- 请求：1 张、`1024x1024`（界面最小 1K 档）、`quality=low`。
- 结果：18.5 秒完成，真实下载 PNG，1,104,425 字节；magic、Pillow 完整解码和 SHA-256 检查通过。
- 实际尺寸：`1254×1254`。供应商没有严格返回请求尺寸，原图保留，未重采样。
- SHA-256：`12b53e8c734ae4dcbeda89bbb18ddabf3ca8f9a5d33b602af160b819b0df9293`。
- 回执：`docs/canvas-generation-receipt.json`。
- 本机图片：`integrations/canvas/artifacts/canvas-generated-lamp.png`。

没有切换供应商或模型，没有另外提交第二个生成任务。验收图片未自动插入正在操作的画布，以免覆盖主线程的交互。

## 后续操作

当前已修复的副本可以直接作为工作台画布入口，保留 `18081` 即可，无需切换 `18077`。正式画布不在这套启动和回滚流程中。停止本副本只需针对 `tiangong-canvas-runtime-candidate` 操作，保留 `state/` 即保留副本自己的内容；不要执行全局 Docker 清理。

在 r3 发布阶段，主流程已完成工作台实际浏览器验收：项目甲与乙分别进入不同真实画布，重复打开甲仍保持原 ID；原画布刷新后仍有两节点和台灯。与 r2 完整备份逐字段比对，原画布只因打开时的 `touch` 更新了 `updated_at`，节点、连接和视口完全相同。磁盘映射核对及当时哈希记录在 `docs/canvas-r3-receipt.json` 的 `browser_verification` 中。r4 的切换与 HTTP 验证记录在其独立回执，浏览器交互证据另行记录。上述真实生成只证明单张请求经副本成功完成，不能替代全部模型、并发和每一种画布功能的业务验收。
