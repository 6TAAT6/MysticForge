import React from 'react'
import { IconScissors } from '@tabler/icons-react'
import { EdgeLabelRenderer } from '@xyflow/react'
import { useRFStore } from '../store'
import { useUIStore } from '../../ui/uiStore'
import { useEdgeInteractionContext } from './EdgeInteractionContext'
import { shouldShowEdgeDeleteAction } from './edgeDeleteVisibility'

type SelectedEdgeDeleteActionProps = Readonly<{
  edgeId: string
  labelX: number
  labelY: number
  labelClassName: string
  buttonClassName: string
  iconClassName: string
  forceVisible?: boolean
  onMouseEnter?: () => void
  onMouseLeave?: () => void
}>

export const SelectedEdgeDeleteAction = React.memo(function SelectedEdgeDeleteAction(
  props: SelectedEdgeDeleteActionProps,
): React.JSX.Element | null {
  const deleteEdge = useRFStore((s) => s.deleteEdge)
  const viewOnly = useUIStore((s) => s.viewOnly)
  const { isBoxSelecting, selectedEdgeCount, selectedNodeCount } = useEdgeInteractionContext()
  const showDelete =
    Boolean(props.forceVisible) ||
    shouldShowEdgeDeleteAction({
      edgeSelected: true,
      selectedNodeCount,
      selectedEdgeCount,
      isBoxSelecting,
    })

  if (viewOnly || !showDelete) return null

  return (
    <EdgeLabelRenderer>
      <div
        className={`${props.labelClassName} mc-edge-scissor-wrap`}
        style={{
          position: 'absolute',
          transform: `translate(-50%, -50%) translate(${props.labelX}px, ${props.labelY}px)`,
          pointerEvents: 'auto',
        }}
        onMouseEnter={props.onMouseEnter}
        onMouseLeave={props.onMouseLeave}
      >
        <button
          type="button"
          className={`${props.buttonClassName} mc-edge-scissor-btn`}
          aria-label="剪断连线"
          title="剪断连线"
          onPointerDown={(e) => {
            e.preventDefault()
            e.stopPropagation()
          }}
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            deleteEdge(props.edgeId)
          }}
        >
          <IconScissors className={props.iconClassName} size={14} stroke={1.8} />
        </button>
      </div>
    </EdgeLabelRenderer>
  )
})
