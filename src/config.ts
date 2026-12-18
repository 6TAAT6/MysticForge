/**
 * 玄机万构（MysticForge）首页展示模块、8 大 Agent 创作工具、灵感快捷指令、多题材电影大片画廊与轮播配置。
 * 不保留任何旧内网硬编码端口或外部旧副本连接。
 */

import type { ProjectKind } from '../shared/types';
import type { MainAgentId, ScriptTaskType, SkillOverlayId } from '../shared/script-types';

// 通过 Vite 资源 URL 引入并自动生成内容哈希（.webp 体积缩小 90%+，且命中永久不可变缓存与旧版归档）
const ASSET_URLS = {
  urbanRomance: new URL('./assets/cinema-urban-romance.webp', import.meta.url).href,
  tangPalace: new URL('./assets/cinema-tang-palace.webp', import.meta.url).href,
  animeFantasy: new URL('./assets/cinema-anime-fantasy.webp', import.meta.url).href,
  galleryScifi: new URL('./assets/gallery-scifi.webp', import.meta.url).href,
  torusPortal: new URL('./assets/scifi-torus-portal.webp', import.meta.url).href,
  audioStudio: new URL('./assets/card-audio-studio.webp', import.meta.url).href,
  visualLab: new URL('./assets/card-visual-lab.webp', import.meta.url).href,
  galleryNoir: new URL('./assets/gallery-noir.webp', import.meta.url).href,
} as const;

export interface ShowcaseCard {
  id: string;
  tag: string;
  badge?: string;
  title: string;
  subtitle: string;
  image: string;
  action: 'canvas' | 'studio' | 'audio' | 'assets';
  statusLabel: string;
}

export interface HeroSpotlightSlide {
  id: string;
  kicker: string;
  title: string;
  subtitle: string;
  image: string;
  action: 'canvas' | 'studio' | 'audio';
  ctaLabel: string;
}

export type AgentToolIconKey =
  | 'video'
  | 'storyboard'
  | 'breakdown'
  | 'agent'
  | 'score'
  | 'adapt'
  | 'translate'
  | 'qc';

export interface AgentToolItem {
  id: string;
  title: string;
  description: string;
  tag: '工具' | 'Agent';
  badge?: 'New';
  icon: AgentToolIconKey;
  kind: ProjectKind;
  style: (typeof PROJECT_STYLES)[number];
  placeholder: string;
  starterTemplate: string;
  canvasSeedTitle: string;
  priceHint?: string;
  actionVerb?: string;
  defaultMainAgent?: MainAgentId;
  defaultTaskType?: ScriptTaskType;
  defaultSkillOverlays?: SkillOverlayId[];
}

export interface QuickPromptItem {
  id: string;
  label: string;
  prompt: string;
  kind: ProjectKind;
  style: (typeof PROJECT_STYLES)[number];
}

export interface GalleryWorkItem {
  id: string;
  category: (typeof GALLERY_CATEGORIES)[number];
  title: string;
  meta: string;
  image: string;
  prompt: string;
  kind: ProjectKind;
  style: (typeof PROJECT_STYLES)[number];
}

export const PROJECT_STYLES = ['真人', '动漫', '3D 动画'] as const;

export const HERO_SPOTLIGHT_SLIDES: readonly HeroSpotlightSlide[] = [
  {
    id: 'spotlight-tang',
    kicker: 'MYSTICFORGE V1.2',
    title: '长乐明堂 · 古装影视分镜引擎',
    subtitle: '从剧本拆解、古风主体到胶片级丁达尔光影分镜，一站直出',
    image: ASSET_URLS.tangPalace,
    action: 'studio',
    ctaLabel: '新建短剧',
  },
  {
    id: 'spotlight-scifi',
    kicker: '无限智能画布',
    title: '镜海星环 · 宏大科幻导演画布',
    subtitle: '一句话串联故事脉络、视觉概念与多轨声景，全流程可视化编排',
    image: ASSET_URLS.galleryScifi,
    action: 'canvas',
    ctaLabel: '进入画布',
  },
  {
    id: 'spotlight-anime',
    kicker: '东方奇幻国漫',
    title: '夜桥锦鲤 · 唯美国漫番剧工坊',
    subtitle: '统一角色人设与梦幻光影基调，让每一帧奇幻画面质感连贯',
    image: ASSET_URLS.animeFantasy,
    action: 'canvas',
    ctaLabel: '开启创作',
  },
];

