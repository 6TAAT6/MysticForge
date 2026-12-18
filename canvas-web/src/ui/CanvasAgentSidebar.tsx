import React from 'react'
import { ActionIcon, Loader, ScrollArea, Tooltip } from '@mantine/core'
import {
  IconArrowUp,
  IconCheck,
  IconLayoutGrid,
  IconMovie,
  IconPlayerPlay,
  IconSparkles,
  IconTrash,
  IconUserScan,
  IconWand,
  IconX,
} from '@tabler/icons-react'
import { API_BASE, apiFetch, withAuth } from '../api/server'
import { useAuth } from '../auth/store'
import { useRFStore } from '../canvas/store'
import { runNodeRemote } from '../runner/remoteRunner'
import { toast } from './toast'
import { useUIStore } from './uiStore'

type TextModelOption = {
  key: string
  label: string
  providerName: string
  protocol: string
  configured: boolean
}

type CanvasActionAddNode = {
  type: 'add_node'
  tempId?: string
  kind: 'text' | 'image' | 'video'
  label: string
  prompt?: string
  aspect?: string
}

type CanvasActionConnect = {
  type: 'connect'
  sourceId: string
  targetId: string
}

type CanvasActionUpdateNode = {
  type: 'update_node'
  nodeId: string
  label?: string
  prompt?: string
  aspect?: string
}

type CanvasActionTidy = {
  type: 'tidy'
}

type CanvasAgentAction =
  | CanvasActionAddNode
  | CanvasActionConnect
  | CanvasActionUpdateNode
  | CanvasActionTidy

type AppliedSummary = {
  createdNodeIds: string[]
  updatedNodeIds: string[]
  connectedCount: number
  tidied: boolean
}

type AgentMessage = {
  id: string
  role: 'user' | 'assistant'
  content: string
  actions?: CanvasAgentAction[]
  applied?: AppliedSummary
  createdAt: number
}

const STORAGE_PREFIX = 'mysticforge.canvas-agent.v1:'

const QUICK_PROMPTS: Array<{
  id: string
  label: string
  icon: React.ReactNode
  prompt: string
}> = [
  {
    id: 'storyboard-3',
    label: '一句话出分镜流',
    icon: <IconMovie size={13} />,
    prompt: '请围绕「雨夜霓虹古巷里的赛博女剑客」帮我拆解 3 个递进分镜（定场远景、近景拔剑特写、动态交锋视频），直接在画布创建节点并按顺序连线。',
  },
  {
    id: 'refine-selected',
    label: '润色选中提示词',
    icon: <IconWand size={13} />,
    prompt: '请帮我把当前选中的画布节点提示词润色为电影级画面描述（补充光影、构图、景别、镜头质感），并直接更新回该节点。',
  },
  {
    id: 'next-shot',
    label: '延展下一镜',
    icon: <IconLayoutGrid size={13} />,
    prompt: '请根据当前选中的节点，在右侧顺着剧情延展新建一个衔接自然的下一镜图片节点和图生视频节点，并自动连线。',
  },
  {
    id: 'character-sheet',
    label: '角色三视图定妆',
    icon: <IconUserScan size={13} />,
    prompt: '请在画布上创建一组古风仙侠女主角定妆节点：1个角色核心设定文本节点 + 正面全身、侧面特写、三视图设定 3 个生图节点，并连好线。',
  },
]

