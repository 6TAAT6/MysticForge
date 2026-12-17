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
  SHOWCASE_CARDS,
} from '../../src/config.ts';
import { BRAND_LOGO_DATA_URL } from '../../src/assets/brandLogo.ts';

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
  assert.match(mainSrc, /<CanvasStudio[\s\S]*key=\{`\$\{user\.id\}:\$\{canvasRouteKey\}`\}/, '画布必须按账号与视图重建防串号');
  assert.match(canvasSrc, /event\.origin !== window\.location\.origin/, '画布跨窗口消息必须严格校验同源');
  assert.match(canvasSrc, /registerBeforeUpdateHook/, '画布壳必须接入热更新保护钩子防中断生成');
  assert.match(mainSrc, /clearCanvasBrowserState\(\)/, '退出与换号必须清理画布浏览器残留状态');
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
    'AI 视频生成',
    'AI 分镜图',
    '剧本拉片',
    'Agent 自主创作',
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
