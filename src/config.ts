/**
 * 玄机万构（MysticForge）首页展示模块配置与文案常量。
 * 不保留任何旧内网硬编码端口或外部旧副本连接。
 */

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

export const SHOWCASE_CARDS: readonly ShowcaseCard[] = [
  {
    id: 'drama-studio',
    tag: 'Agent',
    badge: 'NEW',
    title: '玄机短剧工坊',
    subtitle: '你的全流程 AI 影视创作伙伴，从创意到出片',
    image: '/assets/card-drama-studio.jpg',
    action: 'studio',
    statusLabel: '可新建项目',
  },
  {
    id: 'audio-desk',
    tag: 'Agent',
    badge: 'NEW',
    title: '玄机配音台',
    subtitle: '多轨剪辑、角色对白与情绪节奏一体化编排',
    image: '/assets/card-audio-studio.jpg',
    action: 'audio',
    statusLabel: '可新建项目',
  },
  {
    id: 'visual-lab',
    tag: '灵感工坊',
    title: '视觉分镜实验室',
    subtitle: '光影构图、分镜脚本与角色资产一站沉淀',
    image: '/assets/card-visual-lab.jpg',
    action: 'canvas',
    statusLabel: '进入画布',
  },
];

export const AUTH_SLIDES = [
  {
    title: '一句创意，生成一部短剧',
    subtitle: '全流程 AI 创作，打造一站式短剧制作体验',
  },
  {
    title: '一张画布，串起全部灵感',
    subtitle: '创意、分镜、配音与资产实时沉淀，创作随时保存',
  },
  {
    title: '透明积分，按需灵活创作',
    subtitle: '注册即赠体验积分，每笔消耗与返还均有账可查',
  },
] as const;

export const PROJECT_STYLES = ['真人', '动漫', '3D 动画'] as const;
