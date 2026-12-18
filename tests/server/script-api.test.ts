/**
 * 剧本智能体端到端 API 与全链路防回归测试（覆盖 B01–B16 行为断言）：
 * - 工作台快照、流式 SSE 生成、回执剥离与版本化稿件落库；
 * - 任务级状态机幂等重放、单会话并发互斥、预扣同事务回滚、排空断连等待结算与待退补偿；
 * - 五协议截断/限长拒绝、错档视频与缺参拦截、停用模型显式报错；
 * - 多原稿顺序、超长尾章读取、剧本台词与失败轮零污染、设定同名替换与驳回、直接评分存源稿、译本 Word 双语回读与跨集术语沿用；
 * - 旧画布首次追加迁移、扩展字段保留与版本冲突保护、项目级书稿/角色隔离、资产手改基线保护、无台词与无时间码视频诚实转写。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createAppServer } from '../../server/app.ts';
import { buildManuscriptDocx } from '../../server/script-docx.ts';
import { extractDocxPlainText } from '../../server/script-manuscript.ts';

async function startTestServer(upstreamFetch: typeof fetch) {
  const server = createAppServer({ dbPath: ':memory:', upstreamFetch });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  return { server, base };
}

function makeFiveDimensions(quote = '这件事到此为止，谁也别再查下去。', scene = '1-1') {
  return [
    {
      dimension: '黄金前3秒钩子',
      score: 4,
      maxScore: 5,
      anchorSummary: '开场悬念明确',
      episodeScene: scene,
      quote,
      issue: '可更快亮出监控画面',
      fixSuggestion: '第1秒即切屏幕特写',
    },
    {
      dimension: '人物动机与弧光',
      score: 4,
      maxScore: 5,
      anchorSummary: '双方立场对立清晰',
      episodeScene: scene,
      quote,
      issue: '动机铺垫偏隐晦',
      fixSuggestion: '加半句旧案关联',
    },
    {
      dimension: '冲突升级密度',
      score: 4,
      maxScore: 5,
      anchorSummary: '怀表亮出形成反压',
      episodeScene: scene,
      quote,
      issue: '中段有一句缓冲',
      fixSuggestion: '删去过渡寒暄',
    },
    {
      dimension: '台词潜台词质感',
      score: 3,
      maxScore: 5,
      anchorSummary: '口吻可辨但偏直白',
      episodeScene: scene,
      quote,
      issue: '口头说教削弱压迫感',
      fixSuggestion: '改为直接伸手按死门锁开关',
    },
    {
      dimension: '集尾付费悬念卡点',
      score: 4,
      maxScore: 5,
      anchorSummary: '怀表悬念有效',
      episodeScene: scene,
      quote,
      issue: '危机还可再逼近一步',
      fixSuggestion: '结尾补门外脚步停住',
    },
  ];
}

async function getCredits(base: string, cookie: string): Promise<number> {
  const me = (await (await fetch(`${base}/api/auth/me`, { headers: { Cookie: cookie } })).json()) as {
    user: { credits: number };
  };
  return me.user.credits;
}

async function registerAndSeedTextModel(base: string, phone = '13800138000') {
  const regRes = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({
      phone,
      password: 'Password123!',
      nickname: '总编剧',
      agreedTerms: true,
    }),
  });
  assert.equal(regRes.status, 201);
  const cookie = regRes.headers.get('set-cookie')?.split(';')[0] ?? '';
  assert.ok(cookie);

  const provRes = await fetch(`${base}/api/tapcanvas/admin/providers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
    body: JSON.stringify({
      name: '测试文本渠道',
      protocol: 'openai',
      baseUrl: 'https://mock-llm.example.com/v1',
      apiKey: 'sk-test-secret',
      enabled: true,
    }),
  });
  assert.equal(provRes.status, 200);
  const prov = (await provRes.json()) as { id: string };

  const modRes = await fetch(`${base}/api/tapcanvas/admin/models`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
    body: JSON.stringify({
      providerId: prov.id,
      modelName: 'gpt-script-pro',
      requestModelKey: 'script-pro',
      displayLabel: '剧本主力模型',
      kind: 'text',
      creditCost: 5,
      enabled: true,
    }),
  });
  assert.equal(modRes.status, 200);
  const model = (await modRes.json()) as { id: number };

  const projRes = await fetch(`${base}/api/projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
    body: JSON.stringify({
      name: '雨夜悬疑短剧',
      kind: 'studio',
      style: '真人',
    }),
  });
  assert.equal(projRes.status, 201);
  const { project } = (await projRes.json()) as { project: { id: string; updatedAt: number } };

  return { cookie, projectId: project.id, providerId: prov.id, modelId: model.id };
}

test('剧本智能体全链路：真实扣费核验、设定同步资产基线保护、五维评分定位、Word 下载与画布版本保护', async () => {
  let callIndex = 0;
  let capturedVideoBody: Record<string, unknown> | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/audio/transcriptions')) {
      return new Response(
        JSON.stringify({
          text: '别开门，屋里还有第三个人！',
          segments: [{ start: 0.1, end: 2.6, text: '别开门，屋里还有第三个人！' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    callIndex += 1;
    if (callIndex === 1) {
      const reply = [
        '第01集',
        '',
        '1-1场  公寓玄关  夜  内',
        '',
        '人物：林默、沈清',
        '',
        '△门铃急响，林默盯着可视监控里的自己。',
        '',
        '林默：这件事到此为止，谁也别再查下去。',
        '',
        '沈清：（亮出旧怀表）那你先解释它怎么会在现场。',
        '```studio-meta',
        JSON.stringify({
          saveDocument: { title: '第1集剧本', kind: 'script' },
          bibleProposals: [
            {
              category: 'character',
              name: '林默',
              summary: '穿深灰风衣的调查员，左腕有旧疤',
              details: '冷静克制',
              sourceEpisode: '第01集',
            },
            {
              category: 'scene',
              name: '公寓玄关',
              summary: '冷蓝监控光与暖黄壁灯交错的狭窄玄关',
              details: '带防盗链木门',
            },
          ],
          timelineUpdate: {
            name: '第01集结尾状态',
            summary: '沈清亮出怀表，林默身份暴露在即',
            details: '怀表在沈清手中',
            sourceEpisode: '第01集',
          },
          suggestions: [
            { label: '对本集做五维评分', prompt: '请对第1集做五维评分并定位原句。', taskType: 'deep_scoring', recommended: true },
          ],
        }),
        '```',
      ].join('\n');

      const sseBody = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: reply.slice(0, 65) } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: reply.slice(65) }, finish_reason: 'stop' }] })}\n\n`,
        `data: [DONE]\n\n`,
      ].join('');
      return new Response(sseBody, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }

    if (callIndex === 2) {
      const scoreReply = [
        '已完成五维诊断，台词存在直白说教。',
        '```studio-meta',
        JSON.stringify({
          scoringReport: {
            overallScore: 76,
            verdict: '修改后可用',
            logline: '雨夜监控惊现另一个自己，旧怀表揭开双重身份',
            summary: '开篇钩子强，中段台词偏直白。',
            dimensions: makeFiveDimensions(),
          },
          suggestions: [{ label: '改写该场对白', prompt: '请按建议改写第1集对白。', taskType: 'polish' }],
        }),
        '```',
      ].join('\n');
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: scoreReply }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }

    capturedVideoBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const teardownReply = [
      '前 3 秒采用视觉悖论钩子。',
      '```studio-meta',
      JSON.stringify({
        teardownReport: {
          hookType: '视觉悖论',
          goldenThreeSecReview: '第1秒即出现监控里另一个自己',
          avgShotDurationSec: 2.5,
          payoffCliffhanger: '门缝递出工牌',
          reusableSkeleton: '安全空间异常→禁令短句→证据反转',
          shots: [
            {
              shotNumber: 1,
              timeRange: '0.0–2.8秒',
              startSec: 0,
              endSec: 2.8,
              shotScale: '特写',
              visualAction: '监控屏幕闪现湿透的主角',
              dialogue: '别开门，屋里还有第三个人！',
              hookOrBeat: '黄金钩子',
              emotionScore: 5,
            },
          ],
        },
        suggestions: [{ label: '启动参考剧再创作', prompt: '请用该骨架给出三个新方向。', taskType: 'coauthor_plan' }],
      }),
      '```',
    ].join('\n');
    return new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: teardownReply }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    );
  };

  const { server, base } = await startTestServer(mockFetch);
  try {
    const { cookie, projectId } = await registerAndSeedTextModel(base);
    assert.equal(await getCredits(base, cookie), 100);

    const wsRes = await fetch(`${base}/api/script/projects/${projectId}/workspace`, {
      headers: { Cookie: cookie },
    });
    assert.equal(wsRes.status, 200);
    const ws = (await wsRes.json()) as {
      activeSessionId: string;
      textModels: Array<{ key: string }>;
    };
    assert.equal(ws.textModels.length, 1);

    // 上传原生 Word (.docx)
    const sampleDocx = buildManuscriptDocx({
      title: '人物背景原稿',
      kind: 'outline',
      content: '林默曾是档案科调查员。',
    });
    const matRes = await fetch(`${base}/api/script/projects/${projectId}/materials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        name: '背景原稿.docx',
        docxBase64: sampleDocx.toString('base64'),
      }),
    });
    assert.equal(matRes.status, 201);
    const matJson = (await matRes.json()) as { material: { id: string; textPreview: string } };
    assert.match(matJson.material.textPreview, /档案科调查员/);

    // 第 1 轮：15 积分连写（100 -> 85）
    const streamRes1 = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        prompt: '请写第 1 集剧本，每集 1400 字，不要加入玄幻设定。',
        taskType: 'batch_episodes',
        expectedCreditCost: 15,
        materialIds: [matJson.material.id],
        idempotencyKey: 'turn-1',
      }),
    });
    assert.equal(streamRes1.status, 200);
    const sseText1 = await streamRes1.text();
    assert.doesNotMatch(sseText1, /```studio-meta/);
    assert.match(sseText1, /event: done/);
    assert.equal(await getCredits(base, cookie), 85, '连写 3 集档位必须真实扣减 15 积分');

    const wsAfter1 = (await (
      await fetch(`${base}/api/script/projects/${projectId}/workspace`, { headers: { Cookie: cookie } })
    ).json()) as {
      documents: Array<{ id: string; kind: string; version: number; stats: { hanCharacters: number } }>;
      bible: Array<{ id: string; category: string; name: string; status: string }>;
      requirements: Array<{ ruleText: string }>;
    };
    assert.equal(wsAfter1.documents.length, 1);
    const scriptDoc = wsAfter1.documents[0];
    assert.ok(wsAfter1.requirements.some((r) => r.ruleText.includes('1400')));
    assert.ok(wsAfter1.requirements.some((r) => r.ruleText.includes('不要加入玄幻')));

    const proposedChar = wsAfter1.bible.find((b) => b.name === '林默');
    assert.equal(proposedChar?.status, 'proposed');

    // 确认设定并同步到我的资产，再手改资产说明验证第二次同步不会覆盖手改（B15）
    const confirmRes = await fetch(`${base}/api/script/bible/${proposedChar!.id}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({ decision: 'confirm' }),
    });
    assert.equal(confirmRes.status, 200);

    const syncRes1 = await fetch(`${base}/api/script/projects/${projectId}/sync-assets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({}),
    });
    assert.equal(syncRes1.status, 200);
    const syncData1 = (await syncRes1.json()) as {
      counts: { character: number; scene: number };
      assets: Array<{ id: string; name: string; description: string; updatedAt: number }>;
    };
    assert.equal(syncData1.counts.character, 1);
    assert.equal(syncData1.counts.scene, 1);
    const linAsset = syncData1.assets.find((a) => a.name === '林默')!;
    assert.ok(linAsset);

    // 用户在「我的资产」手动修改林默的描述
    const manualPatch = await fetch(`${base}/api/assets/${linAsset.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        description: '用户手动精修后的林默资产造型说明',
        expectedUpdatedAt: linAsset.updatedAt,
      }),
    });
    assert.equal(manualPatch.status, 200);

    // 再次点击同步资产：不得覆盖用户的手改说明
    const syncRes2 = await fetch(`${base}/api/script/projects/${projectId}/sync-assets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({}),
    });
    assert.equal(syncRes2.status, 200);
    const syncData2 = (await syncRes2.json()) as {
      assets: Array<{ id: string; description: string }>;
    };
    assert.equal(
      syncData2.assets.find((a) => a.id === linAsset.id)?.description,
      '用户手动精修后的林默资产造型说明',
    );

    // 验证画布书稿与角色接口字段完整且按项目隔离（B14）
    const otherProjRes = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({ name: '另一部剧B', kind: 'studio', style: '动漫' }),
    });
    const otherProj = ((await otherProjRes.json()) as { project: { id: string } }).project;

    const booksA = (await (
      await fetch(`${base}/api/tapcanvas/assets/books?projectId=${projectId}`, { headers: { Cookie: cookie } })
    ).json()) as Array<{ bookId: string; chapterCount: number; title: string }>;
    assert.equal(booksA.length, 1);
    assert.equal(booksA[0].bookId, scriptDoc.id);
    assert.ok(booksA[0].chapterCount >= 1);

    const booksB = (await (
      await fetch(`${base}/api/tapcanvas/assets/books?projectId=${otherProj.id}`, { headers: { Cookie: cookie } })
    ).json()) as Array<unknown>;
    assert.equal(booksB.length, 0, '项目 B 不得串读同账号项目 A 的书稿');

    const crossBookIdx = await fetch(
      `${base}/api/tapcanvas/assets/books/${scriptDoc.id}/index?projectId=${otherProj.id}`,
      { headers: { Cookie: cookie } },
    );
    assert.equal(crossBookIdx.status, 404, '跨项目读取书稿索引必须返回 404');

    const validBookIdx = (await (
      await fetch(`${base}/api/tapcanvas/assets/books/${scriptDoc.id}/index?projectId=${projectId}`, {
        headers: { Cookie: cookie },
      })
    ).json()) as { bookId: string; chapters: Array<{ chapter: number; length: number }> };
    assert.equal(validBookIdx.bookId, scriptDoc.id);
    assert.ok(validBookIdx.chapters[0].length > 10);

    const validChapter = await fetch(
      `${base}/api/tapcanvas/assets/books/${scriptDoc.id}/chapter?projectId=${projectId}&chapter=1`,
      { headers: { Cookie: cookie } },
    );
    assert.equal(validChapter.status, 200);
    assert.match(((await validChapter.json()) as { content: string }).content, /林默/);

    const charsA = (await (
      await fetch(`${base}/api/tapcanvas/assets/character-library/characters?projectId=${projectId}`, {
        headers: { Cookie: cookie },
      })
    ).json()) as {
      total: number;
      syncState: { totalCharacters: number; importedCharacters: number } | null;
      characters: Array<{ name: string; character_id: string; identity_hint: string }>;
    };
    assert.equal(charsA.total, 1);
    assert.equal(charsA.characters[0].name, '林默');
    assert.ok(charsA.characters[0].character_id);
    assert.match(charsA.characters[0].identity_hint, /深灰风衣/);
    assert.equal(charsA.syncState?.totalCharacters, 1);

    const charsB = (await (
      await fetch(`${base}/api/tapcanvas/assets/character-library/characters?projectId=${otherProj.id}`, {
        headers: { Cookie: cookie },
      })
    ).json()) as { total: number; syncState: unknown };
    assert.equal(charsB.total, 0);
    assert.equal(charsB.syncState, null);

    // 下载 Word 并回读
    const docxDownload = await fetch(`${base}/api/script/documents/${scriptDoc.id}/docx`, {
      headers: { Cookie: cookie },
    });
    assert.equal(docxDownload.status, 200);
    assert.match(extractDocxPlainText(Buffer.from(await docxDownload.arrayBuffer())), /这件事到此为止/);

    // 第 2 轮：五维评分（85 -> 70），校验总分 76 与 matchedAnchorId
    const streamRes2 = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        prompt: '请做五维评分',
        mainAgent: 'scoring',
        taskType: 'deep_scoring',
        expectedCreditCost: 15,
        targetDocumentId: scriptDoc.id,
        idempotencyKey: 'turn-2',
      }),
    });
    assert.equal(streamRes2.status, 200);
    await streamRes2.text();
    assert.equal(await getCredits(base, cookie), 70);

    const wsAfter2 = (await (
      await fetch(`${base}/api/script/projects/${projectId}/workspace`, { headers: { Cookie: cookie } })
    ).json()) as {
      documents: Array<{ kind: string; structuredJson: string | null }>;
    };
    const scoreDoc = wsAfter2.documents.find((d) => d.kind === 'scoring');
    assert.ok(scoreDoc?.structuredJson);
    const parsedScore = JSON.parse(scoreDoc!.structuredJson!) as {
      overallScore: number;
      sourceDocumentId: string;
      dimensions: Array<{ matchedAnchorId: string | null }>;
    };
    assert.equal(parsedScore.overallScore, 76);
    assert.equal(parsedScore.sourceDocumentId, scriptDoc.id);
    assert.ok(parsedScore.dimensions[0].matchedAnchorId);

    // 第 3 轮：视频拉片（70 -> 55），校验关键帧图片已附带镜号标签与转写对齐（B16）
    const streamRes3 = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        prompt: '拆解上传视频',
        mainAgent: 'teardown',
        taskType: 'video_teardown',
        expectedCreditCost: 15,
        videoPayload: {
          durationSec: 12,
          wavBase64: Buffer.alloc(128, 1).toString('base64'),
          coverage: {
            totalDurationSec: 12,
            analyzedDurationSec: 12,
            audioAnalyzedSec: 12,
            audioStatus: 'audible',
            samplingMode: 'scene_cut',
          },
          shots: [
            {
              shotNumber: 1,
              startSec: 0,
              endSec: 2.8,
              durationSec: 2.8,
              thumbnailDataUrl: 'data:image/jpeg;base64,/9j/4AAQ',
            },
          ],
        },
        idempotencyKey: 'turn-3',
      }),
    });
    assert.equal(streamRes3.status, 200);
    await streamRes3.text();
    assert.equal(await getCredits(base, cookie), 55);
    assert.match(JSON.stringify(capturedVideoBody), /关键帧附图 → 镜 #1/, '发送给多模态模型的关键帧必须标注镜号与时间');
    assert.match(JSON.stringify(capturedVideoBody), /别开门，屋里还有第三个人/, '带时间码转写应精确对齐进对应镜头');
  } finally {
    await server.shutdown();
  }
});

test('B01 & B02：同键重放绝不重复调用上游或退掉已成功积分；预扣写库异常原子回滚；退款故障转待退自动补偿；排空断连等待结算后再关库', async () => {
  let upstreamCalls = 0;
  let shouldFailUpstream = false;
  let holdStreamResolve: (() => void) | null = null;
  let holdMode = false;

  const mockFetch: typeof fetch = async (_input, init) => {
    upstreamCalls += 1;
    if (holdMode) {
      await new Promise<void>((resolve) => {
        if (init?.signal?.aborted) {
          resolve();
          return;
        }
        holdStreamResolve = resolve;
        init?.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      throw new Error('aborted during drain');
    }
    if (shouldFailUpstream) {
      return new Response('boom', { status: 502 });
    }
    const body = `data: ${JSON.stringify({ choices: [{ delta: { content: '第一轮构思正文。' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };

  const { server, base } = await startTestServer(mockFetch);
  try {
    const { cookie, projectId } = await registerAndSeedTextModel(base);
    const ws = (await (
      await fetch(`${base}/api/script/projects/${projectId}/workspace`, { headers: { Cookie: cookie } })
    ).json()) as { activeSessionId: string };

    // 1. 首次执行（100 -> 95，上游调用 1 次）
    const r1 = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({ prompt: '构思大纲', taskType: 'chat', idempotencyKey: 'stable-key-1' }),
    });
    assert.equal(r1.status, 200);
    await r1.text();
    assert.equal(upstreamCalls, 1);
    assert.equal(await getCredits(base, cookie), 95);

    // 2. 同键重放（即便此时上游故障，也必须直接回放原成果，上游调用保持 1 次，余额保持 95 绝不被倒退回 100！）
    shouldFailUpstream = true;
    const r2 = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({ prompt: '构思大纲', taskType: 'chat', idempotencyKey: 'stable-key-1' }),
    });
    assert.equal(r2.status, 200);
    const replayText = await r2.text();
    assert.match(replayText, /"replayed":true/);
    assert.match(replayText, /第一轮构思正文/);
    assert.equal(upstreamCalls, 1);
    assert.equal(await getCredits(base, cookie), 95);

    // 同键篡改参数必须 409 拒绝
    const rConflict = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({ prompt: '另一个参数', taskType: 'chat', idempotencyKey: 'stable-key-1' }),
    });
    assert.equal(rConflict.status, 409);
    assert.equal(await getCredits(base, cookie), 95);

    // 3. 故障注入：模拟预扣后插入用户消息失败，整个短事务必须回滚（余额仍为 95）
    server.db.exec(`
      CREATE TEMP TRIGGER fault_user_msg BEFORE INSERT ON script_messages
      WHEN NEW.content LIKE '%触发消息写库故障%'
      BEGIN
        SELECT RAISE(ABORT, 'simulated message insert failure');
      END;
    `);
    const rFaultMsg = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({ prompt: '触发消息写库故障', taskType: 'chat', idempotencyKey: 'fault-msg-key' }),
    });
    assert.equal(rFaultMsg.status, 500);
    server.db.exec('DROP TRIGGER fault_user_msg;');
    assert.equal(await getCredits(base, cookie), 95, '消息写库失败时预扣积分必须同事务原子回滚');

    // 4. 故障注入：模拟上游失败且退款流水插入失败 -> 不得伪报 refundedCredits:5，须标记 refund_pending 并在恢复后自动补偿
    server.db.exec(`
      CREATE TEMP TRIGGER fault_refund_ledger BEFORE INSERT ON credit_ledger
      WHEN NEW.biz_type = 'refund'
      BEGIN
        SELECT RAISE(ABORT, 'simulated refund ledger failure');
      END;
    `);
    const rFaultRefund = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({ prompt: '触发退款故障', taskType: 'chat', idempotencyKey: 'fault-refund-key' }),
    });
    const faultRefundSse = await rFaultRefund.text();
    assert.match(faultRefundSse, /"refundedCredits":0/);
    assert.match(faultRefundSse, /"refundPending":true/);
    assert.equal(await getCredits(base, cookie), 90);

    // 移除故障后查询任务状态，自动补偿回 95 积分
    server.db.exec('DROP TRIGGER fault_refund_ledger;');
    const taskCheck = (await (
      await fetch(`${base}/api/script/tasks/fault-refund-key`, { headers: { Cookie: cookie } })
    ).json()) as { status: string; refunded: boolean; credits: number };
    assert.equal(taskCheck.status, 'failed');
    assert.equal(taskCheck.refunded, true);
    assert.equal(taskCheck.credits, 95);

    // 5. 排空关闭叠加客户端断连：shutdown() 必须等待在途流退款落库完成后才关闭 SQLite
    holdMode = true;
    const clientAbort = new AbortController();
    const inflightReq = fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({ prompt: '测试排空断连结算', taskType: 'chat', idempotencyKey: 'drain-abort-key' }),
      signal: clientAbort.signal,
    });
    const inflightResp = await inflightReq;
    const reader = inflightResp.body!.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    assert.match(firstChunk, /event: meta/);

    const shutdownPromise = server.shutdown();
    clientAbort.abort();
    (holdStreamResolve as (() => void) | null)?.();
    await shutdownPromise;
    // 若数据库在结算前提前关闭，上方 shutdown 期间退款会抛错；此处平稳完成即证明排空等待生效
  } finally {
    try {
      await server.shutdown();
    } catch {
      // 已在用例末尾主动关闭
    }
  }
});

test('B03、B04 & S1：五协议截断/仅回执均拒绝并退分；错档视频、缺镜头、多集低档翻译与停用模型均在扣费前拦截', async () => {
  let mode: 'trunc_openai' | 'length_openai' | 'meta_only' | 'trunc_gemini' | 'trunc_anthropic' = 'trunc_openai';
  let upstreamCount = 0;

  const mockFetch: typeof fetch = async () => {
    upstreamCount += 1;
    if (mode === 'trunc_openai') {
      // 缺少 [DONE] 与 finish_reason
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: '半截正文' } }] })}\n\n`, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    if (mode === 'length_openai') {
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: '超长截断' }, finish_reason: 'length' }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }
    if (mode === 'meta_only') {
      const onlyMeta = '```studio-meta\n{"suggestions":[]}\n```';
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: onlyMeta }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }
    if (mode === 'trunc_gemini') {
      return new Response(
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: '半截Gemini' }] } }] })}\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }
    return new Response(
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { text: '半截Claude' } })}\n\n`,
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    );
  };

  const { server, base } = await startTestServer(mockFetch);
  try {
    const { cookie, projectId } = await registerAndSeedTextModel(base);
    // 额外注册 Gemini 与 Anthropic 模型验证五协议终止标志校验
    for (const [proto, key] of [
      ['gemini', 'gem-pro'],
      ['anthropic', 'claude-pro'],
    ] as const) {
      const p = (await (
        await fetch(`${base}/api/tapcanvas/admin/providers`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
          body: JSON.stringify({
            name: proto,
            protocol: proto,
            baseUrl: `https://${proto}.example.com`,
            apiKey: 'sk-1',
            enabled: true,
          }),
        })
      ).json()) as { id: string };
      await fetch(`${base}/api/tapcanvas/admin/models`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({
          providerId: p.id,
          modelName: key,
          requestModelKey: key,
          displayLabel: key,
          kind: 'text',
          creditCost: 5,
          enabled: true,
        }),
      });
    }

    const ws = (await (
      await fetch(`${base}/api/script/projects/${projectId}/workspace`, { headers: { Cookie: cookie } })
    ).json()) as { activeSessionId: string };

    // 1. B04 错档校验：5 积分 text_teardown 携带 videoPayload -> 400 且 0 调用
    const wrongTierVideo = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        prompt: '错档拉片',
        mainAgent: 'teardown',
        taskType: 'text_teardown',
        videoPayload: { shots: [{ shotNumber: 1, startSec: 0, endSec: 2, durationSec: 2 }] },
        idempotencyKey: 'b04-1',
      }),
    });
    assert.equal(wrongTierVideo.status, 400);
    assert.equal(upstreamCount, 0);

    // video_teardown 缺少镜头 -> 400
    const emptyVideo = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        prompt: '空视频拉片',
        mainAgent: 'teardown',
        taskType: 'video_teardown',
        idempotencyKey: 'b04-2',
      }),
    });
    assert.equal(emptyVideo.status, 400);

    // 多集文本试图用 5 积分 single_translate -> 409
    const multiEpLowTier = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        prompt: '第1集\n1-1 玄关\n甲：你好。\n第2集\n2-1 客厅\n乙：再见。',
        mainAgent: 'translate',
        taskType: 'single_translate',
        translationConfig: { targetMarket: '北美', scriptLanguage: '简体中文', dialogueLanguage: '英语', promptLanguage: '英语' },
        idempotencyKey: 'b04-3',
      }),
    });
    assert.equal(multiEpLowTier.status, 409);

    // 显式指定已下线/不存在的 modelKey -> 409 不静默改投（S1）
    const disabledModel = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        prompt: '指定下线模型',
        modelKey: 'offline-model-x',
        taskType: 'chat',
        idempotencyKey: 's1-offline',
      }),
    });
    assert.equal(disabledModel.status, 409);
    assert.equal(await getCredits(base, cookie), 100);

    // 2. B03 各协议截断与仅回执均触发失败退分，绝不存半截稿或回填原始回执
    for (const [m, modelKey] of [
      ['trunc_openai', 'script-pro'],
      ['length_openai', 'script-pro'],
      ['meta_only', 'script-pro'],
      ['trunc_gemini', 'gem-pro'],
      ['trunc_anthropic', 'claude-pro'],
    ] as const) {
      mode = m;
      const res = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({
          prompt: `测试截断-${m}`,
          modelKey,
          taskType: 'chat',
          idempotencyKey: `b03-${m}`,
        }),
      });
      const sse = await res.text();
      assert.match(sse, /event: error/, `${m} 必须判为错误`);
      assert.match(sse, /"refundedCredits":5/, `${m} 必须全额退回 5 积分`);
    }
    assert.equal(await getCredits(base, cookie), 100);

    const wsAfter = (await (
      await fetch(`${base}/api/script/projects/${projectId}/workspace`, { headers: { Cookie: cookie } })
    ).json()) as { documents: unknown[] };
    assert.equal(wsAfter.documents.length, 0, '截断流不得保存任何残缺稿件');
  } finally {
    await server.shutdown();
  }
});

test('B06、B08、B09、B10、B11 & B16：单会话并发互斥、回收站拦截、原稿顺序与长篇尾章、台词零误判、同名设定替换、直接评分存源稿、译本 Word 双语回读及空音轨诚实处理', async () => {
  const capturedBodies: string[] = [];
  let releaseSlowTurn: (() => void) | null = null;
  let slowMode = false;
  let asrMode: 'empty_segments' | 'no_timestamps' = 'empty_segments';
  let responseKind: 'normal' | 'direct_score' | 'translate_ep1' | 'translate_ep2' | 'bible_v1' | 'bible_v2' | 'bible_v3' = 'normal';

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/audio/transcriptions')) {
      if (asrMode === 'empty_segments') {
        return new Response(JSON.stringify({ segments: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ text: '无时间码全片旁白摘要' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const rawReq = String(init?.body ?? '');
    capturedBodies.push(rawReq);

    if (slowMode) {
      await new Promise<void>((resolve) => {
        releaseSlowTurn = resolve;
      });
    }

    let reply = '常规回复正文。';
    if (responseKind === 'direct_score') {
      reply = [
        '已完成直接上传剧本评分。',
        '```studio-meta',
        JSON.stringify({
          scoringReport: {
            overallScore: 76,
            verdict: '修改后可用',
            logline: '测试直接评分存源稿',
            summary: '结构清晰',
            dimensions: makeFiveDimensions('直接评分原句锚点测试台词。', '1-1'),
          },
        }),
        '```',
      ].join('\n');
    } else if (responseKind === 'translate_ep1' || responseKind === 'translate_ep2') {
      reply = [
        '已完成。',
        '```studio-meta',
        JSON.stringify({
          translationReport: {
            config: {
              targetMarket: '北美',
              scriptLanguage: '简体中文',
              dialogueLanguage: '英语',
              promptLanguage: '英语',
            },
            glossary: [{ sourceTerm: '林默', targetTerm: 'Liam', category: '人名', note: '主角英文名' }],
            lines: [
              {
                anchorId: 'L1',
                speaker: '林默',
                sourceText: '别开门！',
                localizedText: "Don't open that door!",
                lipSyncHint: '短促三音节',
              },
            ],
            culturalNotes: ['采用美式悬疑短句'],
          },
        }),
        '```',
      ].join('\n');
    } else if (responseKind === 'bible_v1') {
      reply =
        '设定初稿。\n```studio-meta\n' +
        JSON.stringify({
          bibleProposals: [{ category: 'character', name: '沈清', summary: '法医，冷静理性', details: '白大褂' }],
        }) +
        '\n```';
    } else if (responseKind === 'bible_v2') {
      reply =
        '设定改稿提案。\n```studio-meta\n' +
        JSON.stringify({
          bibleProposals: [{ category: 'character', name: '沈清', summary: '彻底黑化叛变', details: '反派' }],
        }) +
        '\n```';
    } else if (responseKind === 'bible_v3') {
      reply =
        '视觉锁定补充。\n```studio-meta\n' +
        JSON.stringify({
          visualAssets: [
            {
              name: '沈清',
              assetCategory: '人设',
              visualAppearance: '法医，银框眼镜配深蓝风衣',
              consistencyAnchor: '右耳银色耳骨夹',
              sourceRef: '第02集',
            },
          ],
        }) +
        '\n```';
    }

    return new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: reply }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    );
  };

  const { server, base } = await startTestServer(mockFetch);
  try {
    const { cookie, projectId } = await registerAndSeedTextModel(base);

    // 1. B06：audio 项目禁止访问剧本工作台；手动保存文档拒绝其他项目的 sessionId
    const audioProj = ((await (
      await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({ name: '配音项目', kind: 'audio', style: '真人' }),
      })
    ).json()) as { project: { id: string } }).project;
    const audioWs = await fetch(`${base}/api/script/projects/${audioProj.id}/workspace`, {
      headers: { Cookie: cookie },
    });
    assert.equal(audioWs.status, 400);

    const otherStudio = ((await (
      await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({ name: '剧目二', kind: 'studio', style: '真人' }),
      })
    ).json()) as { project: { id: string } }).project;
    const otherWs = (await (
      await fetch(`${base}/api/script/projects/${otherStudio.id}/workspace`, { headers: { Cookie: cookie } })
    ).json()) as { activeSessionId: string };

    const crossSessionSave = await fetch(`${base}/api/script/projects/${projectId}/documents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        title: '手改稿',
        kind: 'script',
        content: '第1集\n1-1 客厅\n△测试。',
        sessionId: otherWs.activeSessionId,
      }),
    });
    assert.equal(crossSessionSave.status, 400, '不得接受其他项目的会话 ID');

    // 2. B06：单会话并发写轮互斥 + 流中移入回收站自动中止退分
    slowMode = true;
    const trashProj = ((await (
      await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({ name: '待删剧目', kind: 'studio', style: '真人' }),
      })
    ).json()) as { project: { id: string; updatedAt: number } }).project;
    const trashWs = (await (
      await fetch(`${base}/api/script/projects/${trashProj.id}/workspace`, { headers: { Cookie: cookie } })
    ).json()) as { activeSessionId: string };

    const pSlow = fetch(`${base}/api/script/sessions/${trashWs.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({ prompt: '第一轮慢请求', taskType: 'chat', idempotencyKey: 'conc-1' }),
    });
    // 等待慢请求进入上游
    while (!releaseSlowTurn) await new Promise((r) => setTimeout(r, 15));

    // 同会话并发发起第 2 轮必须立即 409 拒绝
    const pConcurrent = await fetch(`${base}/api/script/sessions/${trashWs.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({ prompt: '第二轮并发请求', taskType: 'chat', idempotencyKey: 'conc-2' }),
    });
    assert.equal(pConcurrent.status, 409);

    // 在流进行中把项目移入回收站 -> 流结束提交时必须检测到已删除并全额退回 5 积分！
    const trashAction = await fetch(`${base}/api/projects/${trashProj.id}/trash`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({}),
    });
    assert.equal(trashAction.status, 200);

    slowMode = false;
    (releaseSlowTurn as () => void)();
    const slowSse = await (await pSlow).text();
    assert.match(slowSse, /event: error/);
    assert.match(slowSse, /"refundedCredits":5/);
    assert.equal(await getCredits(base, cookie), 100);

    // 3. B08：上传 3 章原稿 + 已有手改第 5 集稿件续写 -> 严格保序且同时携带所选稿件正文；超长 25 章原著可按指令读取尾章
    const ws = (await (
      await fetch(`${base}/api/script/projects/${projectId}/workspace`, { headers: { Cookie: cookie } })
    ).json()) as { activeSessionId: string };

    const matIds: string[] = [];
    for (const label of ['第一章初遇标记', '第二章暗流标记', '第三章决裂标记']) {
      const m = (await (
        await fetch(`${base}/api/script/projects/${projectId}/materials`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
          body: JSON.stringify({ name: `${label}.txt`, textContent: `正文内容：${label}` }),
        })
      ).json()) as { material: { id: string } };
      matIds.push(m.material.id);
    }

    const savedEp5 = ((await (
      await fetch(`${base}/api/script/projects/${projectId}/documents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({
          title: '第5集手改稿',
          kind: 'script',
          content: '第05集\n5-1 天台\n△手改版关键独有剧情锚点。',
          sessionId: ws.activeSessionId,
        }),
      })
    ).json()) as { document: { id: string } }).document;

    await (
      await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({
          prompt: '请顺着当前第5集手改稿续写第6集',
          taskType: 'chat',
          materialIds: matIds,
          targetDocumentId: savedEp5.id,
          idempotencyKey: 'b08-order',
        }),
      })
    ).text();

    const lastPromptBody = capturedBodies[capturedBodies.length - 1];
    const idx1 = lastPromptBody.indexOf('第一章初遇标记');
    const idx2 = lastPromptBody.indexOf('第二章暗流标记');
    const idx3 = lastPromptBody.indexOf('第三章决裂标记');
    assert.ok(idx1 > 0 && idx2 > idx1 && idx3 > idx2, '多份原稿必须严格按传入顺序注入上下文');
    assert.match(lastPromptBody, /手改版关键独有剧情锚点/, '有原稿时续写不得漏掉当前选中的手改稿正文');

    // 超长 25 章小说读取尾章（总字数 > 60,000 字）
    const longNovel = Array.from({ length: 25 }, (_, i) => {
      const chNo = i + 1;
      const filler = `第${chNo}章情节推进描述。`.repeat(260);
      return `第${chNo}章 章节标题${chNo}\n${filler}${chNo === 25 ? '【全书大结局终极真相水落石出】' : ''}`;
    }).join('\n\n');
    assert.ok(longNovel.length > 60_000);

    const longMat = ((await (
      await fetch(`${base}/api/script/projects/${projectId}/materials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({ name: '二十五章长篇原著.txt', textContent: longNovel }),
      })
    ).json()) as { material: { id: string } }).material;

    await (
      await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({
          prompt: '请拆解尾章大结局的核心反转',
          taskType: 'chat',
          materialIds: [longMat.id],
          idempotencyKey: 'b08-tail',
        }),
      })
    ).text();
    const tailPromptBody = capturedBodies[capturedBodies.length - 1];
    assert.match(tailPromptBody, /全书大结局终极真相水落石出/, '超长原著指定尾章时必须能读取末尾章节');
    assert.match(tailPromptBody, /实际读取第/, '未覆盖全书时必须标明实际读取章节范围');

    // 4. B09：台词「甲：不要打开门，灯不能亮。」绝不被误判为硬要求；同名人物改设支持驳回与原子替换
    await (
      await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({
          prompt: '甲：不要打开门，灯不能亮。\n乙：禁止靠近窗户。',
          taskType: 'polish',
          idempotencyKey: 'b09-dialogue',
        }),
      })
    ).text();

    const wsAfterDialogue = (await (
      await fetch(`${base}/api/script/projects/${projectId}/workspace`, { headers: { Cookie: cookie } })
    ).json()) as { requirements: Array<{ ruleText: string }> };
    assert.equal(wsAfterDialogue.requirements.length, 0, '剧本角色对白中的禁令词绝不能污染跨轮硬性要求');

    responseKind = 'bible_v1';
    await (
      await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({ prompt: '生成沈清设定', taskType: 'chat', idempotencyKey: 'b09-b1' }),
      })
    ).text();
    let bibleList = ((await (
      await fetch(`${base}/api/script/projects/${projectId}/workspace`, { headers: { Cookie: cookie } })
    ).json()) as { bible: Array<{ id: string; name: string; status: string; replacesId?: string | null }> }).bible;
    const shenV1 = bibleList.find((b) => b.name === '沈清' && b.status === 'proposed')!;
    await fetch(`${base}/api/script/bible/${shenV1.id}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({ decision: 'confirm' }),
    });

    // 同名改设 V2 -> 驳回改设 -> 下一轮沈清原设定仍在已确认设定中，仅驳回其黑化改动
    responseKind = 'bible_v2';
    await (
      await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({ prompt: '尝试改沈清设定', taskType: 'chat', idempotencyKey: 'b09-b2' }),
      })
    ).text();
    bibleList = ((await (
      await fetch(`${base}/api/script/projects/${projectId}/workspace`, { headers: { Cookie: cookie } })
    ).json()) as { bible: Array<{ id: string; name: string; status: string; replacesId?: string | null }> }).bible;
    const shenV2 = bibleList.find((b) => b.name === '沈清' && b.status === 'proposed')!;
    assert.equal(shenV2.replacesId, shenV1.id);
    await fetch(`${base}/api/script/bible/${shenV2.id}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({ decision: 'reject' }),
    });

    // 同名视觉资产锁定 V3 -> 不会被忽略，确认后原子替换 V1（仅剩 1 条 confirmed 沈清）
    responseKind = 'bible_v3';
    await (
      await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({ prompt: '补充沈清视觉锚点', taskType: 'chat', idempotencyKey: 'b09-b3' }),
      })
    ).text();
    const bodyWithRejectedMod = capturedBodies[capturedBodies.length - 1];
    assert.match(bodyWithRejectedMod, /法医，冷静理性/, '驳回改设后原设定仍须生效');
    assert.match(bodyWithRejectedMod, /已驳回对「人物·沈清」的变更提案/, '驳回改设只能针对该变更');

    bibleList = ((await (
      await fetch(`${base}/api/script/projects/${projectId}/workspace`, { headers: { Cookie: cookie } })
    ).json()) as { bible: Array<{ id: string; name: string; status: string; summary: string }> }).bible;
    const shenV3 = bibleList.find((b) => b.name === '沈清' && b.status === 'proposed')!;
    assert.ok(shenV3, '同名人物的视觉锁定补充不得被静默忽略');
    await fetch(`${base}/api/script/bible/${shenV3.id}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({ decision: 'confirm' }),
    });
    bibleList = ((await (
      await fetch(`${base}/api/script/projects/${projectId}/workspace`, { headers: { Cookie: cookie } })
    ).json()) as { bible: Array<{ id: string; name: string; status: string; summary: string }> }).bible;
    const confirmedShen = bibleList.filter((b) => b.name === '沈清' && b.status === 'confirmed');
    assert.equal(confirmedShen.length, 1, '确认同名新设定后必须原子替换旧条目');
    assert.match(confirmedShen[0].summary, /银框眼镜/);

    // 5. B10：新项目直接上传原稿评分（库内尚无 script_documents），自动保存待评原稿并绑定 sourceDocumentId 与 matchedAnchorId
    await fetch(`${base}/api/credits/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({}),
    });
    const scoreOnlyMat = ((await (
      await fetch(`${base}/api/script/projects/${otherStudio.id}/materials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({
          name: '直接送审原剧.txt',
          textContent: '第01集\n1-1 审讯室 夜 内\n人物：高队\n高队：直接评分原句锚点测试台词。',
        }),
      })
    ).json()) as { material: { id: string } }).material;

    responseKind = 'direct_score';
    await (
      await fetch(`${base}/api/script/sessions/${otherWs.activeSessionId}/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({
          prompt: '',
          mainAgent: 'scoring',
          taskType: 'deep_scoring',
          materialIds: [scoreOnlyMat.id],
          idempotencyKey: 'b10-direct-score',
        }),
      })
    ).text();

    const otherWsAfterScore = (await (
      await fetch(`${base}/api/script/projects/${otherStudio.id}/workspace`, { headers: { Cookie: cookie } })
    ).json()) as { documents: Array<{ id: string; kind: string; structuredJson: string | null }> };
    const savedSource = otherWsAfterScore.documents.find((d) => d.kind === 'script');
    const savedScore = otherWsAfterScore.documents.find((d) => d.kind === 'scoring');
    assert.ok(savedSource, '直接上传评分必须自动保存可回看的原稿文档');
    const scoreMeta = JSON.parse(savedScore!.structuredJson!) as {
      sourceDocumentId: string;
      dimensions: Array<{ matchedAnchorId: string | null }>;
    };
    assert.equal(scoreMeta.sourceDocumentId, savedSource!.id);
    assert.ok(scoreMeta.dimensions[0].matchedAnchorId);

    // 6. B11：简短 cleanText 配完整双语行和术语表 -> Word 回读包含完整译文与术语表，且下一集自动继承术语表、不拿旧译本当源稿
    responseKind = 'translate_ep1';
    await (
      await fetch(`${base}/api/script/sessions/${otherWs.activeSessionId}/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({
          prompt: '翻译第1集',
          mainAgent: 'translate',
          taskType: 'single_translate',
          translationConfig: { targetMarket: '北美', scriptLanguage: '简体中文', dialogueLanguage: '英语', promptLanguage: '英语' },
          idempotencyKey: 'b11-ep1',
        }),
      })
    ).text();

    const wsAfterTrans1 = (await (
      await fetch(`${base}/api/script/projects/${otherStudio.id}/workspace`, { headers: { Cookie: cookie } })
    ).json()) as { documents: Array<{ id: string; kind: string }> };
    const transDoc1 = wsAfterTrans1.documents.find((d) => d.kind === 'translation')!;
    const transDocxBuf = Buffer.from(
      await (
        await fetch(`${base}/api/script/documents/${transDoc1.id}/docx`, { headers: { Cookie: cookie } })
      ).arrayBuffer(),
    );
    const transDocxText = extractDocxPlainText(transDocxBuf);
    assert.match(transDocxText, /Liam/);
    assert.match(transDocxText, /Don't open that door!/, '译本 Word 下载必须包含双语对白，不能只有“已完成。”');

    responseKind = 'translate_ep2';
    await (
      await fetch(`${base}/api/script/sessions/${otherWs.activeSessionId}/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({
          prompt: '继续翻译下一场',
          mainAgent: 'translate',
          taskType: 'single_translate',
          translationConfig: { targetMarket: '北美', scriptLanguage: '简体中文', dialogueLanguage: '英语', promptLanguage: '英语' },
          idempotencyKey: 'b11-ep2',
        }),
      })
    ).text();
    const ep2Prompt = capturedBodies[capturedBodies.length - 1];
    assert.match(ep2Prompt, /林默 → Liam/, '下一集同语种翻译必须自动带回已锁定的术语表');
    assert.doesNotMatch(ep2Prompt, /当前选中工作稿件：[^\n]*译本/, '不得把旧译本当作新一轮待译源稿');

    // 7. B16：语音转写返回 {"segments":[]} 或无时间码全文时，绝不把字面量 JSON 或整段文字伪造进单镜台词
    responseKind = 'normal';
    asrMode = 'empty_segments';
    await (
      await fetch(`${base}/api/script/sessions/${otherWs.activeSessionId}/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({
          prompt: '拆解无对白视频',
          mainAgent: 'teardown',
          taskType: 'video_teardown',
          videoPayload: {
            durationSec: 8,
            wavBase64: Buffer.alloc(128, 2).toString('base64'),
            shots: [{ shotNumber: 1, startSec: 0, endSec: 4, durationSec: 4 }],
          },
          idempotencyKey: 'b16-empty',
        }),
      })
    ).text();
    const emptyAsrPrompt = capturedBodies[capturedBodies.length - 1];
    assert.doesNotMatch(emptyAsrPrompt, /"segments":\[\]/, '空分段 JSON 绝不能变成伪造台词字符串');
    assert.match(emptyAsrPrompt, /未识别出人声对白/);

    asrMode = 'no_timestamps';
    await (
      await fetch(`${base}/api/script/sessions/${otherWs.activeSessionId}/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({
          prompt: '拆解无时间码转写视频',
          mainAgent: 'teardown',
          taskType: 'video_teardown',
          videoPayload: {
            durationSec: 10,
            wavBase64: Buffer.alloc(128, 3).toString('base64'),
            shots: [
              { shotNumber: 1, startSec: 0, endSec: 5, durationSec: 5 },
              { shotNumber: 2, startSec: 5, endSec: 10, durationSec: 5 },
            ],
          },
          idempotencyKey: 'b16-notime',
        }),
      })
    ).text();
    const noTimePrompt = capturedBodies[capturedBodies.length - 1];
    assert.match(noTimePrompt, /镜1｜0–5秒｜暂无转写/);
    assert.match(noTimePrompt, /镜2｜5–10秒｜暂无转写/, '无时间码的整段文本不得拆抄冒充每镜转写');
    assert.match(noTimePrompt, /无时间码的整段转写文本/);
  } finally {
    await server.shutdown();
  }
});

test('B12 & B13：旧 studio 画布首次追加无损迁移原节点与视口、保留 sceneCreationProgress 扩展字段、支持 expectedRevision 冲突拦截与 ensure-canvas 初始化', async () => {
  const mockFetch: typeof fetch = async () => new Response('unused', { status: 500 });
  const { server, base } = await startTestServer(mockFetch);
  try {
    const { cookie } = await registerAndSeedTextModel(base, '13900139000');

    // 创建一个带自定义旧版 canvasData 节点与视口的 studio 项目
    const legacyProj = ((await (
      await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({
          name: '历史旧画布剧本',
          kind: 'studio',
          style: '真人',
          canvasData: {
            viewport: { x: 120, y: -45, zoom: 1.25 },
            nodes: [{ id: 'legacy-node-1', type: 'idea', title: '旧版世界观卡片', content: '保留不丢', x: 88, y: 96 }],
          },
        }),
      })
    ).json()) as { project: { id: string } }).project;

    // 保存一份分场剧本用于拆镜
    const doc = ((await (
      await fetch(`${base}/api/script/projects/${legacyProj.id}/documents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({
          title: '第1集定稿',
          kind: 'script',
          content: '第01集\n1-1 玄关 夜 内\n△门锁转动。',
        }),
      })
    ).json()) as { document: { id: string } }).document;

    // 不携带 expectedRevision 的无版本推送必须 400 拒绝，防止覆盖其他标签页刚写入的节点（B12）
    const unversionedPush = await fetch(`${base}/api/script/projects/${legacyProj.id}/push-to-canvas`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({ documentId: doc.id, mode: 'append' }),
    });
    assert.equal(unversionedPush.status, 400);

    // 先通过 ensure-canvas 锁定流 ID 与当前版本号（同时无损迁移旧版 canvas_json 的 legacy-node-1 与 viewport），再带版本执行 append
    const ensuredLegacy = (await (
      await fetch(`${base}/api/script/projects/${legacyProj.id}/ensure-canvas`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({}),
      })
    ).json()) as { flowId: string; canvasRevision: number };
    assert.ok(ensuredLegacy.canvasRevision >= 1);

    const append1 = await fetch(`${base}/api/script/projects/${legacyProj.id}/push-to-canvas`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        documentId: doc.id,
        mode: 'append',
        flowId: ensuredLegacy.flowId,
        expectedRevision: ensuredLegacy.canvasRevision,
      }),
    });
    assert.equal(append1.status, 200);
    const append1Json = (await append1.json()) as { flowId: string; canvasRevision: number };

    const flow1 = (await (
      await fetch(`${base}/api/tapcanvas/flows/${append1Json.flowId}`, { headers: { Cookie: cookie } })
    ).json()) as {
      canvasRevision: number;
      data: {
        viewport: { x: number; y: number; zoom: number };
        nodes: Array<{ id: string }>;
        edges: unknown[];
      };
    };
    assert.ok(flow1.data.nodes.some((n) => n.id === 'legacy-node-1'), '首次追加不得丢失旧版 canvas_json 迁移节点');
    assert.deepEqual(flow1.data.viewport, { x: 120, y: -45, zoom: 1.25 }, '首次追加必须保留原视口');

    // 在画布上写入扩展字段 sceneCreationProgress，再追加一次，验证扩展字段完整保留
    const saveWithProgress = await fetch(`${base}/api/tapcanvas/flows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        id: append1Json.flowId,
        projectId: legacyProj.id,
        ownerType: 'project',
        ownerId: legacyProj.id,
        expectedRevision: flow1.canvasRevision,
        data: {
          ...flow1.data,
          sceneCreationProgress: { completedShots: 3, activeBookId: doc.id },
        },
      }),
    });
    assert.equal(saveWithProgress.status, 200);
    const revAfterProgress = ((await saveWithProgress.json()) as { canvasRevision: number }).canvasRevision;

    // 携带过期的 expectedRevision 必须被 409 拦截
    const stalePush = await fetch(`${base}/api/script/projects/${legacyProj.id}/push-to-canvas`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({ documentId: doc.id, mode: 'replace', expectedRevision: flow1.canvasRevision }),
    });
    assert.equal(stalePush.status, 409);

    // 携带最新 expectedRevision 执行 append：保留 sceneCreationProgress
    const append2 = await fetch(`${base}/api/script/projects/${legacyProj.id}/push-to-canvas`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({ documentId: doc.id, mode: 'append', expectedRevision: revAfterProgress }),
    });
    assert.equal(append2.status, 200);

    const flow2 = (await (
      await fetch(`${base}/api/tapcanvas/flows/${append1Json.flowId}`, { headers: { Cookie: cookie } })
    ).json()) as {
      data: { sceneCreationProgress?: { completedShots: number }; nodes: unknown[] };
    };
    assert.equal(flow2.data.sceneCreationProgress?.completedShots, 3, '追加分镜必须保留画布顶层扩展进度字段');
    assert.ok(flow2.data.nodes.length > flow1.data.nodes.length);

    // B13：全新空白 studio 项目直接点「打开智能画布」前调 ensure-canvas，立刻出现在 /api/tapcanvas/projects 列表中
    const blankStudio = ((await (
      await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({ name: '空白直开画布剧目', kind: 'studio', style: '真人' }),
      })
    ).json()) as { project: { id: string } }).project;

    const ensured = await fetch(`${base}/api/script/projects/${blankStudio.id}/ensure-canvas`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({}),
    });
    assert.equal(ensured.status, 200);

    const canvasProjects = (await (
      await fetch(`${base}/api/tapcanvas/projects`, { headers: { Cookie: cookie } })
    ).json()) as Array<{ id: string }>;
    assert.ok(canvasProjects.some((p) => p.id === blankStudio.id), '初始化画布流后新剧本项目必须出现在画布项目列表');
  } finally {
    await server.shutdown();
  }
});

test('第 2 轮复审全量防回归：成稿重放与等镜换片冲突、永久删除在途/待退保护与磁盘库重读、五协议 max_tokens/无结束原因/空存稿、空镜头与混合多集、超长单章尾部、待退轮历史隔离、旧稿旁传新稿评分、短译稿 Word 回读、越界镜头拦截及角色检索分页', async () => {
  type SimMode =
    | 'save_doc_ok'
    | 'video_teardown_ok'
    | 'max_tokens_sse'
    | 'single_json_no_reason'
    | 'empty_save_doc'
    | 'invalid_1dim_score'
    | 'valid_new_mat_score'
    | 'short_explicit_translate'
    | 'out_of_bounds_video'
    | 'hold_inflight'
    | 'fail_502'
    | 'plain_ok';

  let simMode: SimMode = 'save_doc_ok';
  let llmCalls = 0;
  const capturedBodies: string[] = [];
  let releaseHold: (() => void) | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/audio/transcriptions')) {
      return new Response(JSON.stringify({ segments: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    llmCalls += 1;
    capturedBodies.push(String(init?.body ?? ''));

    if (simMode === 'hold_inflight') {
      await new Promise<void>((resolve) => {
        if (init?.signal?.aborted) {
          resolve();
          return;
        }
        releaseHold = resolve;
        init?.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
    }
    if (simMode === 'fail_502') {
      return new Response('upstream error', { status: 502 });
    }
    if (simMode === 'save_doc_ok') {
      const reply =
        '第01集\n1-1 档案室 夜 内\n人物：秦川\n秦川：首轮自动成稿防重放测试台词。\n```studio-meta\n' +
        JSON.stringify({ saveDocument: { title: '第1集初稿', kind: 'script' } }) +
        '\n```';
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: reply }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }
    if (simMode === 'video_teardown_ok') {
      const reply =
        '已完成视频拆解。\n```studio-meta\n' +
        JSON.stringify({
          teardownReport: {
            hookType: '悬念',
            goldenThreeSecReview: '开场紧凑',
            avgShotDurationSec: 3,
            payoffCliffhanger: '转身对视',
            reusableSkeleton: '异常→反转',
            shots: [
              {
                shotNumber: 1,
                timeRange: '0–3s',
                startSec: 0,
                endSec: 3,
                shotScale: '近景',
                visualAction: '推门观察',
                dialogue: '',
                hookOrBeat: '钩子',
                emotionScore: 4,
              },
            ],
          },
        }) +
        '\n```';
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: reply }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }
    if (simMode === 'max_tokens_sse') {
      if (url.includes('gemini.example.com')) {
        return new Response(
          `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: '半截' }] }, finishReason: 'MAX_TOKENS' }] })}\n\n`,
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
      if (url.includes('anthropic.example.com')) {
        return new Response(
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { text: '半截' } })}\n\n` +
            `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'max_tokens' } })}\n\n` +
            `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: '半截达到上限' }, finish_reason: 'max_tokens' }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }
    if (simMode === 'single_json_no_reason') {
      if (url.includes('anthropic.example.com')) {
        return new Response(JSON.stringify({ content: [{ type: 'text', text: '无stop_reason单包' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: '无finish_reason单包' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (simMode === 'empty_save_doc') {
      const reply = '```studio-meta\n{"saveDocument":{"title":"没有内容","kind":"script"}}\n```';
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: reply }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }
    if (simMode === 'invalid_1dim_score') {
      const reply =
        '已完成评分。\n```studio-meta\n' +
        JSON.stringify({
          scoringReport: {
            overallScore: 80,
            verdict: '推荐推进',
            logline: '残缺单维度',
            summary: '只有1维',
            dimensions: [makeFiveDimensions()[0]],
          },
        }) +
        '\n```';
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: reply }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }
    if (simMode === 'valid_new_mat_score') {
      const reply =
        '已完成新素材五维评分。\n```studio-meta\n' +
        JSON.stringify({
          scoringReport: {
            overallScore: 80,
            verdict: '推荐推进',
            logline: '新素材独立绑定',
            summary: '锚点命中新原稿',
            dimensions: makeFiveDimensions('新上传剧本独有原句锚点验证。', '1-1'),
          },
        }) +
        '\n```';
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: reply }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }
    if (simMode === 'short_explicit_translate') {
      const reply =
        '已完成。\n```studio-meta\n' +
        JSON.stringify({
          saveDocument: { title: '极短明确交稿译本', kind: 'translation', content: '甲：再见！ / A: Bye!' },
          translationReport: {
            config: { targetMarket: '北美', scriptLanguage: '简体中文', dialogueLanguage: '英语', promptLanguage: '英语' },
            glossary: [],
            lines: [],
            culturalNotes: [],
          },
        }) +
        '\n```';
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: reply }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }
    if (simMode === 'out_of_bounds_video') {
      const reply =
        '越界镜头测试。\n```studio-meta\n' +
        JSON.stringify({
          teardownReport: {
            hookType: '越界',
            goldenThreeSecReview: '越界',
            avgShotDurationSec: 12,
            payoffCliffhanger: '越界',
            reusableSkeleton: '越界',
            shots: [
              {
                shotNumber: 7,
                timeRange: '166–178s',
                startSec: 166,
                endSec: 178,
                shotScale: '远景',
                visualAction: '臆造166秒镜头',
                dialogue: '臆造对白',
                hookOrBeat: '臆造',
                emotionScore: 5,
              },
            ],
          },
        }) +
        '\n```';
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: reply }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }
    return new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: '正常回复正文。' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    );
  };

  const { server, base } = await startTestServer(mockFetch);
  try {
    const { cookie, projectId, providerId } = await registerAndSeedTextModel(base, '13700137000');
    // 补齐全部 5 种协议（openai 已建，再补 volcengine、modelscope、gemini、anthropic）以实测五协议行为（B03 / S5）
    for (const [proto, key] of [
      ['volcengine', 'volc-pro'],
      ['modelscope', 'ms-pro'],
      ['gemini', 'gem-pro'],
      ['anthropic', 'claude-pro'],
    ] as const) {
      const p = (await (
        await fetch(`${base}/api/tapcanvas/admin/providers`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
          body: JSON.stringify({
            name: proto,
            protocol: proto,
            baseUrl: `https://${proto}.example.com`,
            apiKey: 'sk-proto',
            enabled: true,
          }),
        })
      ).json()) as { id: string };
      await fetch(`${base}/api/tapcanvas/admin/models`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({
          providerId: p.id,
          modelName: key,
          requestModelKey: key,
          displayLabel: key,
          kind: 'text',
          creditCost: 5,
          enabled: true,
        }),
      });
    }

    // S1：创建一个已停用模型（requestModelKey='shared-overlap'）和另一个启用模型（modelName='shared-overlap' 但 requestModelKey='active-distinct-key'）
    await fetch(`${base}/api/tapcanvas/admin/models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        providerId,
        modelName: 'legacy-upstream',
        requestModelKey: 'shared-overlap',
        displayLabel: '已停用模型',
        kind: 'text',
        creditCost: 5,
        enabled: false,
      }),
    });
    await fetch(`${base}/api/tapcanvas/admin/models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        providerId,
        modelName: 'shared-overlap',
        requestModelKey: 'active-distinct-key',
        displayLabel: '启用模型',
        kind: 'text',
        creditCost: 5,
        enabled: true,
      }),
    });

    const ws = (await (
      await fetch(`${base}/api/script/projects/${projectId}/workspace`, { headers: { Cookie: cookie } })
    ).json()) as { activeSessionId: string };

    const overlapModelTry = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        prompt: '请求已停用的重合键',
        modelKey: 'shared-overlap',
        taskType: 'chat',
        idempotencyKey: 's1-overlap-disabled',
      }),
    });
    assert.equal(overlapModelTry.status, 409, '停用模型的 requestModelKey 不得误匹配另一启用模型的上游 modelName');
    assert.equal(llmCalls, 0);

    // 1. B01：首轮自动保存新文档后，完全相同的请求重发仍须 200 重放（而非因新增默认文档变 409），上游仅调用 1 次、扣 1 次 5 分
    simMode = 'save_doc_ok';
    const turnSave1 = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({ prompt: '写第1集初稿', taskType: 'chat', idempotencyKey: 'b01-savedoc-replay' }),
    });
    assert.equal(turnSave1.status, 200);
    await turnSave1.text();
    assert.equal(llmCalls, 1);
    assert.equal(await getCredits(base, cookie), 95);

    const turnSave1Replay = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({ prompt: '写第1集初稿', taskType: 'chat', idempotencyKey: 'b01-savedoc-replay' }),
    });
    assert.equal(turnSave1Replay.status, 200, '首轮自动存稿后同键重放仍须返回 200');
    const turnSave1ReplayText = await turnSave1Replay.text();
    assert.match(turnSave1ReplayText, /"replayed":true/);
    assert.equal(llmCalls, 1);
    assert.equal(await getCredits(base, cookie), 95);

    // B01：等镜数（同为 1 镜）但更换转写台词的视频拉片复用旧键必须 409 拒绝，绝不误回放旧片结果
    simMode = 'video_teardown_ok';
    const vid1 = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        prompt: '拉片测试',
        mainAgent: 'teardown',
        taskType: 'video_teardown',
        videoPayload: {
          durationSec: 3,
          shots: [{ shotNumber: 1, startSec: 0, endSec: 3, durationSec: 3, transcript: '第一支视频台词A' }],
        },
        idempotencyKey: 'b01-same-shotcount',
      }),
    });
    assert.equal(vid1.status, 200);
    await vid1.text();
    assert.equal(await getCredits(base, cookie), 80);

    const vid2DiffTranscript = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        prompt: '拉片测试',
        mainAgent: 'teardown',
        taskType: 'video_teardown',
        videoPayload: {
          durationSec: 3,
          shots: [{ shotNumber: 1, startSec: 0, endSec: 3, durationSec: 3, transcript: '第二支视频完全不同台词B' }],
        },
        idempotencyKey: 'b01-same-shotcount',
      }),
    });
    assert.equal(vid2DiffTranscript.status, 409, '等镜数换片复用同一幂等键必须返回 409 冲突');
    assert.equal(await getCredits(base, cookie), 80);

    // 签到补积分（80 -> 130）供后续密集回归断言
    await fetch(`${base}/api/credits/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({}),
    });
    const baseCredits = await getCredits(base, cookie);

    // 2. B04：空数组 shots: []、空对象镜头 shots: [{}]、普通编剧配 text_teardown、两集工作稿配短原稿走 single_translate 均 0 调用拦截
    const callsBeforeB04 = llmCalls;
    for (const badShots of [[], [{}]]) {
      const r = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({
          prompt: '空镜头数组测试',
          mainAgent: 'teardown',
          taskType: 'video_teardown',
          videoPayload: { shots: badShots },
          idempotencyKey: `b04-empty-shots-${badShots.length}`,
        }),
      });
      assert.equal(r.status, 400, '无效或空镜头列表必须在扣费前返回 400');
    }

    const reverseAgentMismatch = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        prompt: '普通编剧混传拉片任务',
        mainAgent: 'gm3-1',
        taskType: 'text_teardown',
        idempotencyKey: 'b04-reverse-mismatch',
      }),
    });
    assert.equal(reverseAgentMismatch.status, 400);

    // 构造一份两集工作稿 + 一份单句短原稿，测试混合来源的 single_translate 判档（必须返回 409）
    const twoEpDoc = ((await (
      await fetch(`${base}/api/script/projects/${projectId}/documents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({
          title: '两集合并稿',
          kind: 'script',
          content: '第01集\n1-1 玄关\n甲：第一集台词。\n\n第02集\n2-1 走廊\n乙：第二集台词。',
        }),
      })
    ).json()) as { document: { id: string } }).document;
    const shortMat = ((await (
      await fetch(`${base}/api/script/projects/${projectId}/materials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({ name: '短补充词条.txt', textContent: '专有名词参考：玄机局' }),
      })
    ).json()) as { material: { id: string } }).material;

    const mixedMultiTrans = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        prompt: '请翻译',
        mainAgent: 'translate',
        taskType: 'single_translate',
        targetDocumentId: twoEpDoc.id,
        materialIds: [shortMat.id],
        translationConfig: { targetMarket: '北美', scriptLanguage: '简体中文', dialogueLanguage: '英语', promptLanguage: '英语' },
        idempotencyKey: 'b04-mixed-multi',
      }),
    });
    assert.equal(mixedMultiTrans.status, 409, '两集工作稿搭配短原稿仍属多集待译内容，5 积分单集档必须 409 拦截');
    assert.equal(llmCalls, callsBeforeB04, '前置契约拦截不得产生任何上游调用');
    assert.equal(await getCredits(base, cookie), baseCredits);

    // 3. B03：五协议（openai / volcengine / modelscope / gemini / anthropic）的 max_tokens、无结束原因单包 JSON、仅空 saveDocument 均全额退分
    for (const modelKey of ['script-pro', 'volc-pro', 'ms-pro', 'gem-pro', 'claude-pro'] as const) {
      simMode = 'max_tokens_sse';
      const rMax = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({
          prompt: `测试max_tokens-${modelKey}`,
          mainAgent: 'gm3-1',
          modelKey,
          taskType: 'chat',
          idempotencyKey: `b03-maxtok-${modelKey}`,
        }),
      });
      const sseMax = await rMax.text();
      assert.match(sseMax, /event: error/, `${modelKey} 返回 max_tokens 必须拦截报错`);
      assert.match(sseMax, /"refundedCredits":5/);
    }
    for (const modelKey of ['script-pro', 'volc-pro', 'ms-pro', 'claude-pro'] as const) {
      simMode = 'single_json_no_reason';
      const rNoReason = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({
          prompt: `测试单包缺结束原因-${modelKey}`,
          mainAgent: 'gm3-1',
          modelKey,
          taskType: 'chat',
          idempotencyKey: `b03-noreason-${modelKey}`,
        }),
      });
      const sseNoReason = await rNoReason.text();
      assert.match(sseNoReason, /event: error/, `${modelKey} 单包缺少正常完成原因必须拦截退分`);
      assert.match(sseNoReason, /"refundedCredits":5/);
    }
    simMode = 'empty_save_doc';
    const rEmptyDoc = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        prompt: '测试仅title无正文空回执',
        mainAgent: 'gm3-1',
        taskType: 'chat',
        idempotencyKey: 'b03-empty-savedoc',
      }),
    });
    const sseEmptyDoc = await rEmptyDoc.text();
    assert.match(sseEmptyDoc, /event: error/);
    assert.match(sseEmptyDoc, /"refundedCredits":5/);
    assert.equal(await getCredits(base, cookie), baseCredits);

    // 4. B08：无分章标题的超长单章（48,000 字）指定“尾章/结尾”必须切取末尾区间并读到结尾标记
    simMode = 'plain_ok';
    const giantSingleChapter = `${'无章节标题连续长文铺垫。'.repeat(4350)}【单章四万八千字末尾终极真相标记】`;
    assert.ok(giantSingleChapter.length > 47_500);
    const giantMat = ((await (
      await fetch(`${base}/api/script/projects/${projectId}/materials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({ name: '无分章超长单篇.txt', textContent: giantSingleChapter }),
      })
    ).json()) as { material: { id: string } }).material;

    await (
      await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({
          prompt: '请拆解这篇原稿尾章结尾段落的反转',
          mainAgent: 'gm3-1',
          taskType: 'chat',
          materialIds: [giantMat.id],
          idempotencyKey: 'b08-single-giant-tail',
        }),
      })
    ).text();
    assert.match(
      capturedBodies[capturedBodies.length - 1],
      /单章四万八千字末尾终极真相标记/,
      '超长单章请求尾章时必须按偏移读取末尾内容',
    );

    // 5. B09：处于 refund_pending 的失败轮在故障恢复前不得进入下一轮模型对话历史
    const creditsBeforeB09 = await getCredits(base, cookie);
    server.db.exec(`
      CREATE TEMP TRIGGER hold_refund_b09 BEFORE INSERT ON credit_ledger
      WHEN NEW.biz_type = 'refund'
      BEGIN
        SELECT RAISE(ABORT, 'hold refund pending across next turn');
      END;
    `);
    simMode = 'fail_502';
    const pendingTurn = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        prompt: '【待退款失败轮专属污染探针XYZ】',
        taskType: 'chat',
        idempotencyKey: 'b09-pending-pollute-1',
      }),
    });
    const pendingSse = await pendingTurn.text();
    assert.match(pendingSse, /"refundPending":true/);

    // 保持触发器开启（使首轮维持 refund_pending），发起第 2 轮正常请求，核验历史中不含首轮探针
    simMode = 'plain_ok';
    await (
      await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({
          prompt: '第二轮干净请求',
          taskType: 'chat',
          idempotencyKey: 'b09-clean-turn-2',
        }),
      })
    ).text();
    assert.doesNotMatch(
      capturedBodies[capturedBodies.length - 1],
      /待退款失败轮专属污染探针XYZ/,
      '处于 refund_pending 的失败轮消息绝不能混入后续模型历史',
    );
    server.db.exec('DROP TRIGGER hold_refund_b09;');
    const recoveredTask = (await (
      await fetch(`${base}/api/script/tasks/b09-pending-pollute-1`, { headers: { Cookie: cookie } })
    ).json()) as { status: string; refunded: boolean; credits: number };
    assert.equal(recoveredTask.status, 'failed');
    assert.equal(recoveredTask.refunded, true);
    // 第 1 轮已退回 5 分，仅第 2 轮成功扣 5 分
    assert.equal(recoveredTask.credits, creditsBeforeB09 - 5);

    // 6. B10：项目已有旧稿（第1集初稿、两集合并稿），仅传新素材评分时必须绑定新素材且匹配新素材原句；仅 1 维度的无效评分必须退回 15 分
    const creditsBeforeB10 = await getCredits(base, cookie);
    simMode = 'invalid_1dim_score';
    const badScoreRes = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        prompt: '测试单维度残缺评分',
        mainAgent: 'scoring',
        taskType: 'deep_scoring',
        idempotencyKey: 'b10-invalid-1dim',
      }),
    });
    const badScoreSse = await badScoreRes.text();
    assert.match(badScoreSse, /event: error/);
    assert.match(badScoreSse, /"refundedCredits":15/);
    assert.equal(await getCredits(base, cookie), creditsBeforeB10);

    const freshScoreMat = ((await (
      await fetch(`${base}/api/script/projects/${projectId}/materials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({
          name: '全新送审第三集.txt',
          textContent: '第03集\n1-1 审讯室 夜 内\n人物：陆沉\n陆沉：新上传剧本独有原句锚点验证。',
        }),
      })
    ).json()) as { material: { id: string } }).material;

    simMode = 'valid_new_mat_score';
    const freshScoreRes = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        prompt: '',
        mainAgent: 'scoring',
        taskType: 'deep_scoring',
        materialIds: [freshScoreMat.id],
        idempotencyKey: 'b10-fresh-mat-with-old-docs',
      }),
    });
    const freshScoreSse = await freshScoreRes.text();
    assert.match(freshScoreSse, /event: done/);
    const wsAfterFreshScore = (await (
      await fetch(`${base}/api/script/projects/${projectId}/workspace`, { headers: { Cookie: cookie } })
    ).json()) as { documents: Array<{ id: string; title: string; kind: string; structuredJson: string | null }> };
    const latestScoringDoc = wsAfterFreshScore.documents.find((d) => d.kind === 'scoring')!;
    const latestScoringJson = JSON.parse(latestScoringDoc.structuredJson!) as {
      sourceDocumentId: string;
      dimensions: Array<{ matchedAnchorId: string | null }>;
    };
    const boundSourceDoc = wsAfterFreshScore.documents.find((d) => d.id === latestScoringJson.sourceDocumentId)!;
    assert.match(boundSourceDoc.title, /全新送审第三集/, '已有旧稿时指定新原稿评分必须绑定新原稿，不得误绑旧稿');
    assert.ok(latestScoringJson.dimensions[0].matchedAnchorId, '新原稿独有引文必须成功定位锚点');

    // 7. B11：明确交稿 saveDocument.content 为短双语文本且 lines 为空时，Word 实际回读必须包含 "Bye!"
    simMode = 'short_explicit_translate';
    const shortTransRes = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        prompt: '甲：再见！',
        mainAgent: 'translate',
        taskType: 'single_translate',
        materialIds: [shortMat.id],
        translationConfig: { targetMarket: '北美', scriptLanguage: '简体中文', dialogueLanguage: '英语', promptLanguage: '英语' },
        idempotencyKey: 'b11-short-explicit-bye',
      }),
    });
    assert.match(await shortTransRes.text(), /event: done/);
    const wsAfterShortTrans = (await (
      await fetch(`${base}/api/script/projects/${projectId}/workspace`, { headers: { Cookie: cookie } })
    ).json()) as { documents: Array<{ id: string; title: string; kind: string }> };
    const shortTransDoc = wsAfterShortTrans.documents.find((d) => d.title === '极短明确交稿译本')!;
    const shortDocxBuf = Buffer.from(
      await (await fetch(`${base}/api/script/documents/${shortTransDoc.id}/docx`, { headers: { Cookie: cookie } })).arrayBuffer(),
    );
    assert.match(extractDocxPlainText(shortDocxBuf), /Bye!/, '短双语明确交稿不得被字数阈值过滤，Word 回读须含 Bye!');

    // 8. B16：输入仅 1 号镜（0–150s），模型越界臆造 7 号镜（166–178s）时必须拒绝落库并全额退回 15 积分
    const creditsBeforeB16 = await getCredits(base, cookie);
    simMode = 'out_of_bounds_video';
    const oobVideoRes = await fetch(`${base}/api/script/sessions/${ws.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({
        prompt: '测试越界镜头拦截',
        mainAgent: 'teardown',
        taskType: 'video_teardown',
        videoPayload: {
          durationSec: 180,
          coverage: {
            totalDurationSec: 180,
            analyzedDurationSec: 150,
            audioAnalyzedSec: 0,
            audioStatus: 'decode_failed',
            samplingMode: 'uniform_fallback',
          },
          shots: [
            {
              shotNumber: 1,
              startSec: 0,
              endSec: 150,
              durationSec: 150,
              thumbnailDataUrl: 'data:image/jpeg;base64,/9j/4AAQ',
            },
          ],
        },
        idempotencyKey: 'b16-oob-shot7',
      }),
    });
    const oobSse = await oobVideoRes.text();
    assert.match(oobSse, /event: error/);
    assert.match(oobSse, /"refundedCredits":15/);
    assert.equal(await getCredits(base, cookie), creditsBeforeB16);

    // 9. B14 & B15：角色库 q / offset 分页过滤精确生效；缺少 last_synced_hash 的存量绑定记录不覆盖用户手改资产
    const bibleAdd = (await (
      await fetch(`${base}/api/script/projects/${projectId}/bible`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({ category: 'character', name: '顾言', summary: '穿黑夹克的刑警' }),
      })
    ).json()) as { item: { id: string } };
    const syncInitial = (await (
      await fetch(`${base}/api/script/projects/${projectId}/sync-assets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({}),
      })
    ).json()) as { assets: Array<{ id: string; name: string; updatedAt: number }> };
    const guAsset = syncInitial.assets.find((a) => a.name === '顾言')!;
    // 模拟历史存量记录：清空 last_synced_hash，且用户在资产库手动改了描述
    server.db.prepare('UPDATE script_story_bible SET last_synced_hash = NULL WHERE id = ?').run(bibleAdd.item.id);
    await fetch(`${base}/api/assets/${guAsset.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({ description: '存量无基线用户精修描述', expectedUpdatedAt: guAsset.updatedAt }),
    });
    const syncLegacy = (await (
      await fetch(`${base}/api/script/projects/${projectId}/sync-assets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({}),
      })
    ).json()) as { protectedCount: number; assets: Array<{ id: string; description: string }> };
    assert.equal(syncLegacy.protectedCount, 1);
    assert.equal(syncLegacy.assets.find((a) => a.id === guAsset.id)?.description, '存量无基线用户精修描述');

    const unmatchedQ = (await (
      await fetch(
        `${base}/api/tapcanvas/assets/character-library/characters?projectId=${projectId}&q=${encodeURIComponent('绝不存在的名字')}&offset=0&limit=500`,
        { headers: { Cookie: cookie } },
      )
    ).json()) as { total: number; characters: unknown[] };
    assert.equal(unmatchedQ.total, 0);
    assert.equal(unmatchedQ.characters.length, 0);

    const pagedOut = (await (
      await fetch(
        `${base}/api/tapcanvas/assets/character-library/characters?projectId=${projectId}&offset=10&limit=5`,
        { headers: { Cookie: cookie } },
      )
    ).json()) as { total: number; characters: unknown[] };
    assert.equal(pagedOut.total, 1);
    assert.equal(pagedOut.characters.length, 0);

    // 10. B02：生成中移入回收站并尝试永久删除 -> 409 拦截防漏退；释放流完成退分后二次永久删除 200；待退任务在永久删除事务内原子退回
    const delProj = ((await (
      await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({ name: '永久删除保护剧目', kind: 'studio', style: '真人' }),
      })
    ).json()) as { project: { id: string } }).project;
    const delWs = (await (
      await fetch(`${base}/api/script/projects/${delProj.id}/workspace`, { headers: { Cookie: cookie } })
    ).json()) as { activeSessionId: string };

    const creditsBeforeDelTest = await getCredits(base, cookie);
    simMode = 'hold_inflight';
    releaseHold = null;
    const inflightDelStream = fetch(`${base}/api/script/sessions/${delWs.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({ prompt: '在途永久删除测试', taskType: 'chat', idempotencyKey: 'b02-perm-del-running' }),
    });
    const holdDeadline = Date.now() + 2000;
    while (!releaseHold) {
      if (Date.now() > holdDeadline) {
        const errResp = await inflightDelStream;
        throw new Error(`releaseHold 未触发，响应状态=${errResp.status} 正文=${await errResp.text()}`);
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(await getCredits(base, cookie), creditsBeforeDelTest - 5);

    // 移入回收站成功，但此时流仍在途，永久删除必须 409 拒绝
    const trashDelProj = await fetch(`${base}/api/projects/${delProj.id}/trash`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({}),
    });
    assert.equal(trashDelProj.status, 200);
    const trashedDelRecord = ((await trashDelProj.json()) as { project: { updatedAt: number } }).project;

    const permDelWhileRunning = await fetch(
      `${base}/api/projects/${delProj.id}?expectedUpdatedAt=${trashedDelRecord.updatedAt}`,
      {
        method: 'DELETE',
        headers: { Origin: base, Cookie: cookie },
      },
    );
    assert.equal(permDelWhileRunning.status, 409, '存在 running 计费任务时禁止永久删除项目');

    // 释放流，收到退款回执，余额恢复至 creditsBeforeDelTest，再执行永久删除成功 200
    simMode = 'plain_ok';
    (releaseHold as () => void)();
    releaseHold = null;
    const finishedDelSse = await (await inflightDelStream).text();
    assert.match(finishedDelSse, /"refundedCredits":5/);
    assert.equal(await getCredits(base, cookie), creditsBeforeDelTest);

    const permDelAfterSettle = await fetch(
      `${base}/api/projects/${delProj.id}?expectedUpdatedAt=${trashedDelRecord.updatedAt}`,
      {
        method: 'DELETE',
        headers: { Origin: base, Cookie: cookie },
      },
    );
    assert.equal(permDelAfterSettle.status, 200);

    // 另建一个带有 refund_pending 任务的回收站项目，直接永久删除时必须在同事务内先把 5 分退回再删项目
    const pendingDelProj = ((await (
      await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({ name: '待退永久删除剧目', kind: 'studio', style: '真人' }),
      })
    ).json()) as { project: { id: string } }).project;
    const pendingDelWs = (await (
      await fetch(`${base}/api/script/projects/${pendingDelProj.id}/workspace`, { headers: { Cookie: cookie } })
    ).json()) as { activeSessionId: string };

    server.db.exec(`
      CREATE TEMP TRIGGER hold_refund_del BEFORE INSERT ON credit_ledger
      WHEN NEW.biz_type = 'refund'
      BEGIN
        SELECT RAISE(ABORT, 'hold refund before permanent delete');
      END;
    `);
    simMode = 'fail_502';
    await (
      await fetch(`${base}/api/script/sessions/${pendingDelWs.activeSessionId}/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify({ prompt: '制造待退任务', taskType: 'chat', idempotencyKey: 'b02-perm-del-pending' }),
      })
    ).text();
    assert.equal(await getCredits(base, cookie), creditsBeforeDelTest - 5);
    server.db.exec('DROP TRIGGER hold_refund_del;');

    const trashPendingRes = await fetch(`${base}/api/projects/${pendingDelProj.id}/trash`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({}),
    });
    const trashedPendingRecord = ((await trashPendingRes.json()) as { project: { updatedAt: number } }).project;
    const permDelWithPending = await fetch(
      `${base}/api/projects/${pendingDelProj.id}?expectedUpdatedAt=${trashedPendingRecord.updatedAt}`,
      {
        method: 'DELETE',
        headers: { Origin: base, Cookie: cookie },
      },
    );
    assert.equal(permDelWithPending.status, 200);
    assert.equal(await getCredits(base, cookie), creditsBeforeDelTest, '永久删除含待退任务的项目时必须先完成退分');
  } finally {
    (releaseHold as (() => void) | null)?.();
    await server.shutdown();
  }

  // 11. B02 磁盘 SQLite 实测：shutdown() + 客户端断连后重开磁盘数据库，核对余额 100、状态 failed、退款流水 1 笔
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mystic-script-drain-'));
  const diskDbPath = path.join(tmpDir, 'drain.sqlite');
  let releaseDiskHold: (() => void) | null = null;
  const diskServer = createAppServer({
    dbPath: diskDbPath,
    upstreamFetch: async (_in, init) => {
      await new Promise<void>((resolve) => {
        if (init?.signal?.aborted) {
          resolve();
          return;
        }
        releaseDiskHold = resolve;
        init?.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      throw new Error('upstream aborted on shutdown');
    },
  });
  await new Promise<void>((resolve) => diskServer.listen(0, '127.0.0.1', () => resolve()));
  const diskBase = `http://127.0.0.1:${(diskServer.address() as AddressInfo).port}`;
  try {
    const { cookie, projectId } = await registerAndSeedTextModel(diskBase, '13600136000');
    const diskWs = (await (
      await fetch(`${diskBase}/api/script/projects/${projectId}/workspace`, { headers: { Cookie: cookie } })
    ).json()) as { activeSessionId: string };

    const abortCtrl = new AbortController();
    const resp = await fetch(`${diskBase}/api/script/sessions/${diskWs.activeSessionId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: diskBase, Cookie: cookie },
      body: JSON.stringify({ prompt: '磁盘库排空退分验证', taskType: 'chat', idempotencyKey: 'disk-drain-key' }),
      signal: abortCtrl.signal,
    });
    const reader = resp.body!.getReader();
    const metaChunk = new TextDecoder().decode((await reader.read()).value);
    assert.match(metaChunk, /event: meta/);
    while (!releaseDiskHold) await new Promise((r) => setTimeout(r, 10));

    const closing = diskServer.shutdown();
    abortCtrl.abort();
    (releaseDiskHold as (() => void) | null)?.();
    await closing;

    const verifyDb = new DatabaseSync(diskDbPath);
    try {
      const acctRow = verifyDb.prepare('SELECT balance FROM credit_accounts LIMIT 1').get() as { balance: number };
      const taskRow = verifyDb
        .prepare('SELECT status, user_message_id FROM script_tasks WHERE client_task_key = ?')
        .get('disk-drain-key') as { status: string; user_message_id: string };
      const msgRow = verifyDb
        .prepare('SELECT refunded FROM script_messages WHERE id = ?')
        .get(taskRow.user_message_id) as { refunded: number };
      const refundRows = verifyDb
        .prepare("SELECT COUNT(*) AS c FROM credit_ledger WHERE biz_type = 'refund'")
        .get() as { c: number };
      assert.equal(acctRow.balance, 100, '关库后重开磁盘库核对余额必须已退回 100');
      assert.equal(taskRow.status, 'failed');
      assert.equal(msgRow.refunded, 1);
      assert.equal(refundRows.c, 1);
    } finally {
      verifyDb.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
