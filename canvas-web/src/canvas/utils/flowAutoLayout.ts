import type { Edge, Node } from '@xyflow/react'

const COL_GAP = 110
const ROW_GAP = 64
const LANE_GAP = 104
const ISOLATED_PER_ROW = 3

function getParentId(node: Node): string | null {
  const raw = (node as any)?.parentId ?? (node as any)?.parentNode
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null
}

function readNodeSize(node: Node): { width: number; height: number } {
  const data = (node.data && typeof node.data === 'object' ? node.data : {}) as Record<string, unknown>
  const style = (node.style && typeof node.style === 'object' ? node.style : {}) as Record<string, unknown>
  const measured = (node as any).measured as { width?: number; height?: number } | undefined

  const rawW =
    Number(measured?.width) ||
    Number((node as any).width) ||
    Number(style.width) ||
    Number(data.nodeWidth) ||
    0
  const rawH =
    Number(measured?.height) ||
    Number((node as any).height) ||
    Number(style.height) ||
    Number(data.nodeHeight) ||
    0

  const kind = typeof data.kind === 'string' ? data.kind.toLowerCase() : ''
  const defaultW = node.type === 'groupNode' ? 520 : kind === 'storyboard' ? 520 : 360
  const defaultH = node.type === 'groupNode' ? 360 : kind === 'text' ? 280 : 240

  return {
    width: Number.isFinite(rawW) && rawW >= 80 ? rawW : defaultW,
    height: Number.isFinite(rawH) && rawH >= 60 ? rawH : defaultH,
  }
}

/**
 * 按连线拓扑从左到右自动排版：
 * - 顶层节点（未打组节点 + 组容器）参与排布，组内子节点随父容器保持相对位置
 * - 有连线的节点按连通分量分泳道排布，泳道内按最长路径拓扑分层（上游在左、下游在右）
 * - 同列多节点按上游父节点 Y 坐标排序，减少连线交叉并垂直对齐
 * - 无连线的孤立节点整齐排在工作流下方网格中
 */
