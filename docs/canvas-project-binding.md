# 工作台项目与真实画布关联修复

本文记录 r3 的历史发布：该修复已于 `2026-10-23 11:42:59 +08:00` 切换到 `18081`，发布镜像为 `20261023-r3-projects`。原 r2 容器停止保留，完整独立 state 已备份，实测回执为 `docs/canvas-r3-receipt.json`。

主流程已于 `2026-10-23 12:17:18 +08:00` 发布后续 r4 自动进入版本，保持本文的项目关联、所属账号、幂等与故障恢复逻辑。它只在默认登录入口使用现有 `canvas-creator` 普通成员会话；已有有效会话保留原账号，既有画布和关联文件不迁移、不改写。r4 实际切换回执为 `docs/canvas-r4-direct-entry-receipt.json`，实现及验证边界见 `docs/canvas-direct-entry.md`。本文后续步骤均为 r3 历史发布记录；r4 浏览器交互验收由主流程另行记录。

## 修复行为

首页“进入智能画布”继续打开账号最近的无限画布。工作台画布项目的两个“进入创作”入口改为打开 `/workbench/project.html?project_id=...&title=...`，沿用原登录与登录后返回地址。

桥接页显示工作台项目名称，再通过同源 `POST /api/workbench/project-canvas` 获取或建立关联。关联键由已登录账号 ID 与工作台项目 ID 共同构成，存于副本 `state/data/workbench-project-canvases.json`；请求不能提交 `owner_id`、真实画布 ID 或文件路径。POST 要求 `Origin` 与画布服务同源，GET 桥接页拒绝跨站导航；项目名称经过 HTML 转义，页面使用 CSP 和禁止嵌入响应头。

每个新项目或旧工作台项目首次打开时创建独立空白画布，以工作台项目名称作为初始画布标题。已有未关联画布不会被认领、移动、清空或改名。以后同一账号重复进入同一项目时打开同一个真实画布。更名工作台记录不会覆盖用户在画布中编辑的名称。

写入使用进程锁、文件锁、临时文件、`fsync` 和原子替换。独立副本 `runtime-source/main.py` 的原画布构造器仅增加一个服务端可选参数，在首次保存前写入工作台项目 ID；该参数不在公开创建接口模型中，以便中断或关联文件写入失败后恢复同一画布。正式来源源码保持不动。映射损坏返回 `503`；对应画布已删除、在回收站或所属账号不一致返回 `409`，不自动新建替代画布，也不删除旧文件。恢复回收站画布后，原关联继续有效。

## 已执行验证

- 原适配层运行新增测试时，6 项缺失功能测试失败。
- 修复后 14 项真实应用测试通过，日志为 `integrations/canvas/runtime/project-binding-tests.log`。测试运行在独立临时容器，`--network none`，只挂载测试代码，`/app/data` 使用新 tmpfs，没有挂载现有 state。
- 测试覆盖正常登录、未登录拒绝、严格 Origin、输入及 owner_id 拒绝、两项目与两账号隔离、并发幂等、旧两节点文件逐字节保留、回收站恢复、损坏映射拒写，以及映射写入失败后恢复。另补充错绑旧图／另一项目拒绝、首次保存失败无孤儿、首次落盘后中断不重复创建。
- 前端项目链接 2 项测试通过，TypeScript 类型检查通过。
- 上线前只读复核见 `docs/recheck-canvas-20261023.json`：现有画布 `9880afc51eb9422aa38fcdfaaf58512f` 有 2 个节点，文件 SHA-256 为 `db2cd13b87663cdb22fb87d89548d0f7265a466eb401d06543c50e0865716117`；该值只是复核时快照，切换时应重新取得并比较。原生图文件再次完整解码成功，哈希仍为 `12b53e8c734ae4dcbeda89bbb18ddabf3ca8f9a5d33b602af160b819b0df9293`。

没有调用模型，没有修改或重启正式工具；只切换了本任务的 `18081` 副本。

## 发布与回滚步骤

1. 核对当前 `tiangong-canvas-runtime:20261023-r2-pillow13` 镜像 ID 仍为 `sha256:0ec594d9e31d8ba4ee6ad2929071189e1bd0740bb918d84cc4aab54dcea7e57d`。上传 `runtime-source/main.py` 和 `runtime/` 下的 `runtime_entry.py`、`test_runtime.py`、`Dockerfile.project-binding` 到独立构建目录并保留这两级结构。已存在的测试暂存目录是 `/home/admin/services/tiangong-workbench/integrations/canvas-runtime/checks/20261023-project-binding-green/`，不要将其当作运行目录。
2. 以包含 `runtime-source/`、`runtime/` 的目录为构建上下文，执行 `docker build --network=none -f runtime/Dockerfile.project-binding -t tiangong-canvas-runtime:20261023-r3-projects .`。该层替换副本适配、测试文件和 `main.py` 的首次落盘标记补丁，不安装依赖、不修改正式来源。记录镜像 ID 后，用新镜像再次执行 `docker run --rm --network none --tmpfs /app/data:uid=1001,gid=1001,mode=0700 tiangong-canvas-runtime:20261023-r3-projects python /app/test_runtime.py`。
3. 切换前重新核对 `18081` 生成队列和当前任务空闲，备份该副本完整 state、容器 inspect、旧镜像 ID，并记录所有现有画布、账号、认证、模型配置和已生成图片哈希。备份放入非公开回滚目录，凭据及 inspect 权限使用 `600`。不要直接复用前次 r1→r2 切换脚本。
4. 仅停止本任务的 `tiangong-canvas-runtime-candidate`，保留并改名为唯一的 r2 回滚容器；使用现有 `deploy/canvas-start-candidate.py --image sha256:2028d46f8d81064ca693bcbae99abc7bf83bbbaaf67072b694c9bf7c1c293cf0` 创建相同端口、挂载和网络的新容器。不要同时运行两个写入同一 state 的容器。
5. 验证 running/healthy、旧登录会话、首页最近画布、旧两节点完整与文件哈希不变；新建两个工作台画布项目后验证各自名称、不同真实画布 ID、刷新及重复进入稳定。只创建空画布，不提交模型任务。随后发布包含 `src/canvas-links.ts` 与 `main.tsx` 入口改动的工作台构建，避免前端先上线而后端路径尚不存在。
6. 若新副本失败，停止新容器并恢复所保留 r2 容器与工作台旧前端版本；保留新建的关联文件及画布数据，不删除或回灌覆盖 state。旧版本不使用关联文件，但真实画布内容仍由原存储读取。

此次实际切换已经完成，回执保留了切换时的 2 次空闲扫描。维护脚本 `deploy/canvas-upgrade-project-binding.py` 随后增加备份完成后的最后一次空闲扫描，并改为固定镜像 ID 启动；这两项是后续保护，本轮没有再次运行脚本。主流程已完成浏览器验收：甲乙进入不同画布、重复甲保持同一 ID；原两节点及图片保留。原画布刷新后只更新 `updated_at`，与备份相比节点、连接、视口完全相同；详细磁盘比对见回执 `browser_verification`。
