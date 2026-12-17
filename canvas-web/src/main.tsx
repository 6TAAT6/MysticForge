import React from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'
import './mystic-canvas.css'
import { installAuth401Interceptor } from './auth/fetch401Interceptor'
import { GlobalClickFeedback } from './ui/GlobalClickFeedback'
import { AppErrorBoundary } from './ui/AppErrorBoundary'
import { BrowserZoomLock } from './runtime/BrowserZoomLock'
import { MantineRuntimeProvider } from './runtime/MantineRuntimeProvider'
import App from './App'

document.documentElement.setAttribute('data-mantine-color-scheme', 'dark')
installAuth401Interceptor()

const container = document.getElementById('root')
if (!container) throw new Error('Root container not found')
const root = createRoot(container)

root.render(
  <React.StrictMode>
    <BrowserZoomLock />
    <GlobalClickFeedback />
    <AppErrorBoundary>
      <MantineRuntimeProvider>
        <App />
      </MantineRuntimeProvider>
    </AppErrorBoundary>
  </React.StrictMode>,
)