export const SHOWCASE_CARDS: readonly ShowcaseCard[] = [
  {
    id: 'drama-studio',
    tag: '短剧',
    badge: 'New',
    title: '玄机短剧工坊',
    subtitle: '都市、古装、悬疑全题材剧本与逐集编排',
    image: ASSET_URLS.urbanRomance,
    action: 'studio',
    statusLabel: '新建项目',
  },
  {
    id: 'infinite-canvas',
    tag: '画布',
    badge: 'Hot',
    title: '无限智能画布',
    subtitle: '自由串联灵感节点、科幻大片与分镜节奏',
    image: ASSET_URLS.galleryScifi,
    action: 'canvas',
    statusLabel: '进入画布',
  },
  {
    id: 'audio-desk',
    tag: '配音',
    badge: 'New',
    title: '玄机配音台',
    subtitle: '角色情绪对白、多轨剪辑与影院级声景',
    image: ASSET_URLS.audioStudio,
    action: 'audio',
    statusLabel: '新建项目',
  },
  {
    id: 'visual-lab',
    tag: '分镜',
    title: '视觉分镜实验室',
    subtitle: '片场布光构图、运镜脚本与主体资产沉淀',
    image: ASSET_URLS.visualLab,
    action: 'canvas',
    statusLabel: '进入画布',
  },
];

export const AGENT_TOOLS: readonly AgentToolItem[] = [
  {
    id: 'ai-video',
    title: 'AI 视频生成',
    description: '从灵感快速生成电影级视频片段',
    tag: '工具',
    icon: 'video',
    kind: 'canvas',
    style: '真人',
    placeholder: '描述主体动作、镜头运镜与光影氛围，例如：雨夜落地窗前慢推近景，灯光在杯沿折射…',
    starterTemplate: '【AI 视频生成任务】请补充画面主体、镜头运动（推/拉/摇/移）、时长节奏与目标画风。',
    canvasSeedTitle: 'AI 视频镜头编排',
  },
  {
    id: 'ai-storyboard',
    title: 'AI 分镜图',
    description: '剧本快速生成高精度分镜图',
    tag: '工具',
    icon: 'storyboard',
    kind: 'canvas',
    style: '真人',
    placeholder: '输入一段剧情场景或分场大纲，按景别、光影与角色站位拆解分镜画面…',
    starterTemplate: '【AI 分镜图任务】按场景拆解远/中/近/特写景别、构图比例与主体一致性提示。',
    canvasSeedTitle: '视觉分镜拆解',
  },
  {
    id: 'script-breakdown',
    title: '剧本拉片',
    description: '视频自动分镜、转写台词，剧本可直接分析前 3 秒、情绪变化和付费点',
    tag: 'Agent',
    badge: 'New',
    icon: 'breakdown',
    kind: 'studio',
    style: '真人',
    placeholder: '粘贴参考剧本、字幕片段，或在上方选择原片视频自动分镜转写…',
    starterTemplate: '',
    canvasSeedTitle: '拉片节奏拆解',
    priceHint: '视频 ✦ 15 ｜ 文本 ✦ 5',
    actionVerb: '拉片',
    defaultMainAgent: 'teardown',
    defaultTaskType: 'text_teardown',
  },
  {
    id: 'agent-autonomous',
    title: 'Agent 自主创作',
    description: '串联创作任务与流程，一站式成片',
    tag: '工具',
    icon: 'agent',
    kind: 'canvas',
    style: '真人',
    placeholder: '写下你的题材方向、目标受众与核心反转，串联策划、剧本、分镜与配音节点…',
    starterTemplate: '【Agent 自主创作流】围绕核心选题自动衔接「大纲策划 → 逐集剧本 → 分镜视觉 → 声景配音」四个阶段。',
    canvasSeedTitle: 'Agent 自主编排流',
  },
  {
    id: 'script-scoring',
    title: '剧本评分',
    description: '从五个方面给剧本打分，点问题定位查看原句与具体修改建议',
    tag: 'Agent',
    icon: 'score',
    kind: 'studio',
    style: '真人',
    placeholder: '上传或粘贴待评估的剧本正文、大纲，可注明重点关注集数…',
    starterTemplate: '',
    canvasSeedTitle: '剧本诊断报告',
    priceHint: '评分 ✦ 15',
    actionVerb: '评分',
    defaultMainAgent: 'scoring',
    defaultTaskType: 'deep_scoring',
  },
  {
    id: 'novel-to-script',
    title: '小说转剧本',
    description: '先拆原著，逐集确认约 500 字细纲和人物、场景设定，再写分场剧本',
    tag: 'Agent',
    icon: 'adapt',
    kind: 'studio',
    style: '真人',
    placeholder: '上传原著小说文件或粘贴章节片段，可补充目标改编集数…',
    starterTemplate: '',
    canvasSeedTitle: '小说改编分场',
    priceHint: '拆解 ✦ 15',
    actionVerb: '拆解原著',
    defaultMainAgent: 'novel-1-2',
    defaultTaskType: 'novel_breakdown',
  },
  {
    id: 'script-translate',
    title: '剧本翻译',
    description: '统一人名和术语，按当地说法翻译对白，并排对照原文和译文',
    tag: 'Agent',
    icon: 'translate',
    kind: 'studio',
    style: '真人',
    placeholder: '上传或粘贴要翻译的剧本正文，并在上方选择译入语言…',
    starterTemplate: '',
    canvasSeedTitle: '多语剧本译本',
    priceHint: '单集 ✦ 5 ｜ 多集 ✦ 15',
    actionVerb: '翻译',
    defaultMainAgent: 'translate',
    defaultTaskType: 'single_translate',
  },
  {
    id: 'drama-qc',
    title: '短剧质检',
    description: '检查剧本、字幕合规风险原句，给出保留冲突的替换改法',
    tag: 'Agent',
    badge: 'New',
    icon: 'qc',
    kind: 'studio',
    style: '真人',
    placeholder: '上传或粘贴待检剧本、字幕文稿，逐条排查平台内容合规风险…',
    starterTemplate: '',
    canvasSeedTitle: '合规质检核查',
    priceHint: '检查 ✦ 5',
    actionVerb: '合规质检',
    defaultMainAgent: 'gm3-1',
    defaultTaskType: 'polish',
    defaultSkillOverlays: ['content-compliance'],
  },
];

