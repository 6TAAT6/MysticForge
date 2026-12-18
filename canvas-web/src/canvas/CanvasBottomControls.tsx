import React, { useCallback, useEffect, useState } from 'react'
import { Panel, MiniMap, useReactFlow, useStore } from '@xyflow/react'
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
      padding: 0.16,
      duration: 280,
      minZoom: 0.08,
      maxZoom: 0.92,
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
            bottom: 58,
            left: 14,
            borderRadius: 12,
            border: isDarkCanvas ? '1px solid rgba(255,255,255,0.09)' : '1px solid rgba(15,23,42,0.1)',
          }}
          bgColor={isDarkCanvas ? 'rgba(15, 18, 26, 0.92)' : '#f4f6fa'}
          maskColor={isDarkCanvas ? 'rgba(9, 11, 16, 0.72)' : 'rgba(15, 23, 42, 0.08)'}
          nodeColor={isDarkCanvas ? 'rgba(148, 163, 184, 0.36)' : 'rgba(15, 23, 42, 0.2)'}
          nodeStrokeColor="transparent"
          maskStrokeColor={isDarkCanvas ? 'rgba(56, 189, 248, 0.42)' : 'rgba(14, 165, 233, 0.4)'}
          maskStrokeWidth={1}
          nodeBorderRadius={4}
          pannable
          zoomable={false}
          onClick={onMiniMapClick}
          onNodeClick={onMiniMapNodeClick}
        />
      )}

      {/* 左下角：LibTV 同款极简磨砂药丸控制条 + 精致缩放菜单 */}
      <Panel position="bottom-left" style={{ margin: 0, bottom: 14, left: 14 }}>
        <div className="mc-bottom-pill tc-canvas-bottom-controls" data-ux-floating>
          <Tooltip label={toolMode === 'select' ? '当前：框选指针（点击切换抓手拖动画布）' : '当前：抓手拖动（点击切回框选指针）'} withArrow position="top">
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
              <Tooltip label="按连线关系自动整理排版" withArrow position="top">
                <button
                  type="button"
                  className="mc-bottom-pill__btn"
                  aria-label="整理画布排版"
                  onClick={() => {
                    useRFStore.getState().autoLayoutByFlow()
                    useUIStore.getState().setDirty(true)
                    window.requestAnimationFrame(() => {
                      rf.fitView({ padding: 0.28, maxZoom: 0.72, duration: 280 })
                    })
                  }}
                >
                  <IconShare size={16} stroke={1.65} />
                </button>
              </Tooltip>

              <Tooltip label="展开 / 收起资产管理抽屉" withArrow position="top">
                <button
                  type="button"
                  className={`mc-bottom-pill__btn${assetManagerOpen ? ' is-active' : ''}`}
                  aria-label="资产管理"
                  aria-pressed={assetManagerOpen}
                  onClick={toggleAssetManager}
                >
                  <IconLayoutGrid size={16} stroke={1.65} />
                </button>
              </Tooltip>
            </>
          )}

          <Tooltip label={edgeRoute === 'orth' ? '当前：正交折线（点击切换流畅曲线）' : '当前：流畅贝塞尔曲线（点击切换正交折线）'} withArrow position="top">
            <button
              type="button"
              className={`mc-bottom-pill__btn${edgeRoute === 'orth' ? ' is-active' : ''}`}
              aria-label="切换连线风格"
              onClick={toggleEdgeRoute}
            >
              <IconRoute size={16} stroke={1.65} />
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
                {zoomOpen ? <IconChevronUp size={13} stroke={1.8} /> : <IconChevronDown size={13} stroke={1.8} />}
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
      </Panel>

      <CanvasGraphStats />
    </>
  )
}
