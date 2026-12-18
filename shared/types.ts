/**
 * 玄机万构（MysticForge）前后端共享类型契约与版本工具函数。
 */

export const APP_NAME = '玄机万构';
export const APP_EN_NAME = 'MysticForge';
export const DEFAULT_APP_VERSION = '1.0.0';
export const WELCOME_CREDITS = 100;
export const DAILY_CHECKIN_REWARD = 20;

export interface AppVersionInfo {
  appName: string;
  version: string;
  displayVersion: string;
  buildId: string;
  builtAt: string;
  minCompatibleVersion: string;
  releaseNotes: string;
  hashedAssets?: string[];
}

export interface HealthStatus {
  ok: boolean;
  draining: boolean;
  activeRequests: number;
  activeStreams: number;
  appName: string;
  version: string;
  displayVersion: string;
  buildId: string;
  time: string;
}

export type UserRole = 'admin' | 'member';

export interface UserProfile {
  id: string;
  phone: string;
  maskedPhone: string;
  nickname: string;
  role: UserRole;
  credits: number;
  createdAt: string;
}

export type CreditBizType =
  | 'welcome'
  | 'daily_checkin'
  | 'admin_grant'
  | 'admin_deduct'
  | 'consume'
  | 'refund'
  | 'redeem';

export interface CreditLedgerItem {
  id: string;
  delta: number;
  balanceAfter: number;
  bizType: CreditBizType;
  note: string;
  refId: string | null;
  createdAt: string;
}

export interface CreditRuleItem {
  id: string;
  name: string;
  cost: number;
  unit: string;
  description: string;
}

export interface CreditsOverview {
  balance: number;
  totalEarned: number;
  totalSpent: number;
  checkedInToday: boolean;
  dailyCheckinReward: number;
  ledger: CreditLedgerItem[];
  rules: CreditRuleItem[];
}

export interface AdminUserSummary {
  id: string;
  phone: string;
  maskedPhone: string;
  nickname: string;
  role: UserRole;
  credits: number;
  createdAt: string;
}

export type ProjectKind = 'canvas' | 'studio' | 'audio';

export type CanvasNodeType = 'idea' | 'script' | 'visual' | 'audio';

export interface CanvasNodeItem {
  id: string;
  type: CanvasNodeType;
  title: string;
  content: string;
  x: number;
  y: number;
}

export interface CanvasDocument {
  viewport: { x: number; y: number; zoom: number };
  nodes: CanvasNodeItem[];
}

export interface ProjectRecord {
  id: string;
  name: string;
  kind: ProjectKind;
  style: string;
  description: string;
  canvasData: CanvasDocument;
  canvasNodeCount?: number;
  beeftvCanvasId?: string;
  updatedAt: number;
  deletedAt: number | null;
}

export type AssetCategory = '人设' | '场景' | '道具' | '站位' | '音频';

export const ASSET_CATEGORIES: readonly AssetCategory[] = ['人设', '场景', '道具', '站位', '音频'];

export interface AssetRecord {
  id: string;
  name: string;
  category: AssetCategory;
  description: string;
  preview?: string;
  updatedAt: number;
  deletedAt: number | null;
}

export function normalizeVersion(raw: unknown, fallback = DEFAULT_APP_VERSION): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.trim().replace(/^[vV]/, '');
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(cleaned);
  return match ? `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}` : fallback;
}

export function formatDisplayVersion(version: string): string {
  return `V${normalizeVersion(version)}`;
}

export function compareSemver(a: string, b: string): number {
  const pa = normalizeVersion(a).split('.').map(Number);
  const pb = normalizeVersion(b).split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

export function isVersionCompatible(clientVersion: string, minCompatibleVersion: string): boolean {
  return compareSemver(clientVersion, minCompatibleVersion) >= 0;
}

export function maskPhone(phone: string): string {
  if (/^\d{11}$/.test(phone)) {
    return `${phone.slice(0, 3)}****${phone.slice(7)}`;
  }
  return phone.length > 4 ? `${phone.slice(0, 2)}****${phone.slice(-2)}` : phone;
}

export function defaultCanvasDocument(): CanvasDocument {
  return {
    viewport: { x: 0, y: 0, zoom: 1 },
    nodes: [
      {
        id: 'node-seed-1',
        type: 'idea',
        title: '核心创意起点',
        content: '写下一句话故事灵感、人物设定或视觉氛围，双击卡片即可随时编辑。',
        x: 72,
        y: 80,
      },
      {
        id: 'node-seed-2',
        type: 'visual',
        title: '首幕画面设想',
        content: '电影级冷暖对比光影、特写镜头切入主角眼神，留出后续分镜与视频扩展位。',
        x: 420,
        y: 140,
      },
    ],
  };
}
