import { rebaseCanvasFlowOnConflict } from './canvas/persistence/flowConflictRebase'
import { readCanvasMembership } from '@tapcanvas/workflow-kernel-protocol'
import { prepareCanvasMembershipSave } from './canvas/persistence/canvasMembership'
import React from 'react'
import { AppShell, ActionIcon, Group, Box, Button, Badge, Menu, Text, Tooltip, UnstyledButton } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { IconCheck, IconChevronDown, IconFolder, IconPlus } from '@tabler/icons-react'
import Canvas from './canvas/Canvas'
import { CanvasViewSwitcher } from './canvas/workbench/CanvasViewSwitcher'
import GithubGate from './auth/GithubGate'
import { isCanvasNodeDragActive, sanitizeGraphForCanvas, useRFStore } from './canvas/store'
import { isSelectionOnlyNodeDiff } from './canvas/persistence/isSelectionOnlyNodeDiff'
import { persistedGraphContentKey } from './canvas/persistence/persistedGraphContentKey'
import { exportCanvasAsJSON, importCanvasFromFile, filterNodesForPersistence } from './canvas/utils/serialization'
import { createReusableWorkflowGraph, readReusableWorkflowGraph } from './canvas/reusableWorkflowGraph'
import KeyboardShortcuts from './KeyboardShortcuts'
import { applyTemplate, captureCurrentSelection, deleteTemplate, listTemplateNames, saveTemplate, renameTemplate } from './templates'
import { ToastHost, toast } from './ui/toast'
import {
  serializeCreationSessionForPersistence,
  useUIStore,
} from './ui/uiStore'
import {
  listChapterFlows,
  saveProjectFlow,
  saveChapterFlow,
  saveShotFlow,
  runWorkflowExecution,
  listProjects,
  listProjectFlows,
  getServerFlow,
  listShotFlows,
  getMyTeam,
  upsertProject,
  pingActivity,
  getActiveInlinePaidRequestCount,
  subscribeActiveInlinePaidRequests,
  API_BASE,
  type FlowDto,
  type FlowSaveReceipt,
  type ProjectDto,
  type TeamDto,
} from './api/server'
import { useAuth } from './auth/store'
import { useIsAdmin } from './auth/isAdmin'
import { getActiveTeamId, setActiveTeamId } from './ui/team/TeamManagementModal'
import { $, $t } from './canvas/i18n'
import SubflowEditor from './subflow/Editor'
import LibraryEditor from './flows/LibraryEditor'
import { listFlows, saveFlow, deleteFlow as deleteLibraryFlow, renameFlow, scanCycles } from './flows/registry'
import FloatingNav from './ui/FloatingNav'
import { ProjectConfigChip } from './ui/projectConfig/ProjectConfigChip'
import BodyPortal from './ui/BodyPortal'
import { CanvasLoadingScreen } from './ui/CanvasLoadingScreen'
import { StatePanel } from './ui/StatePanel'
import AddNodePanel from './ui/AddNodePanel'
import TemplatePanel from './ui/TemplatePanel'
import ProjectPanel from './ui/ProjectPanel'
import AssetManagerDrawer from './ui/AssetManagerDrawer'
import CanvasStyleLibraryPanel from './ui/styleLibrary/CanvasStyleLibraryPanel'
import CanvasCharacterLibraryPanel from './ui/assets/CanvasCharacterLibraryPanel'
import TapshowPanel from './ui/TapshowPanel'
import PendingUploadsBar from './ui/PendingUploadsBar'
import ModelPanel from './ui/ModelPanel'
import HistoryPanel from './ui/HistoryPanel'
import GenerationHistoryPanel from './ui/GenerationHistoryPanel'
import TaskInboxPanel from './ui/TaskInboxPanel'
import FeishuPanel from './ui/FeishuPanel'
import ExecutionPanel from './ui/ExecutionPanel'
import ParamModal from './ui/ParamModal'
import PreviewModal from './ui/PreviewModal'
import { PublishModal } from './ui/PublishModal'
import { LoginModal } from './auth/LoginModal'
import TapshowDetailPage from './ui/TapshowDetailPage'
import TapshowAuthorPage from './ui/TapshowAuthorPage'
import ShareFullPage from './ui/ShareFullPage'
import StatsFullPage from './ui/stats/StatsFullPage'
import McpDocPage from './ui/docs/McpDocPage'
import CanvasAgentSidebar from './ui/CanvasAgentSidebar'
import { PendingSkillLaunchConsumer } from './ui/chat/PendingSkillLaunchConsumer'
import { runNodeRemote } from './runner/remoteRunner'
import { Background } from '@xyflow/react'
import { FeatureTour, type FeatureTourStep } from './ui/tour/FeatureTour'
import { ExecutionLogModal } from './ui/ExecutionLogModal'
import { WorkflowExecutionSnapshotHost } from './ui/WorkflowExecutionSnapshotHost'
import ProjectChapterRouteRedirectPage from './projects/ProjectChapterRouteRedirectPage'
import ChapterCanvasFullPage from './projects/ChapterCanvasFullPage'
import ProjectEntryRedirectPage from './projects/ProjectEntryRedirectPage'
import AgentAdminWorkbenchPanel from './ui/AgentAdminWorkbenchPanel'
import { useAgentCanvasDeepLink } from './ui/agent-task-execution/useAgentCanvasDeepLink'
import { StudioProjectNameEditor } from './ui/StudioProjectNameEditor'
import { PortalAccountMenu } from './portal/PortalAccountMenu'
import { compileAgentWorkflow } from './canvas/agentWorkflowExecution'
import { compileVideoWorkflow } from './canvas/videoWorkflowExecution'
import { AGENT_WORKFLOW_KEY } from '@tapcanvas/workflow-kernel-protocol'
import { VIDEO_PRODUCTION_WORKFLOW_KEY } from '@tapcanvas/video-orchestrator-protocol'
import {
  applyWorkflowNodeRuns,
  loadLatestWorkflowExecutionProjection,
  loadWorkflowExecutionProjection,
  waitForWorkflowExecutionProjectionMatch,
  watchWorkflowExecution,
  ensureWorkflowExecutionPlaceholderNode,
} from './canvas/workflowExecutionProjection'
import {
  buildWorkflowAgentVisibleGraph,
} from './canvas/workflowAgentReferenceProjection'
import {
  WORKFLOW_EXECUTION_REQUEST_EVENT,
  WORKFLOW_EXECUTION_SYNC_REQUEST_EVENT,
  type WorkflowExecutionRequestDetail,
} from './canvas/workflowExecutionRequest'
import {
  withoutWorkflowExecutionProjectionEdges,
  withoutWorkflowExecutionProjectionNodes,
  workflowExecutionProjectionGuard,
} from './canvas/workflowExecutionProjectionData'
import { hasPendingUploads } from './ui/pendingUploadGuard'
import { buildStudioUrl, isDocsMcpRoute, isGithubOauthCallbackRoute, isStudioRoute, type StudioOwnerType } from './utils/appRoutes'
import { navigateBackOr, spaNavigate, spaReplace } from './utils/spaNavigate'
import {
  EMPTY_STUDIO_ROUTE_SCOPE,
  parseStudioRouteScope,
  selectStudioProject,
  type StudioRouteScope,
} from './utils/studioRouteScope'
import { TapCanvasMark } from './ui/brand/TapCanvasMark'
import { invalidateAvailableCache, MODEL_REFRESH_EVENT, preloadModelOptions } from './config/useModelOptions'
import { useUploadRuntimeStore } from './domain/upload-runtime/store/uploadRuntimeStore'
import { clearTapCanvasClientStorage, invalidatePendingSessionRefreshes } from './auth/authSessionRefresh'
import { useCanvasSync, type SyncPatch } from './canvas/sync/useCanvasSync'
import { derivedApplyGuard, remoteApplyGuard } from './canvas/sync/remoteApplyGuard'
import { hasCreationSessionProgressChanged } from './canvas/persistence/creationSessionPersistence'
import { applyCanvasGraphPatch } from './canvas/sync/applyCanvasGraphPatch'
import { useYjsCanvasSync } from './canvas/sync/yjs/useYjsCanvasSync'
import { getYjsMode } from './canvas/sync/yjs/yjsFlags'
import { saveWithConflictRebase } from './canvas/persistence/saveWithConflictRebase'
import { createCanvasAutosaveScheduler } from './canvas/persistence/createCanvasAutosaveScheduler'
import { createCanvasSaveCoordinator } from './canvas/persistence/createCanvasSaveCoordinator'
import { CanvasEmptyOverlay } from './canvas/components/CanvasEmptyOverlay'
import { StoryboardOnboardingWizard } from './canvas/components/StoryboardOnboardingWizard'
import { VideoRunIndicator } from './canvas/components/VideoRunIndicator'
import { useReferralCampaign } from './promo/useReferralCampaign'
import ReferralInfoModal from './promo/ReferralInfoModal'
import CanvasPerformanceHarness from './canvas/performance/CanvasPerformanceHarness'
import DirectorPetLauncher from './ui/DirectorPetLauncher'
import { CanvasShareTransferMenu } from './ui/CanvasShareTransferMenu'

const WorkflowDevelopmentHarnessLazy = import.meta.env.DEV
  ? React.lazy(() => import('./canvas/development/WorkflowDevelopmentHarness'))
  : null

const FEATURE_TOUR_VERSION = 'v2'

type CanvasGraphNode = ReturnType<typeof useRFStore.getState>['nodes'][number]
type CanvasGraphEdge = ReturnType<typeof useRFStore.getState>['edges'][number]

function buildNodeLabelById(nodes: readonly CanvasGraphNode[]): Record<string, string> {
  const next: Record<string, string> = {}
  for (const node of nodes) {
    const data = typeof node.data === 'object' && node.data !== null
      ? node.data as Record<string, unknown>
      : null
    const label =
      (typeof data?.label === 'string' && data.label.trim()) ||
      (typeof data?.name === 'string' && data.name.trim()) ||
      (typeof node.type === 'string' && node.type) ||
      ''
    if (node.id && label) {
      next[node.id] = label
    }
  }
  return next
}

function areNodeLabelMapsEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    if (a[key] !== b[key]) return false
  }
  return true
}

function didNodeLabelsChange(
  prevNodes: readonly CanvasGraphNode[],
  nextNodes: readonly CanvasGraphNode[],
): boolean {
  if (prevNodes.length !== nextNodes.length) return true

  for (let index = 0; index < nextNodes.length; index += 1) {
    const prevNode = prevNodes[index]
    const nextNode = nextNodes[index]
    if (prevNode === nextNode) continue
    if (prevNode?.id !== nextNode?.id) return true

    const prevData = typeof prevNode?.data === 'object' && prevNode.data !== null
      ? prevNode.data as Record<string, unknown>
      : null
    const nextData = typeof nextNode?.data === 'object' && nextNode.data !== null
      ? nextNode.data as Record<string, unknown>
      : null

    const prevLabel = typeof prevData?.label === 'string' ? prevData.label.trim() : ''
    const nextLabel = typeof nextData?.label === 'string' ? nextData.label.trim() : ''
    if (prevLabel !== nextLabel) return true

    const prevName = typeof prevData?.name === 'string' ? prevData.name.trim() : ''
    const nextName = typeof nextData?.name === 'string' ? nextData.name.trim() : ''
    if (prevName !== nextName) return true

    if ((prevNode?.type || '') !== (nextNode?.type || '')) return true
  }

  return false
}

function isEmptyGraphSnapshot(payload: { nodes: readonly unknown[]; edges: readonly unknown[] }): boolean {
  return payload.nodes.length === 0 && payload.edges.length === 0
}

function resolveErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim()
  return fallback
}

function resolveCanvasLoadErrorMessage(error: unknown): string {
  const errorRecord = error && typeof error === 'object'
    ? error as { code?: unknown }
    : null
  if (errorRecord?.code === 'flow_scope_metadata_missing') {
    return '检测到项目内画布的归属数据缺失，已停止自动创建空画布。请先修复归属数据后重新加载。'
  }
  return resolveErrorMessage(error, '网络或服务器错误')
}

type StudioOwnerContext = {
  ownerType: StudioOwnerType
  ownerId: string
}

function hasFlowCanvasContent(flow: FlowDto | null | undefined): boolean {
  if (!flow || !flow.data) return false
  return (Array.isArray(flow.data.nodes) && flow.data.nodes.length > 0)
    || (Array.isArray(flow.data.edges) && flow.data.edges.length > 0)
}

function sortFlowsByPriority(flows: FlowDto[]): FlowDto[] {
  return [...flows].sort((left, right) => {
    const leftHasContent = hasFlowCanvasContent(left) ? 1 : 0
    const rightHasContent = hasFlowCanvasContent(right) ? 1 : 0
    if (leftHasContent !== rightHasContent) return rightHasContent - leftHasContent
    const leftTs = Date.parse(String(left.updatedAt || left.createdAt || ''))
    const rightTs = Date.parse(String(right.updatedAt || right.createdAt || ''))
    return (Number.isFinite(rightTs) ? rightTs : 0) - (Number.isFinite(leftTs) ? leftTs : 0)
  })
}

