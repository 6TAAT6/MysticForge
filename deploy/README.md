# 巨豹工作台独立部署

目标服务器为 `xjh-near`（`admin@192.168.10.52:22`）。`18076` 同时提供工作台静态前端和 `/api/workflow/` 独立文字接口，文字接口使用 Python 3，文稿解析使用本任务独立 venv 和工具目录。真实画布另在 `18081` 运行独立容器。首次部署前核对端口；后续发布只更新本任务明确的服务和目录。

## 目录、服务与配置

- 工作台根目录：`/home/admin/services/tiangong-workbench/`。
- 公开前端：`releases/<版本>/`，当前版本链接为 `current`。
- 文字服务脚本：根目录下的 `serve.py`、`workflow_backend.py`、`workflow_index.py`、`workflow_longform.py`、`workflow_files.py`。
- 独立配置：`private/workflow.env`，权限 `0600`，由 `tiangong-workbench.service` 的 `EnvironmentFile` 加载。
- 规则：复制本项目 `docs/workflow-rules/` 到静态发布目录之外；以 `WORKFLOW_RULES_DIR` 指定服务器上的实际绝对路径。
- 用户级服务：`~/.config/systemd/user/tiangong-workbench.service`。
- 真实画布：`integrations/canvas-runtime/`，容器 `tiangong-canvas-runtime-candidate`，监听 `192.168.10.52:18081`，数据在该目录的 `state/`。
- 旧画布预览与智能体前端预览：`integrations/canvas/`、`integrations/hermes/`，服务分别为 `jubao-canvas-preview.service`（`18077`）、`jubao-hermes-preview.service`（`18079`）。

公开 release 只存放 `dist/` 的构建输出。规则、服务脚本、源稿、截图、访问资料、环境文件、密钥和数据库均不得放入公开目录。访问入口和独立登录资料见本机 [.local/访问资料.txt](../.local/访问资料.txt)，不应上传到公开目录或写入命令输出。

模型环境字段为 `WORKFLOW_API_KEY`、`WORKFLOW_BASE_URL`、`WORKFLOW_MODEL`、`WORKFLOW_API_MODE`、`WORKFLOW_RULES_DIR`。模式支持 `codex_responses` 和 `chat_completions`。本副本按用户要求配置 `WORKFLOW_DIRECT_ACCESS=1`、`WORKFLOW_DAILY_LIMIT=0`，自动建立会话且不设每日次数上限。兼容的访问码模式需要至少 12 字符的 `WORKFLOW_ACCESS_CODE`，自动进入模式不要求填写。模型凭据只由服务端读取。完整字段和接口合同见 [workflow-backend.md](../docs/workflow-backend.md)。不要复制正式工具的整份环境、账号、会话或数据库。

文稿解析运行于 `integrations/document-python/venv/bin/python`，依赖锁为 `scripts/requirements-documents.txt`；`WORKFLOW_DOCUMENT_TOOLS_DIR` 指向 `integrations/document-tools`，二进制仅解包到副本，不修改系统安装。服务内存保护为 3 GiB，文件解析子进程另有资源保护。

## 构建与本地核对

```sh
npm ci --ignore-scripts
npm test
python3 -m unittest discover -s tests -p 'test_workflow*.py' -v
npm run build
python3 scripts/serve.py --bind 127.0.0.1 --port 18076 --directory dist
```

未加载独立模型环境时，页面可以预览，生成服务返回未配置。环境由部署方从受限配置注入，不在命令参数或终端日志中填写凭据。页面使用 hash 路由，例如 `/#/projects`；静态服务不会把不存在的路径回退到首页。

## 发布步骤

以下为操作说明，修改本文件不代表已经发布。使用现有 SSH key，不在命令中填写服务器密码。

1. 记录当前 `current` 目标、服务单元、五个 Python 脚本、规则目录和独立环境配置的版本。将需要回滚的副本存到不公开且仅管理员可读的备份目录；环境备份保持 `0600`。有活跃生成任务时先等待结束并确认结果已在浏览器保存。
2. 在本机完成构建与相应测试，用唯一 release 上传前端；不要覆盖旧版本目录。

```sh
release_id="$(date +%Y%m%d-%H%M%S)"
ssh xjh-near "mkdir -p /home/admin/services/tiangong-workbench/releases/$release_id"
rsync -a dist/ "xjh-near:/home/admin/services/tiangong-workbench/releases/$release_id/"
```

3. 将本次五个 Python 脚本与规则副本暂存到独立候选目录，逐项核对 SHA-256，并确认规则清单完整。核对服务单元和 `WORKFLOW_RULES_DIR` 指向本次匹配的规则；模型环境沿用已经授权的独立配置，不通过发布脚本输出其内容。
4. 确认本任务文字服务没有活动任务后，替换根目录下对应脚本，并在需要时更新规则路径及服务单元。规则和后端的回滚版本应与前端一起保留，不能只备份 `dist/`。
5. 记录旧链接后，原子切换 `current`，重启本任务文字服务。`current.next` 若已存在，先核对其来源，不覆盖未知文件。

