import { Component, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { disconnectWorkspace, workspace } from './store/workspace'
import { isWorkspaceReady, startWorkspaceSync, stopWorkspaceSync } from './store/workspace-sync'
import { AuthGate } from './accounts/AuthGate'
import { gateway } from './lib/gateway'
import { applySkin, storedSkin } from './lib/skins'
import { MaintenanceGate } from './maintenance/MaintenanceGate'
import { startAgentEmbedding } from './lib/agent-embedding'
import './styles.css'
import './motion.css'
import './skins.css'

class WorkspaceBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() { return this.state.failed ? <div className="boot-error"><h1>工作区暂时无法显示</h1><p>已保存的创作记录仍在，可以刷新后继续。</p><button onClick={() => location.reload()}>重新打开工作区</button></div> : this.props.children }
}

const root = createRoot(document.getElementById('root')!)
const buildEnv = (import.meta as ImportMeta & { env?: Record<string, string> }).env
const direct = buildEnv?.VITE_TIANGONG_DIRECT_ENTRY === '1'
const bridge = direct ? startAgentEmbedding({
  parentOrigin: buildEnv?.VITE_TIANGONG_PARENT_ORIGIN ?? '',
  isReady: isWorkspaceReady,
  persist: () => workspace.persistDrafts(),
}) : null
const saveDrafts = () => { if (direct) workspace.persistDrafts() }
window.addEventListener('pagehide', saveDrafts)
document.documentElement.dataset.theme = localStorage.getItem('drama-studio:theme') === 'dark' ? 'dark' : 'light'
applySkin(storedSkin())
function disconnected() { saveDrafts(); stopWorkspaceSync(); disconnectWorkspace() }
function authenticated() { disconnected(); startWorkspaceSync() }
root.render(<WorkspaceBoundary><MaintenanceGate><AuthGate direct={direct} onAuthenticated={authenticated} onLogout={disconnected}><App /></AuthGate></MaintenanceGate></WorkspaceBoundary>)
if (import.meta.hot) import.meta.hot.dispose(() => { saveDrafts(); bridge?.dispose(); window.removeEventListener('pagehide', saveDrafts); stopWorkspaceSync(); root.unmount(); gateway.stop() })