// 【画布多 tab 版本号防覆盖·2026-07-15】当前打开画布（flows 表·入口 A）的 canvas_revision。
// 用 window 全局做单一真相源：App.tsx 的加载/保存点在此写读，深层 Canvas.tsx 的出片存盘点也读同一个值，
// 无需跨组件 prop 透传或改动 uiStore（提交只动 App.tsx / Canvas.tsx 两文件）。仅同 tab 内存态，不持久化。
const FLOW_REVISION_GLOBAL_KEY = '__TAPCANVAS_FLOW_REVISION__'
function getLocalFlowRevision(): number {
  if (typeof window === 'undefined') return 0
  const v = (window as unknown as Record<string, unknown>)[FLOW_REVISION_GLOBAL_KEY]
  return typeof v === 'number' ? v : 0
}
function setLocalFlowRevision(n: number | null | undefined): void {
  if (typeof window === 'undefined') return
  ;(window as unknown as Record<string, unknown>)[FLOW_REVISION_GLOBAL_KEY] = typeof n === 'number' ? n : 0
}

function CanvasApp({
  routeKey,
  studioRouteScope,
}: {
  routeKey?: string
  studioRouteScope: StudioRouteScope
}): JSX.Element {
  const addNode = useRFStore((s) => s.addNode)
  const subflowNodeId = useUIStore(s => s.subflowNodeId)
  const closeSubflow = useUIStore(s => s.closeSubflow)
  const libraryFlowId = useUIStore(s => s.libraryFlowId)
  const closeLibraryFlow = useUIStore(s => s.closeLibraryFlow)
  const [refresh, setRefresh] = React.useState(0)
  const [featureTourOpen, setFeatureTourOpen] = React.useState(false)
  const [execLogOpen, setExecLogOpen] = React.useState(false)
  const [publishModalOpen, setPublishModalOpen] = React.useState(false)
  const [canvasLoginModalOpen, setCanvasLoginModalOpen] = React.useState(false)
  const [execId, setExecId] = React.useState<string | null>(null)
  const pinnedWorkflowExecutionId = useRFStore(s => s.nodes.flatMap((node) => {
    const data = node.data && typeof node.data === 'object' && !Array.isArray(node.data)
      ? node.data as Record<string, unknown>
      : null
    if (data?.managedProjection !== 'workflow_execution') return []
    const executionId = typeof data.workflowExecutionId === 'string'
      ? data.workflowExecutionId.trim()
      : ''
    return executionId ? [executionId] : []
  })[0] ?? '')
  const [execStarting, setExecStarting] = React.useState(false)
  const setActivePanel = useUIStore(s => s.setActivePanel)
  const currentFlow = useUIStore(s => s.currentFlow)
  // 上次由服务端确认的完整快照。409 时只把此基线之后的真实本地变化重放到最新服务端图，
  // 避免多标签或 agent 并发写入时覆盖对方，也不会把服务端已删除的旧节点复活。
  const acknowledgedFlowRef = React.useRef<FlowDto['data']>({ nodes: [], edges: [] })
  const isDirty = useUIStore(s => s.isDirty)
  const currentProject = useUIStore(s => s.currentProject)
  const setCurrentProject = useUIStore(s => s.setCurrentProject)
  const [projects, setProjects] = React.useState<ProjectDto[]>([])
  const setDirty = useUIStore(s => s.setDirty)
  const setCurrentFlow = useUIStore(s => s.setCurrentFlow)
  const restoreCreationSession = useUIStore(s => s.restoreCreationSession)
  const creationSession = useUIStore(s => s.creationSession)
  const auth = useAuth()
  const isAdmin = useIsAdmin()
  const isProjectOwner = Boolean(currentProject?.owner && auth.user?.login && currentProject.owner === auth.user.login)
  const [saving, setSaving] = React.useState(false)
  // 每一次非视图型画布变更都递增。保存完成时只有快照仍是最新版本，
  // 才能清除脏标记；这避免保存请求期间的后续编辑被误判为已持久化。
  const canvasMutationRevisionRef = React.useRef(0)
  const canvasAutosaveSchedulerRef = React.useRef<ReturnType<typeof createCanvasAutosaveScheduler<number>> | null>(null)
  const loadProjectRequestSeq = React.useRef(0)
  // CanvasApp survives query-only SPA navigation, while its graph lives in a
  // process-wide store. This epoch invalidates every async writer from the
  // previous route before the next route is allowed to paint or mutate state.
  const canvasSessionEpochRef = React.useRef(0)
  const canvasAppMountedRef = React.useRef(false)
  // 每次保存读取快照时记录它对应的内容修订，协调器据此判断哪些等待者已被覆盖。
  const lastCanvasSaveSnapshotRef = React.useRef<{ sessionEpoch: number; revision: number } | null>(null)
  // 自动保存、手动保存与提交前保存（window.silentSaveProject）共用同一个串行队列。
  const canvasSaveCoordinatorRef = React.useRef<ReturnType<typeof createCanvasSaveCoordinator<number>> | null>(null)
  if (!canvasSaveCoordinatorRef.current) {
    canvasSaveCoordinatorRef.current = createCanvasSaveCoordinator({
      readCurrentRevision: (sessionEpoch) => (
        canvasAppMountedRef.current && canvasSessionEpochRef.current === sessionEpoch
          ? canvasMutationRevisionRef.current
          : null
      ),
    })
  }
  const skipNextProjectFlowLoadRef = React.useRef<string | null>(null)
  const isHydratingProjectFlowRef = React.useRef(false)
  const lastSilentSaveErrorRef = React.useRef('')
  const restoredWorkflowProjectionFlowIdRef = React.useRef('')
  const [projectSelectionReady, setProjectSelectionReady] = React.useState(false)
  const [projectSelectionError, setProjectSelectionError] = React.useState<string | null>(null)
  const [flowLoading, setFlowLoading] = React.useState(false)
  const [flowLoadError, setFlowLoadError] = React.useState<string | null>(null)
  const hasHydratedFlowRef = React.useRef(false)
  const routeProjectId = studioRouteScope.projectId
  const studioOwnerContext = React.useMemo<StudioOwnerContext | null>(() => (
    studioRouteScope.ownerType && studioRouteScope.ownerId
      ? { ownerType: studioRouteScope.ownerType, ownerId: studioRouteScope.ownerId }
      : null
  ), [studioRouteScope.ownerId, studioRouteScope.ownerType])
  const studioFlowId = studioRouteScope.flowId || ''
  const [headerTeam, setHeaderTeam] = React.useState<TeamDto | null>(null)
  const [headerPointsLoading, setHeaderPointsLoading] = React.useState(false)
  const [annotationModeActive, setAnnotationModeActive] = React.useState(false)
  const [headerAdminWorkbenchOpen, setHeaderAdminWorkbenchOpen] = React.useState(false)
  const [creatingProject, setCreatingProject] = React.useState(false)
  const [hasCanvasNodes, setHasCanvasNodes] = React.useState(() => useRFStore.getState().nodes.length > 0)
  const [storyboardWizardOpen, setStoryboardWizardOpen] = React.useState(false)
  const [nodeLabelById, setNodeLabelById] = React.useState<Record<string, string>>(() => buildNodeLabelById(useRFStore.getState().nodes))

  useAgentCanvasDeepLink({
    projectId: currentProject?.id ?? routeProjectId,
    flowId: currentFlow.id ?? studioFlowId,
    routeKey: routeKey ?? '',
    onOpenExecutionWorkbench: () => setHeaderAdminWorkbenchOpen(true),
  })

  // A project/owner/flow change can reuse this component instance. Clear the
  // active graph in a layout effect so the old resource is gone before the
  // browser paints the new route; the passive loader below then hydrates only
  // the requested resource.
  React.useLayoutEffect(() => {
    canvasAppMountedRef.current = true
    canvasSessionEpochRef.current += 1
    loadProjectRequestSeq.current += 1
    isHydratingProjectFlowRef.current = true
    useRFStore.getState().reset()
    useUIStore.setState({
      currentFlow: { id: null, name: '未命名', source: 'local', ownerType: null, ownerId: null },
      restoreViewport: null,
      canvasViewport: null,
      creationSession: null,
      isDirty: false,
    })
    setHasCanvasNodes(false)
    setNodeLabelById({})
    canvasMutationRevisionRef.current = 0
    restoredWorkflowProjectionFlowIdRef.current = ''
    lastSilentSaveErrorRef.current = ''
    acknowledgedFlowRef.current = { nodes: [], edges: [] }
    setLocalFlowRevision(0)
    isHydratingProjectFlowRef.current = false
    setCurrentProject(null)
    setProjectSelectionReady(false)
    setProjectSelectionError(null)
  }, [routeKey, setCurrentProject])

  // 项目画布实时协同：只在 project 类型、server 来源时启用
  const syncOwnerId = currentFlow.ownerType === 'project' && currentFlow.source === 'server'
    ? (currentFlow.ownerId ?? null)
    : null
  // Yjs 灰度：VITE_CANVAS_YJS=local|ws 时切到 Yjs 通道（房间=flowId），并停用旧 SSE；默认 off 时维持 SSE。
  const yjsMode = getYjsMode()
  const yjsFlowId = String(currentFlow.id || studioFlowId || '').trim()
  const handleProjectRemoteCanvasPatch = React.useCallback((patch: SyncPatch) => {
    const currentNodeById = new Map(
      acknowledgedFlowRef.current.nodes.map((node) => [node.id, node]),
    )
    const currentEdgeById = new Map(
      acknowledgedFlowRef.current.edges.map((edge) => [edge.id, edge]),
    )
    acknowledgedFlowRef.current = {
      ...acknowledgedFlowRef.current,
      ...applyCanvasGraphPatch({
        nodes: acknowledgedFlowRef.current.nodes,
        edges: acknowledgedFlowRef.current.edges,
        patch: {
          upsertNodes: patch.upsertNodes?.map((node) => ({
            ...currentNodeById.get(node.id),
            ...node,
          } as CanvasGraphNode)),
          removeNodeIds: patch.removeNodeIds,
          upsertEdges: patch.upsertEdges?.map((edge) => ({
            ...currentEdgeById.get(edge.id),
            ...edge,
          } as CanvasGraphEdge)),
          removeEdgeIds: patch.removeEdgeIds,
        },
      }),
    }
    if (typeof patch.revision === 'number' && patch.revision > getLocalFlowRevision()) {
      setLocalFlowRevision(patch.revision)
    }
  }, [])
  // 玄机万构内置画布走乐观锁自动保存与刷新同步，不开启外部 SSE/Yjs 房间连接
  useCanvasSync(syncOwnerId ?? '', false, '/projects', {
    onRemoteCanvasPatch: handleProjectRemoteCanvasPatch,
  })
  useYjsCanvasSync(yjsFlowId, false)


  const detachCurrentFlowFromProject = React.useCallback(() => {
    const uiState = useUIStore.getState()
    const nextFlowName = String(uiState.currentFlow.name || uiState.currentProject?.name || '未命名').trim() || '未命名'
    if (!uiState.currentFlow.id && uiState.currentFlow.source === 'local' && uiState.currentFlow.name === nextFlowName) {
      return
    }
    setCurrentFlow({ id: null, name: nextFlowName, source: 'local', ownerType: null, ownerId: null })
  }, [setCurrentFlow])

  const notifySilentSaveError = React.useCallback((error: unknown) => {
    const typedError = error as { message?: unknown; code?: unknown; status?: unknown }
    const code = typeof typedError?.code === 'string' ? typedError.code.trim() : ''
    const status = typeof typedError?.status === 'number' ? typedError.status : Number(typedError?.status)
    const message =
      code === 'project_not_found' || status === 404
        ? '当前项目已不存在，自动保存失败。请重新选择项目或新建项目。'
        : typeof typedError?.message === 'string' && typedError.message.trim()
          ? typedError.message.trim()
          : '自动保存失败'
    if (lastSilentSaveErrorRef.current === message) return
    lastSilentSaveErrorRef.current = message
    toast(message, 'error')
  }, [])

  React.useEffect(() => {
    const beforeUnload = (e: BeforeUnloadEvent) => {
      const state = useUIStore.getState()
      if (state.isDirty || hasPendingUploads()) {
        e.preventDefault(); e.returnValue = ''
      }
    }
    window.addEventListener('beforeunload', beforeUnload)
    return () => window.removeEventListener('beforeunload', beforeUnload)
  }, [])

  React.useEffect(() => {
    if (!auth.user) return
    void pingActivity()
    void Promise.all([
      preloadModelOptions('text'),
      preloadModelOptions('image'),
      preloadModelOptions('imageEdit'),
    ]).catch((error: unknown) => {
      console.warn('[App] preload model options failed', error)
    })
  }, [auth.user?.sub])

  // URL is the sole project-selection authority. An explicit missing project
  // is an error; an unbound Studio route stays unbound until the user saves.
  React.useEffect(() => {
    setProjectSelectionReady(false)
    setProjectSelectionError(null)
    // 根据当前登录用户加载其项目；退出登录时清空项目和画布
    if (!auth.user) {
      setProjects([])
      setCurrentProject(null)
      acknowledgedFlowRef.current = { nodes: [], edges: [] }
      setLocalFlowRevision(0)
      useRFStore.getState().reset()
      restoreCreationSession(null)
        setCurrentFlow({ id: null, name: '未命名', source: 'local', ownerType: null, ownerId: null })
      setDirty(false)
      setProjectSelectionReady(true)
      return
    }
    let cancelled = false
    const loadProjects = async () => {
      try {
        const normalizedProjects = await listProjects()
        if (cancelled) return
        setProjects(normalizedProjects)
        const selection = selectStudioProject(normalizedProjects, routeProjectId)
        if (selection.kind === 'missing') {
          setCurrentProject(null)
          detachCurrentFlowFromProject()
          setProjectSelectionError(`地址指定的画布项目 ${selection.projectId} 不存在或无权访问。`)
          return
        }
        const targetProject =
          selection.kind === 'selected'
            ? selection.project
            : (normalizedProjects[0] ?? null)

        if (targetProject) {
          setCurrentProject({
            id: targetProject.id,
            name: targetProject.name,
            owner: targetProject.owner ?? null,
            ownerName: targetProject.ownerName ?? null,
            isPublic: targetProject.isPublic ?? null,
            teamId: targetProject.teamId ?? null,
            projectKind: targetProject.projectKind,
          })
          setActiveTeamId(targetProject.teamId ?? 'personal', targetProject.teamId ? undefined : '个人账户')
          return
        }

        setCurrentProject(null)
        detachCurrentFlowFromProject()
      } catch (error: unknown) {
        if (!cancelled) {
          setCurrentProject(null)
          detachCurrentFlowFromProject()
          setProjectSelectionError(resolveErrorMessage(error, '项目列表加载失败'))
          notifications.show({
            title: '项目初始化失败',
            message: resolveErrorMessage(error, '网络或服务器错误'),
            color: 'red',
          })
        }
      } finally {
        if (!cancelled) {
          setProjectSelectionReady(true)
        }
      }
    }
    void loadProjects()
    return () => {
      cancelled = true
    }
  }, [auth.user?.sub, detachCurrentFlowFromProject, routeKey, routeProjectId, setCurrentProject, setCurrentFlow, setDirty])

  const refreshHeaderCredits = React.useCallback(async () => {
    const user = auth.user
    if (!user || user.guest) {
      setHeaderTeam(null)
      setHeaderPointsLoading(false)
      return
    }
    setHeaderPointsLoading(true)
    try {
      const membership = await getMyTeam()
      const nextTeam = membership?.team || null
      setHeaderTeam(nextTeam)
      if (nextTeam && typeof nextTeam.creditsAvailable === 'number' && typeof window !== 'undefined' && window.parent && window.parent !== window) {
        try {
          window.parent.postMessage({ type: 'mystic:credits-updated', credits: nextTeam.creditsAvailable }, window.location.origin)
        } catch {
          // 忽略跨源通知异常
        }
      }
    } catch {
      setHeaderTeam(null)
    } finally {
      setHeaderPointsLoading(false)
    }
  }, [auth.user])

  // 切换团队时刷新积分显示
  React.useEffect(() => {
    const handler = () => { void refreshHeaderCredits() }
    window.addEventListener('tapcanvas:team-changed', handler)
    return () => window.removeEventListener('tapcanvas:team-changed', handler)
  }, [refreshHeaderCredits])

  // 标注模式：隐藏 header 操作区，避免与标注工具栏重叠
  React.useEffect(() => {
    const handler = (e: Event) => {
      setAnnotationModeActive((e as CustomEvent<{ active: boolean }>).detail.active)
    }
    window.addEventListener('tapcanvas:annotation-mode', handler)
    return () => window.removeEventListener('tapcanvas:annotation-mode', handler)
  }, [])

  React.useEffect(() => {
    void refreshHeaderCredits()
  }, [refreshHeaderCredits])

  // 刷新仅恢复已有服务端 taskId 的在途轮询；无 taskId 的本地运行中节点绝不自动重新付费提交
  const autoResumePendingTasks = React.useCallback(() => {
    try {
      const state = useRFStore.getState()
      const nodes = (state.nodes || []) as any[]
      if (!nodes.length) return
      let modified = false
      const nextNodes = nodes.map((n) => {
        const data: any = n.data || {}
        const status = (data.status as string | undefined) || ''
        if (status !== 'running' && status !== 'queued') return n
        const videoTaskId = typeof data.videoTaskId === 'string' ? data.videoTaskId.trim() : ''
        const imageTaskId = typeof data.imageTaskId === 'string' ? data.imageTaskId.trim() : ''
        if (videoTaskId || imageTaskId) return n
        modified = true
        return {
          ...n,
          data: {
            ...data,
            status: 'error',
            lastError: '上次生成提交状态待核对，可能已进入后台处理，请先检查素材库与积分流水后再决定是否重试',
          },
        }
      })
      if (modified) {
        remoteApplyGuard.run(() => {
          useRFStore.setState({ nodes: nextNodes })
        })
      }
    } catch {
      // ignore auto-resume errors
    }
  }, [])

  // 离开画布页时清空（浏览器前进/后退等 spaNavigate 未覆盖的路径的兜底）
  React.useLayoutEffect(() => {
    canvasAppMountedRef.current = true
    return () => {
      canvasAppMountedRef.current = false
      canvasSessionEpochRef.current += 1
      loadProjectRequestSeq.current += 1
      isHydratingProjectFlowRef.current = true
      useRFStore.getState().reset()
      useUIStore.setState({
        currentFlow: { id: null, name: '未命名', source: 'local', ownerType: null, ownerId: null },
        currentProject: null,
        currentChapter: null,
        currentChapterCreativeOverride: null,
        restoreViewport: null,
        canvasViewport: null,
        creationSession: null,
        isDirty: false,
      })
      canvasMutationRevisionRef.current = 0
      restoredWorkflowProjectionFlowIdRef.current = ''
      lastSilentSaveErrorRef.current = ''
      acknowledgedFlowRef.current = { nodes: [], edges: [] }
      setLocalFlowRevision(0)
    }
  }, [])

  const loadLatestProjectFlow = React.useCallback(
    async (
      projectId: string,
      projectName?: string,
      options?: Readonly<{ resumePendingTasks?: boolean }>,
    ) => {
      const seq = ++loadProjectRequestSeq.current
      isHydratingProjectFlowRef.current = true

      // 先清空画布，避免异步加载期间把上个项目的图误保存到当前项目
      // 归属置空：加载窗口内任何自动保存都会被 silentSave 守卫挡下，直到下方落定本 flow 归属
      useRFStore.getState().reset()
      useUIStore.getState().setRestoreViewport(null)
      restoreCreationSession(null)
      setCurrentFlow({
        id: null,
        name: projectName || '未命名',
        source: 'server',
        ownerType: studioOwnerContext?.ownerType || 'project',
        ownerId: studioOwnerContext?.ownerId || projectId,
      })
      setDirty(false)
      // 切换项目/画布：清空上一个画布的 revision，避免旧值当作新画布的 expectedRevision 误挡。
      acknowledgedFlowRef.current = { nodes: [], edges: [] }
      setLocalFlowRevision(0)

      try {
        const list = studioOwnerContext?.ownerType === 'chapter'
          ? await listChapterFlows(projectId, studioOwnerContext.ownerId)
          : studioOwnerContext?.ownerType === 'shot'
            ? await listShotFlows(projectId, studioOwnerContext.ownerId)
            : await listProjectFlows(projectId)
        const activeProjectId = String(useUIStore.getState().currentProject?.id || '')
        if (loadProjectRequestSeq.current !== seq) return
        if (!activeProjectId || activeProjectId !== String(projectId)) return

        const prioritizedFlows = sortFlowsByPriority(list)
        const preferredFlow = studioFlowId
          ? prioritizedFlows.find((item) => item.id === studioFlowId) || null
          : null
        if (studioFlowId && !preferredFlow) {
          throw new Error(`指定画布 ${studioFlowId} 不在当前项目或归属范围内，已停止自动选择其他画布。`)
        }
        const f = preferredFlow || prioritizedFlows[0] || null

        if (f) {
          // 记录后端 canvas_revision 为本地 localRevision，后续用户保存据此带 expectedRevision 做乐观锁。
          setLocalFlowRevision(f.canvasRevision ?? 0)
          const data = f.data || { nodes: [], edges: [] }
          const viewport = data?.viewport
          const sanitized = sanitizeGraphForCanvas({
            nodes: Array.isArray(data.nodes) ? data.nodes : [],
            edges: Array.isArray(data.edges) ? data.edges : [],
          })
          const nextNodes = sanitized.nodes
          const nextEdges = sanitized.edges
          acknowledgedFlowRef.current = {
            nodes: nextNodes,
            edges: nextEdges,
            viewport: viewport && typeof viewport.zoom === 'number' ? viewport : null,
            sceneCreationProgress: data?.sceneCreationProgress,
          }
          const nextGroupId =
            nextNodes.reduce((max, node) => {
              if (!node || node.type !== 'groupNode') return max
              const match = /^g(\d+)$/.exec(String(node.id || ''))
              if (!match) return max
              const value = Number.parseInt(match[1], 10)
              return Number.isFinite(value) ? Math.max(max, value) : max
            }, 0) + 1

          workflowExecutionProjectionGuard.run(() => {
            const visibleGraph = buildWorkflowAgentVisibleGraph({
              nodes: nextNodes,
              edges: nextEdges,
              workflowExecutionId: 'workflow-configuration',
              outputRefsByAgentNodeId: new Map<string, unknown>(),
              readOnly: false,
            })
            useRFStore.setState({
              nodes: visibleGraph.nodes,
              edges: visibleGraph.edges,
              // `nextId` 用于生成新节点ID与默认排布；需要随加载数据同步，避免ID冲突导致节点“被覆盖/消失”
              nextId: nextNodes.length + 1,
              nextGroupId,
              // 标记画布归属为本 flow，供 silentSave 校验，防止上一资源（章节/别的 flow）
              // 的陈旧内容被整图自动保存固化进当前 flow。
              graphProvenanceKey: `flow:${f.id}`,
              locallyDeletedNodeIds: readCanvasMembership(data).deletedNodeIds,
              detachedWorkflowExecutionIds: readCanvasMembership(data).detachedExecutionIds,
            })
          })
          useUIStore.getState().setRestoreViewport(viewport && typeof viewport.zoom === 'number' ? viewport : null)
          restoreCreationSession(data?.sceneCreationProgress)
          setCurrentFlow({
            id: f.id,
            name: f.name,
            source: 'server',
            ownerType: f.ownerType || studioOwnerContext?.ownerType || 'project',
            ownerId: f.ownerId || studioOwnerContext?.ownerId || projectId,
          })
          // 401 同账号应急草稿恢复：仅当账号、项目与画布完全匹配时恢复一次并标记为待保存
          const currentSub = String(useAuth.getState().user?.sub ?? '').trim()
          const draftKey = currentSub ? `mysticforge_canvas_401_draft:${currentSub}:${projectId}:${f.id}` : ''
          let recoveredDraft = false
          if (draftKey && typeof sessionStorage !== 'undefined') {
            try {
              const rawDraft = sessionStorage.getItem(draftKey)
              if (rawDraft) {
                sessionStorage.removeItem(draftKey)
                const parsedDraft = JSON.parse(rawDraft) as {
                  userSub?: string
                  projectId?: string
                  flowId?: string
                  nodes?: unknown[]
                  edges?: unknown[]
                }
                if (
                  parsedDraft.userSub === currentSub
                  && parsedDraft.projectId === String(projectId)
                  && parsedDraft.flowId === f.id
                  && Array.isArray(parsedDraft.nodes)
                  && Array.isArray(parsedDraft.edges)
                ) {
                  useRFStore.setState({
                    nodes: parsedDraft.nodes as any,
                    edges: parsedDraft.edges as any,
                    graphProvenanceKey: `flow:${f.id}`,
                  })
                  canvasMutationRevisionRef.current += 1
                  setDirty(true)
                  recoveredDraft = true
                  toast('已自动恢复上次登录失效前未保存的画布修改，请点击保存或等待自动同步', 'info')
                }
              }
            } catch {
              // 忽略损坏草稿
            }
          }
          if (!recoveredDraft) {
            setDirty(false)
          }
        } else {
          const emptyFlowName = String(projectName || '未命名').trim() || '未命名'
          const created = studioOwnerContext?.ownerType === 'chapter'
            ? await saveChapterFlow({
              projectId,
              chapterId: studioOwnerContext.ownerId,
              name: emptyFlowName,
              nodes: [],
              edges: [],
              expectedRevision: getLocalFlowRevision(),
            })
            : studioOwnerContext?.ownerType === 'shot'
              ? await saveShotFlow({
                projectId,
                shotId: studioOwnerContext.ownerId,
                name: emptyFlowName,
                nodes: [],
                edges: [],
                expectedRevision: getLocalFlowRevision(),
              })
              : await saveProjectFlow({
                projectId,
                name: emptyFlowName,
                nodes: [],
                edges: [],
                expectedRevision: getLocalFlowRevision(),
              })
          // 新建空画布：记录后端返回的初始 revision（通常 0）。
          setLocalFlowRevision(created.canvasRevision ?? 0)
          acknowledgedFlowRef.current = { nodes: [], edges: [] }
          const latestProjectId = String(useUIStore.getState().currentProject?.id || '')
          if (loadProjectRequestSeq.current !== seq) return
          if (!latestProjectId || latestProjectId !== String(projectId)) return

          useRFStore.setState({ nodes: [], edges: [], nextId: 1, nextGroupId: 1, graphProvenanceKey: `flow:${created.id}` })
          useUIStore.getState().setRestoreViewport(null)
          restoreCreationSession(null)
          setCurrentFlow({
            id: created.id,
            name: created.name,
            source: 'server',
            ownerType: created.ownerType || studioOwnerContext?.ownerType || 'project',
            ownerId: created.ownerId || studioOwnerContext?.ownerId || projectId,
          })
          setDirty(false)
        }

        notifications.hide(`canvas-load:${projectId}`)
        hasHydratedFlowRef.current = true
        setFlowLoadError(null)
        // 项目流加载完成后，仅续接已有服务端 taskId 的任务，禁止无任务号重复提交
        if (options?.resumePendingTasks !== false) autoResumePendingTasks()
      } catch (error: unknown) {
        // 保持清空状态并阻塞编辑；失败显式呈现并提供手动重试，绝不把失败当成无 flow 自动新建覆盖
        if (loadProjectRequestSeq.current === seq) {
          hasHydratedFlowRef.current = false
          const msg = resolveCanvasLoadErrorMessage(error)
          setFlowLoadError(msg)
          notifications.show({
            id: `canvas-load:${projectId}`,
            title: '画布加载失败',
            message: msg,
            color: 'red',
            autoClose: false,
            withCloseButton: true,
          })
        }
      } finally {
        if (loadProjectRequestSeq.current === seq) {
          isHydratingProjectFlowRef.current = false
          setFlowLoading(false)
        }
      }
    },
    [autoResumePendingTasks, restoreCreationSession, setCurrentFlow, setDirty, studioFlowId, studioOwnerContext],
  )

  // 页面 onload + 项目切换时都拉取当前项目最新工作流，加载完成前锁定编辑防止慢响应覆盖
  React.useEffect(() => {
    if (!auth.user) return
    const pid = currentProject?.id
    if (!pid) return
    if (skipNextProjectFlowLoadRef.current && skipNextProjectFlowLoadRef.current === pid) {
      skipNextProjectFlowLoadRef.current = null
      hasHydratedFlowRef.current = true
      setFlowLoading(false)
      setFlowLoadError(null)
      return
    }
    hasHydratedFlowRef.current = false
    setFlowLoading(true)
    setFlowLoadError(null)
    void loadLatestProjectFlow(pid, currentProject?.name)
  }, [auth.user?.sub, currentProject?.id, loadLatestProjectFlow, routeKey])

  React.useEffect(() => {
    return useRFStore.subscribe((state, prevState) => {
      if (state.nodes === prevState.nodes && state.edges === prevState.edges) return
      // Node count is a view fact, not persisted-content dirtiness. Runtime projections can be the
      // first node on an empty canvas, so update this before the persisted graph equality fast path.
      const nextHasCanvasNodes = state.nodes.length > 0
      setHasCanvasNodes((prev) => (prev === nextHasCanvasNodes ? prev : nextHasCanvasNodes))
      // 选中态不入库也不影响节点数/标题，但它会换掉节点引用。若不提前返回，点一下节点就把
      // 项目标记为「未保存」（并触发下游存盘链路），纯视图操作不应产生脏标记。
      if (state.edges === prevState.edges && isSelectionOnlyNodeDiff(prevState.nodes, state.nodes)) return

      // 引用变化但持久化内容未变（运行时投影刷新/SSE 重放等）不应标脏：
      // 否则会形成「投影刷新 → 标脏 → 整图保存 → 再投影」的版本风暴，
      // 单个 flow 可积累数万条内容相同的版本，并让能力装配等版本敏感操作失效。
      // 拖动期间位置是真实内容变化，保留既有标脏语义，避免在热路径上做全量签名。
      if (!isCanvasNodeDragActive() &&
          persistedGraphContentKey(prevState.nodes, prevState.edges) ===
            persistedGraphContentKey(state.nodes, state.edges)) {
        return
      }

      // Position-only drag frames cannot change labels. Drag stop clears the
      // lifecycle flag and performs one final comparison.
      if (!isCanvasNodeDragActive() && didNodeLabelsChange(prevState.nodes, state.nodes)) {
        const nextNodeLabelById = buildNodeLabelById(state.nodes)
        setNodeLabelById((prev) => (areNodeLabelMapsEqual(prev, nextNodeLabelById) ? prev : nextNodeLabelById))
      }

      if (
        !isHydratingProjectFlowRef.current
        && !workflowExecutionProjectionGuard.active
        && !derivedApplyGuard.active
      ) {
        canvasMutationRevisionRef.current += 1
        if (!useUIStore.getState().isDirty) {
          useUIStore.getState().setDirty(true)
        }
        canvasAutosaveSchedulerRef.current?.request(canvasSessionEpochRef.current, canvasMutationRevisionRef.current)
      }
    })
  }, [])

  const syncLatestWorkflowExecutionProjection = React.useCallback(async (): Promise<void> => {
    const flowId = String(currentFlow.id || '').trim()
    if (currentFlow.source !== 'server' || !flowId) return
    const projectionRequestKey = `${flowId}:${pinnedWorkflowExecutionId || 'latest'}`
    if (restoredWorkflowProjectionFlowIdRef.current === projectionRequestKey) return

    // 占位节点不受模板节点匹配限制：小T 触发的一键成片等执行即使画布没有
    // workflowStage/workflowTrigger 模板节点，也要回显单个执行占位（转圈/绿/红）。
    // 内容项目恢复最新执行；工作流定义项目只恢复仍在推进的执行。
    restoredWorkflowProjectionFlowIdRef.current = projectionRequestKey
    try {
      const projection = pinnedWorkflowExecutionId
        ? await loadWorkflowExecutionProjection(pinnedWorkflowExecutionId)
        : await loadLatestWorkflowExecutionProjection(flowId, {
          // 工作流项目打开的是可重复执行的定义，不是上一次运行的结果页。
          // 只恢复仍在推进的真实执行；已结束执行保留在历史面板，不再把
          // authoring canvas 染成永久完成态。普通内容项目维持既有回显语义。
          activeOnly: currentProject?.projectKind === 'ai_workflow',
        })
      if (!projection || String(useUIStore.getState().currentFlow.id || '').trim() !== flowId) return
      ensureWorkflowExecutionPlaceholderNode(projection.executionId, projection.runs)
      const hasAdminWorkflow = useRFStore.getState().nodes.some((node) => {
        const data = node.data && typeof node.data === 'object' && !Array.isArray(node.data)
          ? node.data as Record<string, unknown>
          : {}
        return data.adminWorkflow === true
          && (data.kind === 'workflowTrigger' || data.kind === 'workflowStage')
      })
      if (!hasAdminWorkflow) return
      const matches = await waitForWorkflowExecutionProjectionMatch(projection.runs)
      if (!matches || String(useUIStore.getState().currentFlow.id || '').trim() !== flowId) return
      isHydratingProjectFlowRef.current = true
      try {
        applyWorkflowNodeRuns(projection.executionId, projection.runs)
      } finally {
        isHydratingProjectFlowRef.current = false
      }
    } catch (error: unknown) {
      toast(error instanceof Error ? error.message : '无法同步工作流执行状态', 'error')
    } finally {
      if (restoredWorkflowProjectionFlowIdRef.current === projectionRequestKey) {
        restoredWorkflowProjectionFlowIdRef.current = ''
      }
    }
  }, [currentFlow.id, currentFlow.source, currentProject?.projectKind, pinnedWorkflowExecutionId])

  React.useEffect(() => {
    void syncLatestWorkflowExecutionProjection()
    const handleFocus = (): void => {
      void syncLatestWorkflowExecutionProjection()
    }
    const handleVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') void syncLatestWorkflowExecutionProjection()
    }
    window.addEventListener('focus', handleFocus)
    window.addEventListener(WORKFLOW_EXECUTION_SYNC_REQUEST_EVENT, handleFocus)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      window.removeEventListener('focus', handleFocus)
      window.removeEventListener(WORKFLOW_EXECUTION_SYNC_REQUEST_EVENT, handleFocus)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [syncLatestWorkflowExecutionProjection])

  const persistFlowSnapshot = async (input: {
    flowId: string | null
    projectId: string
    ownerType: 'project' | 'chapter' | 'shot' | null
    ownerId: string | null
    name: string
    snapshot: FlowDto['data']
  }): Promise<FlowSaveReceipt> => {
    const sessionEpoch = canvasSessionEpochRef.current
    const acknowledgedBase = acknowledgedFlowRef.current
    const prepared = prepareCanvasMembershipSave(acknowledgedBase, input.snapshot, useRFStore.getState().locallyDeletedNodeIds)
    const membershipChanges = prepared.changes
    const saveAtRevision = (snapshot: FlowDto['data'], expectedRevision: number): Promise<FlowSaveReceipt> => {
      const authoringSnapshot: FlowDto['data'] = {
        ...snapshot,
        nodes: withoutWorkflowExecutionProjectionNodes(snapshot.nodes),
        edges: withoutWorkflowExecutionProjectionEdges(snapshot.edges),
      }
      if (input.ownerType === 'chapter' && input.ownerId) {
        return saveChapterFlow({
          id: input.flowId || undefined,
          projectId: input.projectId,
          chapterId: input.ownerId,
          name: input.name,
          ...authoringSnapshot,
        ...membershipChanges,
          expectedRevision,
        })
      }
      if (input.ownerType === 'shot' && input.ownerId) {
        return saveShotFlow({
          id: input.flowId || undefined,
          projectId: input.projectId,
          shotId: input.ownerId,
          name: input.name,
          ...authoringSnapshot,
        ...membershipChanges,
          expectedRevision,
        })
      }
      return saveProjectFlow({
        id: input.flowId || undefined,
        projectId: input.projectId,
        name: input.name,
        ...authoringSnapshot,
        ...membershipChanges,
        expectedRevision,
      })
    }

    const expectedRevision = getLocalFlowRevision()
    const result = input.flowId
      ? await saveWithConflictRebase({
        base: acknowledgedBase,
        local: prepared.snapshot,
        expectedRevision,
        save: saveAtRevision,
        loadLatest: () => getServerFlow(input.flowId as string),
      })
      : {
        flow: await saveAtRevision(prepared.snapshot, expectedRevision),
        snapshot: prepared.snapshot,
        rebased: false,
      }

    // The save itself remains valid after navigation, but its completion must
    // not repopulate the now-unmounted canvas runtime with the old snapshot.
    if (!canvasAppMountedRef.current || canvasSessionEpochRef.current !== sessionEpoch) {
      return result.flow
    }

    setLocalFlowRevision(result.flow.canvasRevision ?? expectedRevision + 1)
    acknowledgedFlowRef.current = result.snapshot

    if (result.rebased || prepared.adjusted) {
      const currentProvenance = useRFStore.getState().graphProvenanceKey
      if (!input.flowId || !currentProvenance || currentProvenance === `flow:${input.flowId}`) {
        const latestLocal = useRFStore.getState()
        const mergedSnapshot = rebaseCanvasFlowOnConflict({
          base: input.snapshot,
          local: { ...input.snapshot, nodes: latestLocal.nodes, edges: latestLocal.edges },
          server: result.snapshot,
        })
        const sanitized = sanitizeGraphForCanvas(mergedSnapshot)
        remoteApplyGuard.run(() => {
          workflowExecutionProjectionGuard.run(() => {
            // A conflict rebase restores the persisted authoring graph, which
            // intentionally excludes runtime-only Skill/knowledge reference
            // nodes. Publish the authoring graph and its derived mounts as one
            // atomic store replacement so the canvas never observes a
            // partially projected graph.
            const visibleGraph = buildWorkflowAgentVisibleGraph({
              nodes: sanitized.nodes,
              edges: sanitized.edges,
              workflowExecutionId: 'workflow-configuration',
              outputRefsByAgentNodeId: new Map<string, unknown>(),
              readOnly: false,
            })
            useRFStore.setState({ nodes: visibleGraph.nodes, edges: visibleGraph.edges })
          })
        })
        restoreCreationSession(result.snapshot.sceneCreationProgress)
      }
    }

    return result.flow
  }

  // 同一画布会话内的保存全部经由协调器串行执行：调用方等到「自己请求的修订」已落盘才返回，
  // 保存期间产生的新编辑会在释放队列前再存一轮，避免提交/运行读到服务端的旧画布。
  const runCoordinatedCanvasSave = (attempt: () => Promise<boolean>): Promise<boolean> => {
    const sessionEpoch = canvasSessionEpochRef.current
    const targetRevision = canvasMutationRevisionRef.current
    return canvasSaveCoordinatorRef.current!.save(sessionEpoch, targetRevision, async (saveSession) => {
      lastCanvasSaveSnapshotRef.current = {
        sessionEpoch: saveSession,
        revision: canvasMutationRevisionRef.current,
      }
      const success = await attempt()
      const savedSnapshot = lastCanvasSaveSnapshotRef.current
      return {
        success,
        savedRevision: savedSnapshot?.sessionEpoch === saveSession
          ? savedSnapshot.revision
          : targetRevision,
      }
    })
  }

  const doSaveOnce = async (): Promise<boolean> => {
    const sessionEpoch = canvasSessionEpochRef.current
    const readUiSnapshot = () => {
      const uiState = useUIStore.getState()
      return {
        currentProject: uiState.currentProject,
        currentFlow: uiState.currentFlow,
        canvasViewport: uiState.canvasViewport,
      }
    }

    // 确保项目存在；若无则直接在此创建（沿用当前活动团队上下文）
    let { currentProject: proj } = readUiSnapshot()
    let createdProjectId: string | null = null
    if (!proj?.id) {
      const name = (readUiSnapshot().currentProject?.name || `未命名项目 ${new Date().toLocaleString()}`).trim()
      try {
        const p = await upsertProject({ name, teamId: getActiveTeamId() ?? undefined })
        if (!canvasAppMountedRef.current || canvasSessionEpochRef.current !== sessionEpoch) return false
        setProjects(prev => [p, ...prev])
        skipNextProjectFlowLoadRef.current = p.id
        setCurrentProject({
          id: p.id,
          name: p.name,
          owner: p.owner ?? null,
          ownerName: p.ownerName ?? null,
          isPublic: p.isPublic ?? null,
          teamId: p.teamId ?? null,
          projectKind: p.projectKind,
        })
        setCurrentFlow({
          id: null,
          name: p.name,
          source: 'local',
          ownerType: studioOwnerContext?.ownerType || 'project',
          ownerId: studioOwnerContext?.ownerId || p.id,
        })
        createdProjectId = p.id
        proj = { id: p.id, name: p.name }
      } catch (error: unknown) {
        notifications.show({ title: '创建项目失败', message: resolveErrorMessage(error, '网络或服务器错误'), color: 'red' })
        return false
      }
    }
    const projectId = typeof proj.id === 'string' ? proj.id.trim() : ''
    if (!projectId) {
      notifications.show({ title: '保存失败', message: '当前项目缺少有效 ID', color: 'red' })
      return false
    }
    // 项目即工作流：名称使用项目名
    const flowName = proj!.name || '未命名'
    const savingMutationRevision = canvasMutationRevisionRef.current
    lastCanvasSaveSnapshotRef.current = { sessionEpoch, revision: savingMutationRevision }
    const { nodes, edges } = filterNodesForPersistence(
      useRFStore.getState().nodes,
      useRFStore.getState().edges,
    )
    const { currentFlow: flow, canvasViewport: viewport } = readUiSnapshot()
    const sceneCreationProgress = serializeCreationSessionForPersistence(useUIStore.getState().creationSession)
    const nid = 'saving-' + Date.now()
    notifications.show({ id: nid, title: $('保存中'), message: $('正在保存当前项目…'), loading: true, autoClose: false, withCloseButton: false })
    try {
      const saved = await persistFlowSnapshot({
        flowId: flow.id ?? null,
        projectId,
        ownerType: flow.ownerType ?? null,
        ownerId: flow.ownerId ?? null,
        name: flowName,
        snapshot: { nodes, edges, viewport, sceneCreationProgress },
      })
      if (!canvasAppMountedRef.current || canvasSessionEpochRef.current !== sessionEpoch) return true
      setCurrentFlow({
        id: saved.id,
        name: flowName,
        source: 'server',
        ownerType: saved.ownerType || flow.ownerType || studioOwnerContext?.ownerType || 'project',
        ownerId: saved.ownerId || flow.ownerId || studioOwnerContext?.ownerId || proj!.id!,
      })
      if (saved.id && useRFStore.getState().graphProvenanceKey == null) {
        useRFStore.getState().setGraphProvenance(`flow:${saved.id}`)
      }
      setDirty(canvasMutationRevisionRef.current !== savingMutationRevision)
      lastSilentSaveErrorRef.current = ''
      notifications.update({ id: nid, title: $('已保存'), message: $t('项目「{{name}}」已保存', { name: proj!.name }), loading: false, autoClose: 1500, color: 'green' })
      if (createdProjectId) {
        spaReplace(`/tap-canvas/?embed=mysticforge&projectId=${encodeURIComponent(createdProjectId)}`)
      }
      return true
    } catch (error: unknown) {
      notifications.update({ id: nid, title: $('保存失败'), message: resolveErrorMessage(error, $('网络或服务器错误')), loading: false, autoClose: 3000, color: 'red' })
      return false
    }
  }

  const doSave = async (): Promise<boolean> => {
    if (saving) return false
    setSaving(true)
    try {
      return await runCoordinatedCanvasSave(doSaveOnce)
    } finally {
      if (canvasAppMountedRef.current) setSaving(false)
    }
  }

  const handleRunWorkflow = async (
    requestedTriggerNodeId?: string,
    stopAfterNodeId?: string,
    replay?: Readonly<{ sourceExecutionId: string; startFromNodeId: string }>,
  ) => {
    if (execStarting || saving) return
    setExecStarting(true)
    try {
      const nodes = useRFStore.getState().nodes
      const triggerCandidates = nodes.filter((node) => {
        const data = node.data && typeof node.data === 'object' ? node.data as Record<string, unknown> : {}
        return data.kind === 'workflowTrigger' && data.adminWorkflow === true
      })
      const selectedCandidates = triggerCandidates.filter((node) => node.selected)
      const triggerNodeId = requestedTriggerNodeId?.trim()
        || (selectedCandidates.length === 1 ? selectedCandidates[0]?.id : '')
        || (triggerCandidates.length === 1 ? triggerCandidates[0]?.id : '')
      if (!triggerNodeId) {
        throw new Error('请选中一个智能体工作流触发器后再运行')
      }
      const triggerNode = triggerCandidates.find((node) => node.id === triggerNodeId)
      const triggerData = triggerNode?.data && typeof triggerNode.data === 'object'
        ? triggerNode.data as Record<string, unknown>
        : {}
      const triggerPayload = triggerData.workflowTriggerPayload
        && typeof triggerData.workflowTriggerPayload === 'object'
        && !Array.isArray(triggerData.workflowTriggerPayload)
        ? triggerData.workflowTriggerPayload as Record<string, unknown>
        : undefined
      if (triggerData.workflowKey === AGENT_WORKFLOW_KEY) {
        compileAgentWorkflow(triggerNodeId, stopAfterNodeId)
      } else if (triggerData.workflowKey === VIDEO_PRODUCTION_WORKFLOW_KEY) {
        if (stopAfterNodeId || replay) throw new Error('一键成片当前只允许从触发器启动完整持久工作流')
        compileVideoWorkflow(triggerNodeId)
      } else {
        throw new Error('触发器缺少已注册的工作流身份')
      }

      if (useUIStore.getState().isDirty || !useUIStore.getState().currentFlow.id) {
        const saved = await doSave()
        if (!saved) return
      }
      const flowId = useUIStore.getState().currentFlow.id
      if (!flowId) {
        notifications.show({ title: '无法运行', message: '请先保存当前项目', color: 'red' })
        return
      }

      const nid = `exec-${Date.now()}`
      notifications.show({
        id: nid,
        title: replay ? '从所选节点重放' : stopAfterNodeId ? '执行到所选节点' : '开始运行',
        message: replay
          ? '正在校验并复用未变化的持久上游输出…'
          : stopAfterNodeId
            ? '正在启动上游依赖链…'
            : '正在启动完整工作流执行…',
        loading: true,
        autoClose: false,
        withCloseButton: false,
      })
      const exec = await runWorkflowExecution({
        flowId,
        triggerNodeId,
        ...(stopAfterNodeId ? { stopAfterNodeId } : {}),
        ...(replay
          ? {
            replayFromExecutionId: replay.sourceExecutionId,
            startFromNodeId: replay.startFromNodeId,
          }
          : {}),
        concurrency: 1,
        ...(triggerPayload ? { triggerPayload } : {}),
      })
      setExecId(exec.id)
      setExecLogOpen(true)
      void watchWorkflowExecution(exec.id, (message) => {
        notifications.show({ title: '工作流执行失败', message, color: 'red' })
      })
      notifications.update({
        id: nid,
        title: '已启动',
        message: replay
          ? '未变化上游将引用来源输出，所选节点及下游会重新执行'
          : stopAfterNodeId
            ? '将执行到所选节点后停止'
            : '完整运行日志已打开',
        loading: false,
        autoClose: 1200,
        color: 'green',
      })
    } catch (error: unknown) {
      notifications.show({
        title: '启动失败',
        message: error instanceof Error ? error.message : '网络或服务器错误',
        color: 'red',
      })
    } finally {
      setExecStarting(false)
    }
  }

  React.useEffect(() => {
    const handleExecutionRequest = (event: Event) => {
      const detail = (event as CustomEvent<WorkflowExecutionRequestDetail>).detail
      if (!detail?.triggerNodeId) return
      void handleRunWorkflow(
        detail.triggerNodeId,
        detail.stopAfterNodeId,
        detail.replayFromExecutionId && detail.startFromNodeId
          ? {
            sourceExecutionId: detail.replayFromExecutionId,
            startFromNodeId: detail.startFromNodeId,
          }
          : undefined,
      )
    }
    window.addEventListener(WORKFLOW_EXECUTION_REQUEST_EVENT, handleExecutionRequest)
    return () => window.removeEventListener(WORKFLOW_EXECUTION_REQUEST_EVENT, handleExecutionRequest)
  })

  // 静默保存函数，不显示通知
  const silentSaveOnce = async (): Promise<boolean> => {
    const sessionEpoch = canvasSessionEpochRef.current
    const readUiSnapshot = () => {
      const uiState = useUIStore.getState()
      return {
        currentProject: uiState.currentProject,
        currentFlow: uiState.currentFlow,
        canvasViewport: uiState.canvasViewport,
      }
    }
    if (isHydratingProjectFlowRef.current) return false

    // 确保项目存在（沿用当前活动团队上下文）
    let { currentProject: proj } = readUiSnapshot()
    let createdProjectId: string | null = null
    if (!proj?.id) {
      const name = (readUiSnapshot().currentProject?.name || `未命名项目 ${new Date().toLocaleString()}`).trim()
      try {
        const p = await upsertProject({ name, teamId: getActiveTeamId() ?? undefined })
        if (!canvasAppMountedRef.current || canvasSessionEpochRef.current !== sessionEpoch) return false
        setProjects(prev => [p, ...prev])
        skipNextProjectFlowLoadRef.current = p.id
        setCurrentProject({
          id: p.id,
          name: p.name,
          owner: p.owner ?? null,
          ownerName: p.ownerName ?? null,
          isPublic: p.isPublic ?? null,
          teamId: p.teamId ?? null,
          projectKind: p.projectKind,
        })
        setCurrentFlow({
          id: null,
          name: p.name,
          source: 'local',
          ownerType: studioOwnerContext?.ownerType || 'project',
          ownerId: studioOwnerContext?.ownerId || p.id,
        })
        createdProjectId = p.id
        proj = { id: p.id, name: p.name }
      } catch (error) {
        notifySilentSaveError(error)
        return false
      }
    }

    const projectId = typeof proj.id === 'string' ? proj.id.trim() : ''
    if (!projectId) {
      notifySilentSaveError(new Error('当前项目缺少有效 ID'))
      return false
    }
    const flowName = proj!.name || '未命名'
    const savingMutationRevision = canvasMutationRevisionRef.current
    lastCanvasSaveSnapshotRef.current = { sessionEpoch, revision: savingMutationRevision }
    const { nodes, edges } = filterNodesForPersistence(
      useRFStore.getState().nodes,
      useRFStore.getState().edges,
    )
    const { currentFlow: flow, canvasViewport: viewport } = readUiSnapshot()
    if (flow.id) {
      const prov = useRFStore.getState().graphProvenanceKey
      if (prov && prov !== `flow:${flow.id}`) return false
    }
    // 仅在尚未完成水合或无真实本地编辑时跳过空图，主动清空最后一个节点必须真实持久化
    if (flow.id && isEmptyGraphSnapshot({ nodes, edges }) && (!hasHydratedFlowRef.current || canvasMutationRevisionRef.current === 0)) {
      return true
    }
    const sceneCreationProgress = serializeCreationSessionForPersistence(useUIStore.getState().creationSession)
    try {
      const saved = await persistFlowSnapshot({
        flowId: flow.id ?? null,
        projectId,
        ownerType: flow.ownerType ?? null,
        ownerId: flow.ownerId ?? null,
        name: flowName,
        snapshot: { nodes, edges, viewport, sceneCreationProgress },
      })
      if (!canvasAppMountedRef.current || canvasSessionEpochRef.current !== sessionEpoch) return true
      setCurrentFlow({
        id: saved.id,
        name: flowName,
        source: 'server',
        ownerType: saved.ownerType || flow.ownerType || studioOwnerContext?.ownerType || 'project',
        ownerId: saved.ownerId || flow.ownerId || studioOwnerContext?.ownerId || proj!.id!,
      })
      // 保存成功后落定归属（首次保存创建 flow 时此前 store 归属为空）
      if (saved.id && useRFStore.getState().graphProvenanceKey == null) {
        useRFStore.getState().setGraphProvenance(`flow:${saved.id}`)
      }
      setDirty(canvasMutationRevisionRef.current !== savingMutationRevision)
      lastSilentSaveErrorRef.current = ''
      if (createdProjectId) {
        spaReplace(`/tap-canvas/?embed=mysticforge&projectId=${encodeURIComponent(createdProjectId)}`)
      }
      return true
    } catch (error) {
      notifySilentSaveError(error)
      return false
    }
  }

  const silentSave = (): Promise<boolean> => runCoordinatedCanvasSave(silentSaveOnce)

  // 始终指向最新渲染的保存闭包，使对外暴露的函数身份保持稳定。
  const silentSaveRef = React.useRef(silentSave)
  silentSaveRef.current = silentSave

  // 导出静默保存函数供其他组件使用
  React.useEffect(() => {
    const target = window as unknown as { silentSaveProject?: () => Promise<boolean> }
    const saveLatestCanvas = () => silentSaveRef.current()
    target.silentSaveProject = saveLatestCanvas
    return () => {
      if (target.silentSaveProject === saveLatestCanvas) delete target.silentSaveProject
    }
  }, [])

  // 普通节点编辑没有额外的“提交”动作，必须由项目级画布自动落盘。
  // 每次本地内容修订直接调度，不依赖 isDirty/saving 的 React 渲染边沿：保存期间又发生
  // 编辑时 isDirty 不会再变化，旧的“依赖 isDirty 的 effect”会因此漏掉下一轮保存。
  React.useEffect(() => {
    const scheduler = createCanvasAutosaveScheduler<number>({
      delayMs: 2500,
      eligibility: (session) => {
        if (!canvasAppMountedRef.current || canvasSessionEpochRef.current !== session) return 'session_changed'
        if (isHydratingProjectFlowRef.current) return 'hydrating'
        return useUIStore.getState().isDirty ? 'ready' : 'clean'
      },
      save: () => silentSaveRef.current(),
      report: (event) => {
        if (event.phase === 'failed') console.error('[canvas-autosave] save failed', event)
      },
    })
    canvasAutosaveSchedulerRef.current = scheduler
    return () => {
      scheduler.dispose()
      if (canvasAutosaveSchedulerRef.current === scheduler) canvasAutosaveSchedulerRef.current = null
    }
  }, [])

  // 导入等路径会直接标脏而不一定经过画布订阅；脏标记变真时同样请求一次（调度器会合并重复请求）。
  React.useEffect(() => {
    if (!isDirty) return
    canvasAutosaveSchedulerRef.current?.request(canvasSessionEpochRef.current, canvasMutationRevisionRef.current)
  }, [isDirty])

  const persistedSceneProgressKey = React.useMemo(() => {
    const current = serializeCreationSessionForPersistence(creationSession)
    return JSON.stringify(current)
  }, [creationSession])

  // 创作进度与节点编辑共用同一条“标脏 -> 修订保护 -> 自动保存”链路。
  // 这里不能直接调用 silentSave：保存开始/结束会改变 saving，若 effect 依赖 saving，
  // 就会在没有任何本地变化时形成完整快照保存循环，并可能用延迟的旧画布覆盖远端 patch。
  React.useEffect(() => {
    if (!currentProject?.id) return
    if (!currentFlow.source || currentFlow.source !== 'server') return
    if (!currentFlow.id) return
    if (isHydratingProjectFlowRef.current) return
    if (!hasCreationSessionProgressChanged(
      persistedSceneProgressKey,
      acknowledgedFlowRef.current.sceneCreationProgress,
    )) return
    canvasMutationRevisionRef.current += 1
    if (!useUIStore.getState().isDirty) {
      useUIStore.getState().setDirty(true)
    }
    canvasAutosaveSchedulerRef.current?.request(canvasSessionEpochRef.current, canvasMutationRevisionRef.current)
  }, [currentFlow.id, currentFlow.source, currentProject?.id, persistedSceneProgressKey])

  // 玄机万构热更新与主控通信桥：就绪通知、生成+上传忙碌保护、严格保存回执、实时积分与模型目录同步
  React.useEffect(() => {
    if (!projectSelectionReady || flowLoading || flowLoadError || typeof window === 'undefined' || !window.parent || window.parent === window) return
    try {
      window.parent.postMessage({
        type: 'mystic:ready',
        projectId: currentProject?.id ?? null,
      }, window.location.origin)
    } catch {
      // 忽略跨源异常
    }
  }, [projectSelectionReady, flowLoading, flowLoadError, currentProject?.id])

  const runningCanvasTaskCount = useRFStore((s) =>
    s.nodes.reduce((count, n) => {
      const data = n.data && typeof n.data === 'object' ? (n.data as Record<string, unknown>) : null
      return count + (data?.status === 'running' || data?.status === 'queued' ? 1 : 0)
    }, 0),
  )

  const [inlinePaidCount, setInlinePaidCount] = React.useState<number>(() => getActiveInlinePaidRequestCount())
  React.useEffect(() => {
    setInlinePaidCount(getActiveInlinePaidRequestCount())
    return subscribeActiveInlinePaidRequests(setInlinePaidCount)
  }, [])

  const pendingUploadCount = useUploadRuntimeStore((s) => {
    const activeHandles = Object.values(s.handlesById).filter(
      (h) => h.status === 'intent-created' || h.status === 'queued' || h.status === 'uploading',
    ).length
    return Math.max(s.activeNodeImageUploadIds.length, activeHandles)
  })

  const liveBusyRef = React.useRef({ busy: false, activeTasks: 0, pendingUploads: 0 })
  liveBusyRef.current = {
    busy: Boolean(
      saving
      || execStarting
      || runningCanvasTaskCount > 0
      || pendingUploadCount > 0
      || inlinePaidCount > 0
      || hasPendingUploads(),
    ),
    activeTasks: runningCanvasTaskCount + inlinePaidCount,
    pendingUploads: pendingUploadCount,
  }

  // 401 失效前同步把当前脏画布按「账号 + 项目 + 画布」隔离暂存到 sessionStorage，仅同账号重登恢复
  const saveCanvasEmergencyDraftSync = React.useCallback((overrideUserId?: string): {
    hasDirty: boolean
    saved: boolean
    label: string
    backupText: string
  } => {
    const ui = useUIStore.getState()
    const userSub = String(overrideUserId || useAuth.getState().user?.sub || '').trim()
    const projId = String(ui.currentProject?.id || '').trim()
    const flowId = String(ui.currentFlow?.id || '').trim()
    if (!ui.isDirty || !userSub || !projId || !flowId) {
      return { hasDirty: false, saved: true, label: '画布', backupText: '' }
    }
    const rfState = useRFStore.getState()
    const nodes = filterNodesForPersistence(rfState.nodes as any)
    const nodeIds = new Set(nodes.map((n: any) => n.id))
    const edges = (rfState.edges || []).filter((e: any) => nodeIds.has(e.source) && nodeIds.has(e.target))
    const serialized = JSON.stringify({
      userSub,
      projectId: projId,
      flowId,
      nodes,
      edges,
      savedAt: Date.now(),
    })
    const key = `mysticforge_canvas_401_draft:${userSub}:${projId}:${flowId}`
    let saved = false
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(key, serialized)
        saved = sessionStorage.getItem(key) === serialized
      }
    } catch {
      saved = false
    }
    return {
      hasDirty: true,
      saved,
      label: `画布「${ui.currentProject?.name || '当前项目'}」`,
      backupText: serialized,
    }
  }, [])

  React.useEffect(() => {
    if (typeof window === 'undefined') return
    ;(window as unknown as Record<string, unknown>).__MYSTIC_SAVE_EMERGENCY_DRAFT__ = saveCanvasEmergencyDraftSync
    const onBefore401 = () => {
      saveCanvasEmergencyDraftSync()
    }
    window.addEventListener('tapcanvas:before-unauthorized', onBefore401)
    return () => {
      window.removeEventListener('tapcanvas:before-unauthorized', onBefore401)
      delete (window as unknown as Record<string, unknown>).__MYSTIC_SAVE_EMERGENCY_DRAFT__
    }
  }, [saveCanvasEmergencyDraftSync])

  // 统一离开/更新前守卫：同时检查生成任务、内联付费请求、在途上传、保存状态以及等待期间的新增修改
  const ensureSafeToLeaveCanvas = React.useCallback(async (actionLabel: string): Promise<{
    ok: boolean
    busy?: boolean
    message?: string
  }> => {
    const isCurrentlyBusy = () =>
      liveBusyRef.current.busy
      || liveBusyRef.current.activeTasks > 0
      || liveBusyRef.current.pendingUploads > 0
      || getActiveInlinePaidRequestCount() > 0
      || hasPendingUploads()
    if (isCurrentlyBusy()) {
      return {
        ok: false,
        busy: true,
        message: `画布中仍有进行中的生成、上传或保存操作，已暂停${actionLabel}以防丢稿。`,
      }
    }
    try {
      const beforeRev = canvasMutationRevisionRef.current
      const beforeEpoch = canvasSessionEpochRef.current
      let ok = true
      if (useUIStore.getState().isDirty) {
        ok = await silentSaveRef.current()
      }
      const mutatedDuringSave =
        canvasMutationRevisionRef.current !== beforeRev
        || canvasSessionEpochRef.current !== beforeEpoch
        || useUIStore.getState().isDirty
      if (isCurrentlyBusy()) {
        return {
          ok: false,
          busy: true,
          message: `保存期间检测到新的生成或上传操作，已暂停${actionLabel}。`,
        }
      }
      if (!ok || mutatedDuringSave) {
        return {
          ok: false,
          message: `画布最新修改尚未完全落盘，已取消${actionLabel}以防丢稿，请重试。`,
        }
      }
      return { ok: true }
    } catch {
      return {
        ok: false,
        message: `画布保存发生异常，已暂停${actionLabel}以防丢稿。`,
      }
    }
  }, [])

  React.useEffect(() => {
    if (typeof window === 'undefined' || !window.parent || window.parent === window) return
    const { busy, activeTasks, pendingUploads } = liveBusyRef.current
    try {
      window.parent.postMessage(
        { type: 'mystic:busy', busy, activeTasks, pendingUploads, unsaved: isDirty },
        window.location.origin,
      )
    } catch {
      // 忽略跨源异常
    }
  }, [saving, execStarting, runningCanvasTaskCount, pendingUploadCount, inlinePaidCount, isDirty])

  // 任务扣分、成功、失败退分后立刻将服务端最新权威余额同步到玄机万构顶栏（过滤过期序号与非当前账号）
  const lastCreditsSeqRef = React.useRef(0)
  React.useEffect(() => {
    const onCreditsUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ credits?: unknown; seq?: unknown; userSub?: unknown }>).detail
      const credits = detail?.credits
      const seq = typeof detail?.seq === 'number' ? detail.seq : 0
      const currentSub = useAuth.getState().user?.sub ?? null
      if (detail?.userSub != null && currentSub != null && String(detail.userSub) !== String(currentSub)) return
      if (seq > 0 && seq < lastCreditsSeqRef.current) return
      if (seq > 0) lastCreditsSeqRef.current = seq
      if (typeof credits === 'number' && Number.isFinite(credits)) {
        setHeaderTeam((prev) => (prev ? { ...prev, credits, creditsAvailable: credits } : prev))
        if (typeof window !== 'undefined' && window.parent && window.parent !== window) {
          try {
            window.parent.postMessage({ type: 'mystic:credits-updated', credits }, window.location.origin)
          } catch {
            // 忽略
          }
        }
      }
    }
    window.addEventListener('tapcanvas:credits-updated', onCreditsUpdated)
    return () => window.removeEventListener('tapcanvas:credits-updated', onCreditsUpdated)
  }, [])

  React.useEffect(() => {
    if (typeof window === 'undefined') return
    const handleParentMessage = async (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return
      // 严格校验消息来自直接父窗口，杜绝其他同源标签页或弹出窗口遥控画布切项目或刷盘
      if (window.parent && window.parent !== window && event.source !== window.parent) return
      const payload = event.data && typeof event.data === 'object' ? (event.data as Record<string, unknown>) : null
      if (!payload || typeof payload.type !== 'string') return

      if (payload.type === 'mystic:flush-save') {
        const requestId = typeof payload.requestId === 'string' ? payload.requestId : ''
        const reply = (res: { ok: boolean; busy?: boolean; message?: string }) => {
          try {
            if (window.parent && window.parent !== window) {
              window.parent.postMessage({ type: 'mystic:save-done', requestId, ...res }, window.location.origin)
            }
          } catch {
            // 忽略跨源异常
          }
        }
        const guard = await ensureSafeToLeaveCanvas('当前操作')
        reply(guard)
        return
      }

      if (payload.type === 'mystic:models-updated') {
        invalidateAvailableCache()
        window.dispatchEvent(new CustomEvent(MODEL_REFRESH_EVENT, { detail: 'all' }))
        void Promise.all([
          preloadModelOptions('text', { fresh: true }),
          preloadModelOptions('image', { fresh: true }),
          preloadModelOptions('video', { fresh: true }),
        ]).catch(() => {})
        return
      }

      if (payload.type === 'mystic:open-project') {
        const requestId = typeof payload.requestId === 'string' ? payload.requestId : ''
        const targetId = typeof payload.projectId === 'string' ? payload.projectId.trim() : ''
        const currentId = useUIStore.getState().currentProject?.id || ''
        const replyOpen = (res: { ok: boolean; projectId: string; message?: string }) => {
          try {
            if (window.parent && window.parent !== window) {
              window.parent.postMessage({ type: 'mystic:open-project-result', requestId, ...res }, window.location.origin)
            }
          } catch {
            // 忽略跨源异常
          }
        }
        if (!targetId || targetId === currentId) {
          replyOpen({ ok: true, projectId: currentId || targetId })
          return
        }
        const guard = await ensureSafeToLeaveCanvas('切换项目')
        if (!guard.ok) {
          toast(guard.message || '当前画布未保存成功，已取消切换项目以防丢稿', 'error')
          replyOpen({ ok: false, projectId: currentId, message: guard.message })
          return
        }
        spaReplace(`/tap-canvas/?embed=mysticforge&projectId=${encodeURIComponent(targetId)}`)
        replyOpen({ ok: true, projectId: targetId })
      }
    }
    window.addEventListener('message', handleParentMessage)
    return () => window.removeEventListener('message', handleParentMessage)
  }, [ensureSafeToLeaveCanvas])

  const notifyParentProjectChanged = React.useCallback((projectId: string, projectName?: string) => {
    if (typeof window === 'undefined' || !window.parent || window.parent === window) return
    try {
      window.parent.postMessage({ type: 'mystic:project-changed', projectId, projectName }, window.location.origin)
    } catch {
      // 忽略
    }
  }, [])

  const handleSelectProjectFromMenu = React.useCallback(async (proj: ProjectDto) => {
    if (!proj?.id || proj.id === useUIStore.getState().currentProject?.id) return
    const guard = await ensureSafeToLeaveCanvas('切换项目')
    if (!guard.ok) {
      toast(guard.message || '当前画布保存失败，已取消切换项目以防丢稿', 'error')
      return
    }
    spaReplace(`/tap-canvas/?embed=mysticforge&projectId=${encodeURIComponent(proj.id)}`)
    notifyParentProjectChanged(proj.id, proj.name)
  }, [ensureSafeToLeaveCanvas, notifyParentProjectChanged])

  const handleCreateNewCanvasProject = React.useCallback(async () => {
    if (creatingProject) return
    setCreatingProject(true)
    try {
      const preGuard = await ensureSafeToLeaveCanvas('新建画布')
      if (!preGuard.ok) {
        toast(preGuard.message || '当前画布保存失败，已取消新建项目以防丢稿', 'error')
        return
      }
      const beforeCreateRev = canvasMutationRevisionRef.current
      const beforeCreateEpoch = canvasSessionEpochRef.current
      const created = await upsertProject({
        name: `未命名画布 ${projects.length + 1}`,
        teamId: getActiveTeamId() ?? undefined,
      })
      setProjects((prev) => [created, ...prev])
      // 核对等待新建接口返回期间用户是否在旧画布继续编辑或触发上传/生成
      const editedDuringCreate =
        canvasMutationRevisionRef.current !== beforeCreateRev
        || canvasSessionEpochRef.current !== beforeCreateEpoch
        || useUIStore.getState().isDirty
        || liveBusyRef.current.busy
      if (editedDuringCreate) {
        const postGuard = await ensureSafeToLeaveCanvas('切换至新建画布')
        if (!postGuard.ok) {
          toast(`新画布「${created.name}」已创建，当前画布仍有未保存或进行中的操作，已留在当前画布防丢稿`, 'info')
          return
        }
      }
      spaReplace(`/tap-canvas/?embed=mysticforge&projectId=${encodeURIComponent(created.id)}`)
      notifyParentProjectChanged(created.id, created.name)
      toast(`已创建画布「${created.name}」`, 'success')
    } catch (error) {
      toast(resolveErrorMessage(error, '新建画布失败'), 'error')
    } finally {
      setCreatingProject(false)
    }
  }, [creatingProject, ensureSafeToLeaveCanvas, notifyParentProjectChanged, projects.length])

  // 内嵌模式不自动弹出新手引导，保持首屏纯粹干净
  const closeFeatureTour = React.useCallback(() => {
    setFeatureTourOpen(false)
  }, [])

  const featureTourSteps: FeatureTourStep[] = React.useMemo(() => {
    const steps: FeatureTourStep[] = [
      {
        id: 'floating-nav',
        target: 'floating-nav',
        title: $('浮动菜单'),
        description: $('底部是主要入口：把鼠标移到图标上会在上方展开对应面板。点击“+”可以快速添加节点。'),
      },
      {
        id: 'add-node',
        target: 'add-button',
        title: $('添加节点'),
        description: $('悬停“+”打开添加面板，先加 image / 视频等节点，然后在画布上连线组合成工作流。'),
      },
      {
        id: 'canvas',
        target: 'canvas',
        title: $('画布操作'),
        description: $('拖拽移动节点，拖出连线建立依赖。框选多个节点后按 ⌘/Ctrl+G 打组，按 ⌘/Ctrl+Enter 运行选中。'),
      },
    ]

    if (!hasCanvasNodes) {
      steps.push({
        id: 'quick-start',
        target: 'empty-quickstart',
        title: $('快速起步'),
        description: $('空画布中间会先让你选择目标，比如一句话出图、首帧转视频、分镜草案，或先上传项目文本再从文本开场景。选一个后会直接进入对应 Starter 或入口。'),
      })
    }

    steps.push(
      {
        id: 'run-workflow',
        target: 'run-workflow',
        title: $('一键运行'),
        description: $('右上角“运行”会执行当前工作流，执行面板可查看进度和日志。'),
      },
      {
        id: 'project',
        target: 'project-name',
        title: $('项目保存'),
        description: $('左上角聚焦项目名即可编辑，失焦后自动保存。'),
      },
      {
        id: 'help',
        target: 'help-tour',
        title: $('随时重开引导'),
        description: $('点右上角“帮助”图标可随时重新打开本引导浮层。'),
      },
    )

    return steps
  }, [hasCanvasNodes])

  const headerHeight = 0
  const currentOwnerType = currentFlow.ownerType || studioOwnerContext?.ownerType || 'project'
  const currentOwnerId = String(currentFlow.ownerId || studioOwnerContext?.ownerId || currentProject?.id || '').trim()
  const studioHostDescription = currentOwnerType === 'chapter'
    ? `当前画布只保存到章节宿主 ${currentOwnerId || '未绑定'}`
    : currentOwnerType === 'shot'
      ? `当前画布只保存到镜头宿主 ${currentOwnerId || '未绑定'}`
      : `当前画布保存到项目宿主 ${currentProject?.name || currentOwnerId || '未绑定'}`

  const saveProjectName = React.useCallback(async (projectId: string, name: string): Promise<string> => {
    const updated = await upsertProject({ id: projectId, name })
    setProjects((current) => current.map((project) => (project.id === updated.id ? updated : project)))

    const activeProject = useUIStore.getState().currentProject
    if (activeProject?.id === updated.id) {
      setCurrentProject({
        ...activeProject,
        name: updated.name,
        owner: updated.owner ?? activeProject.owner ?? null,
        ownerName: updated.ownerName ?? activeProject.ownerName ?? null,
        isPublic: updated.isPublic ?? activeProject.isPublic ?? null,
        teamId: updated.teamId ?? activeProject.teamId ?? null,
        projectKind: updated.projectKind ?? activeProject.projectKind,
      })
    }
    window.dispatchEvent(new CustomEvent('tapcanvas:project-updated', {
      detail: { projectId: updated.id, name: updated.name },
    }))
    return updated.name
  }, [setCurrentProject])

  const handleExportCanvas = React.useCallback(() => {
    try {
      const { nodes, edges } = useRFStore.getState()
      const viewport = useUIStore.getState().canvasViewport
      const titleRaw =
        (useUIStore.getState().currentProject?.name || useUIStore.getState().currentFlow?.name || '').trim() ||
        'canvas'
      const safeBase = titleRaw
        .replace(/[\\/:*?"<>|]+/g, '-')
        .replace(/\s+/g, ' ')
        .trim() || 'canvas'
      const ts = new Date().toISOString().replace(/[:.]/g, '-')
      const filename = `${safeBase}-${ts}.json`
      exportCanvasAsJSON(nodes, edges, filename, {
        ...(viewport ? { viewport } : {}),
        metadata: { title: titleRaw },
      })
      toast($('已导出'), 'success')
    } catch (err: any) {
      console.error(err)
      toast(err?.message || $('导出失败'), 'error')
    }
  }, [])

  const importFileInputRef = React.useRef<HTMLInputElement | null>(null)
  const workflowImportFileInputRef = React.useRef<HTMLInputElement | null>(null)

  const handleImportCanvas = React.useCallback(() => {
    importFileInputRef.current?.click()
  }, [])

  const handleExportWorkflow = React.useCallback(() => {
    try {
      const store = useRFStore.getState()
      const workflow = createReusableWorkflowGraph(store.nodes, store.edges)
      const safeBase = workflow.name.replace(/[\\/:*?"<>|]+/g, '-').trim() || 'workflow'
      exportCanvasAsJSON(workflow.nodes, workflow.edges, `${safeBase}.workflow.json`, {
        metadata: {
          title: workflow.name,
          description: 'TapCanvas 可复用工作流；插入时会生成新的节点与工作流实例身份。',
          tags: ['tapcanvas-workflow'],
        },
      })
      toast('已导出可复用工作流', 'success')
    } catch (error: unknown) {
      toast(error instanceof Error ? error.message : '工作流导出失败', 'error')
    }
  }, [])

  const handleImportWorkflow = React.useCallback(() => {
    workflowImportFileInputRef.current?.click()
  }, [])

  const handleWorkflowImportFileChange = React.useCallback(async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    if (!file) return
    event.target.value = ''
    try {
      const canvasData = await importCanvasFromFile(file)
      const workflow = readReusableWorkflowGraph(canvasData)
      useRFStore.getState().importWorkflow({ nodes: workflow.nodes, edges: workflow.edges })
      useUIStore.getState().setDirty(true)
      toast(`已插入工作流：${workflow.name}`, 'success')
    } catch (error: unknown) {
      toast(error instanceof Error ? error.message : '工作流插入失败', 'error')
    }
  }, [])

  const handleImportFileChange = React.useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    e.target.value = ''
    try {
      const canvasData = await importCanvasFromFile(file)
      const nodes = Array.isArray(canvasData.nodes) ? canvasData.nodes : []
      const edges = Array.isArray(canvasData.edges) ? canvasData.edges : []
      useRFStore.setState({ nodes, edges })
      useUIStore.getState().setDirty(true)
      toast($('导入成功'), 'success')
    } catch (err: any) {
      console.error(err)
      toast(err?.message || $('导入失败'), 'error')
    }
  }, [])

  const handleCopyShareLink = React.useCallback(() => {
    const pid = currentProject?.id
    if (!pid) { toast('请先保存项目', 'info'); return }
    const url = `${window.location.origin}/share?projectId=${pid}`
    navigator.clipboard.writeText(url).then(
      () => toast('链接已复制', 'success'),
      () => toast(`请手动复制：${url}`, 'info'),
    )
  }, [currentProject?.id])

  if (!projectSelectionReady || flowLoading) {
    return <CanvasLoadingScreen fixed />
  }

  if (projectSelectionError) {
    return (
      <StudioRouteFailurePage
        title="无法打开指定画布项目"
        description={projectSelectionError}
        actionLabel="打开最近画布"
        onAction={() => {
          spaReplace('/tap-canvas/?embed=mysticforge')
        }}
      />
    )
  }

  if (flowLoadError) {
    return (
      <StudioRouteFailurePage
        title="画布内容加载失败"
        description={`${flowLoadError}。为避免覆盖云端已有内容，已暂时锁定画布编辑。`}
        actionLabel="重试加载"
        onAction={() => {
          if (currentProject?.id) {
            setFlowLoading(true)
            setFlowLoadError(null)
            void loadLatestProjectFlow(currentProject.id, currentProject.name)
          }
        }}
      />
    )
  }

  return (
    <>
    <AppShell
      data-compact={'false'}
      header={{ height: headerHeight, offset: false }}
      padding={0}
      styles={{
        main: { paddingTop: 0, paddingLeft: 0, paddingRight: 0, background: 'var(--mantine-color-body)', overflow: 'hidden' }
      }}
    >
      <AppShell.Header className="app-shell-header" />

      {/* 移除左侧固定栏，改为悬浮灵动岛样式 */}

      <AppShell.Main className="app-shell-main">
        <Box className="app-shell-main-box" onClick={(e)=>{
          const el = e.target as HTMLElement
          if (!el.closest('[data-ux-floating]') && !el.closest('[data-ux-panel]')) {
            setActivePanel(null)
          }
        }}>
          <Canvas className="app-canvas" />
          <div
            className="tc-canvas-only-overlay"
            style={{
              position: 'absolute',
              left: 76,
              top: 72,
              zIndex: 30,
              pointerEvents: 'none',
            }}
          >
            <VideoRunIndicator />
          </div>
          {!hasCanvasNodes && (
            <div className="tc-canvas-only-overlay">
              <CanvasEmptyOverlay />
            </div>
          )}
        </Box>
      </AppShell.Main>

      <KeyboardShortcuts className="app-keyboard-shortcuts" />
      <ToastHost className="app-toast-host" />
      <ExecutionLogModal className="app-exec-log-modal" opened={execLogOpen} executionId={execId} onClose={() => setExecLogOpen(false)} />
      <WorkflowExecutionSnapshotHost
        onOpenLog={(id) => {
          setExecId(id)
          setExecLogOpen(true)
        }}
      />
      <BodyPortal>
        <div className="mc-topbar-overlay" style={{ visibility: annotationModeActive ? 'hidden' : undefined }}>
          <div className="mc-topbar-ghost" data-ux-floating>
            <Menu position="bottom-start" shadow="md" width={240} zIndex={420}>
              <Menu.Target>
                <Tooltip label="切换或新建画布项目" withArrow position="bottom-start">
                  <button type="button" className="mc-project-trigger" aria-label="切换画布项目">
                    <IconFolder size={14} stroke={1.7} />
                    <IconChevronDown size={12} stroke={1.8} />
                  </button>
                </Tooltip>
              </Menu.Target>
              <Menu.Dropdown>
                <Menu.Label>我的画布项目</Menu.Label>
                {projects.slice(0, 15).map((item) => {
                  const isCurrent = item.id === currentProject?.id
                  return (
                    <Menu.Item
                      key={item.id}
                      leftSection={isCurrent ? <IconCheck size={14} color="#38bdf8" /> : <IconFolder size={14} />}
                      onClick={() => { void handleSelectProjectFromMenu(item) }}
                    >
                      {item.name}
                    </Menu.Item>
                  )
                })}
                <Menu.Divider />
                <Menu.Item
                  leftSection={<IconPlus size={14} />}
                  disabled={creatingProject}
                  onClick={() => { void handleCreateNewCanvasProject() }}
                >
                  {creatingProject ? '正在新建…' : '新建画布项目'}
                </Menu.Item>
              </Menu.Dropdown>
            </Menu>
            {currentOwnerType === 'project' && currentProject?.id ? (
              <StudioProjectNameEditor
                key={currentProject.id}
                project={{ id: currentProject.id, name: currentProject.name }}
                onSave={saveProjectName}
              />
            ) : (
              <Text size="xs" c="dimmed">{studioHostDescription}</Text>
            )}
            <Tooltip label={saving ? '正在保存画布…' : isDirty ? '有未保存的改动' : '已自动保存'} withArrow position="bottom">
              <span className="mc-save-dot" data-state={saving ? 'saving' : isDirty ? 'dirty' : 'saved'}>
                <span className="mc-save-dot__led" />
                {(saving || isDirty) && (
                  <span className="mc-save-dot__text">{saving ? '保存中…' : '未保存'}</span>
                )}
              </span>
            </Tooltip>
          </div>

          <div className="mc-topbar-pill mc-topbar-actions" data-ux-floating>
            <Tooltip label="按连线关系从左到右自动整理排版" withArrow>
              <Button
                className="app-tidy-button"
                size="xs"
                variant="default"
                onClick={() => {
                  useRFStore.getState().autoLayoutByFlow()
                  useUIStore.getState().setDirty(true)
                }}
                disabled={!hasCanvasNodes}
              >
                {$('一键整理')}
              </Button>
            </Tooltip>
            <Button
              className="app-save-button"
              size="xs"
              onClick={doSave}
              disabled={!isDirty}
              loading={saving}
              data-tour="save-button"
            >
              {$('保存')}
            </Button>
            <CanvasShareTransferMenu
              onExportCanvas={handleExportCanvas}
              onImportCanvas={handleImportCanvas}
              onExportWorkflow={handleExportWorkflow}
              onImportWorkflow={handleImportWorkflow}
            />
            <input
              className="app-canvas-import-input"
              ref={importFileInputRef}
              type="file"
              accept=".json,application/json"
              style={{ display: 'none' }}
              onChange={handleImportFileChange}
            />
            <input
              className="app-workflow-import-input"
              ref={workflowImportFileInputRef}
              type="file"
              accept=".json,application/json"
              style={{ display: 'none' }}
              onChange={handleWorkflowImportFileChange}
            />
          </div>
        </div>
        <FloatingNav className="app-floating-nav" />
        <CanvasAgentSidebar />
        <AddNodePanel className="app-add-node-panel" />
        <TemplatePanel className="app-template-panel" />
        <AssetManagerDrawer />
        <PendingUploadsBar />
        <ModelPanel />
        <HistoryPanel
          onOpenLog={(id) => {
            setExecId(id)
            setExecLogOpen(true)
          }}
          onFocusNode={(nodeId) => {
            const target = window as unknown as { __tcFocusNode?: (id: string) => void }
            target.__tcFocusNode?.(nodeId)
          }}
          onVersionRestored={async () => {
            const project = useUIStore.getState().currentProject
            if (!project?.id) throw new Error('当前项目上下文已失效，无法刷新恢复后的画布')
            await loadLatestProjectFlow(project.id, project.name, { resumePendingTasks: false })
          }}
        />
        <GenerationHistoryPanel />
        <ExecutionPanel
          onOpenLog={(id) => {
            setExecId(id)
            setExecLogOpen(true)
          }}
          onRun={handleRunWorkflow}
          onFocusNode={(nodeId) => {
            const target = window as unknown as { __tcFocusNode?: (id: string) => void }
            target.__tcFocusNode?.(nodeId)
          }}
          nodeLabelById={nodeLabelById}
        />
      </BodyPortal>
      <ParamModal />
      {subflowNodeId && (<SubflowEditor nodeId={subflowNodeId} onClose={closeSubflow} />)}
      {libraryFlowId && (<LibraryEditor flowId={libraryFlowId} onClose={closeLibraryFlow} />)}
    </AppShell>
    <PreviewModal />
    </>
  )
}