```sh
ssh xjh-near "ln -s releases/$release_id /home/admin/services/tiangong-workbench/current.next && mv -T /home/admin/services/tiangong-workbench/current.next /home/admin/services/tiangong-workbench/current"
ssh xjh-near 'systemctl --user daemon-reload && systemctl --user restart tiangong-workbench.service'
```

首次安装还需放置 `deploy/tiangong-workbench.service` 到用户级单元目录，并执行 `systemctl --user enable tiangong-workbench.service`。服务启动时固定前端版本目录，切换链接后必须重启。重启会清除文字服务内存中的会话、任务和每日计数；不要把“刷新页面继续查询”解释为支持服务器重启恢复任务。

## 上线核对

```sh
ssh xjh-near 'systemctl --user is-active tiangong-workbench.service'
ssh xjh-near 'readlink /home/admin/services/tiangong-workbench/current'
curl --fail --head http://192.168.10.52:18076/
curl --fail http://192.168.10.52:18076/api/workflow/status
curl --path-as-is -i http://192.168.10.52:18076/.env
curl --path-as-is -i http://192.168.10.52:18076/assets/../index.html
```

首页应为 `200`；配置完成时状态接口为 `enabled:true`、`directAccess:true`，无会话 GET 的 `authenticated` 为 `false`，GET 不建立会话；隐藏文件和越界路径应为 `404`。浏览器进入工具后自动同源 POST `/api/workflow/session`，应直接显示服务就绪且不弹访问码。核对导入、章节选择、七阶段导航、保存状态、TXT 文本稿及 JSON 评分/质检报告导出，以及失效任务处理。按授权执行真实生成时，记录实际模型结果、质检结论与人工确认状态；HTTP `200`、结构校验和生成成功不能代替稿件质量验收。

七阶段为原文拆章、故事梗概、人物小传、分集大纲、最终剧本、剧本评分、剧本质检。评分使用原五维 10 分制；质检材料不完整、非 `pass` 或仍有 P0/P1 时不得确认完成。当前仅章节索引调用原脚本，文字稿未接入原 `cast/outline/script` 完整结构化管道及全部原生质量门。

工作台项目与稿件分别保存在浏览器 localStorage、IndexedDB；服务端已完成任务最多保留 24 小时且受数量上限约束。浏览器关闭、会话过期、服务重启和清理站点数据分别影响不同状态，交付时应明确告知使用者保留原著并及时下载需要保留的稿件。刷新恢复查询只在原会话和服务端任务均有效时成立。

## 回滚与停止

工作台回滚先确认没有活动任务，将 `current` 原子切回此前记录的 release，同时恢复与该版本匹配的五个 Python 脚本、规则和必要的服务配置，再重启 `tiangong-workbench.service`。重新检查链接、运行态、状态接口和浏览器页面。保留现有浏览器资料与独立运行数据，不用旧备份覆盖新稿件。

真实画布的回滚独立进行：当前使用 `tiangong-canvas-runtime:20261023-r5-embedded`，上一版容器 `tiangong-canvas-runtime-r4-rollback` 已停止保留。操作前先核对任务空闲和 `state/` 数据，按 [画布运行说明](../docs/canvas-runtime.md) 记录的镜像、挂载和回执恢复；不要同时启动两个写入同一数据目录的容器。

如需停止本任务，分别明确选择目标：

```sh
systemctl --user stop tiangong-workbench.service
systemctl --user stop jubao-canvas-preview.service jubao-hermes-preview.service
docker stop tiangong-canvas-runtime-candidate
```

这些命令不是发布必需步骤。停止旧画布预览会清空其内存演示节点；真实画布 `state/` 保留时，容器停止不会删除其持久资料。不要执行全局 Docker 清理，不停止或更改正式工具及其他现有服务。

## 公开文件与访问边界

静态根目录仅开放首页、明确图标和 `manifest.webmanifest`；其他资源需位于 `assets/` 或 `reference/`，并符合扩展名白名单。禁止目录列表、隐藏文件、路径穿越、多重编码、符号链接及源码、环境和数据文件。只有 `/api/workflow/` 接收已定义的接口请求；所有 POST 要求同源 `Origin`，需要独立会话的操作另行鉴权。

静态响应设置 `nosniff`、`X-Frame-Options: DENY`、`frame-ancestors 'none'` 和 `Referrer-Policy: no-referrer`。HTML 不缓存，带构建哈希的资源使用一年不可变缓存；接口与错误不缓存。当前只按内网 HTTP 使用；公网入口不属于本次部署。

## 已有记录

