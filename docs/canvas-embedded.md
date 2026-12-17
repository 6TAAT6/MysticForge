# 工作台内嵌画布

已发布独立画布 r5 与工作台 r6-ui2。画布容器 `50eab38646fcb06befd0dd0664830f36b1ddeaca6980dec1f0506b47ad08ef1c` 为 healthy；发布前完整备份、三次空闲核对通过，原配置、图片与画布哈希一致，见 [发布回执](canvas-r5-embedded-receipt.json)。

## 页面行为

首页画布入口进入工作台 `#/canvas`，外壳显示“返回工作台”；项目画布入口进入 `#/projects/:id/canvas`，外壳显示“返回项目”。页面地址可直接刷新恢复。不存在、已删除、类型不符或标识非法的项目不创建 iframe，提示返回项目列表。已经打开的画布保留当次入口上下文，其他标签页重命名或删除工作台项目不会直接卸载正在编辑的画布。

iframe 仅连接 `http://192.168.10.52:18081`，首页使用根入口，项目使用既有项目桥接页；不继承旧画布查询参数或任意返回地址。主工作台保留导航和显示，画布继续使用副本原有账号、项目关联和存储。首页“小说转剧本”卡显示为“剧本创作 / 小说·剧本·大纲转剧本”，项目 `workflow=novel` 兼容不变。

外壳返回按钮、嵌入画布原有返回按钮和工作台 hash 后退都经过同一保存确认。先让当前输入框失焦，再等待原 `saveCanvas()` 的完整保存队列、在途会话和元信息保存结束；失败返回原页面。等待时显示“正在保存…”，画布暂停输入以避免返回过程中继续新增编辑。内部等待上限 12 秒，外壳等待上限 15 秒；超时可重试，不报告保存成功。嵌入脚本未就绪时，画布暂不可编辑，但可直接返回，避免错误页困住使用者。刷新/关闭仍沿用画布原有未保存修改提示。

## 嵌入与消息限制

副本响应使用 `frame-ancestors http://192.168.10.52:18076`。仅原画布内的创作助手 `/static/gpt-chat.html` 额外允许 `'self'`，以兼容祖先链中的 `18081`；没有通配来源。桥接页原 `default-src`、nonce 脚本、连接来源和 `base-uri` 防护保留，冲突的 `X-Frame-Options: DENY` 由副本适配层移除。正式文件与副本原静态文件不改，通过独立响应适配插入小脚本。

Cookie 继续使用原 HttpOnly、SameSite=Lax、独立名称；工作台与副本同 scheme、同 host、不同 port，属于同站请求。没有放宽为第三方 Cookie。iframe 启用脚本、同源身份、表单、下载、弹窗和原未保存提示所需能力，不允许 iframe 自行导航顶层页面。

双方消息固定目标 origin，接收时同时核对 origin 与父窗口/实际 iframe `contentWindow`；保存结果还必须匹配当前请求 ID。协议只接受有限类型与精确字段，不接受 URL。独立打开画布时脚本直接退出，原返回行为保留。

## 冻结产物与验证

- 镜像标签：`tiangong-canvas-runtime:20261023-r5-embedded`。
- 固定镜像 ID：`sha256:fa3d85d415d3e72775c5658490d54152ab2339e426436b73434c862c5b624664`。
- 固定 r4 基础 ID：`sha256:85a96a30ee3bdde32634c1cbcfee23fe514c6c12b22de40d45619f973fe1bb98`。
- 构建目录：`xjh-near:/home/admin/services/tiangong-workbench/integrations/canvas-runtime/builds/20261023-r5-embedded`。
- 镜像内 `runtime_entry.py` SHA-256：`26e546234593a0e8cfe9d25f85cfb69e7429fa6a82a6e569df9fbf8a9c062750`。
- 镜像内 `test_runtime.py` SHA-256：`ceb1870c1473578a319680e3f48c0744bb9604f2c0ae2b1a88b8c390e47dd944`。
- `main.py` 保持原 r3/r4 SHA-256：`8dbf1dbef710a21d54aa055c630791cb820001d41f943d4431fbdaaefa172bec`。

先补测试再实现，旧版真实应用新增 3 项嵌入测试产生 2 失败和 1 错误，前端新增路由接口在旧版缺失而失败；对应日志为 `embedded-runtime-red.log`、`embedded-frontend-red.log`。最终镜像在无网络、新 tmpfs 数据目录内完成 26/26 真实应用测试，6.522 秒；未挂载现有 state。前端测试 50/50 通过，其中画布相关 10 项覆盖路由、来源、消息、保存成功/失败、在途等待、重复请求、超时恢复与独立打开行为。

日志位于 `integrations/canvas/runtime/embedded-image-tests.log`、`embedded-frontend-tests.log`、`embedded-frontend-build.log`。TypeScript 检查、生产构建、Python 编译和 `git diff --check` 均通过。构建期间其他代理仍在完善文字工作流，因此前端最终发布前由主流程统一重新构建。

浏览器已验证首页内嵌原两节点画布及返回工作台、项目甲独立绑定及刷新、通过画布内部返回键回到项目。嵌入页键盘菜单响应正常。浏览器自动化工具对 iframe 内直接点击/定位按键返回目标不可用，未完成嵌入后新增节点与创作助手交互验收；不将工具定位失败认定为页面故障。保存成功/失败、在途等待和超时由行为测试覆盖，本轮未重复生图。