/** /work/:projectId 作品详情页（排除作者主页 /work/u/:login）。社区能力并入工作空间后的规范路径。 */
function matchWorkDetailRoute(): { projectId: string } | null {
  if (typeof window === 'undefined') return null
  const m = (window.location.pathname || '').match(/^\/work\/(?!u\/)([^/]+)\/?$/)
  return m ? { projectId: decodeURIComponent(m[1]) } : null
}

/** /work/u/:login 作者主页。 */
function matchWorkAuthorRoute(): { login: string } | null {
  if (typeof window === 'undefined') return null
  const m = (window.location.pathname || '').match(/^\/work\/u\/([^/]+)\/?$/)
  return m ? { login: decodeURIComponent(m[1]) } : null
}

/** 旧 /tapshow* 链接重定向到新路径（独立 /tapshow 页已下线，能力并入工作空间）。 */
function legacyTapshowRedirectTarget(): string | null {
  if (typeof window === 'undefined') return null
  const path = window.location.pathname || ''
  if (path === '/tapshow' || path === '/tapshow/') return '/'
  const author = path.match(/^\/tapshow\/u\/([^/]+)\/?$/)
  if (author) return `/work/u/${author[1]}`
  const detail = path.match(/^\/tapshow\/([^/]+)\/?$/)
  if (detail) return `/work/${detail[1]}`
  return null
}

