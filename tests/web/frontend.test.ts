import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APP_NAME,
  compareSemver,
  formatDisplayVersion,
  isVersionCompatible,
  maskPhone,
  normalizeVersion,
} from '../../shared/types.ts';
import {
  creditBizLabel,
  filterActiveAssets,
  filterActiveProjects,
  matchesSearch,
  parseStrictCreditDelta,
  projectKindLabel,
} from '../../src/model.ts';
import { isNewServerBuild } from '../../src/lib/version-helpers.ts';
import { advanceApiAuthEpoch, api, subscribeUnauthorized } from '../../src/lib/api.ts';
import {
  AGENT_TOOLS,
  AUTH_SLIDES,
  GALLERY_WORKS,
  HERO_SPOTLIGHT_SLIDES,
  SCRIPT_AGENT_TOOLS,
  SCRIPT_HUB_TOOLS,
  SHOWCASE_CARDS,
} from '../../src/config.ts';
import { BRAND_LOGO_DATA_URL } from '../../src/assets/brandLogo.ts';
import {
  buildBeeftvCanvasUrl,
  decideBeeftvSyncAction,
  resolveBeeftvReloadTarget,
  resolveCanvasEngine,
} from '../../src/lib/canvas-engine.ts';

test('版本工具正确规范化、比较与判定兼容性', () => {
  assert.equal(normalizeVersion('v1.2.3-rc1'), '1.2.3');
  assert.equal(normalizeVersion('bad'), '1.0.0');
  assert.equal(formatDisplayVersion('1.2.0'), 'V1.2.0');
  assert.equal(compareSemver('1.2.0', '1.1.9'), 1);
  assert.equal(compareSemver('1.0.0', '1.0.0'), 0);
  assert.equal(isVersionCompatible('1.0.0', '1.0.0'), true);
  assert.equal(isVersionCompatible('1.0.0', '1.1.0'), false);
});

test('热更新构建号判定在 dev 态不误报，生产构建变化时精确触发', () => {
  const info = {
    appName: APP_NAME,
    version: '1.0.1',
    displayVersion: 'V1.0.1',
    buildId: '1.0.1-20261217-abcd',
    builtAt: '2026-12-17T00:00:00.000Z',
    minCompatibleVersion: '1.0.0',
    releaseNotes: '优化积分流水展示',
  };
  assert.equal(isNewServerBuild('dev', info), false);
  assert.equal(isNewServerBuild('1.0.1-20261217-abcd', info), false);
  assert.equal(isNewServerBuild('1.0.0-20261216-0001', info), true);
  assert.equal(isNewServerBuild('1.0.0-20261216-0001', { ...info, buildId: 'dev' }), false);
});

test('积分调账严格解析纯整数，拒绝科学计数法、小数、零值与超限金额', () => {
  assert.equal(parseStrictCreditDelta('100'), 100);
  assert.equal(parseStrictCreditDelta('+50'), 50);
  assert.equal(parseStrictCreditDelta(' -30 '), -30);
  assert.equal(parseStrictCreditDelta('1e3'), null);
  assert.equal(parseStrictCreditDelta('1.5'), null);
  assert.equal(parseStrictCreditDelta('0'), null);
  assert.equal(parseStrictCreditDelta('10000001'), null);
  assert.equal(parseStrictCreditDelta('abc'), null);
});

test('手机号脱敏与积分/项目标签正确映射', () => {
  assert.equal(maskPhone('18202935718'), '182****5718');
  assert.equal(projectKindLabel('canvas'), '智能画布');
  assert.equal(projectKindLabel('audio'), '配音台');
  assert.equal(projectKindLabel('studio'), '短剧工坊');
  assert.equal(creditBizLabel('welcome'), '新人赠礼');
  assert.equal(creditBizLabel('daily_checkin'), '每日签到');
  assert.equal(creditBizLabel('admin_grant'), '管理员发放');
});

test('项目与资产筛选忽略大小写与首尾空格，并排除回收站条目', () => {
  assert.equal(matchesSearch('玄机古风短剧', '  玄机  '), true);
  assert.equal(matchesSearch('MysticForge Demo', 'mystic'), true);

  const projects = [
    {
      id: '1',
      name: '画布A',
      kind: 'canvas' as const,
      style: '真人',
      description: '',
      canvasData: { viewport: { x: 0, y: 0, zoom: 1 }, nodes: [] },
      updatedAt: 100,
      deletedAt: null,
    },
    {
      id: '2',
      name: '工坊B',
      kind: 'studio' as const,
      style: '动漫',
      description: '',
      canvasData: { viewport: { x: 0, y: 0, zoom: 1 }, nodes: [] },
      updatedAt: 200,
      deletedAt: null,
    },
    {
      id: '3',
      name: '已删画布',
      kind: 'canvas' as const,
      style: '真人',
      description: '',
      canvasData: { viewport: { x: 0, y: 0, zoom: 1 }, nodes: [] },
      updatedAt: 300,
      deletedAt: 301,
    },
  ];
  assert.deepEqual(
    filterActiveProjects(projects, '项目', '').map((p) => p.id),
    ['2', '1'],
  );
  assert.deepEqual(
    filterActiveProjects(projects, '画布', '').map((p) => p.id),
    ['1'],
  );

  const assets = [
    { id: 'a1', name: '古风女主', category: '人设' as const, description: '', updatedAt: 10, deletedAt: null },
    { id: 'a2', name: '雨夜长街', category: '场景' as const, description: '', updatedAt: 30, deletedAt: null },
    { id: 'a3', name: '已删道具', category: '道具' as const, description: '', updatedAt: 50, deletedAt: 51 },
  ];
  assert.deepEqual(
    filterActiveAssets(assets, '全部', '', true).map((a) => a.id),
    ['a2', 'a1'],
  );
  assert.deepEqual(
    filterActiveAssets(assets, '全部', '', false).map((a) => a.id),
    ['a1', 'a2'],
  );
  assert.deepEqual(
    filterActiveAssets(assets, '人设', '女主', true).map((a) => a.id),
    ['a1'],
  );
});

test('守卫检查：全量交付源码不残留旧品牌名称与旧内网副本端口', () => {
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const dirsToScan = ['src', 'server', 'shared', 'scripts'];
  const singleFiles = ['index.html', 'README.md', 'package.json', 'vite.config.ts'];
  const files: string[] = singleFiles.map((f) => path.join(repoRoot, f));

  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'agy-ask') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx|js|mjs|css|sh|md|html|json)$/.test(entry.name)) files.push(full);
    }
  };
  for (const d of dirsToScan) walk(path.join(repoRoot, d));

  for (const filePath of files) {
    const content = fs.readFileSync(filePath, 'utf8');
    assert.doesNotMatch(
      content,
      /巨豹工作台|天工工作台|192\.168\.10\.52:1808[15]|192\.168\.10\.52:1807[679]/,
      `${path.relative(repoRoot, filePath)} 残留旧品牌或旧内网端口`,
    );
  }
});