export function computeFlowAutoLayout(nodes: Node[], edges: Edge[]): Map<string, { x: number; y: number }> {
  const positions = new Map<string, { x: number; y: number }>()
  if (!nodes.length) return positions

  const nodeById = new Map(nodes.map((n) => [n.id, n]))
  const topNodes = nodes.filter((n) => !getParentId(n))
  if (!topNodes.length) return positions

  const topIdSet = new Set(topNodes.map((n) => n.id))

  // 将组内子节点的连线映射到其顶层祖先节点，保证跨组连线也参与拓扑分层
  const resolveTopAncestor = (id: string): string | null => {
    let cur: string | null = id
    let guard = 0
    while (cur && guard < 16) {
      if (topIdSet.has(cur)) return cur
      const n = nodeById.get(cur)
      cur = n ? getParentId(n) : null
      guard += 1
    }
    return null
  }

  const outAdj = new Map<string, Set<string>>()
  const inAdj = new Map<string, Set<string>>()
  const undirected = new Map<string, Set<string>>()
  for (const n of topNodes) {
    outAdj.set(n.id, new Set())
    inAdj.set(n.id, new Set())
    undirected.set(n.id, new Set())
  }

  for (const edge of edges) {
    const src = resolveTopAncestor(edge.source)
    const dst = resolveTopAncestor(edge.target)
    if (!src || !dst || src === dst) continue
    outAdj.get(src)!.add(dst)
    inAdj.get(dst)!.add(src)
    undirected.get(src)!.add(dst)
    undirected.get(dst)!.add(src)
  }

  const sizeMap = new Map<string, { width: number; height: number }>()
  for (const n of topNodes) {
    sizeMap.set(n.id, readNodeSize(n))
  }

  // 以现有顶层节点包围盒的左上角为稳定锚点，整理后整体不飘走
  const anchorX = Math.round(Math.min(...topNodes.map((n) => n.position?.x ?? 100)))
  const anchorY = Math.round(Math.min(...topNodes.map((n) => n.position?.y ?? 100)))

  // 区分「有连线连通块」与「无连线孤立节点」
  const visited = new Set<string>()
  const connectedComponents: Node[][] = []
  const isolatedNodes: Node[] = []

  const sortedTopNodes = [...topNodes].sort(
    (a, b) => (a.position?.y ?? 0) - (b.position?.y ?? 0) || (a.position?.x ?? 0) - (b.position?.x ?? 0),
  )

  for (const node of sortedTopNodes) {
    if (visited.has(node.id)) continue
    if (undirected.get(node.id)!.size === 0) {
      visited.add(node.id)
      isolatedNodes.push(node)
      continue
    }
    const queue = [node.id]
    const comp: Node[] = []
    visited.add(node.id)
    while (queue.length > 0) {
      const currId = queue.shift()!
      const currNode = nodeById.get(currId)
      if (currNode) comp.push(currNode)
      for (const nextId of undirected.get(currId) || []) {
        if (!visited.has(nextId)) {
          visited.add(nextId)
          queue.push(nextId)
        }
      }
    }
    connectedComponents.push(comp)
  }

  // 按连通块原来的顶部位置稳定排序
  connectedComponents.sort((a, b) => {
    const ay = Math.min(...a.map((n) => n.position?.y ?? 0))
    const by = Math.min(...b.map((n) => n.position?.y ?? 0))
    return ay - by
  })

  let cursorY = anchorY

  for (const comp of connectedComponents) {
    const compIds = new Set(comp.map((n) => n.id))
    const inDeg = new Map<string, number>()
    const rank = new Map<string, number>()

    for (const n of comp) {
      const deg = Array.from(inAdj.get(n.id) || []).filter((p) => compIds.has(p)).length
      inDeg.set(n.id, deg)
      rank.set(n.id, 0)
    }

    // Kahn 拓扑遍历 + 最长路径列号（有环时自动打破循环）
    const ready = comp
      .filter((n) => (inDeg.get(n.id) || 0) === 0)
      .sort((a, b) => (a.position?.y ?? 0) - (b.position?.y ?? 0))
      .map((n) => n.id)
    const processed = new Set<string>()

    const stepQueue = () => {
      while (ready.length > 0) {
        const u = ready.shift()!
        if (processed.has(u)) continue
        processed.add(u)
        const uRank = rank.get(u) || 0
        for (const v of outAdj.get(u) || []) {
          if (!compIds.has(v)) continue
          rank.set(v, Math.max(rank.get(v) || 0, uRank + 1))
          const nextDeg = (inDeg.get(v) || 1) - 1
          inDeg.set(v, nextDeg)
          if (nextDeg <= 0 && !processed.has(v)) {
            ready.push(v)
          }
        }
      }
    }

    stepQueue()
    // 环路安全兜底：若存在环，按原 X 顺序接续剩余节点
    if (processed.size < comp.length) {
      const remaining = comp
        .filter((n) => !processed.has(n.id))
        .sort((a, b) => (a.position?.x ?? 0) - (b.position?.x ?? 0))
      for (const rem of remaining) {
        if (processed.has(rem.id)) continue
        ready.push(rem.id)
        stepQueue()
      }
    }

    // 按列分组
    const columns = new Map<number, Node[]>()
    let maxRank = 0
    for (const n of comp) {
      const r = rank.get(n.id) || 0
      maxRank = Math.max(maxRank, r)
      if (!columns.has(r)) columns.set(r, [])
      columns.get(r)!.push(n)
    }

    // 逐列计算 X（按各列最大宽度累加），并按上游父节点 Y 重心排序减少交叉
    const colX = new Map<number, number>()
    let xCursor = anchorX
    for (let r = 0; r <= maxRank; r++) {
      colX.set(r, xCursor)
      const colNodes = columns.get(r) || []
      const colMaxW = colNodes.reduce((m, n) => Math.max(m, sizeMap.get(n.id)!.width), 0)
      xCursor += colMaxW + COL_GAP
    }

    // 先算每列所需总高度，让单节点列在泳道内垂直居中
    const colHeights = new Map<number, number>()
    let laneHeight = 0
    for (let r = 0; r <= maxRank; r++) {
      const colNodes = columns.get(r) || []
      const totalH =
        colNodes.reduce((sum, n) => sum + sizeMap.get(n.id)!.height, 0) +
        Math.max(0, colNodes.length - 1) * ROW_GAP
      colHeights.set(r, totalH)
      laneHeight = Math.max(laneHeight, totalH)
    }

    const placedCenterY = new Map<string, number>()

    for (let r = 0; r <= maxRank; r++) {
      const colNodes = columns.get(r) || []
      if (r === 0) {
        colNodes.sort((a, b) => (a.position?.y ?? 0) - (b.position?.y ?? 0))
      } else {
        colNodes.sort((a, b) => {
          const parentsA = Array.from(inAdj.get(a.id) || []).filter((p) => placedCenterY.has(p))
          const parentsB = Array.from(inAdj.get(b.id) || []).filter((p) => placedCenterY.has(p))
          const avgA = parentsA.length
            ? parentsA.reduce((s, p) => s + placedCenterY.get(p)!, 0) / parentsA.length
            : (a.position?.y ?? 0)
          const avgB = parentsB.length
            ? parentsB.reduce((s, p) => s + placedCenterY.get(p)!, 0) / parentsB.length
            : (b.position?.y ?? 0)
          return avgA - avgB || (a.position?.y ?? 0) - (b.position?.y ?? 0)
        })
      }

      const colTotalH = colHeights.get(r) || 0
      let yCursor = cursorY + Math.round((laneHeight - colTotalH) / 2)
      const x = Math.round(colX.get(r) || anchorX)

      for (const n of colNodes) {
        const { height } = sizeMap.get(n.id)!
        positions.set(n.id, { x, y: Math.round(yCursor) })
        placedCenterY.set(n.id, yCursor + height / 2)
        yCursor += height + ROW_GAP
      }
    }

    cursorY += laneHeight + LANE_GAP
  }

  // 孤立节点整齐排在下方网格行（每行最多 3 个）
  if (isolatedNodes.length > 0) {
    for (let i = 0; i < isolatedNodes.length; i += ISOLATED_PER_ROW) {
      const row = isolatedNodes.slice(i, i + ISOLATED_PER_ROW)
      let xCursor = anchorX
      let rowMaxH = 0
      for (const n of row) {
        const { width, height } = sizeMap.get(n.id)!
        positions.set(n.id, { x: Math.round(xCursor), y: Math.round(cursorY) })
        xCursor += width + COL_GAP
        rowMaxH = Math.max(rowMaxH, height)
      }
      cursorY += rowMaxH + ROW_GAP
    }
  }

  return positions
}