function isShareRoute(): boolean {
  if (typeof window === 'undefined') return false
  const path = window.location.pathname || ''
  return path === '/share' || path.startsWith('/share/')
}

function isStatsRoute(): boolean {
  if (typeof window === 'undefined') return false
  const path = window.location.pathname || ''
  return path === '/stats' || path.startsWith('/stats/')
}

function isAgentsCliAuthRoute(): boolean {
  if (typeof window === 'undefined') return false
  return (window.location.pathname || '') === '/auth/agents-cli/approve'
}

function matchProjectChapterWorkbenchRoute(): {
  projectId: string
  chapterId: string
  shotId?: string
} | null {
  if (typeof window === 'undefined') return null
  const path = window.location.pathname || ''
  const shotMatch = path.match(/^\/projects\/([^/]+)\/chapters\/([^/]+)\/shots\/([^/]+)\/?$/)
  if (shotMatch) {
    return {
      projectId: decodeURIComponent(shotMatch[1]),
      chapterId: decodeURIComponent(shotMatch[2]),
      shotId: decodeURIComponent(shotMatch[3]),
    }
  }
  const chapterMatch = path.match(/^\/projects\/([^/]+)\/chapters\/([^/]+)\/?$/)
  if (chapterMatch) {
    return {
      projectId: decodeURIComponent(chapterMatch[1]),
      chapterId: decodeURIComponent(chapterMatch[2]),
    }
  }
  return null
}

