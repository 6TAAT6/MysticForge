// 玄机万构画布前端本地锚点绑定类型与规范化工具（纯前端契约，零服务端实现复制）
export const PUBLIC_FLOW_ANCHOR_BINDING_KINDS = [
  'character',
  'scene',
  'prop',
  'shot',
  'story',
  'asset',
  'context',
  'authority_base_frame',
] as const

export const PUBLIC_FLOW_ANCHOR_REFERENCE_VIEWS = [
  'three_view',
  'role_card',
] as const

export type PublicFlowAnchorBindingKind = (typeof PUBLIC_FLOW_ANCHOR_BINDING_KINDS)[number]
export type PublicFlowAnchorReferenceView = (typeof PUBLIC_FLOW_ANCHOR_REFERENCE_VIEWS)[number]

export type PublicFlowAnchorBinding = {
  kind: PublicFlowAnchorBindingKind
  refId?: string | null
  entityId?: string | null
  label?: string | null
  sourceBookId?: string | null
  sourceNodeId?: string | null
  assetId?: string | null
  assetRefId?: string | null
  imageUrl?: string | null
  referenceView?: PublicFlowAnchorReferenceView | null
  category?: string | null
  note?: string | null
}

const KIND_SET = new Set<string>(PUBLIC_FLOW_ANCHOR_BINDING_KINDS)
const VIEW_SET = new Set<string>(PUBLIC_FLOW_ANCHOR_REFERENCE_VIEWS)

function pickText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

export function normalizePublicFlowAnchorBinding(value: unknown): PublicFlowAnchorBinding | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const kind = pickText(raw.kind)
  if (!kind || !KIND_SET.has(kind)) return null
  const rawView = pickText(raw.referenceView)
  const referenceView = rawView && VIEW_SET.has(rawView) ? (rawView as PublicFlowAnchorReferenceView) : undefined
  return {
    kind: kind as PublicFlowAnchorBindingKind,
    ...(pickText(raw.refId) ? { refId: pickText(raw.refId) } : {}),
    ...(pickText(raw.entityId) ? { entityId: pickText(raw.entityId) } : {}),
    ...(pickText(raw.label) ? { label: pickText(raw.label) } : {}),
    ...(pickText(raw.sourceBookId) ? { sourceBookId: pickText(raw.sourceBookId) } : {}),
    ...(pickText(raw.sourceNodeId) ? { sourceNodeId: pickText(raw.sourceNodeId) } : {}),
    ...(pickText(raw.assetId) ? { assetId: pickText(raw.assetId) } : {}),
    ...(pickText(raw.assetRefId) ? { assetRefId: pickText(raw.assetRefId) } : {}),
    ...(pickText(raw.imageUrl) ? { imageUrl: pickText(raw.imageUrl) } : {}),
    ...(referenceView ? { referenceView } : {}),
    ...(pickText(raw.category) ? { category: pickText(raw.category) } : {}),
    ...(pickText(raw.note) ? { note: pickText(raw.note) } : {}),
  }
}

export function normalizePublicFlowAnchorBindings(value: unknown): PublicFlowAnchorBinding[] {
  if (!Array.isArray(value)) return []
  const out: PublicFlowAnchorBinding[] = []
  const seen = new Set<string>()
  for (const item of value) {
    const normalized = normalizePublicFlowAnchorBinding(item)
    if (!normalized) continue
    const key = [
      normalized.kind,
      normalized.entityId || '',
      normalized.refId || '',
      normalized.assetId || '',
      normalized.sourceNodeId || '',
      normalized.imageUrl || '',
      normalized.referenceView || '',
    ].join('|')
    if (seen.has(key)) continue
    seen.add(key)
    out.push(normalized)
  }
  return out
}

export function mergePublicFlowAnchorBindings(
  ...groups: readonly unknown[]
): PublicFlowAnchorBinding[] {
  const flat: unknown[] = []
  for (const group of groups) {
    if (Array.isArray(group)) flat.push(...group)
  }
  return normalizePublicFlowAnchorBindings(flat)
}

export function collectPublicFlowAnchorBindingImageUrls(value: unknown): string[] {
  const urls: string[] = []
  const seen = new Set<string>()
  for (const binding of normalizePublicFlowAnchorBindings(value)) {
    const url = pickText(binding.imageUrl)
    if (!url || seen.has(url)) continue
    seen.add(url)
    urls.push(url)
  }
  return urls
}