/** 「剧本智能体」专属纯剧本工具集合（剔除视频、分镜图、通用编排与成片质检） */
const SCRIPT_ONLY_TOOL_IDS = new Set([
  'script-breakdown',
  'script-scoring',
  'novel-to-script',
  'script-translate',
]);

export const SCRIPT_AGENT_TOOLS: readonly AgentToolItem[] = AGENT_TOOLS.filter((tool) =>
  SCRIPT_ONLY_TOOL_IDS.has(tool.id),
);

export const QUICK_PROMPTS: readonly QuickPromptItem[] = [
  {
    id: 'qp-urban-romance',
    label: '/ 都市情感反转短剧',
    prompt: '霓虹雨夜的高空酒廊窗边，男女主多年后意外重逢，暖金烛火与冷青雨幕交错，设计前三分钟高情绪张力短剧开场剧本与分镜',
    kind: 'studio',
    style: '真人',
  },
  {
    id: 'qp-tang-palace',
    label: '/ 唐风古装权谋开篇',
    prompt: '盛唐明堂大殿晨光穿柱而入，红袍重臣步入帷幔深处，用电影级光影构图设计第一集暗流涌动的朝堂交锋与台词钩子',
    kind: 'studio',
    style: '真人',
  },
  {
    id: 'qp-anime-fantasy',
    label: '/ 东方奇幻国漫分镜',
    prompt: '满天孔明灯升起的江南古桥夜色，玄衣少女俯看水中发光锦鲤游过，打造唯美东方奇幻国漫番剧开篇 5 镜分镜画布',
    kind: 'canvas',
    style: '动漫',
  },
  {
    id: 'qp-ring-ocean',
    label: '/ 镜海星环科幻先导',
    prompt: '暮色镜面浅海之上，孤身宇航员仰望悬停于薄雾云层的银环黑色巨石，强烈失重静谧感与 2.39:1 宽银幕科幻开场分镜',
    kind: 'canvas',
    style: '3D 动画',
  },
  {
    id: 'qp-audio-voice',
    label: '/ 角色多轨情绪配音',
    prompt: '为雨夜重逢高潮戏设计双角色克制隐忍的情绪对白、心跳低频铺底与窗外雨声氛围轨多轨配音脚本',
    kind: 'audio',
    style: '真人',
  },
];