2026-10-23 当前工作台为 `20261023-r6-ui2`，仅发布分集标题识别、围栏边界和标题编辑修复。28 个静态文件哈希一致，五个后端脚本、服务单元与模型环境哈希保持原值。发布前两次空闲检查均为单线程，已保存的浏览器稿件在刷新后保留。前端 73 项、独立标题回归 12 项通过。静态回滚版本为 `20261023-r6-ui1`，备份记录在 `backups/before-r6-ui2-20261023/`；见 [r6-ui2 回执](../docs/deployment-r6-ui2-receipt.json)。

2026-10-23 工作台 `20261023-r6-ui1` 已发布，Python 后端保持 r6，33 个前端/后端部署文件核对一致。文稿服务改用 `integrations/document-python/venv/bin/python`，`MemoryMax=3G`，独立文稿二进制目录通过 env 指定。r6 备份 `backups/before-r6-20261023/` 可恢复原系统 Python/512 MiB 单元与旧环境；布局版本备份 `backups/before-r6-ui1-20261023/` 用于回到 r6。回执见 [r6](../docs/deployment-r6-receipt.json) 和 [r6-ui1](../docs/deployment-r6-ui1-receipt.json)。

画布当前 `20261023-r5-embedded` 固定镜像 `sha256:fa3d85d415d3e72775c5658490d54152ab2339e426436b73434c862c5b624664`，上一版 `tiangong-canvas-runtime-r4-rollback` 停止保留。完整数据备份位于 `integrations/canvas-runtime/rollbacks/20261023-r4-to-r5/state.tar.gz`。切换脚本 [canvas-upgrade-embedded.py](canvas-upgrade-embedded.py) 在失败时先停止候选，保留失败数据，再校验并恢复备份后启动旧容器；不能在后续已有新创作时直接执行这种切换期回滚。

2026-10-23 工作台 `20261023-r5` 已发布，28 个前端与后端部署文件哈希一致。切换前两次确认线程数为 1，旧脚本、环境和链接记录位于 `backups/before-r5-20261023/`。仅将副本配置改为 `WORKFLOW_DIRECT_ACCESS=1` 和 `WORKFLOW_DAILY_LIMIT=0`。页面已实际完成自动连接、三章索引和一次真实评分，无需访问码；评分 `7.7/10` 是测试片段的模型结果。详见 [r5 回执](../docs/deployment-r5-receipt.json)。回滚 r4 时需同时恢复备份中的 `workflow.env` 和五个 Python 脚本，再切回旧 release。

同日画布 `20261023-r4-direct-entry` 已完成切换，固定镜像 ID 为 `sha256:85a96a30ee3bdde32634c1cbcfee23fe514c6c12b22de40d45619f973fe1bb98`。切换前两次稳定空闲扫描、完整 state 备份及备份后复扫通过；旧会话、配置、图片和画布内容均保留。旧容器为 `tiangong-canvas-runtime-r3-rollback`，备份为 `integrations/canvas-runtime/rollbacks/20261023-r3-to-r4/`。无 Cookie 首次进入无需登录，自动使用普通创作者，管理员维护仍走原权限。详见 [画布 r4 回执](../docs/canvas-r4-direct-entry-receipt.json)。

2026-10-23 复查修复发布最终工作台 `20261023-r4`，上一版 `r3` 及 `backups/before-r4-20261023/` 保留；`r3` 是功能修复，`r4` 补齐弹窗内保存错误。两个版本后端完全一致，规则和私有模型环境未修改。画布独立切换到 `20261023-r3-projects`，完整数据备份在 `integrations/canvas-runtime/rollbacks/20261023-r2-to-r3/`。实际发布、空闲检查和浏览器结果见 [工作台最终回执](../docs/deployment-r4-receipt.json) 与 [画布回执](../docs/canvas-r3-receipt.json)。

2026-10-23 已将 `current` 切换至 `releases/20261023-r2`。本轮 275 个发布文件哈希一致，主站登录、索引、真实梗概、TXT 下载和画布入口均已浏览器验证；候选 `18082` 服务已停止。发布回执见 [deployment-r2-receipt.json](../docs/deployment-r2-receipt.json)，真实流程证据见 [workflow-generation-receipt.json](../docs/workflow-generation-receipt.json)。本轮切换前的旧 `serve.py` 和 unit 保留在 `backups/before-r2-20261023/`，旧静态 release 保留为 `releases/20261023-r1`；回滚至首版时恢复这两份旧文件并切回旧链接即可，独立画布数据不参与该回滚。

首版 `20261023-r1` 的前端和预览回执保存在 [deployment-receipt.json](../docs/deployment-receipt.json)，该回执不覆盖后来新增的文字生成。独立画布真实生图、隔离存储和修复镜像核对见 [canvas-runtime.md](../docs/canvas-runtime.md)、[canvas-generation-receipt.json](../docs/canvas-generation-receipt.json)。本轮文字流的真实评分为 `8.2/10`，质检为 `revise`，仍有 1 项 P1 和 2 项 P2；不要将本轮生成结果写为全部业务通过。新版发布时间和实际 release 以最终发布回执及运行核对为准。
