import type { AssetRecord, CreditBizType, ProjectKind, ProjectRecord } from '../shared/types';

export function matchesSearch(name: string, search: string): boolean {
  return name.toLowerCase().includes(search.trim().toLowerCase());
}

export const MAX_CREDIT_DELTA = 10_000_000;

/** 严格解析纯整数积分变动（拒绝小数、科学计数法如 1e3、0 及超限金额）。 */
export function parseStrictCreditDelta(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num === 0 || Math.abs(num) > MAX_CREDIT_DELTA) {
    return null;
  }
  return num;
}

export function formatDateText(time: number): string {
  const ago = Date.now() - time;
  if (ago < 60_000) return '刚刚';
  if (ago < 3_600_000) return `${Math.floor(ago / 60_000)}分钟前`;
  if (ago < 86_400_000) return `${Math.floor(ago / 3_600_000)}小时前`;
  return new Date(time).toLocaleDateString('zh-CN');
}

export function formatFullTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function projectKindLabel(kind: ProjectKind): string {
  if (kind === 'canvas') return '智能画布';
  if (kind === 'audio') return '配音台';
  return '短剧工坊';
}

export function creditBizLabel(bizType: CreditBizType): string {
  switch (bizType) {
    case 'welcome':
      return '新人赠礼';
    case 'daily_checkin':
      return '每日签到';
    case 'admin_grant':
      return '管理员发放';
    case 'admin_deduct':
      return '管理员扣减';
    case 'consume':
      return '创作消耗';
    case 'refund':
      return '失败返还';
    case 'redeem':
      return '积分兑换';
    default:
      return '积分变动';
  }
}

export function filterActiveProjects(
  projects: ProjectRecord[],
  tab: string,
  search: string,
): ProjectRecord[] {
  return projects
    .filter((p) => p.deletedAt === null)
    .filter((p) => (tab !== '画布' || p.kind === 'canvas') && matchesSearch(p.name, search))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function filterActiveAssets(
  assets: AssetRecord[],
  category: string,
  search: string,
  sortNewest: boolean,
): AssetRecord[] {
  return assets
    .filter((a) => a.deletedAt === null)
    .filter((a) => (category === '全部' || a.category === category) && matchesSearch(a.name, search))
    .sort((a, b) => (sortNewest ? b.updatedAt - a.updatedAt : a.updatedAt - b.updatedAt));
}