export const GALLERY_CATEGORIES = ['精选大片', '都市短剧', '古装权谋', '国漫奇幻', '科幻巨构', '悬疑惊悚'] as const;

export const GALLERY_WORKS: readonly GalleryWorkItem[] = [
  {
    id: 'gal-urban-romance',
    category: '都市短剧',
    title: '雨夜重逢 · 都市情感',
    meta: '王家卫光影 · 情感爆款',
    image: ASSET_URLS.urbanRomance,
    prompt: '雨夜高空落地窗前的都市情感短剧开场，暖琥珀灯火映出人物微表情与玻璃雨痕，拆解前 90 秒强钩子对话与正反打分镜',
    kind: 'studio',
    style: '真人',
  },
  {
    id: 'gal-tang-palace',
    category: '古装权谋',
    title: '长乐明堂 · 盛唐权谋',
    meta: '胶片丁达尔 · 古装剧集',
    image: ASSET_URLS.tangPalace,
    prompt: '盛唐宫殿晨光穿透高柱与轻纱幔帐，红衣主角于香雾中转身对峙，设计宏大古装权谋剧第一集分场大纲与镜头表',
    kind: 'studio',
    style: '真人',
  },
  {
    id: 'gal-anime-fantasy',
    category: '国漫奇幻',
    title: '夜桥锦鲤 · 东方奇幻',
    meta: '唯美光绘 · 国漫番剧',
    image: ASSET_URLS.animeFantasy,
    prompt: '千盏天灯映照的古韵木桥与水中流光锦鲤，黑衣少女披风随夜风轻扬，生成唯美东方奇幻国漫番剧分镜画布',
    kind: 'canvas',
    style: '动漫',
  },
  {
    id: 'gal-scifi-ring',
    category: '科幻巨构',
    title: '镜海星环 · 科幻先导',
    meta: 'IMAX 宽画幅 · 巨构概念',
    image: ASSET_URLS.galleryScifi,
    prompt: '镜面浅海与悬浮银环巨石的宏大科幻先导片，设计 5 组递进景别分镜与低沉环境声景提示',
    kind: 'canvas',
    style: '3D 动画',
  },
  {
    id: 'gal-torus-portal',
    category: '科幻巨构',
    title: '玄石星门 · 异界入口',
    meta: '冰青光环 · 高概念短剧',
    image: ASSET_URLS.torusPortal,
    prompt: '暮色黑玄武岩平原上悬空发光的巨型黑环星门，主角踏入前十秒反转钩子分镜设计',
    kind: 'studio',
    style: '真人',
  },
  {
    id: 'gal-noir',
    category: '悬疑惊悚',
    title: '午夜雨隧 · 暗夜追逐',
    meta: '冷暖霓虹 · 悬疑开场',
    image: ASSET_URLS.galleryNoir,
    prompt: '哑光黑超跑潜伏在午夜暴雨隧道中，冰白车灯穿透迷雾与猩红尾灯倒影，打造强钩子都市悬疑短剧开场',
    kind: 'studio',
    style: '真人',
  },
];

export const AUTH_SLIDES = [
  {
    title: '一句创意，生成一部短剧',
    subtitle: '都市、古装、悬疑、科幻全题材覆盖，从灵感到成片一站直达',
    image: ASSET_URLS.urbanRomance,
  },
  {
    title: '一张画布，串起全部灵感',
    subtitle: '剧本、分镜、配音与主体资产实时沉淀，云端随时保存',
    image: ASSET_URLS.galleryScifi,
  },
  {
    title: '多元画风，随心自由切换',
    subtitle: '真人影视、东方国漫与 3D 巨构同台创作，新用户注册即赠体验积分',
    image: ASSET_URLS.animeFantasy,
  },
] as const;
