import React, { useCallback, useEffect, useState } from 'react'
import { Panel, MiniMap, useReactFlow, useStore, type Viewport } from '@xyflow/react'
import {
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconHandStop,
  IconLayoutGrid,
  IconPointer,
  IconRoute,
  IconShare,
} from '@tabler/icons-react'
import { Popover, Tooltip } from '@mantine/core'
import { useUIStore } from '../ui/uiStore'
import { useRFStore } from './store'
import { CanvasGraphStats } from './CanvasGraphStats'

type MiniMapClick = NonNullable<React.ComponentProps<typeof MiniMap>['onClick']>
type MiniMapNodeClick = NonNullable<React.ComponentProps<typeof MiniMap>['onNodeClick']>

interface CanvasBottomControlsProps {
  showMinimap: boolean
  showGrid: boolean
  snapToGrid: boolean
  toolMode: 'select' | 'hand'
  onToggleMinimap: () => void
  onToggleGrid: () => void
  onToggleSnapToGrid: () => void
  onToggleToolMode: () => void
  onMiniMapClick: MiniMapClick
  onMiniMapNodeClick: MiniMapNodeClick
  isDarkCanvas: boolean
}

type LayoutRevertSnapshot = {
  positions: Map<string, { x: number; y: number }>
  viewport: Viewport
  wasDirty: boolean
}

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iP(hone|ad|od)/.test(navigator.platform)
const MOD_SYMBOL = IS_MAC ? '⌘' : 'Ctrl'

