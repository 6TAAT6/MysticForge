import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { AuthGate } from './accounts/AuthGate'
import './styles.css'
import './motion.css'
import './preview.css'

function FrontendPreview() {
  const [view, setView] = useState<'login' | 'workspace'>('login')
  return <>
    <aside className="frontend-preview-bar" aria-label="独立前端预览">
      <span><strong>独立副本 · 前端预览</strong><small>仅查看界面，无需正式账号；创作服务尚未连接。</small></span>
      <nav aria-label="预览页面">
        <button type="button" aria-pressed={view === 'login'} onClick={() => setView('login')}>登录界面</button>
        <button type="button" aria-pressed={view === 'workspace'} onClick={() => setView('workspace')}>工作区界面</button>
      </nav>
    </aside>
    <div className="frontend-preview-content">
      {view === 'login' ? <div inert><AuthGate><></></AuthGate></div> : <App />}
    </div>
  </>
}

document.documentElement.dataset.theme = 'light'
createRoot(document.getElementById('root')!).render(<FrontendPreview />)