function matchChapterCanvasRoute(): {
  projectId: string
  bookId: string | null
  chapterId: string
} | null {
  if (typeof window === 'undefined') return null
  const path = window.location.pathname || ''
  const bookMatch = path.match(/^\/projects\/([^/]+)\/books\/([^/]+)\/chapters\/([^/]+)\/canvas\/?$/)
  if (bookMatch) {
    return {
      projectId: decodeURIComponent(bookMatch[1]),
      bookId: bookMatch[2] === '-' ? null : decodeURIComponent(bookMatch[2]),
      chapterId: decodeURIComponent(bookMatch[3]),
    }
  }
  const plainMatch = path.match(/^\/projects\/([^/]+)\/chapters\/([^/]+)\/canvas\/?$/)
  if (plainMatch) {
    return {
      projectId: decodeURIComponent(plainMatch[1]),
      bookId: null,
      chapterId: decodeURIComponent(plainMatch[2]),
    }
  }
  return null
}

function matchBareStudioProjectEntry(): string | null {
  if (typeof window === 'undefined' || !isStudioRoute()) return null
  try {
    const url = new URL(window.location.href)
    const projectId = String(url.searchParams.get('projectId') || '').trim()
    if (!projectId) return null
    if (url.searchParams.has('ownerType') || url.searchParams.has('ownerId') || url.searchParams.has('flowId')) {
      return null
    }
    return projectId
  } catch {
    return null
  }
}