export function CanvasBottomControls({
  showMinimap,
  snapToGrid,
  toolMode,
  onToggleMinimap,
  onToggleSnapToGrid,
  onToggleToolMode,
  onMiniMapClick,
  onMiniMapNodeClick,
  isDarkCanvas,
}: CanvasBottomControlsProps) {
  const rf = useReactFlow()
  const zoom = useStore((s) => s.transform[2])
  const [zoomOpen, setZoomOpen] = useState(false)
  const [tidyRevert, setTidyRevert] = useState<LayoutRevertSnapshot | null>(null)
  const zoomPercent = Math.round(zoom * 100)
  const [zoomInput, setZoomInput] = useState(String(zoomPercent))
  const assetManagerOpen = useUIStore((s) => s.assetManagerOpen)
  const toggleAssetManager = useUIStore((s) => s.toggleAssetManager)
  const edgeRoute = useUIStore((s) => s.edgeRoute)
  const toggleEdgeRoute = useUIStore((s) => s.toggleEdgeRoute)
  const viewOnly = useUIStore((s) => s.viewOnly)

  useEffect(() => {
    setZoomInput(String(zoomPercent))
  }, [zoomPercent])

  const handleFitView = useCallback(() => {
    const selected = rf.getNodes().filter((n) => n.selected)
    rf.fitView({
      padding: 0.24,
      duration: 280,
      minZoom: 0.08,
      maxZoom: 0.72,
      ...(selected.length > 0 ? { nodes: selected } : {}),
    })
  }, [rf])

  const handleZoomTo = useCallback(
    (target: number) => {
      const clamped = Math.max(0.1, Math.min(2, target))
      rf.zoomTo(clamped, { duration: 180 })
    },
    [rf],
  )

  const commitZoomInput = useCallback(() => {
    const num = Number(zoomInput.replace(/[^\d.]/g, ''))
    if (Number.isFinite(num) && num >= 10 && num <= 200) {
      handleZoomTo(num / 100)
    } else {
      setZoomInput(String(zoomPercent))
    }
  }, [handleZoomTo, zoomInput, zoomPercent])

  const handleTriggerAutoLayout = useCallback(() => {
    const state = useRFStore.getState()
    if (!state.nodes.length) return
    // 若尚未有待确认快照，先记录整理前坐标和视口，支持一键无损还原
    if (!tidyRevert) {
      const positions = new Map<string, { x: number; y: number }>()
      for (const node of state.nodes) {
        positions.set(node.id, { x: node.position?.x ?? 0, y: node.position?.y ?? 0 })
      }
      setTidyRevert({
        positions,
        viewport: rf.getViewport(),
        wasDirty: useUIStore.getState().isDirty,
      })
    }
    state.autoLayoutByFlow()
    useUIStore.getState().setDirty(true)
    window.requestAnimationFrame(() => {
      rf.fitView({ padding: 0.28, maxZoom: 0.72, duration: 280 })
    })
  }, [rf, tidyRevert])

  const handleRevertAutoLayout = useCallback(() => {
    if (!tidyRevert) return
    useRFStore.setState((s) => ({
      nodes: s.nodes.map((node) => {
        const orig = tidyRevert.positions.get(node.id)
        if (!orig) return node
        return { ...node, position: { x: orig.x, y: orig.y } }
      }),
    }))
    useUIStore.getState().setDirty(tidyRevert.wasDirty)
    rf.setViewport(tidyRevert.viewport, { duration: 240 })
    setTidyRevert(null)
  }, [rf, tidyRevert])

  const handleKeepAutoLayout = useCallback(() => {
    useUIStore.getState().setDirty(true)
    setTidyRevert(null)
  }, [])

  const CONTROLS_WIDTH = 160

  return (
    <>
      {showMinimap && (
        <MiniMap
          className="tc-canvas__minimap"
          position="bottom-left"
          style={{
            width: CONTROLS_WIDTH,
            height: Math.round(CONTROLS_WIDTH * 0.56),
            bottom: tidyRevert ? 168 : 58,
            left: 14,
            borderRadius: 12,
            border: isDarkCanvas ? '1px solid rgba(255,255,255,0.11)' : '1px solid rgba(15,23,42,0.1)',
          }}
          bgColor={isDarkCanvas ? 'rgba(24, 26, 31, 0.94)' : '#f4f6fa'}
          maskColor={isDarkCanvas ? 'rgba(9, 11, 16, 0.72)' : 'rgba(15, 23, 42, 0.08)'}
          nodeColor={isDarkCanvas ? 'rgba(226, 232, 240, 0.4)' : 'rgba(15, 23, 42, 0.2)'}
          nodeStrokeColor="transparent"
          maskStrokeColor={isDarkCanvas ? 'rgba(56, 189, 248, 0.48)' : 'rgba(14, 165, 233, 0.4)'}
          maskStrokeWidth={1}
          nodeBorderRadius={4}
          pannable
          zoomable={false}
          onClick={onMiniMapClick}
          onNodeClick={onMiniMapNodeClick}
        />
      )}

      {/* 左下角：LibTV 整理确认浮窗 + 极简磨砂药丸控制条 */}
      <Panel position="bottom-left" style={{ margin: 0, bottom: 14, left: 14 }}>
        <div className="mc-bottom-stack">
          {tidyRevert && (
            <div className="mc-tidy-confirm" role="dialog" aria-label="确认排版结果" data-ux-floating>
              <div className="mc-tidy-confirm__title">是否保留此次整理结果？</div>
              <div className="mc-tidy-confirm__actions">
                <button
                  type="button"
                  className="mc-tidy-confirm__btn mc-tidy-confirm__btn--ghost"
                  onClick={handleRevertAutoLayout}
                >
                  还原
                </button>
                <button
                  type="button"
                  className="mc-tidy-confirm__btn mc-tidy-confirm__btn--primary"
                  onClick={handleKeepAutoLayout}
                >
                  保留
                </button>
              </div>
            </div>
          )}

          <div className="mc-bottom-pill tc-canvas-bottom-controls" data-ux-floating>
            <Tooltip label={toolMode === 'select' ? '框选指针（点此切抓手拖动）' : '抓手拖动（点此切框选指针）'} withArrow position="top">
              <button
                type="button"
                className={`mc-bottom-pill__btn${toolMode === 'hand' ? ' is-active' : ''}`}
                aria-label={toolMode === 'select' ? '选择模式' : '抓手模式'}
                onClick={onToggleToolMode}
              >
                {toolMode === 'hand' ? <IconHandStop size={16} stroke={1.7} /> : <IconPointer size={16} stroke={1.7} />}
              </button>
            </Tooltip>

            <span className="mc-bottom-pill__sep" />

            {!viewOnly && (
              <>
                <Tooltip label="按连线关系自动整理排版" withArrow position="top" disabled={Boolean(tidyRevert)}>
                  <button
                    type="button"
                    className={`mc-bottom-pill__btn${tidyRevert ? ' is-active' : ''}`}
                    aria-label="整理画布排版"
                    onClick={handleTriggerAutoLayout}
                  >
                    <IconShare size={16} stroke={1.7} />
                  </button>
                </Tooltip>

                <Tooltip label="资产管理" withArrow position="top">
                  <button
                    type="button"
                    className={`mc-bottom-pill__btn${assetManagerOpen ? ' is-active' : ''}`}
                    aria-label="资产管理"
                    aria-pressed={assetManagerOpen}
                    onClick={toggleAssetManager}
                  >
                    <IconLayoutGrid size={16} stroke={1.7} />
                  </button>
                </Tooltip>
              </>
            )}

            <Tooltip label={edgeRoute === 'orth' ? '正交折线（点击切曲线）' : '贝塞尔曲线（点击切折线）'} withArrow position="top">
              <button
                type="button"
                className={`mc-bottom-pill__btn${edgeRoute === 'orth' ? ' is-active' : ''}`}
                aria-label="切换连线风格"
                onClick={toggleEdgeRoute}
              >
                <IconRoute size={16} stroke={1.7} />
              </button>
            </Tooltip>

            <span className="mc-bottom-pill__sep" />

            <Popover
              opened={zoomOpen}
              onChange={setZoomOpen}
              position="top-start"
              offset={10}
              withinPortal
              shadow="md"
              radius={14}
            >
              <Popover.Target>
                <button
                  type="button"
                  className={`mc-bottom-pill__zoom${zoomOpen ? ' is-open' : ''}`}
                  aria-label="缩放与视图选项"
                  onClick={() => setZoomOpen((prev) => !prev)}
                >
                  <span>{zoomPercent}%</span>
                  {zoomOpen ? <IconChevronUp size={13} stroke={1.9} /> : <IconChevronDown size={13} stroke={1.9} />}
                </button>
              </Popover.Target>
              <Popover.Dropdown className="mc-zoom-menu" p={0}>
                <div className="mc-zoom-menu__input-wrap">
                  <input
                    className="mc-zoom-menu__input"
                    value={zoomInput}
                    aria-label="输入缩放百分比"
                    onChange={(e) => setZoomInput(e.target.value)}
                    onBlur={commitZoomInput}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        commitZoomInput()
                        setZoomOpen(false)
                      }
                    }}
                  />
                  <span className="mc-zoom-menu__pct">%</span>
                </div>

                <div className="mc-zoom-menu__group">
                  <button
                    type="button"
                    className="mc-zoom-menu__item"
                    onClick={() => handleZoomTo(zoom + 0.15)}
                  >
                    <span>放大</span>
                    <span className="mc-zoom-menu__kbd">{MOD_SYMBOL} +</span>
                  </button>
                  <button
                    type="button"
                    className="mc-zoom-menu__item"
                    onClick={() => handleZoomTo(zoom - 0.15)}
                  >
                    <span>缩小</span>
                    <span className="mc-zoom-menu__kbd">{MOD_SYMBOL} -</span>
                  </button>
                  <button
                    type="button"
                    className="mc-zoom-menu__item"
                    onClick={() => {
                      handleFitView()
                      setZoomOpen(false)
                    }}
                  >
                    <span>适合屏幕</span>
                    <span className="mc-zoom-menu__kbd">{MOD_SYMBOL} 0</span>
                  </button>
                </div>

                <div className="mc-zoom-menu__divider" />

                <div className="mc-zoom-menu__group">
                  {[0.5, 1, 2].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className="mc-zoom-menu__item"
                      onClick={() => {
                        handleZoomTo(preset)
                        setZoomOpen(false)
                      }}
                    >
                      <span>缩放至{Math.round(preset * 100)}%</span>
                      {Math.abs(zoom - preset) < 0.03 ? <IconCheck size={14} stroke={2} /> : null}
                    </button>
                  ))}
                </div>

                <div className="mc-zoom-menu__divider" />

                <div className="mc-zoom-menu__group">
                  <button
                    type="button"
                    className="mc-zoom-menu__item"
                    onClick={onToggleMinimap}
                  >
                    <span>显示小地图</span>
                    {showMinimap ? <IconCheck size={14} stroke={2} /> : null}
                  </button>
                  <button
                    type="button"
                    className="mc-zoom-menu__item"
                    onClick={onToggleSnapToGrid}
                  >
                    <span>网格吸附</span>
                    {snapToGrid ? <IconCheck size={14} stroke={2} /> : null}
                  </button>
                </div>
              </Popover.Dropdown>
            </Popover>
          </div>
        </div>
      </Panel>

      <CanvasGraphStats />
    </>
  )
}
