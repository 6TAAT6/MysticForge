export type Project = {
  id: string;
  name: string;
  kind: 'canvas' | 'script' | 'topic';
  style: string;
  updatedAt: number;
  deletedAt: number | null;
  description: string;
  workflow?: 'novel' | 'score' | 'quality';
};

export type Asset = {
  id: string;
  name: string;
  category: '人设' | '场景' | '道具' | '站位' | '音频';
  description: string;
  updatedAt: number;
  deletedAt: number | null;
  preview?: string;
};

export type Workspace = { projects: Project[]; assets: Asset[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function hasCommonFields(value: Record<string, unknown>): boolean {
  return typeof value.id === 'string' && value.id.trim().length > 0
    && typeof value.name === 'string'
    && typeof value.description === 'string'
    && isTimestamp(value.updatedAt)
    && (value.deletedAt === null || isTimestamp(value.deletedAt));
}

function isProject(value: unknown): value is Project {
  return isRecord(value) && hasCommonFields(value)
    && typeof value.style === 'string'
    && (value.kind === 'canvas' || value.kind === 'script' || value.kind === 'topic');
}

function isAsset(value: unknown): value is Asset {
  return isRecord(value) && hasCommonFields(value)
    && (value.category === '人设' || value.category === '场景' || value.category === '道具'
      || value.category === '站位' || value.category === '音频');
}

const bitmapPreview = /^data:image\/(?:png|jpeg|webp|gif|avif);base64,[A-Za-z0-9+/]+={0,2}$/i;

export function decodeWorkspace(raw: string | null): Workspace {
  const empty: Workspace = { projects: [], assets: [] };
  if (!raw) return empty;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return empty;
    return {
      projects: Array.isArray(parsed.projects) ? parsed.projects.filter(isProject).map(
        ({ id, name, kind, style, updatedAt, deletedAt, description, workflow }) =>
          ({ id, name, kind, style, updatedAt, deletedAt, description, ...(workflow === 'novel' || workflow === 'score' || workflow === 'quality' ? { workflow } : {}) }),
      ) : [],
      assets: Array.isArray(parsed.assets) ? parsed.assets.filter(isAsset).map(
        ({ id, name, category, description, updatedAt, deletedAt, preview }) => ({
          id, name, category, description, updatedAt, deletedAt,
          ...(typeof preview === 'string' && bitmapPreview.test(preview) ? { preview } : {}),
        }),
      ) : [],
    };
  } catch {
    return empty;
  }
}

export function updateProject(items: Project[], id: string, patch: Partial<Project>): Project[] {
  return items.map(item => item.id === id ? { ...item, ...patch } : item);
}

export function validToolUrl(value: string): boolean {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:')
      && url.hostname.length > 0 && url.username === '' && url.password === '';
  } catch {
    return false;
  }
}
