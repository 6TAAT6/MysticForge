# MysticForge · 玄机万构

**玄机万构（MysticForge）** 是面向 AI 影视与多模态内容创作的一体化深色工作台。项目已彻底清除历史旧内嵌副本和外部写死端口，采用 **Node 24 + TypeScript + 内置 SQLite（WAL）+ React 19 + Vite 7** 轻量化架构，从首版起原生内置 **账号登录体系、原子事务积分账本、交互式智能画布、以及双槽位不停服热更新机制**。

---

## 核心特性

1. **品牌与深色创作工作台**
   - 统一品牌 **玄机万构（MysticForge）**，采用高对比深色影院级界面与自适应布局（桌面/移动端一致）。
   - 全站采用无侧栏宽屏布局，顶部正中固定「剧本智能体 / 画布 / 一键成片 / 我的资产」四工具胶囊导航，点击「画布」直接在唯一顶栏下无缝打开深度内置的无限智能画布（基于 MIT 开源项目 [TapCanvas](https://github.com/anymouschina/TapCanvas) 前端核心深度定制，保留原始 MIT 许可证于 `canvas-web/LICENSE`），与玄机万构账号统一鉴权免二次登录、支持双击空白画布新建节点、左侧竖向工具栏、保活瞬切以及管理员原生「模型接口设置」弹窗。
2. **账号登录与注册体系**
   - 深色双栏登录弹窗，默认支持 **手机号 + 密码登录/注册**（真实短信渠道接入前，验证码登录处于关闭保护态，测试环境可通过环境变量 `MYSTIC_SMS_DEMO_MODE=1` 隔离体验）。
   - 密码采用 `scrypt` 随机加盐哈希与常量时间比对；会话采用 `HttpOnly; SameSite=Lax` Cookie 持久化；首位注册账号自动成为管理员。
3. **原子事务积分系统**
   - 顶部栏实时展示 `✦` 积分余额，点击进入积分中心。
   - 新用户首次注册自动赠送 **100 创作积分**，每日支持签到领取 **+20 积分**；管理员支持为团队成员发放或调整积分并留存审计备注。
   - 全部积分变动均在 SQLite `BEGIN IMMEDIATE` 事务内通过唯一幂等键（`idempotency_key`）与余额非负约束（`balance >= 0`）执行，写入不可变流水表；画布 AI 生成已接入该账本，支持按次预扣与失败或切槽中断时自动幂等退分。
4. **用户自主热更新与双槽位不停服架构**
   - **绝不强踢**：服务端通过 `GET /api/version`（禁缓存）与 `X-App-Build-Id` 响应头发布版本信息，前端安静弹出轻提示条，用户可点「保存并更新 / 立即更新」或点「稍后」（多标签页自动同步收起），右上角头像菜单保留红点与手动检查入口。
   - **创作零丢稿**：在画布或项目备忘编辑中触发更新时，系统先拦截在途任务并等待画布保存明确成功（保存失败、超时或异常时暂停刷新并提示重试），刷新后自动回到原路由与位置；双槽位切换关闭旧槽时，尚未完成的异步生成任务会取消并自动退还积分，提示用户重新发起。
   - **发布不停服、旧页不白屏**：内置双槽位（A/B）切换网关 `server/gateway.ts`、优雅排空控制器 `server/drain.ts`、历史带哈希静态资源归档脚本 `scripts/archive-web-assets.mjs` 与 Linux 双槽位发布脚本 `scripts/deploy-linux.sh`。

---

## 开发与验证

要求 **Node.js >= 24.2.0**（原生使用 `node:sqlite` 与 TypeScript，零外部数据库依赖）。

```bash
# 安装依赖（主工作台 + 内置画布子包）
npm ci --ignore-scripts
pnpm --dir canvas-web install

# 类型检查
npm run typecheck

# 构建前后端产物（生成 dist/version.json、dist/tap-canvas/ 与 dist-server/）
npm run build

# 运行全量前后端自动化测试
npm test

# 本地启动服务（默认监听 http://127.0.0.1:18176）
npm start
```

开发联调时可分别运行 `npm run dev:server` 与 `npm run dev:web`（Vite 自动代理 `/api`、`/tap-canvas` 与 `/canvas-app` 至网关/后端）。

---

## 开源致谢

- 内置无限画布前端核心（`canvas-web/`）基于 MIT 许可的开源项目 [anymouschina/TapCanvas](https://github.com/anymouschina/TapCanvas) 深度裁剪与二次整合，不包含其 AGPL 组件，原始许可声明完整保留于 `canvas-web/LICENSE`。

---

## Linux 双槽位不停服发布

```bash
# 首次或常规平滑升级（自动构建、归档旧静态资源、启动空闲槽位探活并原子切流）
bash scripts/deploy-linux.sh
```

历史静态资源自动归档至数据目录 `archived-assets/`，新槽位在未命中旧版本带哈希文件时自动回退读取归档目录，确保未点击更新的老标签页继续操作不出现白屏。
