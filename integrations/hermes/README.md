# 巨豹智能体独立前端副本

此目录是为天工工作台准备的独立源码副本。原项目和正式服务保持独立，副本未包含账号、会话、模型密钥、数据库、附件或历史稿件。

当前支持查看原有登录界面和工作区空态，并操作本地界面控件。登录表单仅展示，不能提交；没有启用创作服务、模型调用、worker 或真实业务处理。

## 构建与预览

在当前目录执行：

```bash
npm ci --ignore-scripts
npm run build
npm run test:preview
npm start
```

默认预览地址为 `http://127.0.0.1:18079/`。服务器部署可显式指定监听地址：

```bash
python3 scripts/preview-server.py --host 192.168.10.52 --port 18079
```

预览服务只读取 `apps/drama-studio/dist/`。`GET /studio/auth/me` 固定返回未登录状态；其他 `/studio/`、`/api/` 以及所有写入请求均被拒绝；没有转发目标和账号存储。

页面顶部可以切换“登录界面”和“工作区界面”。工作区不加载正式记录，也不自动连接任何后端；发送、上传、项目写入和模型管理均不代表功能已经接通。

## 来源和范围

来源本机项目：`/Users/apple/Documents/ChatGPT/剧本 智能体 hermes`。

来源 Git commit：`eb7e8620324b32424c06218f6a28094df2e921f8`。该目录存在未提交改动；`apps/drama-studio` 为未跟踪源码，因此不能只凭 commit 还原此副本，也不能声称它与线上正式版本完全一致。

复制了 `apps/drama-studio`、`apps/shared` 的相关源码，以及编译需要的 `capabilities.json` 和 `format-standard.md`。`provenance/source-manifest.json` 记录原始文件逐项 SHA-256；`provenance/source-status.txt` 记录复制范围的 Git 状态；`provenance/source.json` 记录复制时间和数量。

不包含 `.env*`、证书、私钥、运行态目录、会话、数据库、用户文件、`node_modules`、旧构建产物、虚拟环境、测试样本和庞大历史候选。

## 副本中的改动

- `vite.config.ts` 仅加载 React 构建插件，移除了会启动账号边缘服务和 `WorkerPool` 的原始运行插件。
- 新增 `src/preview.tsx` 和 `src/preview.css`，提供登录与工作区界面预览，不调用正式认证或同步流程。
- `index.html` 指向独立预览入口，原 `main.tsx` 保留以供后续开发。
- 根目录与应用 `package.json` 的启动脚本均使用只读预览服务。
- 副本依赖将 `vite` 更新至 `8.3.5`、`vitest` 更新至 `4.1.12`、`streamdown` 更新至 `2.7.1`，用于处理依赖审计发现；这些修改只发生在副本。

原始 `package.json`、`vite.config.ts`、`index.html` 另存于 `provenance/*.original`，便于对照。`apps/drama-studio/server/` 和原业务启动脚本仅作为后续集成的源码参考，不是此预览的运行入口。启动真实后端仍需单独补齐核心依赖、独立状态目录、独立测试账号和模型配置。