function RedirectToRoot(): JSX.Element {
  React.useEffect(() => spaReplace('/'), [])
  return <CanvasLoadingScreen fixed />
}

function StudioRouteFailurePage({
  title,
  description,
  actionLabel = '返回画布首页',
  onAction,
}: {
  title: string
  description: string
  actionLabel?: string
  onAction?: () => void
}): JSX.Element {
  return (
    <AppShell className="studio-route-failure" padding="md">
      <AppShell.Main className="studio-route-failure__main">
        <Box
          className="studio-route-failure__content"
          style={{ maxWidth: 520, margin: '12vh auto 0' }}
        >
          <StatePanel
            className="studio-route-failure__panel"
            title={title}
            description={description}
            tone="error"
          />
          <Button
            className="studio-route-failure__action"
            mt="md"
            variant="subtle"
            onClick={() => (onAction ? onAction() : spaReplace('/tap-canvas/?embed=mysticforge'))}
          >
            {actionLabel}
          </Button>
        </Box>
      </AppShell.Main>
    </AppShell>
  )
}

export default function App(): JSX.Element {
  const [, forceRender] = React.useState(0)
  const routeKey = typeof window !== 'undefined' ? `${window.location.pathname}${window.location.search}` : ''
  const auth = useAuth()

  React.useEffect(() => {
    void useAuth.getState().hydrate()
  }, [])

  // 独立打开 /tap-canvas/ 标签页时同步响应主站退出或换号广播，立即清空旧图与私有存储
  React.useEffect(() => {
    const resetAndHydrate = () => {
      // 同步推进认证代次并废弃旧账号在途刷新，防止迟到响应回写旧账号或触发跨号重放
      invalidatePendingSessionRefreshes()
      clearTapCanvasClientStorage()
      useRFStore.getState().reset()
      useUIStore.setState({
        currentProject: null,
        currentFlow: { id: null, name: '未命名', source: 'local', ownerType: null, ownerId: null },
        isDirty: false,
        publicApiKey: '',
      })
      void useAuth.getState().hydrate()
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === 'mysticforge_auth_sync') resetAndHydrate()
    }
    const onAccountChanged = () => {
      useRFStore.getState().reset()
      useUIStore.setState({
        currentProject: null,
        currentFlow: { id: null, name: '未命名', source: 'local', ownerType: null, ownerId: null },
        isDirty: false,
        publicApiKey: '',
      })
      forceRender((x) => x + 1)
    }
    window.addEventListener('storage', onStorage)
    window.addEventListener('tapcanvas:account-changed', onAccountChanged)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('tapcanvas:account-changed', onAccountChanged)
    }
  }, [])

  React.useEffect(() => {
    const onPop = () => forceRender((x) => x + 1)
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  React.useEffect(() => {
    // 只有明确未登录（而非网络暂时不可用）才通知父窗口登录态失效
    if (!auth.loading && !auth.user && !auth.networkError && typeof window !== 'undefined' && window.parent && window.parent !== window) {
      try {
        window.parent.postMessage({ type: 'mystic:unauthorized' }, window.location.origin)
      } catch {
        // 忽略跨源通知异常
      }
    }
  }, [auth.loading, auth.user, auth.networkError])

  if (auth.loading && !auth.user) {
    return <CanvasLoadingScreen fixed />
  }

  if (!auth.user && auth.networkError) {
    return (
      <StudioRouteFailurePage
        title="会话校验暂时不可用"
        description={`无法连接服务器校验登录状态（${auth.networkError}），请检查网络后重试。`}
        actionLabel="重试连接"
        onAction={() => { void useAuth.getState().hydrate() }}
      />
    )
  }

  if (!auth.user) {
    return (
      <StudioRouteFailurePage
        title="请先登录玄机万构"
        description="画布已与玄机万构账号体系打通，请先在主工作台完成登录后自动进入。"
        actionLabel="前往主工作台登录"
        onAction={() => { window.location.href = '/?login=1' }}
      />
    )
  }

  const params = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : new URLSearchParams()
  const projectId = (params.get('projectId') || '').trim() || null
  const scope: StudioRouteScope = projectId
    ? { projectId, ownerType: 'project', ownerId: projectId, flowId: null }
    : EMPTY_STUDIO_ROUTE_SCOPE

  return <CanvasApp key={String(auth.user.sub)} routeKey={routeKey} studioRouteScope={scope} />
}

const ChapterCanvasFullPageLazy = React.lazy(async () => ({
  default: ChapterCanvasFullPage,
}))