function buildSystemPrompt(canvasSummary: string): string {
  return [
    '你是「玄机万构」无限画布内置的 AI 导演与视觉创作助手（Agent），用简洁自然的简体中文回复，像靠谱的制片与分镜导演一样协助创作者。',
    '你可以直接帮用户在画布上新建节点、自动连线、改写已有节点的提示词或整理布局。',
    '当用户要求创建分镜、新建图片/视频/文本节点、连线、润色选中节点或延展下一镜时，请先用 2~4 句简明说明思路，然后在回复末尾附带一个标准的动作指令块（严格合法 JSON，不要注释）：',
    '<canvas_actions>',
    '[',
    '  {"type":"add_node","tempId":"shot_1","kind":"image","label":"分镜1·雨夜定场","prompt":"详细画面提示词","aspect":"16:9"},',
    '  {"type":"add_node","tempId":"vid_1","kind":"video","label":"镜头1·动态推进","prompt":"镜头运动与表演描述","aspect":"16:9"},',
    '  {"type":"connect","sourceId":"shot_1","targetId":"vid_1"}',
    ']',
    '</canvas_actions>',
    '可用动作类型说明：',
    '1. add_node: {"type":"add_node","tempId":"临时ID","kind":"text|image|video","label":"节点短标题","prompt":"完整中文或双语提示词","aspect":"16:9|9:16|1:1|4:3|3:4"}',
    '2. connect: {"type":"connect","sourceId":"已有节点ID或tempId","targetId":"已有节点ID或tempId"}',
    '3. update_node: {"type":"update_node","nodeId":"画布已有节点ID","label":"可选新标题","prompt":"改写后的完整提示词","aspect":"可选比例"}',
    '4. tidy: {"type":"tidy"}',
    '规则：仅在确实需要改动画布时输出 <canvas_actions> 块；纯咨询问答不要输出动作块。所有节点 prompt 必须具体、具象、可直接用于高质量生成。',
    '',
    '【当前画布上下文】',
    canvasSummary,
  ].join('\n')
}

function summarizeCanvasContext(): {
  summaryText: string
  selectedLabels: string[]
  totalCount: number
} {
  const { nodes, edges } = useRFStore.getState()
  const taskNodes = nodes.filter((n) => n.type === 'taskNode')
  const selectedNodes = taskNodes.filter((n) => n.selected)
  const formatNode = (node: (typeof taskNodes)[number]) => {
    const data = (node.data || {}) as Record<string, unknown>
    const kind = typeof data.kind === 'string' ? data.kind : 'unknown'
    const label = typeof data.label === 'string' && data.label.trim() ? data.label.trim() : node.id
    const prompt = typeof data.prompt === 'string' ? data.prompt.trim().slice(0, 220) : ''
    const aspect = typeof data.aspect === 'string' ? data.aspect : ''
    const hasMedia = Boolean(data.imageUrl || data.videoUrl)
    return `- id="${node.id}" | 标题="${label}" | 类型=${kind}${aspect ? ` | 比例=${aspect}` : ''}${hasMedia ? ' | 已有生成素材' : ''}${prompt ? ` | 提示词="${prompt}"` : ' | 暂无提示词'}`
  }

  const lines: string[] = [`画布共有 ${taskNodes.length} 个创作节点，${edges.length} 条连线。`]
  if (selectedNodes.length > 0) {
    lines.push(`当前用户选中了 ${selectedNodes.length} 个节点（优先围绕这些节点修改或向右侧延展）：`)
    selectedNodes.slice(0, 8).forEach((n) => lines.push(formatNode(n)))
  } else if (taskNodes.length > 0) {
    lines.push('当前未选中特定节点，画布近期节点如下：')
    taskNodes.slice(-10).forEach((n) => lines.push(formatNode(n)))
  } else {
    lines.push('当前为空画布，你可以直接从头规划节点并连线。')
  }

  const selectedLabels = selectedNodes.map((n) => {
    const data = (n.data || {}) as Record<string, unknown>
    return (typeof data.label === 'string' && data.label.trim()) || n.id
  })

  return {
    summaryText: lines.join('\n'),
    selectedLabels,
    totalCount: taskNodes.length,
  }
}