test('防回归守卫：热更新保护、错误边界、画布重挂载键与强制幂等调账均已结构化到位', () => {
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const mainSrc = fs.readFileSync(path.join(repoRoot, 'src/main.tsx'), 'utf8');
  const canvasSrc = fs.readFileSync(path.join(repoRoot, 'src/components/CanvasStudio.tsx'), 'utf8');
  const barSrc = fs.readFileSync(path.join(repoRoot, 'src/components/UpdateNoticeBar.tsx'), 'utf8');
  const creditsSrc = fs.readFileSync(path.join(repoRoot, 'src/components/CreditsModal.tsx'), 'utf8');

  assert.match(mainSrc, /<RouteErrorBoundary/, '懒加载工作区必须包裹 RouteErrorBoundary 防止白屏');
  assert.match(mainSrc, /<CanvasStudio[\s\S]*key=\{user\.id\}/, '画布必须按账号重建防串号且同账号内保活');
  assert.match(canvasSrc, /event\.origin !== window\.location\.origin/, '画布跨窗口消息必须严格校验同源');
  assert.match(canvasSrc, /registerBeforeUpdateHook/, '画布壳必须接入热更新保护钩子防中断生成');
  assert.match(mainSrc, /clearCanvasBrowserState\(/, '退出与换号必须清理画布浏览器残留状态');
  assert.match(mainSrc, /sessionStorage\.getItem\(key\)\s*===\s*serialized/, '备忘应急草稿必须回读校验');
  assert.match(barSrc, /onClick=\{dismissBanner\}/, '所有更新提示均必须保留「稍后」按钮');
  assert.match(creditsSrc, /parseStrictCreditDelta/, '管理员调账必须使用严格整数校验');
  assert.match(creditsSrc, /pendingAdjustKeyRef/, '管理员调账必须复用单次操作幂等键');
  assert.doesNotMatch(creditsSrc, /setTargetPhone\([\s\S]*pendingAdjustKeyRef\.current\s*=\s*null/, '重选同一成员不得清空待确认幂等键');
  assert.match(mainSrc, /registerEmergencyDraftSaver/, '必须注册同步 401 应急保稿器防止卸载丢稿');
  assert.match(mainSrc, /blockedRecoveryDraft/, '存储拒写时必须在 AppShell 层保留隔离备份并硬拦截刷新');
  assert.match(mainSrc, /initialRouteRestoreConsumedRef/, '路由恢复只允许启动时执行一次');
  assert.match(mainSrc, /workspaceStatus === 'error'/, '工作区首屏请求失败必须提供明确重试和返回出口');
});

test('行为回归：旧会话代次迟到的 401 不会误退当前新账号，当前代次 401 正常触发通知', async () => {
  const originalFetch = globalThis.fetch;
  let notifiedCount = 0;
  const unsubscribe = subscribeUnauthorized(() => {
    notifiedCount += 1;
  });
  try {
    let releaseOld401!: () => void;
    const oldPromise = new Promise<Response>((resolve) => {
      releaseOld401 = () =>
        resolve(new Response(JSON.stringify({ error: '请先登录' }), { status: 401 }));
    });
    globalThis.fetch = (() => oldPromise) as typeof fetch;

    // 1. 甲发起受保护请求，期间跨标签切号（代次推进）
    const staleCall = api.getCredits().catch(() => null);
    advanceApiAuthEpoch();
    releaseOld401();
    await staleCall;
    assert.equal(notifiedCount, 0, '旧会话迟到的 401 不得误退当前已登录的新账号');

    // 2. 当前代次真正收到 401 时应立即触发通知
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: '请先登录' }), { status: 401 })) as typeof fetch;
    await assert.rejects(() => api.getCredits());
    assert.equal(notifiedCount, 1, '当前会话代次的 401 应准确触发失效处理');
  } finally {
    unsubscribe();
    globalThis.fetch = originalFetch;
  }
});

test('守卫检查：8 大 Agent 工具齐全，内联品牌图标有效，且所有首页与登录页视觉资源均存在于仓库', () => {
  const expectedTitles = [
    '剧本智能体',
    'AI 视频生成',
    'AI 分镜图',
    '剧本拉片',
    '剧本评分',
    '小说转剧本',
    '剧本翻译',
    '短剧质检',
  ];
  assert.deepEqual(
    AGENT_TOOLS.map((t) => t.title),
    expectedTitles,
    '8 大 Agent 工具入口不可缺失或误改顺序',
  );

  assert.match(BRAND_LOGO_DATA_URL, /^data:image\/webp;base64,/, '品牌图标必须使用内联 WebP 以保证首帧零延迟渲染');

  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  assert.ok(fs.existsSync(path.join(repoRoot, 'src/assets/mysticforge-logo.png')), '浏览器标签页 PNG 图标缺失');
  const configuredImages = [
    ...HERO_SPOTLIGHT_SLIDES.map((x) => x.image),
    ...SHOWCASE_CARDS.map((x) => x.image),
    ...GALLERY_WORKS.map((x) => x.image),
    ...AUTH_SLIDES.map((x) => x.image),
  ];
  for (const imgPath of new Set(configuredImages)) {
    if (imgPath.startsWith('file://')) {
      const absPath = fileURLToPath(imgPath);
      assert.ok(fs.existsSync(absPath), `配置的打包静态视觉资源不存在: ${absPath}`);
    } else {
      assert.ok(imgPath.startsWith('/assets/'), `图片路径应位于 /assets/ 下: ${imgPath}`);
      const absPath = path.join(repoRoot, 'public', imgPath.slice(1));
      assert.ok(fs.existsSync(absPath), `配置的静态视觉资源不存在: ${imgPath}`);
    }
  }
});


test('守卫检查：已移除左侧边栏，顶部居中四工具为「剧本智能体 / 画布 / 一键成片 / 我的资产」，画布无重复顶栏', () => {
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const mainSrc = fs.readFileSync(path.join(repoRoot, 'src/main.tsx'), 'utf8');
  const canvasSrc = fs.readFileSync(path.join(repoRoot, 'src/components/CanvasStudio.tsx'), 'utf8');

  assert.doesNotMatch(mainSrc, /<aside\b/, '全站不得再渲染左侧边栏 <aside>');
  assert.match(
    mainSrc,
    /label:\s*'剧本智能体'[\s\S]*label:\s*'画布'[\s\S]*label:\s*'一键成片'[\s\S]*label:\s*'我的资产'/,
    '顶部居中四工具顺序必须为：剧本智能体、画布、一键成片、我的资产',
  );
  assert.doesNotMatch(canvasSrc, /<header\b/, '内嵌画布容器不得渲染第二条重复顶栏');
  assert.doesNotMatch(canvasSrc, /Agent工作流/, '内嵌画布容器不得再叠加旧五栏子页签');
});

