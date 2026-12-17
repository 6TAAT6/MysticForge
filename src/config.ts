/**
 * 玄机万构（MysticForge）首页展示模块、灵感快捷指令、科幻巨构大片画廊与轮播配置。
 * 不保留任何旧内网硬编码端口或外部旧副本连接。
 */

import type { ProjectKind } from '../shared/types';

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
    id: 'spotlight-orbital',
    kicker: 'MYSTICFORGE V1.1',
    title: '玄机导演画布 · 灵感一站成片',
    subtitle: '一句话拆解剧本脉络、主体资产与电影级巨构分镜',
    image: '/assets/scifi-orbital-hall.jpg',
    action: 'canvas',
    ctaLabel: '进入画布',
  },
  {
    id: 'spotlight-spire',
    kicker: '短剧影视引擎',
    title: '镜海黑塔 · 宏大科幻影视分镜',
    subtitle: '冷调极简构图与镜头张力统一管理，画面质感跨集稳定',
    image: '/assets/scifi-mirror-spire.jpg',
    action: 'studio',
    ctaLabel: '新建短剧',
  },
  {
    id: 'spotlight-torus',
    kicker: '多模态概念工坊',
    title: '玄石星门 · 高概念短剧世界观',
    subtitle: '将视觉设想、对白情绪与氛围声景编织在同一条创作流',
    image: '/assets/scifi-torus-portal.jpg',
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
    subtitle: '从故事梗概到逐集剧本与成片编排',
    image: '/assets/scifi-torus-portal.jpg',
    action: 'studio',
    statusLabel: '新建项目',
  },
  {
    id: 'infinite-canvas',
    tag: '画布',
    badge: 'Hot',
    title: '无限智能画布',
    subtitle: '串联灵感节点、画面与镜头节奏',
    image: '/assets/gallery-scifi.jpg',
    action: 'canvas',
    statusLabel: '进入画布',
  },
  {
    id: 'audio-desk',
    tag: '配音',
    badge: 'New',
    title: '玄机配音台',
    subtitle: '角色对白、多轨剪辑与情绪声景',
    image: '/assets/scifi-fjord-prism.jpg',
    action: 'audio',
    statusLabel: '新建项目',
  },
  {
    id: 'visual-lab',
    tag: '分镜',
    title: '视觉分镜实验室',
    subtitle: '光影构图、运镜脚本与主体资产',
    image: '/assets/scifi-mirror-spire.jpg',
    action: 'canvas',
    statusLabel: '进入画布',
  },
];

export const QUICK_PROMPTS: readonly QuickPromptItem[] = [
  {
    id: 'qp-ring-ocean',
    label: '/ 镜海星环科幻先导',
    prompt: '暮色镜面浅海之上，孤身宇航员仰望悬停于薄雾云层的银环黑色巨石，强烈失重静谧感与 2.39:1 宽银幕科幻开场分镜',
    kind: 'canvas',
    style: '3D 动画',
  },
  {
    id: 'qp-torus-portal',
    label: '/ 玄石星门高概念短剧',
    prompt: '荒原玄武岩暮色薄雾中，旅人独面悬空的巨型玄石光环星门，冰青内环微光亮起，设计三分钟高悬念短剧第一集开篇',
    kind: 'studio',
    style: '真人',
  },
  {
    id: 'qp-orbital-hall',
    label: '/ 轨道圣殿星际谈判',
    prompt: '巨型暗钛星际观测大厅落地窗外行星环缓缓旋转，两方代表在镜面黑石地面展开最终博弈，设计正反打镜头与压迫感台词',
    kind: 'studio',
    style: '真人',
  },
  {
    id: 'qp-fjord-audio',
    label: '/ 极夜冰川氛围声景',
    prompt: '冰封黑水峡湾上空悬浮巨型黑曜石棱镜，设计克制空灵的环境低频共振、冰层轻裂音效与主角冷静独白多轨配音脚本',
    kind: 'audio',
    style: '真人',
  },
  {
    id: 'qp-noir',
    label: '/ 午夜雨隧悬疑追逐',
    prompt: '潮湿混凝土隧道午夜飙车戏，冷白车灯切开水雾，猩红尾灯倒映黑亮沥青，快速交叉剪辑营造高燃商业短剧开篇',
    kind: 'studio',
    style: '真人',
  },
];