function parseAgentReply(raw: string): { displayText: string; actions: CanvasAgentAction[] } {
  const pattern = /<canvas_actions>\s*([\s\S]*?)\s*<\/canvas_actions>/i
  const match = pattern.exec(raw)
  if (!match) {
    return { displayText: raw.trim(), actions: [] }
  }
  const displayText = raw.replace(pattern, '').trim()
  const jsonText = match[1].trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  try {
    const parsed: unknown = JSON.parse(jsonText)
    if (!Array.isArray(parsed)) return { displayText, actions: [] }
    const actions: CanvasAgentAction[] = []
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue
      const item = entry as Record<string, unknown>
      if (item.type === 'add_node') {
        const rawKind = typeof item.kind === 'string' ? item.kind.toLowerCase() : 'image'
        const kind: 'text' | 'image' | 'video' =
          rawKind === 'text' || rawKind === 'video' ? rawKind : 'image'
        actions.push({
          type: 'add_node',
          tempId: typeof item.tempId === 'string' ? item.tempId.trim() : undefined,
          kind,
          label: typeof item.label === 'string' && item.label.trim() ? item.label.trim() : '新节点',
          prompt: typeof item.prompt === 'string' ? item.prompt.trim() : '',
          aspect: typeof item.aspect === 'string' ? item.aspect.trim() : undefined,
        })
      } else if (item.type === 'connect') {
        const sourceId = typeof item.sourceId === 'string' ? item.sourceId.trim() : ''
        const targetId = typeof item.targetId === 'string' ? item.targetId.trim() : ''
        if (sourceId && targetId) {
          actions.push({ type: 'connect', sourceId, targetId })
        }
      } else if (item.type === 'update_node') {
        const nodeId = typeof item.nodeId === 'string' ? item.nodeId.trim() : ''
        if (nodeId) {
          actions.push({
            type: 'update_node',
            nodeId,
            label: typeof item.label === 'string' ? item.label.trim() : undefined,
            prompt: typeof item.prompt === 'string' ? item.prompt.trim() : undefined,
            aspect: typeof item.aspect === 'string' ? item.aspect.trim() : undefined,
          })
        }
      } else if (item.type === 'tidy') {
        actions.push({ type: 'tidy' })
      }
    }
    return { displayText, actions }
  } catch {
    return { displayText: raw.trim(), actions: [] }
  }
}

function executeCanvasAgentActions(actions: CanvasAgentAction[]): AppliedSummary {
  const store = useRFStore.getState()
  const existingNodes = store.nodes
  const selected = existingNodes.filter((n) => n.selected && n.type === 'taskNode')

  // 计算基准落点：优先落在选中节点右侧，其次落在现有节点最右侧，空画布落在视口舒适原点
  let baseX = 120
  let baseY = 120
  if (selected.length > 0) {
    baseX = Math.max(...selected.map((n) => (n.position?.x || 0) + 430))
    baseY = Math.min(...selected.map((n) => n.position?.y || 120))
  } else if (existingNodes.length > 0) {
    baseX = Math.max(...existingNodes.map((n) => (n.position?.x || 0) + 430))
    baseY = Math.min(...existingNodes.map((n) => n.position?.y || 120))
  }

  const tempIdToRealId = new Map<string, string>()
  const createdNodeIds: string[] = []
  const updatedNodeIds: string[] = []
  let connectedCount = 0
  let tidied = false
  let addIndex = 0

  for (const action of actions) {
    if (action.type === 'add_node') {
      const nodeId = `agent_${Date.now().toString(36)}_${addIndex}_${Math.random().toString(36).slice(2, 6)}`
      const col = addIndex % 3
      const row = Math.floor(addIndex / 3)
      const position = {
        x: Math.round(baseX + col * 420),
        y: Math.round(baseY + row * 320),
      }
      useRFStore.getState().addNode('taskNode', action.label, {
        nodeId,
        kind: action.kind,
        prompt: action.prompt || '',
        ...(action.aspect ? { aspect: action.aspect } : {}),
        position,
        autoLabel: false,
      })
      if (action.tempId) tempIdToRealId.set(action.tempId, nodeId)
      createdNodeIds.push(nodeId)
      addIndex += 1
    } else if (action.type === 'update_node') {
      const latest = useRFStore.getState()
      const target = latest.nodes.find((n) => n.id === action.nodeId)
      if (target) {
        const patch: Record<string, unknown> = {}
        if (action.label) patch.label = action.label
        if (action.prompt !== undefined) patch.prompt = action.prompt
        if (action.aspect) patch.aspect = action.aspect
        latest.updateNodeData(action.nodeId, patch)
        updatedNodeIds.push(action.nodeId)
      }
    }
  }

  // 所有节点创建完成后统一连线
  for (const action of actions) {
    if (action.type !== 'connect') continue
    const source = tempIdToRealId.get(action.sourceId) || action.sourceId
    const target = tempIdToRealId.get(action.targetId) || action.targetId
    const latest = useRFStore.getState()
    const hasSource = latest.nodes.some((n) => n.id === source)
    const hasTarget = latest.nodes.some((n) => n.id === target)
    if (hasSource && hasTarget && source !== target) {
      latest.onConnect({ source, target, sourceHandle: null, targetHandle: null })
      connectedCount += 1
    }
  }

  if (actions.some((a) => a.type === 'tidy')) {
    useRFStore.getState().tidyByCategory({ arrangeWorkflowGroups: true })
    tidied = true
  }

  if (createdNodeIds.length > 0 || updatedNodeIds.length > 0 || connectedCount > 0 || tidied) {
    useUIStore.getState().setDirty(true)
    const firstCreated = createdNodeIds[0]
    if (firstCreated) {
      const focusHelper = (window as unknown as { __tcFocusNode?: (id: string) => void }).__tcFocusNode
      window.setTimeout(() => focusHelper?.(firstCreated), 80)
    }
  }

  return { createdNodeIds, updatedNodeIds, connectedCount, tidied }
}

