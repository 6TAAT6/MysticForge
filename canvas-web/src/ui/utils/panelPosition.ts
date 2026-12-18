import type { CSSProperties } from 'react'

// 玄机万构画布：左侧带字导航栏（left: 10px，宽 66px，右边沿 76px），
// 所有功能面板统一从工具栏右侧（left: 88px）留出 12px 间距展开，垂直居中且不遮挡顶部与底部栏。
export const FLOATING_BAR_BOTTOM = 18
export const FLOATING_BAR_HEIGHT = 58
export const FLOATING_BAR_GAP = 12
export const LEFT_DOCK_PANEL_LEFT = 88
export const BOTTOM_BAR_PANEL_HEIGHT_SCALE = 0.72
export const BOTTOM_BAR_PANEL_VIEWPORT_MARGIN = 24

export const BOTTOM_BAR_LAYOUT_CENTER =
  'calc(50% + var(--tc-asset-drawer-width, 0px) / 2 - var(--tc-ai-chat-reserved-width, 0px) / 2)'

export const BOTTOM_BAR_PANEL_WIDTH = {
  compact: 300,
  regular: 440,
  wide: 640,
} as const

export type BottomBarPanelMetrics = Readonly<{
  width: number
  height: number
}>

export function bottomBarPanelOffset(): number {
  return FLOATING_BAR_BOTTOM + FLOATING_BAR_HEIGHT + FLOATING_BAR_GAP
}

export function bottomBarSafeMaxHeight(padding = 24): number {
  if (typeof window === 'undefined') return 560
  return Math.max(260, window.innerHeight - padding * 2 - 48)
}

export function bottomBarScaledPanelHeight(scale: number, padding = 24): number {
  const safeMaxHeight = bottomBarSafeMaxHeight(padding)
  const normalizedScale = Math.min(1, Math.max(0, scale))
  return Math.min(safeMaxHeight, Math.max(260, Math.round(safeMaxHeight * normalizedScale)))
}

export function bottomBarPanelMetrics(
  maxWidth: number,
  padding = BOTTOM_BAR_PANEL_VIEWPORT_MARGIN,
): BottomBarPanelMetrics {
  const viewportWidth = typeof window === 'undefined' ? 1280 : window.innerWidth
  return {
    width: Math.min(maxWidth, Math.max(260, viewportWidth - LEFT_DOCK_PANEL_LEFT - BOTTOM_BAR_PANEL_VIEWPORT_MARGIN)),
    height: bottomBarScaledPanelHeight(BOTTOM_BAR_PANEL_HEIGHT_SCALE, padding),
  }
}

/** 紧贴左侧竖向悬浮工具栏右侧展开，避免遮挡中间画布 */
export function bottomBarPanelStyle(
  _anchorX?: number | null,
  opts?: { zIndex?: number; halfWidth?: number },
): CSSProperties {
  return {
    position: 'fixed',
    left: LEFT_DOCK_PANEL_LEFT,
    top: '50%',
    transform: 'translateY(-50%)',
    zIndex: opts?.zIndex ?? 240,
  }
}

export function bottomBarCenteredPanelStyle(
  opts?: { zIndex?: number; halfWidth?: number },
): CSSProperties {
  return {
    position: 'fixed',
    left: LEFT_DOCK_PANEL_LEFT,
    top: '50%',
    transform: 'translateY(-50%)',
    zIndex: opts?.zIndex ?? 240,
  }
}

export function calculateSafeMaxHeight(anchorY?: number | null, offsetTop = 150, padding = 40): number {
  const viewportHeight = typeof window === 'undefined' ? 760 : window.innerHeight
  const topPosition = anchorY ? Math.max(64, anchorY - offsetTop) : 96
  const availableHeight = viewportHeight - topPosition - padding
  return Math.max(availableHeight, 220)
}