export const GALLERY_CATEGORIES = ['精选大片', '科幻巨构', '空间美学', '悬疑惊悚', '声景配音'] as const;

export const GALLERY_WORKS: readonly GalleryWorkItem[] = [
  {
    id: 'gal-scifi-ring',
    category: '科幻巨构',
    title: '镜海星环 · 科幻先导',
    meta: 'IMAX 宽画幅 · 巨构概念',
    image: '/assets/gallery-scifi.jpg',
    prompt: '镜面浅海与悬浮银环巨石的宏大科幻先导片，设计 5 组递进景别分镜与低沉环境声景提示',
    kind: 'canvas',
    style: '3D 动画',
  },
  {
    id: 'gal-torus-portal',
    category: '科幻巨构',
    title: '玄石星门 · 异界入口',
    meta: '冰青光环 · 高概念短剧',
    image: '/assets/scifi-torus-portal.jpg',
    prompt: '暮色黑玄武岩平原上悬空发光的巨型黑环星门，主角踏入前十秒反转钩子分镜设计',
    kind: 'studio',
    style: '真人',
  },
  {
    id: 'gal-orbital-hall',
    category: '空间美学',
    title: '轨道圣殿 · 行星环视界',
    meta: '建筑巨构 · 4K 电影质感',
    image: '/assets/scifi-orbital-hall.jpg',
    prompt: '极简暗钛太空观测大厅与星环全景窗，编排科幻史诗剧第一幕主角独白与宏大推轨镜头',
    kind: 'canvas',
    style: '真人',
  },
  {
    id: 'gal-mirror-spire',
    category: '空间美学',
    title: '镜海黑塔 · 浮桥朝圣',
    meta: '对称构图 · 导演分镜',
    image: '/assets/scifi-mirror-spire.jpg',
    prompt: '笔直延伸至悬浮黑塔的镜海石桥，孤身行者向光缝走去，设计递进式拉远航拍与情绪配乐提示',
    kind: 'canvas',
    style: '3D 动画',
  },
  {
    id: 'gal-fjord-prism',
    category: '声景配音',
    title: '极夜棱镜 · 冰川共振',
    meta: '冷调静谧 · 声景母带',
    image: '/assets/scifi-fjord-prism.jpg',
    prompt: '北极冰川镜面峡湾上空悬停的黑曜石水晶棱镜，编排空灵低频声景与旁白情绪节奏',
    kind: 'audio',
    style: '真人',
  },
  {
    id: 'gal-noir',
    category: '悬疑惊悚',
    title: '午夜雨隧 · 暗夜追逐',
    meta: '冷暖霓虹 · 悬疑开场',
    image: '/assets/gallery-noir.jpg',
    prompt: '哑光黑超跑潜伏在午夜暴雨隧道中，冰白车灯穿透迷雾与猩红尾灯倒影，打造强钩子都市悬疑短剧开场',
    kind: 'studio',
    style: '真人',
  },
];

export const AUTH_SLIDES = [
  {
    title: '一句创意，生成一部短剧',
    subtitle: '全流程 AI 影视创作，从高概念大纲到分镜与配音一站直达',
    image: '/assets/scifi-torus-portal.jpg',
  },
  {
    title: '一张画布，串起全部灵感',
    subtitle: '创意、分镜、配音与主体资产实时沉淀，云端随时保存',
    image: '/assets/scifi-orbital-hall.jpg',
  },
  {
    title: '透明积分，按需灵活创作',
    subtitle: '新用户注册即赠体验积分，每笔增减与签到均有账可查',
    image: '/assets/gallery-scifi.jpg',
  },
] as const;
