import React from 'react'
import { Tooltip } from '@mantine/core'
import {
  IconAdjustmentsHorizontal,
  IconClock,
  IconFolderPlus,
  IconHistory,
  IconPlus,
  IconSparkles,
  IconTopologyStar3,
} from '@tabler/icons-react'
import { useUIStore } from './uiStore'
import { PanelCard } from './PanelCard'
import { KeyboardShortcutsButton } from './KeyboardShortcutsButton'
import { $ } from '../canvas/i18n'

type FloatingNavItemProps = {
  label: string
  shortLabel?: string
  icon: React.ReactNode
  onClick?: (y: number) => void
  disabled?: boolean
  tooltipLabel?: string
  active?: boolean
  primary?: boolean
  dataTour?: string
}

const FloatingNavItem = React.memo(function FloatingNavItem({
  label,
  shortLabel,
  icon,
  onClick,
  tooltipLabel,
  active = false,
  disabled = false,
  primary = false,
  dataTour,
}: FloatingNavItemProps): JSX.Element {
  return (
    <div className="floating-nav-item-wrap" data-ux-floating>
      <Tooltip
        className="floating-nav-item-tooltip"
        label={tooltipLabel || label}
        position="right"
        withArrow
        offset={10}
        disabled={active}
      >
        <button
          type="button"
          className={[
            'floating-nav-item',
            'mc-dock-btn',
            'mc-dock-tile',
            primary ? 'floating-nav-add mc-dock-btn--primary' : '',
          ]
            .filter(Boolean)
            .join(' ')}
          aria-label={label}
          disabled={disabled}
          data-active={active ? 'true' : 'false'}
          data-ux-floating
          data-tour={dataTour}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            onClick?.(r.top + r.height / 2)
          }}
        >
          <span className="mc-dock-tile__icon">{icon}</span>
          <span className="mc-dock-tile__label">{shortLabel || label}</span>
        </button>
      </Tooltip>
    </div>
  )
})

/** 左侧竖向 LibTV 风格导航栏（上图标 + 下中文标签，一眼明晰） */
export default function FloatingNav({ className }: { className?: string }): JSX.Element {
  const viewOnly = useUIStore((state) => state.viewOnly)
  const activePanel = useUIStore((state) => state.activePanel)
  const setActivePanel = useUIStore((state) => state.setActivePanel)
  const setPanelAnchorY = useUIStore((state) => state.setPanelAnchorY)
  const assetManagerOpen = useUIStore((state) => state.assetManagerOpen)
  const toggleAssetManager = useUIStore((state) => state.toggleAssetManager)
  const aiChatOpen = useUIStore((state) => state.aiChatOpen)
  const setAiChatOpen = useUIStore((state) => state.setAiChatOpen)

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
          <FloatingNavItem
            label={$('添加节点')}
            shortLabel="添加节点"
            tooltipLabel="向画布添加文本、图片、视频等创作节点"
            icon={<IconPlus className="floating-nav-add-icon" size={19} stroke={2} />}
            active={activePanel === 'add'}
            disabled={viewOnly}
            primary
            dataTour="add-button"
            onClick={(y) => togglePanel('add', y)}
          />
          <FloatingNavItem
            label="AI 导演助手"
            shortLabel="AI 助手"
            tooltipLabel="打开玄机 AI 导演助手（读画布、自动建节点连线）"
            icon={<IconSparkles size={19} stroke={1.7} />}
            active={aiChatOpen}
            onClick={() => setAiChatOpen(!aiChatOpen)}
          />

          <div className="mc-dock-divider" />

          <FloatingNavItem
            label={$('工作流')}
            shortLabel="工作流"
            tooltipLabel="一键套用短剧与视觉工作流模板"
            icon={<IconTopologyStar3 size={19} stroke={1.65} />}
            active={activePanel === 'template'}
            onClick={(y) => togglePanel('template', y)}
          />
          <FloatingNavItem
            label="画布素材"
            shortLabel="素材库"
            tooltipLabel="查看或拖入已上传与生成的图片视频资产"
            icon={<IconFolderPlus size={19} stroke={1.65} />}
            active={assetManagerOpen}
            onClick={() => toggleAssetManager()}
          />
          <FloatingNavItem
            label="生成历史"
            shortLabel="生成历史"
            tooltipLabel="查看近期所有图像与视频生成记录"
            icon={<IconHistory size={19} stroke={1.65} />}
            active={activePanel === 'generation-history'}
            onClick={(y) => togglePanel('generation-history', y)}
          />
          <FloatingNavItem
            label="历史版本"
            shortLabel="历史版本"
            tooltipLabel="回看或恢复画布历史保存快照"
            icon={<IconClock size={19} stroke={1.65} />}
            active={activePanel === 'history'}
            onClick={(y) => togglePanel('history', y)}
          />

          <div className="mc-dock-divider" />

          <FloatingNavItem
            label="模型配置"
            shortLabel="模型配置"
            tooltipLabel="配置个人自备密钥与渠道偏好"
            icon={<IconAdjustmentsHorizontal size={19} stroke={1.65} />}
            active={activePanel === 'models'}
            onClick={(y) => togglePanel('models', y)}
          />
          <KeyboardShortcutsButton />
        </div>
      </PanelCard>
    </div>
  )
}