test('守卫检查：内置画布已深度切换为 MIT TapCanvas，禁用第三方门禁与 PWA，且退出清理全量覆盖', () => {
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const canvasStudioSrc = fs.readFileSync(path.join(repoRoot, 'src/components/CanvasStudio.tsx'), 'utf8');
  const sessionSrc = fs.readFileSync(path.join(repoRoot, 'src/lib/canvas-session.ts'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(repoRoot, 'src/main.tsx'), 'utf8');
  const tapMainSrc = fs.readFileSync(path.join(repoRoot, 'canvas-web/src/main.tsx'), 'utf8');
  const tapViteSrc = fs.readFileSync(path.join(repoRoot, 'canvas-web/vite.config.ts'), 'utf8');
  const tapLicense = fs.readFileSync(path.join(repoRoot, 'canvas-web/LICENSE'), 'utf8');

  assert.match(canvasStudioSrc, /canvas:\s*'\/tap-canvas\/'/, '画布入口必须指向内置 /tap-canvas/');
  assert.match(canvasStudioSrc, /mystic:save-done/, '热更新前必须等待画布保存回执以防丢稿');
  assert.match(sessionSrc, /'tap_user'/, '退出或换号必须清理 tap_user 本地状态');
  assert.match(sessionSrc, /'tapcanvas_'/, '退出或换号必须清理 tapcanvas_ 本地状态');
  assert.match(mainSrc, /<AdminModelSettingsModal/, '管理员模型接口设置必须使用玄机万构原生弹窗');
  assert.doesNotMatch(tapMainSrc, /NewApiSetupGate|UpdateBanner|RouteEntrypoint/, '内置画布入口不得启用第三方门禁、重复更新条或门户路由');
  assert.doesNotMatch(tapViteSrc, /VitePWA|VITE_GITHUB_CLIENT_ID/, '内置画布构建配置不得启用 PWA 或 GitHub 登录强校验');
  assert.match(tapLicense, /MIT License/, '必须保留 TapCanvas 上游 MIT 许可证声明');
});

test('守卫检查：顶栏进入剧本工具卡片页（剧本智能体 + 四大独立专项），点剧本智能体进三栏对话工作台，点独立工具进左右双栏专页', () => {
  assert.deepEqual(
    SCRIPT_HUB_TOOLS.map((t) => t.title),
    ['剧本智能体', '剧本拉片', '剧本评分', '小说转剧本', '剧本翻译'],
    '剧本工具卡片页须并排展示剧本智能体与四大纯剧本独立专项',
  );
  assert.deepEqual(
    SCRIPT_AGENT_TOOLS.map((t) => t.title),
    ['剧本拉片', '剧本评分', '小说转剧本', '剧本翻译'],
    '独立纯剧本专项集合不可缺失',
  );
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const mainSrc = fs.readFileSync(path.join(repoRoot, 'src/main.tsx'), 'utf8');
  const wsSrc = fs.readFileSync(path.join(repoRoot, 'src/components/ScriptStudioWorkspace.tsx'), 'utf8');
  const toolWsSrc = fs.readFileSync(path.join(repoRoot, 'src/components/ScriptStandaloneToolWorkspace.tsx'), 'utf8');
  const cfgSrc = fs.readFileSync(path.join(repoRoot, 'src/config.ts'), 'utf8');

  assert.match(mainSrc, /SCRIPT_HUB_TOOLS\.map/, '顶栏 /script 页必须渲染剧本工具卡片列表');
  assert.match(mainSrc, /navigate\('\/script\/studio'\)/, '点击剧本智能体卡片才进入三栏对话创作工作台');
  assert.match(mainSrc, /navigate\(`\/script\/tool\/\$\{tool\.id\}`\)/, '点击独立专项工具必须进入独立双栏工具页');
  assert.match(mainSrc, /<ScriptStandaloneToolWorkspace/, '必须挂载左右双栏独立专项工具工作台');
  assert.match(wsSrc, /开始创作吧！/, '三栏对话空状态须展示时段问候欢迎页');
  assert.match(wsSrc, /创作资料/, '三栏对话右侧栏须提供创作资料面板');
  assert.match(wsSrc, /jubao-inspector-resize-handle/, '创作资料右侧边栏须支持边缘拖拽自由调整宽度');
  assert.doesNotMatch(wsSrc, /创作偏好/, '输入框已按要求删除创作偏好折叠入口');
  assert.match(wsSrc, /已消耗 \$\{msg\.creditCost\} 积分/, '对话历史须在任务实际消耗完成后展示已消耗积分');
  assert.match(toolWsSrc, /standalone-split-handle/, '左右双栏独立工具页须支持中间分隔条自由拖拽调宽');
  assert.doesNotMatch(
    wsSrc,
    /不扣积分|不扣分|开始前预扣|共 \$\{currentCreditCost\} 积分|✦ \$\{verifiedCost\}/,
    '三栏工作台事前不得显示积分标价或冗余解释',
  );
  assert.doesNotMatch(
    toolWsSrc,
    /不扣积分|不扣分|开始前预扣|共 \d+ 积分/,
    '独立专项工具页事前不得显示积分标价或冗余解释',
  );
  assert.match(toolWsSrc, /handleDownloadTeardownSrt/, '剧本拉片须支持一键导出 SRT 时间轴字幕');
  assert.match(toolWsSrc, /scoringGenreTrack/, '剧本评分须支持题材赛道自适应量表');
  assert.match(toolWsSrc, /handleGenerateOptimizedScriptFromScore/, '剧本评分须支持一键按修改建议生成优化剧本稿');
  assert.match(toolWsSrc, /planNovelAdaptationBatches/, '小说转剧本须支持长篇分章与无章号自动分段批次改编');
  assert.match(toolWsSrc, /handleSyncNovelAssetsToLibrary/, '小说转剧本须支持将提取的人物场景设定一键保存到我的资产');
  assert.match(toolWsSrc, /extractCandidateGlossaryTerms/, '剧本翻译须支持译前一键预提取并锁定人名术语');
  assert.match(toolWsSrc, /evaluateTranslationLineFit/, '剧本翻译须支持按目标语种实时校验口型时长适配度');
  assert.match(toolWsSrc, /handleDownloadTranslatedSrt/, '剧本翻译须支持导出单语或双语 SRT 字幕');
  assert.doesNotMatch(cfgSrc, /priceHint:\s*['"]/, '工具卡配置不得携带事前积分价格标签');
});

test('防回归守卫：画布持久化保留本站相对媒体与待生成节点、严格刷盘不伪成功、跨账号不重放且零第三方外链与零拷贝契约', () => {
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const canvasStudioSrc = fs.readFileSync(path.join(repoRoot, 'src/components/CanvasStudio.tsx'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(repoRoot, 'src/main.tsx'), 'utf8');
  const sessionSrc = fs.readFileSync(path.join(repoRoot, 'src/lib/canvas-session.ts'), 'utf8');
  const tapAppSrc = fs.readFileSync(path.join(repoRoot, 'canvas-web/src/App.tsx'), 'utf8');
  const tapSerialSrc = fs.readFileSync(path.join(repoRoot, 'canvas-web/src/canvas/utils/serialization.ts'), 'utf8');
  const tapRefreshSrc = fs.readFileSync(path.join(repoRoot, 'canvas-web/src/auth/authSessionRefresh.ts'), 'utf8');
  const tap401Src = fs.readFileSync(path.join(repoRoot, 'canvas-web/src/auth/fetch401Interceptor.ts'), 'utf8');
  const tapApiSrc = fs.readFileSync(path.join(repoRoot, 'canvas-web/src/api/server.ts'), 'utf8');
  const tapViteSrc = fs.readFileSync(path.join(repoRoot, 'canvas-web/vite.config.ts'), 'utf8');

  // B02: 相对路径媒体与新建节点必须可持久化，且清空画布后允许保存空数组
  assert.match(tapSerialSrc, /\/api\/tapcanvas\/media\//, '画布序列化必须识别本站 /api/tapcanvas/media/ 相对地址');
  assert.match(tapAppSrc, /canvasMutationRevisionRef/, '画布必须追踪用户编辑代次以支持保存清空后的空画布');

  // B03/B04/B16: 严格校验消息来源窗口、追踪 pendingUploads、刷新/登出前刷盘、保存失败绝不放行
  assert.match(canvasStudioSrc, /el\.contentWindow === event\.source/, '必须绑定具体已挂载 iframe 的 contentWindow 防止串态');
  assert.match(canvasStudioSrc, /pendingUploads/, '必须追踪画布文件上传进度防止热更新中断上传');
  assert.match(canvasStudioSrc, /mystic:open-project/, '主工作台切项目必须通过同源消息通知保活画布而不重建 iframe');
  assert.match(canvasStudioSrc, /mystic:models-updated/, '管理员修改模型配置后必须通知画布失效目录缓存');
  assert.match(mainSrc, /canvasFlushRef\.current/, '退出与手动重载前必须调用画布刷盘保护');
  assert.match(mainSrc, /canvasSettingsMatch\?\.\[1\] === 'api'/, '旧模型接口设置路由必须收敛至玄机万构原生管理员弹窗');

  // B06: 清理 tapcanvas. 点号前缀、401 刷新换号阻断重放、独立页签同步账号切换
  assert.match(sessionSrc, /'tapcanvas\.'/, '退出与换号必须清理 tapcanvas. 点号前缀本地缓存');
  assert.match(tapRefreshSrc, /account_changed/, '401 刷新检测到账号切换必须返回 account_changed 阻断重放');
  assert.match(tap401Src, /requestUserSub/, '401 拦截器必须绑定请求发起时的用户身份防止换号重放');
  assert.match(tapAppSrc, /mysticforge_auth_sync/, '独立打开的画布页签必须监听账号切换广播');

  // B09: 前端不得存在 504 自动补发 /public/draw 导致重复扣费
  assert.doesNotMatch(tapApiSrc, /runPublicDraw.*fallback|retry.*public\/draw/i, '前端不得对 504 补发 /public/draw 造成重复扣费');
  assert.match(tapApiSrc, /X-Idempotency-Key/, '前端生图/生视频任务必须附带幂等键');

  // B17: 禁止保留上游 hono-api 原始投影契约副本，打包产物必须分发 LICENSE 与 assets-manifest.json
  assert.equal(
    fs.existsSync(path.join(repoRoot, 'canvas-web/contracts/flow.managed-projections.ts')),
    false,
    '不得保留来自 hono-api 的未引用合约副本',
  );
  assert.match(tapViteSrc, /assets-manifest\.json/, '画布打包必须生成 assets-manifest.json 供精确缓存与归档');
  assert.match(tapViteSrc, /copyFileSync\(licenseSrc/, '画布打包必须复制 MIT LICENSE 到产物目录');

  // B18: canvas-web 源码内禁止任何硬编码外部未报备 CDN / 图床外链
  const forbiddenUrls = /file\.beqlee\.icu|cdn\.jsdelivr\.net|storage\.googleapis\.com|neospark\.cn/i;
  const walkCanvasSrc = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkCanvasSrc(full);
      else if (/\.(ts|tsx|js|mjs|css|html|json)$/.test(entry.name)) {
        const text = fs.readFileSync(full, 'utf8');
        assert.doesNotMatch(text, forbiddenUrls, `${path.relative(repoRoot, full)} 含禁止的第三方外链`);
      }
    }
  };
  walkCanvasSrc(path.join(repoRoot, 'canvas-web/src'));
  const builtCanvasAssets = path.join(repoRoot, 'dist/tap-canvas/assets');
  if (fs.existsSync(builtCanvasAssets)) {
    walkCanvasSrc(builtCanvasAssets);
  }
});

test('第 2 轮复审防回归守卫：会话代次隔离、严格布尔回执、401 同账号保稿、同名模型去重、原地移动与零 404 图标', () => {
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const read = (rel: string) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

  const canvasStudio = read('src/components/CanvasStudio.tsx');
  const mainTsx = read('src/main.tsx');
  const canvasSession = read('src/lib/canvas-session.ts');
  const authStore = read('canvas-web/src/auth/store.ts');
  const authRefresh = read('canvas-web/src/auth/authSessionRefresh.ts');
  const fetch401 = read('canvas-web/src/auth/fetch401Interceptor.ts');
  const tapApp = read('canvas-web/src/App.tsx');
  const tapApi = read('canvas-web/src/api/server.ts');
  const modelOpts = read('canvas-web/src/config/useModelOptions.ts');
  const cameraContract = read('canvas-web/src/canvas/nodes/taskNode/cameraControlContract.ts');
  const historyPanel = read('canvas-web/src/ui/HistoryPanel.tsx');
  const libEditor = read('canvas-web/src/flows/LibraryEditor.tsx');
  const matPanel = read('canvas-web/src/ui/MaterialLibraryPanel.tsx');
  const nodeRefs = read('canvas-web/src/runner/nodeReferenceInputs.ts');

  // B06: 会话代次隔离，废弃迟到旧账号刷新
  assert.match(authStore, /getAuthSessionEpoch/, 'auth store 必须维护单调会话代次');
  assert.match(authRefresh, /refreshInFlightByKey/, '刷新并发去重必须按代次与账号隔离');
  assert.match(fetch401, /requestEpoch !== getAuthSessionEpoch\(\)/, '401 拦截器必须核对会话代次阻断跨号重放');
  assert.match(tapApp, /invalidatePendingSessionRefreshes\(\)/, '换号广播必须同步废弃在途旧刷新');

  // B03 & B04: 严格布尔判真、父窗口校验、内联付费请求计数、切项目失败回退与 401 同账号保稿
  assert.match(canvasStudio, /ok:\s*data\.ok === true/, '父层回执必须严格判真，禁止 Boolean("false") 误放行');
  assert.match(canvasStudio, /mystic:open-project-result/, '切项目必须等待子层确认回执，失败回退父路由');
  assert.match(tapApp, /event\.source !== window\.parent/, '子层消息处理必须校验直接父窗口');
  assert.match(tapApp, /subscribeActiveInlinePaidRequests/, '子层忙碌判断必须纳入内联同步付费文本请求');
  assert.match(tapApp, /ensureSafeToLeaveCanvas/, '切项目与新建画布必须共用统一离开检查');
  assert.match(tapApp, /__MYSTIC_SAVE_EMERGENCY_DRAFT__/, '画布必须暴露同步 401 应急保稿钩子');
  assert.match(canvasSession, /preserveDraftForUserId/, '401 仅保留当前失效账号草稿，换号立即清除');
  assert.match(mainTsx, /onProjectSwitchRejected/, '主壳必须处理画布切项目拒绝回退');

  // B05: 回滚前刷盘 + 工作流库独立版本号
  assert.match(historyPanel, /silentSave\(\)/, '回滚前必须串行刷盘脏修改');
  assert.match(libEditor, /expectedRevision:\s*currentRevision/, '工作流库更新必须传该流独立 revision');

  // B16 & B08 & B10 & B11 & B14 & B18
  assert.match(modelOpts, /const value = modelKey \|\| alias/, '模型选项必须按唯一 requestModelKey 去重');
  assert.match(modelOpts, /requestGeneration === catalogGeneration/, '模型目录缓存写入必须过滤过期响应');
  assert.match(tapApi, /export async function agentsChat[\s\S]*emitTaskCreditsUpdate/, 'agentsChat 必须同步扣分后余额');
  assert.match(tapApi, /export async function llmChat[\s\S]*emitTaskCreditsUpdate/, 'llmChat 必须同步扣分后余额');
  assert.doesNotMatch(tapApp, /<ModelPanel\s*\/>/, '画布内不得向员工暴露自备 API 密钥配置弹窗');
  assert.match(nodeRefs, /api\\\/tapcanvas\\\/media\\\/|\/api\/tapcanvas\/media\//, '前端参考图提取必须识别本站相对媒体地址');
  const moveStart = matPanel.indexOf('const handleMove =');
  const moveEnd = matPanel.indexOf('const handleCopy =', moveStart);
  assert.ok(moveStart > 0 && moveEnd > moveStart, '应能定位 handleMove 实现');
  const moveBlock = matPanel.slice(moveStart, moveEnd);
  assert.match(moveBlock, /updateMaterialAsset\(asset\.id,\s*\{\s*kind:\s*targetKind\s*\}\)/, '素材移动必须调用 updateMaterialAsset 原地更新分类');
  assert.doesNotMatch(moveBlock, /deleteMaterialAsset/, '素材移动不得删除原媒体破坏画布引用');
  assert.match(cameraContract, /ICON_BASE \? `\$\{ICON_BASE\}\$\{path\}` : ''/, '空图床基址下不得拼接 /camera/ 等 404 根路径图标');
});

test('画布一键整理按连线拓扑从左到右排布，串联同类节点不堆叠、多分支互不重叠', async () => {
  const { computeFlowAutoLayout } = await import('../../canvas-web/src/canvas/utils/flowAutoLayout.ts');
  const nodes = [
    { id: 'img-1', type: 'taskNode', position: { x: 800, y: 300 }, data: { kind: 'image' }, measured: { width: 360, height: 240 } },
    { id: 'img-2', type: 'taskNode', position: { x: 100, y: 120 }, data: { kind: 'image' }, measured: { width: 360, height: 240 } },
    { id: 'img-3', type: 'taskNode', position: { x: 200, y: 150 }, data: { kind: 'image' }, measured: { width: 360, height: 240 } },
    { id: 'vid-1', type: 'taskNode', position: { x: 150, y: 500 }, data: { kind: 'video' }, measured: { width: 360, height: 240 } },
    { id: 'solo', type: 'taskNode', position: { x: 400, y: 400 }, data: { kind: 'text' }, measured: { width: 360, height: 280 } },
  ] as any[];
  const edges = [
    { id: 'e1', source: 'img-1', target: 'img-2' },
    { id: 'e2', source: 'img-2', target: 'img-3' },
    { id: 'e3', source: 'img-2', target: 'vid-1' },
  ] as any[];

  const pos = computeFlowAutoLayout(nodes, edges);
  assert.ok(pos.get('img-1')!.x < pos.get('img-2')!.x, '上游 img-1 必须排在 img-2 左侧');
  assert.ok(pos.get('img-2')!.x < pos.get('img-3')!.x, '上游 img-2 必须排在 img-3 左侧');
  assert.equal(pos.get('img-3')!.x, pos.get('vid-1')!.x, '同层下游分支 img-3 与 vid-1 应对齐同一列');
  assert.ok(Math.abs(pos.get('img-3')!.y - pos.get('vid-1')!.y) >= 240 + 64, '同列分支垂直方向不得重叠');
  assert.ok(pos.get('solo')!.y > Math.max(pos.get('img-3')!.y, pos.get('vid-1')!.y), '孤立节点应整齐排在工作流下方');
});

test('防回归守卫：全站独立弹窗必须使用原生 dialog.showModal() 顶层渲染，禁止引用未定义的 modal-backdrop 导致点击后被挡不可见', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const modalDir = path.join(root, 'src/components');
  const css = fs.readFileSync(path.join(root, 'src/styles.css'), 'utf8');
  const modalFiles = fs.readdirSync(modalDir).filter((name) => name.endsWith('Modal.tsx'));
  assert.ok(modalFiles.includes('AdminModelSettingsModal.tsx'), '应包含主管理员后台弹窗组件');
  for (const file of modalFiles) {
    const src = fs.readFileSync(path.join(modalDir, file), 'utf8');
    assert.match(
      src,
      /<dialog\b/,
      `${file} 必须使用原生 <dialog> 渲染到浏览器顶层（参照 CreditsModal.tsx），否则全屏画布下会被遮挡不可见`,
    );
    assert.match(
      src,
      /\.showModal\s*\(/,
      `${file} 必须在挂载时调用 showModal() 打开顶层对话框，避免被全屏工作区遮挡`,
    );
    for (const forbidden of ['modal-backdrop', 'modal-card', 'modal-head']) {
      if (new RegExp(`className=[^\\n]*\\b${forbidden}\\b`).test(src)) {
        assert.match(
          css,
          new RegExp(`\\.${forbidden}(?![a-zA-Z0-9_-])`),
          `${file} 使用了未在 src/styles.css 中定义的 .${forbidden}，请改用原生 <dialog className="dialog"> 与 .dialog-head`,
        );
      }
    }
  }
  const allComponentFiles = fs.readdirSync(modalDir).filter((name) => name.endsWith('.tsx'));
  for (const file of allComponentFiles) {
    const src = fs.readFileSync(path.join(modalDir, file), 'utf8');
    for (const forbidden of ['modal-backdrop', 'modal-card', 'modal-head']) {
      if (new RegExp(`className=[^\\n]*\\b${forbidden}\\b`).test(src)) {
        assert.match(
          css,
          new RegExp(`\\.${forbidden}(?![a-zA-Z0-9_-])`),
          `${file} 使用了未在 src/styles.css 中定义的 .${forbidden}，请改用原生 <dialog className="dialog"> 与 .dialog-head`,
        );
      }
    }
  }
});


test('防回归守卫：剧本智能体沉浸工作台按 studio 类型分流、CRLF 与断流异常精确识别、契约计费对齐并正确解析 SRT/VTT 字幕', async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const mainSrc = fs.readFileSync(path.join(root, 'src/main.tsx'), 'utf8');
  const wsSrc = fs.readFileSync(path.join(root, 'src/components/ScriptStudioWorkspace.tsx'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(root, 'src/styles.css'), 'utf8');

  assert.match(mainSrc, /selectedProject\.kind === 'studio'/, '仅 studio 类型项目进入剧本智能体沉浸工作台，防止误伤 audio 项目');
  assert.match(mainSrc, /selectedProject\.kind !== 'studio'/, '非 studio 项目须保留独立详情视图');
  assert.match(wsSrc, /registerBeforeUpdateHook/, '剧本工作台必须注册热更新流式生成与改稿防丢稿守卫');
  assert.match(wsSrc, /inflightDocSaveRef/, '剧本手改保存必须采用单飞串行队列按修订号推进基线');
  assert.match(wsSrc, /returnLocateState\.reportDocId/, '从原稿返回五维评分时必须恢复所查看的历史评分报告 ID');
  assert.match(wsSrc, /lockedTarget\.expectedRevision/, '拆分镜写入画布必须携带确认前锁定的 expectedRevision');
  assert.match(cssSrc, /\.script-studio-grid\.is-rail-collapsed\s*>\s*\.script-left-rail\s*\{\s*display:\s*none;/, '桌面折叠集数栏必须隐藏左栏防止窄屏回缩挤占三栏');
  assert.match(cssSrc, /\.script-shot-card\.is-ice-pinned/, '镜头卡须具备组合选择器确保 2px 冰青定位线不被基础边框覆盖');

  // 1. 行为测试：前端 SSE 流解析器兼容跨块拆分 CR/LF、捕获读流异常/首包前断网异常，并拦截冲突终态事件（B03）
  const { streamScriptSessionTurn, StreamDisconnectedError } = await import('../../src/lib/api.ts');
  const originalFetch = globalThis.fetch;
  try {
    let doneText = '';
    let metaSeen = false;
    let doneCount = 0;
    const enc = new TextEncoder();
    // 故意把 \r 与 \n 拆在相邻字节块边界，检验跨块 carryCr 不会把单个 \r\n 误拆成空行
    const splitChunks = [
      'event: meta\r',
      '\ndata: {"userMessageId":"u1","creditCost":5,"credits":95,"modelLabel":"M"}\r',
      '\n\r',
      '\nevent: delta\r',
      '\ndata: {"text":"你好"}\r\n\r\nevent: done\r',
      '\ndata: {"assistantMessage":{"id":"a1","sessionId":"s1","role":"assistant","content":"你好","mainAgent":"gm3-1","skillOverlays":[],"suggestions":[],"proposals":[],"creditCost":0,"createdAt":1},"document":null,"bible":[],"requirements":[],"credits":95}\r',
      '\n\r',
      '\n',
    ];
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(ctrl) {
            for (const c of splitChunks) ctrl.enqueue(enc.encode(c));
            ctrl.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      )) as typeof fetch;

    await streamScriptSessionTurn(
      's1',
      { prompt: '测试跨块CRLF', taskType: 'chat', idempotencyKey: 'crlf-key-1' },
      {
        onMeta: () => {
          metaSeen = true;
        },
        onDelta: (t) => {
          doneText += t;
        },
        onDone: () => {
          doneCount += 1;
        },
      },
    );
    assert.equal(metaSeen, true, '跨块拆分的 CRLF 不得导致 meta 事件丢失');
    assert.equal(doneText, '你好');
    assert.equal(doneCount, 1);

    // 模拟读完 meta 后底层流直接以 TypeError('terminated') 拒绝（必须统一包装为 StreamDisconnectedError 且保留 clientTaskKey）
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(
              enc.encode('event: meta\ndata: {"userMessageId":"u2","creditCost":5,"credits":95,"modelLabel":"M"}\n\n'),
            );
          },
          pull() {
            throw new TypeError('terminated');
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      )) as typeof fetch;

    await assert.rejects(
      () =>
        streamScriptSessionTurn(
          's1',
          { prompt: '测试读流TypeError', taskType: 'chat', idempotencyKey: 'read-err-key' },
          {},
        ),
      (err: unknown) => {
        assert.ok(err instanceof StreamDisconnectedError);
        assert.equal(err.afterMeta, true);
        assert.equal(err.clientTaskKey, 'read-err-key');
        return true;
      },
    );

    // 模拟首包返回前 fetch 网络层直接抛异常（无法排除请求已抵达服务端，必须包装为 StreamDisconnectedError 供按键查账）
    globalThis.fetch = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;

    await assert.rejects(
      () =>
        streamScriptSessionTurn(
          's1',
          { prompt: '测试首包前网络异常', taskType: 'chat', idempotencyKey: 'net-err-key' },
          {},
        ),
      (err: unknown) => {
        assert.ok(err instanceof StreamDisconnectedError);
        assert.equal(err.afterMeta, false);
        assert.equal(err.clientTaskKey, 'net-err-key');
        return true;
      },
    );

    // 模拟同一流内先后收到 done 与 error 冲突终态：不得提前触发 onDone，须抛 StreamDisconnectedError 交由账本查询裁决
    let prematureDone = false;
    globalThis.fetch = (async () =>
      new Response(
        'event: meta\ndata: {"userMessageId":"u3","creditCost":5,"credits":95,"modelLabel":"M"}\n\n' +
          'event: done\ndata: {"assistantMessage":null,"document":null,"bible":[],"requirements":[],"credits":95}\n\n' +
          'event: error\ndata: {"error":"冲突错误","refundedCredits":5,"credits":100}\n\n',
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      )) as typeof fetch;

    await assert.rejects(
      () =>
        streamScriptSessionTurn(
          's1',
          { prompt: '测试冲突终态', taskType: 'chat', idempotencyKey: 'conflict-term-key' },
          {
            onDone: () => {
              prematureDone = true;
            },
          },
        ),
      (err: unknown) => {
        assert.ok(err instanceof StreamDisconnectedError);
        assert.equal(err.afterMeta, true);
        assert.equal(err.clientTaskKey, 'conflict-term-key');
        return true;
      },
    );
    assert.equal(prematureDone, false, '冲突终态流不得提前执行 onDone');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 2. 行为测试：建议卡主编剧推断与权威契约双向计费校验（B04）
  const { inferMainAgentForTask, validateScriptTurnContract } = await import('../../shared/script-types.ts');
  assert.equal(inferMainAgentForTask('deep_scoring', 'gm3-1'), 'scoring');
  assert.equal(inferMainAgentForTask('polish', 'scoring'), 'gm3-1');
  assert.equal(
    validateScriptTurnContract({
      mainAgent: 'gm3-1',
      taskType: 'text_teardown',
      hasVideoShots: false,
      hasTranslationLanguage: false,
    }).ok,
    false,
    '普通主编剧不得混跑专项拉片任务类型',
  );
  assert.equal(
    validateScriptTurnContract({
      mainAgent: 'teardown',
      taskType: 'video_teardown',
      hasVideoPayload: true,
      hasVideoShots: false,
      hasTranslationLanguage: false,
    }).ok,
    false,
    '携带空视频载荷的视频拉片必须在预扣前拒绝',
  );
  assert.equal(
    validateScriptTurnContract({
      mainAgent: 'teardown',
      taskType: 'text_teardown',
      hasVideoShots: true,
      hasTranslationLanguage: false,
    }).ok,
    false,
  );
  assert.equal(
    validateScriptTurnContract({
      mainAgent: 'translate',
      taskType: 'single_translate',
      hasVideoShots: false,
      hasTranslationLanguage: true,
      isMultiEpisodeContent: true,
    }).status,
    409,
  );

  // 3. 行为测试：SRT / VTT 字幕与同构章节切分
  const { parseSubtitleCues } = await import('../../src/utils/videoTeardown.ts');
  const { splitManuscriptIntoChapters } = await import('../../shared/script-manuscript-core.ts');
  const chapters = splitManuscriptIntoChapters('第1集 开端\n△雨夜。\n第2集 升级\n△追逐。');
  assert.equal(chapters.length, 2);
  assert.ok(chapters[1].startOffset > chapters[0].startOffset);

  const srt = `1\n00:00:00,500 --> 00:00:02,800\n别开门！\n\n2\n00:00:03,100 --> 00:00:05,000\n屋里还有第三个人。`;
  const vtt = `WEBVTT\n\n00:01.000 --> 00:03.500\n<i>监控画面闪烁</i>`;
  const srtCues = parseSubtitleCues(srt);
  const vttCues = parseSubtitleCues(vtt);
  assert.equal(srtCues.length, 2);
  assert.equal(srtCues[0].startSec, 0.5);
  assert.equal(srtCues[0].text, '别开门！');
  assert.equal(vttCues.length, 1);
  assert.equal(vttCues[0].text, '监控画面闪烁');
});

test('V1.9.0 四大专项工具防回归守卫：事前零报价、统一断流核账、语种术语隔离、真实时间轴绑定与平替新剧重试防重', async () => {
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const standaloneSrc = fs.readFileSync(path.join(repoRoot, 'src/components/ScriptStandaloneToolWorkspace.tsx'), 'utf8');
  const studioSrc = fs.readFileSync(path.join(repoRoot, 'src/components/ScriptStudioWorkspace.tsx'), 'utf8');
  const apiSrc = fs.readFileSync(path.join(repoRoot, 'src/lib/api.ts'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(repoRoot, 'src/main.tsx'), 'utf8');

  // B01：事前校验与余额不足提示绝不泄露具体积分数字（含翻译升档与视频错档所有分支）
  const { validateScriptTurnContract } = await import('../../shared/script-types.ts');
  const upgradeErr = validateScriptTurnContract({
    mainAgent: 'translate',
    taskType: 'single_translate',
    hasVideoShots: false,
    hasTranslationLanguage: true,
    isMultiEpisodeContent: true,
  });
  assert.equal(upgradeErr.ok, false);
  assert.doesNotMatch(upgradeErr.error ?? '', /\d+\s*积分/, '事前档位提示不得暴露具体积分数字');

  const videoMismatchErr = validateScriptTurnContract({
    mainAgent: 'gm3-1',
    taskType: 'chat',
    hasVideoPayload: true,
    hasVideoShots: true,
    hasTranslationLanguage: false,
  });
  assert.equal(videoMismatchErr.ok, false);
  assert.doesNotMatch(videoMismatchErr.error ?? '', /\d+\s*积分/, '视频错档提示同样不得暴露事前积分数字');

  assert.doesNotMatch(standaloneSrc, /多集术语翻译（15 积分）|（5 积分）|（15 积分）/, '独立工具端不得残留事前积分标价');
  assert.doesNotMatch(studioSrc, /（5 积分）|（15 积分）/, '三栏工作台不得残留事前积分标价');

  // B02 & B05：首次异步前同步加锁、优先查账恢复、复用粘贴原文 materialId、等待异步存稿并保留补存失败正文
  assert.match(apiSrc, /await callbacks\.onDone\?\.\(pendingDone\)/, 'SSE 终态必须等待异步补存完成后再收尾');
  assert.match(standaloneSrc, /runningLockRef\.current = true/, '首次异步操作前必须同步锁定运行态防止慢上传连点双扣');
  assert.match(standaloneSrc, /reconcileUnresolvedSnapshot\(unresolvedTaskRef\.current/, '重按同一操作必须优先于上传和余额校验先查原任务');
  assert.match(standaloneSrc, /pastedMaterialCacheRef\.current/, '纯粘贴原文重发必须复用已上传素材 ID 防指纹漂移');
  assert.match(standaloneSrc, /const executeLockedToolStream = async/, '独立工具主运行与评分优化稿必须共用幂等结算内核');
  assert.match(standaloneSrc, /unsavedRecoveryText/, '补存失败时必须在界面保留可复制与可重试的生成正文');
  assert.match(standaloneSrc, /materialIds:\s*\[\]/, '评分一键生成优化稿必须显式传空 materialIds 隔离归档桶其他原稿');
  assert.match(standaloneSrc, /!meta\?\.internalScoringSource/, '结果筛选必须按结构化标记保留优化稿并隐藏内部源稿');
  assert.match(standaloneSrc, /inflightDocLoadIdsRef\.current/, '历史稿件懒加载失败必须按 ID 记录并停止自动重试循环');

  // B06 / B07 / B08 / B09 / B10 / B11 / B12
  assert.match(standaloneSrc, /combineNormalizedNovelMaterials/, '前后端多文件清洗拼接与分段必须使用同一同构函数');
  assert.match(standaloneSrc, /computeFullTextSignature/, '原稿身份签名必须扫描完整规范化全文而非跳步抽样');
  assert.match(standaloneSrc, /lastInitializedPlanKeyRef/, '回填上传素材 ID 时严禁将用户所选批次重置回第 1 批');
  assert.match(standaloneSrc, /confirmedBibleIdsBySource/, '历史稿确认设定必须按该稿所属作品隔离，严禁污染当前新书续写');
  assert.match(standaloneSrc, /api\.parseScriptDocx\(/, 'DOCX 上传必须先经服务端解析纯文本参与统一分章规划');
  assert.match(standaloneSrc, /completedNovelProgress/, '小说下一批必须绑定已成功覆盖进度与输出模式，禁止盲目跳章');
  assert.match(standaloneSrc, /expectedUpdatedAtById/, '同步提取资产必须携带条目版本乐观校验单事务入库');
  assert.match(standaloneSrc, /glossaryScopeKey = `\$\{currentSourceSig\}::\$\{targetMarket\}::\$\{targetLang\}`/, '术语锁定必须按作品+地区+语种严格隔离');
  assert.match(standaloneSrc, /估算 · \$\{fit\.hint\}/, '无匹配字幕时间码时口型校验必须明确提示为估算时间');
  assert.match(studioSrc, /pairedSelectedSubIds/, '三栏工作台视频拉片必须显式携带已勾选的配对字幕素材');
  assert.match(mainSrc, /pendingSkeletonProjectRef/, '套用骨架建新剧在附件上传失败重试时必须复用已建项目防重复建项');
  assert.match(mainSrc, /window\.location\.hash === startHash/, '用户已切走路由时迟到的建项请求不得强制跳转');

  // 行为校验：字幕说话人提取、无关字幕拒配、子串不抢占后序精确锚点、合法重叠时间码原样导出、全文签名全下标敏感
  const {
    extractCandidateGlossaryTerms,
    alignTranslationLinesWithCues,
    buildTranslatedSrt,
    computeFullTextSignature,
    combineNormalizedNovelMaterials,
    planNovelAdaptationBatches,
  } = await import('../../shared/four-tools-intelligence.ts');
  const subTerms = extractCandidateGlossaryTerms(
    `1\n00:00:01,000 --> 00:00:03,000\n林默：别开门！\n\n2\n00:00:04,000 --> 00:00:06,000\n林默：听我说，沈清还在里面。`,
  );
  assert.ok(subTerms.some((t) => t.sourceTerm === '林默'), 'SRT 字幕带时间码时必须能预提取出高频说话人');

  const unrelatedAligned = alignTranslationLinesWithCues(
    [{ sourceText: '别开门！', localizedText: "Don't open the door!" }],
    [{ index: 1, startSec: 45, endSec: 47, text: '今天天气真不错' }],
  );
  assert.equal(unrelatedAligned.hasMatchedTimeline, false, '条数相同但正文无关的字幕严禁错配时间轴');

  // B10：1–2 秒「别开门」、12–16 秒「开门」，只译「开门」必须命中 12–16 秒而非被前一条否定子串抢占
  const exactOverSub = alignTranslationLinesWithCues(
    [{ sourceText: '开门', localizedText: 'Open the door!' }],
    [
      { index: 1, startSec: 1, endSec: 2, text: '别开门' },
      { index: 2, startSec: 12, endSec: 16, text: '开门' },
    ],
  );
  assert.equal(exactOverSub.hasMatchedTimeline, true);
  assert.equal(exactOverSub.lines[0].startSec, 12);
  assert.equal(exactOverSub.lines[0].endSec, 16);

  // B10：两条合法重叠字幕 5.025–9.025 秒、7–8 秒，导出 SRT 必须原样保留真实起止时间码
  const overlapSrt = buildTranslatedSrt([
    { sourceText: '第一句', localizedText: 'Line one', startSec: 5.025, endSec: 9.025 },
    { sourceText: '第二句', localizedText: 'Line two', startSec: 7.0, endSec: 8.0 },
  ]);
  assert.match(overlapSrt, /00:00:05,025 --> 00:00:09,025/);
  assert.match(overlapSrt, /00:00:07,000 --> 00:00:08,000/, '已有真实时间码的重叠字幕严禁被顺延篡改');

  // B07：14209 字长文改动下标 7 的单字符必须生成不同签名
  const baseLong = '甲乙丙丁戊己庚辛壬癸' + '山川风月'.repeat(3550);
  const mutatedAt7 = baseLong.slice(0, 7) + '改' + baseLong.slice(8);
  assert.notEqual(computeFullTextSignature(baseLong), computeFullTextSignature(mutatedAt7));

  // B06：含前导空白的多文件无章号长文经 combineNormalizedNovelMaterials 清洗后分批完全确定
  const f1 = '  ' + '甲'.repeat(2500) + '\n\n' + '乙'.repeat(2500) + '\n\n' + '丙'.repeat(4200);
  const f2 = '丁'.repeat(3000) + '\n\n' + '戊'.repeat(3000);
  const combinedNorm = combineNormalizedNovelMaterials([f1, f2]);
  const clientPlan = planNovelAdaptationBatches(combinedNorm, '上篇.txt', 12000);
  const serverPlan = planNovelAdaptationBatches(
    combineNormalizedNovelMaterials([f1.trim(), f2.trim()]),
    '上篇.txt',
    12000,
  );
  assert.deepEqual(
    clientPlan.chapters.map((c) => [c.chapter, c.length, c.content.slice(0, 8)]),
    serverPlan.chapters.map((c) => [c.chapter, c.length, c.content.slice(0, 8)]),
  );
});

test('BeefTV 引擎路由选择、上下文导航同步判定与前端无硬编码路径守卫（B06/B10/B11）', () => {
  // B10：通用入口在授权+有下发路径时走 BeefTV；指定项目仅有 beeftvCanvasId 才走 BeefTV，未关联旧项目走内置画布
  assert.equal(resolveCanvasEngine({ beeftvEnabled: true, beeftvBasePath: '/beeftv/app' }), 'beeftv');
  assert.equal(resolveCanvasEngine({ beeftvEnabled: true, beeftvBasePath: '' }), 'tapcanvas');
  assert.equal(resolveCanvasEngine({ beeftvEnabled: false, beeftvBasePath: '/beeftv/app' }), 'tapcanvas');
  assert.equal(
    resolveCanvasEngine({ beeftvEnabled: true, beeftvBasePath: '/beeftv/app', project: { id: 'p-a', beeftvCanvasId: 'mf-a' } }),
    'beeftv',
  );
  assert.equal(
    resolveCanvasEngine({ beeftvEnabled: true, beeftvBasePath: '/beeftv/app', project: { id: 'p-c' } }),
    'tapcanvas',
  );
  assert.equal(buildBeeftvCanvasUrl('/beeftv/app', 'mf-a', 0), '/beeftv/app/canvas/mf-a');
  assert.equal(buildBeeftvCanvasUrl('/beeftv/app', undefined, 2), '/beeftv/app/canvas?_r=2');
  assert.equal(buildBeeftvCanvasUrl('', 'mf-a', 0), '');

  // B11：用户在 BeefTV 内部从 A 切到 B 后手动刷新，目标必须保留 B 而非退回外层 A
  assert.equal(
    resolveBeeftvReloadTarget({
      confirmedReady: true,
      confirmedDocNonce: 1,
      navDocNonce: 1,
      confirmedCanvasId: 'canvas-B',
      navTargetCanvasId: 'canvas-A',
      fallbackProjectCanvasId: 'canvas-A',
    }),
    'canvas-B',
  );
  // 内部退回列表页（confirmedCanvasId=undefined）后刷新，留在列表页
  assert.equal(
    resolveBeeftvReloadTarget({
      confirmedReady: true,
      confirmedDocNonce: 1,
      navDocNonce: 1,
      confirmedCanvasId: undefined,
      navTargetCanvasId: 'canvas-A',
      fallbackProjectCanvasId: 'canvas-A',
    }),
    undefined,
  );

  // B11：实际路径仍在列表页而旧上下文迟到时，显式打开 A 必须导航而非空发 sync 并消费信号
  assert.deepEqual(
    decideBeeftvSyncAction({
      cleanBasePath: '/beeftv/app',
      targetCanvasId: 'canvas-A',
      navDocNonce: 1,
      navTargetCanvasId: 'canvas-A',
      confirmedReady: true,
      confirmedDocNonce: 1,
      confirmedRoute: '/canvas/canvas-A',
      confirmedCanvasId: 'canvas-A',
      actualPathname: '/beeftv/app/canvas',
      pendingVersion: 3,
      lastSyncedVersion: 1,
    }),
    { kind: 'navigate', canvasId: 'canvas-A' },
  );

  // B11：同项目连续两次写入且已确认在 A 上，第二次直接发 post_sync 携带新版本号
  assert.deepEqual(
    decideBeeftvSyncAction({
      cleanBasePath: '/beeftv/app',
      targetCanvasId: 'canvas-A',
      navDocNonce: 2,
      navTargetCanvasId: 'canvas-A',
      confirmedReady: true,
      confirmedDocNonce: 2,
      confirmedRoute: '/canvas/canvas-A',
      confirmedCanvasId: 'canvas-A',
      actualPathname: '/beeftv/app/canvas/canvas-A',
      pendingVersion: 4,
      lastSyncedVersion: 3,
    }),
    { kind: 'post_sync', canvasId: 'canvas-A', version: 4 },
  );

  // B06：防回归守卫 — 前端 src/ 源码与公开产物中严禁硬编码内部入口路径字面量
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const forbiddenNeedle = '/' + 'beeftv/app';
  const scanDir = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) scanDir(full);
      else if (/\.(ts|tsx|js|jsx|css|html)$/.test(entry.name)) {
        const content = fs.readFileSync(full, 'utf8');
        assert.equal(
          content.includes(forbiddenNeedle),
          false,
          `公开前端文件 ${path.relative(repoRoot, full)} 不得硬编码内部 BeefTV 路径，请改由鉴权接口按授权下发`,
        );
      }
    }
  };
  scanDir(path.join(repoRoot, 'src'));
  const distAssetsDir = path.join(repoRoot, 'dist', 'assets');
  if (fs.existsSync(distAssetsDir)) {
    scanDir(distAssetsDir);
  }
});