function buildStorageKey(userId: string | undefined, projectId: string | undefined): string {
  return `${STORAGE_PREFIX}${userId || 'anon'}:${projectId || 'default'}`
}

function readPersistedMessages(key: string): AgentMessage[] {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.slice(-30) as AgentMessage[]
  } catch {
    return []
  }
}

function persistMessages(key: string, messages: AgentMessage[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(messages.slice(-30)))
  } catch {
    // 本地存储空间不足时忽略，不影响对话使用
  }
}

export default function CanvasAgentSidebar(): JSX.Element {
  const aiChatOpen = useUIStore((s) => s.aiChatOpen)
  const setAiChatOpen = useUIStore((s) => s.setAiChatOpen)
  const currentProject = useUIStore((s) => s.currentProject)
  const publicApiKey = useUIStore((s) => s.publicApiKey)
  const authUser = useAuth((s) => s.user)
  const selectedNodesCount = useRFStore((s) => s.nodes.filter((n) => n.selected && n.type === 'taskNode').length)
  const selectedFirstLabel = useRFStore((s) => {
    const first = s.nodes.find((n) => n.selected && n.type === 'taskNode')
    if (!first) return ''
    const data = (first.data || {}) as Record<string, unknown>
    return (typeof data.label === 'string' && data.label.trim()) || first.id
  })
  const totalNodesCount = useRFStore((s) => s.nodes.filter((n) => n.type === 'taskNode').length)

  const storageKey = React.useMemo(
    () => buildStorageKey(authUser?.sub ? String(authUser.sub) : undefined, currentProject?.id),
    [authUser?.sub, currentProject?.id],
  )

  const [messages, setMessages] = React.useState<AgentMessage[]>(() => readPersistedMessages(storageKey))
  const [draft, setDraft] = React.useState('')
  const [sending, setSending] = React.useState(false)
  const [autoApply, setAutoApply] = React.useState(true)
  const [runningIds, setRunningIds] = React.useState<string[]>([])
  const [textModels, setTextModels] = React.useState<TextModelOption[]>([])
  const [selectedModelKey, setSelectedModelKey] = React.useState('')
  const viewportRef = React.useRef<HTMLDivElement | null>(null)

  React.useEffect(() => {
    setMessages(readPersistedMessages(storageKey))
  }, [storageKey])

  React.useEffect(() => {
    persistMessages(storageKey, messages)
  }, [storageKey, messages])

  React.useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }, [messages, sending, aiChatOpen])

  // 打开面板时刷新可用文本大模型列表
  React.useEffect(() => {
    if (!aiChatOpen) return
    let cancelled = false
    void (async () => {
      try {
        const res = await apiFetch(`${API_BASE}/new-api-models?kind=text`, withAuth({ method: 'GET' }))
        if (!res.ok) return
        const list: unknown = await res.json()
        if (!Array.isArray(list) || cancelled) return
        const options: TextModelOption[] = list
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
          .map((item) => {
            const meta = (item.meta && typeof item.meta === 'object' ? item.meta : {}) as Record<string, unknown>
            return {
              key: String(item.requestModelKey || item.modelName || ''),
              label: String(item.displayLabel || item.modelName || '文本模型'),
              providerName: String(item.description || ''),
              protocol: String(meta.protocol || 'openai'),
              configured: meta.configured !== false,
            }
          })
          .filter((item) => Boolean(item.key))
        setTextModels(options)
        setSelectedModelKey((prev) => (options.some((o) => o.key === prev) ? prev : (options[0]?.key || '')))
      } catch {
        // 忽略偶发刷新失败
      }
    })()
    return () => {
      cancelled = true
    }
  }, [aiChatOpen])

  const sendMessage = React.useCallback(async (inputText?: string) => {
    const promptText = (inputText ?? draft).trim()
    if (!promptText || sending) return

    const userMsg: AgentMessage = {
      id: `u_${Date.now()}`,
      role: 'user',
      content: promptText,
      createdAt: Date.now(),
    }
    const nextHistory = [...messages, userMsg]
    setMessages(nextHistory)
    if (!inputText) setDraft('')
    setSending(true)

    try {
      const { summaryText } = summarizeCanvasContext()
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (publicApiKey?.trim()) {
        headers['x-public-api-key'] = publicApiKey.trim()
      }
      const res = await apiFetch(
        `${API_BASE}/public/agents/chat`,
        withAuth({
          method: 'POST',
          headers,
          body: JSON.stringify({
            prompt: promptText,
            systemPrompt: buildSystemPrompt(summaryText),
            messages: nextHistory.slice(-10, -1).map((m) => ({ role: m.role, content: m.content })),
            ...(selectedModelKey ? { modelKey: selectedModelKey } : {}),
            ...(currentProject?.id ? { projectId: currentProject.id } : {}),
            clientPendingId: `agent_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          }),
        }),
      )
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        const errMsg =
          (data && typeof data === 'object' && typeof (data as Record<string, unknown>).error === 'string'
            ? String((data as Record<string, unknown>).error)
            : '') ||
          (data && typeof data === 'object' && typeof (data as Record<string, unknown>).message === 'string'
            ? String((data as Record<string, unknown>).message)
            : '') ||
          'AI 助手暂时无法响应，请检查右上角「模型接口设置」是否已配置文本渠道'
        throw new Error(errMsg)
      }

      const rawReply =
        (typeof (data as Record<string, unknown>).text === 'string' && String((data as Record<string, unknown>).text)) ||
        String(((data as Record<string, any>)?.result?.raw?.text) || '')
      const { displayText, actions } = parseAgentReply(rawReply || '已收到你的想法。')
      let applied: AppliedSummary | undefined
      if (actions.length > 0 && autoApply) {
        applied = executeCanvasAgentActions(actions)
        if (applied.createdNodeIds.length > 0 || applied.updatedNodeIds.length > 0) {
          toast(
            `AI 助手已自动更新画布：新增 ${applied.createdNodeIds.length} 个节点，更新 ${applied.updatedNodeIds.length} 个，连线 ${applied.connectedCount} 条`,
            'success',
          )
        }
      }

      const assistantMsg: AgentMessage = {
        id: `a_${Date.now()}`,
        role: 'assistant',
        content: displayText || '已完成画布操作。',
        ...(actions.length > 0 ? { actions } : {}),
        ...(applied ? { applied } : {}),
        createdAt: Date.now(),
      }
      setMessages((prev) => [...prev, assistantMsg])
    } catch (err) {
      const msg = err instanceof Error ? err.message : '发送失败，请稍后重试'
      setMessages((prev) => [
        ...prev,
        {
          id: `err_${Date.now()}`,
          role: 'assistant',
          content: `当前无法完成请求：${msg}`,
          createdAt: Date.now(),
        },
      ])
    } finally {
      setSending(false)
    }
  }, [autoApply, currentProject?.id, draft, messages, publicApiKey, selectedModelKey, sending])

  const applyMessageActions = React.useCallback((messageId: string, actions: CanvasAgentAction[]) => {
    const summary = executeCanvasAgentActions(actions)
    setMessages((prev) =>
      prev.map((m) => (m.id === messageId ? { ...m, applied: summary } : m)),
    )
    toast(
      `已应用到画布：新增 ${summary.createdNodeIds.length} 个节点，更新 ${summary.updatedNodeIds.length} 个，连线 ${summary.connectedCount} 条`,
      'success',
    )
  }, [])

  const runCreatedNodes = React.useCallback(async (nodeIds: string[]) => {
    if (!nodeIds.length) return
    setRunningIds((prev) => [...new Set([...prev, ...nodeIds])])
    let started = 0
    try {
      for (const id of nodeIds) {
        const exists = useRFStore.getState().nodes.some((n) => n.id === id)
        if (!exists) continue
        started += 1
        void runNodeRemote(id, useRFStore.getState, useRFStore.setState).catch((err) => {
          console.error('[canvas-agent] runNodeRemote failed', id, err)
        })
      }
      if (started > 0) {
        toast(`已启动 ${started} 个节点的自动生成任务`, 'info')
      }
    } finally {
      window.setTimeout(() => {
        setRunningIds((prev) => prev.filter((id) => !nodeIds.includes(id)))
      }, 1200)
    }
  }, [])

  const clearConversation = () => {
    setMessages([])
    toast('已开启新对话', 'info')
  }

  const activeModel = textModels.find((m) => m.key === selectedModelKey)

  if (!aiChatOpen) {
    return (
      <button
        type="button"
        className="mc-agent-launcher"
        data-ux-floating
        aria-label="打开 AI 导演助手"
        onClick={() => setAiChatOpen(true)}
      >
        <span className="mc-agent-launcher__glow" />
        <IconSparkles size={16} stroke={2} />
        <span>AI 导演助手</span>
      </button>
    )
  }

  return (
    <aside className="mc-agent-panel" data-ux-floating aria-label="玄机 AI 导演助手">
      <header className="mc-agent-panel__header">
        <div className="mc-agent-panel__brand">
          <span className="mc-agent-panel__badge">
            <IconSparkles size={15} stroke={2} />
          </span>
          <div>
            <div className="mc-agent-panel__title">玄机 AI 导演助手</div>
            <div className="mc-agent-panel__subtitle">读懂画布上下文 · 直接建节点连线</div>
          </div>
        </div>
        <div className="mc-agent-panel__header-actions">
          <Tooltip label="清空开启新会话" withArrow>
            <ActionIcon
              variant="subtle"
              size={28}
              radius={8}
              className="mc-agent-icon-btn"
              aria-label="清空对话"
              onClick={clearConversation}
            >
              <IconTrash size={14} />
            </ActionIcon>
          </Tooltip>
          <Tooltip label="收起助手" withArrow>
            <ActionIcon
              variant="subtle"
              size={28}
              radius={8}
              className="mc-agent-icon-btn"
              aria-label="收起 AI 导演助手"
              onClick={() => setAiChatOpen(false)}
            >
              <IconX size={15} />
            </ActionIcon>
          </Tooltip>
        </div>
      </header>

      <div className="mc-agent-panel__controls">
        <select
          className="mc-agent-model-select"
          aria-label="选择助手对话模型"
          value={selectedModelKey}
          onChange={(e) => setSelectedModelKey(e.target.value)}
        >
          {textModels.length === 0 ? (
            <option value="">待配置文本模型（点右上角设置）</option>
          ) : (
            textModels.map((m) => (
              <option key={m.key} value={m.key}>
                {m.label}{m.configured ? '' : '（待配置渠道）'}
              </option>
            ))
          )}
        </select>
        <label className="mc-agent-auto-toggle" title="开启后，助手规划的分镜节点会自动落到画布上">
          <input
            type="checkbox"
            checked={autoApply}
            onChange={(e) => setAutoApply(e.target.checked)}
          />
          <span>自动落画布</span>
        </label>
      </div>

      <ScrollArea className="mc-agent-panel__messages" viewportRef={viewportRef} type="auto" scrollbarSize={6}>
        {messages.length === 0 ? (
          <div className="mc-agent-empty">
            <div className="mc-agent-empty__hero">
              <IconSparkles size={20} />
            </div>
            <div className="mc-agent-empty__heading">说一句想法，直接为你搭好创作流</div>
            <p className="mc-agent-empty__desc">
              支持自动拆解分镜、润色选中节点提示词、延展下一镜视频节点，或创建角色定妆三视图。
            </p>
            <div className="mc-agent-quick-grid">
              {QUICK_PROMPTS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="mc-agent-quick-card"
                  disabled={sending}
                  onClick={() => void sendMessage(item.prompt)}
                >
                  <span className="mc-agent-quick-card__icon">{item.icon}</span>
                  <span>{item.label}</span>
                </button>
              ))}
            </div>
            {activeModel && !activeModel.configured && (
              <div className="mc-agent-tip">
                提示：当前尚未在后台配置文本渠道，请先在右上角「模型接口设置」添加 OpenAI / 火山方舟 / Gemini / Claude 渠道。
              </div>
            )}
          </div>
        ) : (
          <div className="mc-agent-thread">
            {messages.map((msg) => (
              <div
                key={msg.id}
                className={`mc-agent-msg mc-agent-msg--${msg.role}`}
              >
                <div className="mc-agent-msg__bubble">
                  <div className="mc-agent-msg__text">{msg.content}</div>
                  {msg.role === 'assistant' && msg.actions && msg.actions.length > 0 && (
                    <div className="mc-agent-action-card">
                      <div className="mc-agent-action-card__head">
                        <span>画布动作方案（{msg.actions.length} 步）</span>
                        {msg.applied && (
                          <span className="mc-agent-action-card__done">
                            <IconCheck size={12} /> 已落地
                          </span>
                        )}
                      </div>
                      <ul className="mc-agent-action-card__list">
                        {msg.actions.slice(0, 6).map((act, idx) => (
                          <li key={idx}>
                            {act.type === 'add_node'
                              ? `新建${act.kind === 'video' ? '视频' : act.kind === 'text' ? '文本' : '图片'}节点：${act.label}`
                              : act.type === 'update_node'
                                ? `更新节点提示词：${act.label || act.nodeId}`
                                : act.type === 'connect'
                                  ? `自动连线：${act.sourceId} → ${act.targetId}`
                                  : '一键整理画布排版'}
                          </li>
                        ))}
                      </ul>
                      <div className="mc-agent-action-card__btns">
                        {!msg.applied ? (
                          <button
                            type="button"
                            className="mc-agent-action-btn primary"
                            onClick={() => applyMessageActions(msg.id, msg.actions!)}
                          >
                            应用到画布
                          </button>
                        ) : msg.applied.createdNodeIds.length > 0 ? (
                          <button
                            type="button"
                            className="mc-agent-action-btn primary"
                            disabled={msg.applied.createdNodeIds.some((id) => runningIds.includes(id))}
                            onClick={() => void runCreatedNodes(msg.applied!.createdNodeIds)}
                          >
                            <IconPlayerPlay size={12} />
                            <span>一键运行新增节点</span>
                          </button>
                        ) : null}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            ))}
            {sending && (
              <div className="mc-agent-msg mc-agent-msg--assistant">
                <div className="mc-agent-msg__bubble mc-agent-msg__thinking">
                  <Loader size={13} color="#38bdf8" />
                  <span>正在阅读画布并构思方案…</span>
                </div>
              </div>
            )}
          </div>
        )}
      </ScrollArea>

      <footer className="mc-agent-panel__composer">
        <div className="mc-agent-context-bar">
          <span className="mc-agent-context-pill">
            {selectedNodesCount > 0
              ? `已聚焦：${selectedFirstLabel}${selectedNodesCount > 1 ? ` 等 ${selectedNodesCount} 个节点` : ''}`
              : `画布上下文：${totalNodesCount} 个节点`}
          </span>
          {messages.length > 0 && (
            <div className="mc-agent-inline-shortcuts">
              <button
                type="button"
                disabled={sending}
                onClick={() => void sendMessage(QUICK_PROMPTS[1].prompt)}
              >
                润色选中
              </button>
              <button
                type="button"
                disabled={sending}
                onClick={() => void sendMessage(QUICK_PROMPTS[2].prompt)}
              >
                延展下一镜
              </button>
            </div>
          )}
        </div>
        <div className="mc-agent-input-box">
          <textarea
            value={draft}
            rows={2}
            placeholder="告诉助手你要拍什么，或让它改写选中节点…（Enter 发送，Shift+Enter 换行）"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void sendMessage()
              }
            }}
          />
          <button
            type="button"
            className="mc-agent-send-btn"
            aria-label="发送给 AI 导演助手"
            disabled={sending || !draft.trim()}
            onClick={() => void sendMessage()}
          >
            {sending ? <Loader size={14} color="#06121d" /> : <IconArrowUp size={16} stroke={2.4} />}
          </button>
        </div>
      </footer>
    </aside>
  )
}
