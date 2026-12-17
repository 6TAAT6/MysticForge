import React from 'react'
import { ActionIcon, Tooltip } from '@mantine/core'
import {
  IconAdjustmentsHorizontal,
  IconClock,
  IconFolderPlus,
  IconHistory,
  IconPlus,
  IconTopologyStar3,
} from '@tabler/icons-react'
import { useUIStore } from './uiStore'
import { PanelCard } from './PanelCard'
import { KeyboardShortcutsButton } from './KeyboardShortcutsButton'
import { $ } from '../canvas/i18n'

type FloatingNavItemProps = {
  label: string
  icon: React.ReactNode
  onClick?: (y: number) => void
  disabled?: boolean
  tooltipLabel?: string
  active?: boolean
}

const FloatingNavItem = React.memo(function FloatingNavItem({
  label,
  icon,
  onClick,
  tooltipLabel,
  active = false,
  disabled = false,
}: FloatingNavItemProps): JSX.Element {
  return (
    <div className="floating-nav-item-wrap" data-ux-floating>
      <Tooltip
        className="floating-nav-item-tooltip"
        label={tooltipLabel || label}
        position="right"
        withArrow
        offset={10}
      >
        <ActionIcon
          className="floating-nav-item mc-dock-btn"
          variant="subtle"
          size={36}
          radius={10}
          aria-label={label}
          disabled={disabled}
          data-active={active ? 'true' : 'false'}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            onClick?.(r.top + r.height / 2)
          }}
        >
          {icon}
        </ActionIcon>
      </Tooltip>
    </div>
  )
})

/** 左侧竖向悬浮工具栏（纯创作控件，与玄机万构黑曜石+冰青体系统一） */
export default function FloatingNav({ className }: { className?: string }): JSX.Element {
  const viewOnly = useUIStore((state) => state.viewOnly)
  const activePanel = useUIStore((state) => state.activePanel)
  const setActivePanel = useUIStore((state) => state.setActivePanel)
  const setPanelAnchorY = useUIStore((state) => state.setPanelAnchorY)
  const assetManagerOpen = useUIStore((state) => state.assetManagerOpen)
  const toggleAssetManager = useUIStore((state) => state.toggleAssetManager)

  const togglePanel = React.useCallback(
    (panel: 'add' | 'template' | 'history' | 'generation-history' | 'models', y: number) => {
      setPanelAnchorY(y)
      setActivePanel(activePanel === panel ? null : panel)
    },
    [activePanel, setActivePanel, setPanelAnchorY],
  )

  const navClassName = ['floating-nav', 'mc-floating-dock', className].filter(Boolean).join(' ')

  return (
    <div
      className={navClassName}
      data-ux-floating
      data-tour="floating-nav"
    >
      <PanelCard className="floating-nav-card mc-floating-dock__card" padding="compact" data-ux-floating>
        <div className="mc-floating-dock__stack">
          <Tooltip label={$('添加节点')} position="right" withArrow offset={10}>
            <ActionIcon
              className="floating-nav-add mc-dock-btn mc-dock-btn--primary"
              size={38}
              radius={10}
              aria-label={$('添加节点')}
              disabled={viewOnly}
              variant="subtle"
              data-active={activePanel === 'add' ? 'true' : 'false'}
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect()
                togglePanel('add', r.top + r.height / 2)
              }}
              data-ux-floating
              data-tour="add-button"
            >
              <IconPlus className="floating-nav-add-icon" size={19} stroke={2.2} />
            </ActionIcon>
          </Tooltip>

          <div className="mc-dock-divider" />

          <FloatingNavItem
            label={$('工作流')}
            tooltipLabel="工作流模板"
            icon={<IconTopologyStar3 size={18} stroke={1.8} />}
            active={activePanel === 'template'}
            onClick={(y) => togglePanel('template', y)}
          />
          <FloatingNavItem
            label="生成历史"
            tooltipLabel="生成历史"
            icon={<IconHistory size={18} stroke={1.8} />}
            active={activePanel === 'generation-history'}
            onClick={(y) => togglePanel('generation-history', y)}
          />
          <FloatingNavItem
            label="画布素材"
            tooltipLabel="素材抽屉"
            icon={<IconFolderPlus size={18} stroke={1.8} />}
            active={assetManagerOpen}
            onClick={() => toggleAssetManager()}
          />
          <FloatingNavItem
            label="历史版本"
            tooltipLabel="画布版本快照"
            icon={<IconClock size={18} stroke={1.8} />}
            active={activePanel === 'history'}
            onClick={(y) => togglePanel('history', y)}
          />

          <div className="mc-dock-divider" />

          <FloatingNavItem
            label="模型配置"
            tooltipLabel="模型与自带密钥"
            icon={<IconAdjustmentsHorizontal size={18} stroke={1.8} />}
            active={activePanel === 'models'}
            onClick={(y) => togglePanel('models', y)}
          />
          <KeyboardShortcutsButton />
        </div>
      </PanelCard>
    </div>
  )
}
