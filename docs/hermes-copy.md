# 剧本智能体副本说明

> 本文说明的是早期纯前端预览副本 `integrations/hermes/`（18079）。工作台实际内嵌的完整副本在 `integrations/hermes-runtime/`（18085），2026-10-29 已升级为正式版 v2.4.0，见 [智能体内嵌说明](agent-embedded.md)。

副本路径：`integrations/hermes/`。

来源是本机 `/Users/apple/Documents/ChatGPT/剧本 智能体 hermes` 当前源码，Git commit 为 `eb7e8620324b32424c06218f6a28094df2e921f8`，复制范围有 254 条脏状态记录（3 项修改、251 项未跟踪）。没有用 commit 冒充精确线上版本；线上版本一致性未验证。

复制了 188 个原始源码、类型声明与必要静态配置文件，原始来源哈希记录在 `integrations/hermes/provenance/source-manifest.json`。排除了 `.env`、密钥、账号、会话、数据库、上传与输出、运行态、依赖、虚拟环境及旧候选产物。

当前是可构建的独立前端预览，页面可切换原登录画面和原工作区空态。登录表单不接受输入，预览没有登录态，不自动连接创作后端，不启动模型、worker 或业务任务。原项目和正式服务均未改动。

运行命令：

```bash
cd integrations/hermes
npm ci --ignore-scripts
npm run build
python3 scripts/preview-server.py --host 192.168.10.52 --port 18079
```

端口由主任务实时核验后确定为 `18079`；此前备选 `18078` 已被服务器既有服务使用，因此没有占用它。

部署只需前端产物 `apps/drama-studio/dist/` 和 `scripts/preview-server.py`。服务仅从前端产物目录提供文件，不暴露源码或原业务运行目录。`/health` 返回 `mode=frontend-preview`、`backend=false`；`GET /studio/auth/me` 返回 `user=null`，其余业务接口和所有写入被拒绝。

副本已将 Vite 账号运行插件替换为纯前端构建配置，原配置存档于 `provenance`。独立依赖安装使用 `--ignore-scripts`，并将副本中的 `vite`、`vitest`、`streamdown` 更新到审计建议的修复版本；正式项目依赖没有改变。

此副本可继续迭代 UI；当前没有完成正式账号、项目资料、模型服务和生成流程接入，也没有把前端构建成功作为业务验收通过。
