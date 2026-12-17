import React from 'react'
import { IconFileText, IconMovie, IconPhoto, IconUpload } from '@tabler/icons-react'
import { useRFStore } from '../store'
import { useUIStore } from '../../ui/uiStore'

type Props = Readonly<{
  onStartStoryboardWizard?: () => void
  onOpenNovelImport?: () => void
}>

/** 空画布居中轻提示：零外链图片，双击任意空白处即可直接弹出节点新建菜单 */
export function CanvasEmptyOverlay(_props: Props): JSX.Element {
  const createQuickNode = React.useCallback((kind: 'text' | 'image' | 'composeVideo') => {
    const position = { x: 240, y: 180 }
    useRFStore.getState().addNode('taskNode', undefined, { kind, position })
  }, [])

  const triggerUpload = React.useCallback(() => {
    const input = document.querySelector<HTMLInputElement>('.tc-canvas__image-input')
    if (input) {
      input.click()
      return
    }
    useUIStore.getState().setActivePanel('add')
  }, [])

  return (
    <div className="mc-empty-overlay" aria-live="polite">
      <div className="mc-empty-overlay__inner">
        <div className="mc-empty-overlay__title">双击空白处新建节点</div>
        <div className="mc-empty-overlay__subtitle">可通过右键菜单、上传或拖入文件开始。</div>
        <div className="mc-empty-overlay__quick-actions" data-ux-floating>
          <button
            type="button"
            className="mc-empty-pill"
            onClick={() => createQuickNode('text')}
          >
            <IconFileText size={14} stroke={1.8} />
            <span>文本节点</span>
          </button>
          <button
            type="button"
            className="mc-empty-pill"
            onClick={() => createQuickNode('image')}
          >
            <IconPhoto size={14} stroke={1.8} />
            <span>图片生成</span>
          </button>
          <button
            type="button"
            className="mc-empty-pill"
            onClick={() => createQuickNode('composeVideo')}
          >
            <IconMovie size={14} stroke={1.8} />
            <span>视频生成</span>
          </button>
          <button
            type="button"
            className="mc-empty-pill"
            onClick={triggerUpload}
          >
            <IconUpload size={14} stroke={1.8} />
            <span>上传素材</span>
          </button>
        </div>
      </div>
    </div>
  )
}
