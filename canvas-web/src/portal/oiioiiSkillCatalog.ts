import type { SkillMarketplaceItemDto } from '../api/server'

// 内嵌纯画布模式不引入外部示例站素材地址，保留空导出满足静态类型引用。
export const OIIOII_SKILL_MARKETPLACE_ITEMS: SkillMarketplaceItemDto[] = []
export function getOiioiiSkillMarketplaceItems(): SkillMarketplaceItemDto[] {
  return OIIOII_SKILL_MARKETPLACE_ITEMS
}
