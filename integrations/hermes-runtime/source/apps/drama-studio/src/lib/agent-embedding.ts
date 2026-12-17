interface EmbeddingOptions {
  parent?: Window
  parentOrigin: string
  isReady: () => boolean
  persist: () => boolean
}

/** 只与指定的工作台窗口通信；保存失败时不让父页卸载当前输入。 */
export function startAgentEmbedding({ parent = window.parent, parentOrigin, isReady, persist }: EmbeddingOptions) {
  const validOrigin = (() => {
    try { const url = new URL(parentOrigin); return ['http:', 'https:'].includes(url.protocol) && url.origin === parentOrigin }
    catch { return false }
  })()
  const enabled = validOrigin && parent !== window
  const post = (data: unknown) => { if (enabled) parent.postMessage(data, parentOrigin) }
  const receive = (event: MessageEvent) => {
    if (!enabled || event.source !== parent || event.origin !== parentOrigin) return
    const data = event.data
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 2
      || data.type !== 'tiangong-agent-prepare-exit' || typeof data.requestId !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(data.requestId)) return
    let ok = false
    try { ok = persist() === true } catch { /* 保留原页面，由父页展示重试入口。 */ }
    post({ type: 'tiangong-agent-exit-result', requestId: data.requestId, ok })
  }
  const announceReady = () => { if (isReady()) post({ type: 'tiangong-agent-ready' }) }
  window.addEventListener('message', receive)
  window.addEventListener('studio:workspace-ready', announceReady)
  return { announceReady, dispose() { window.removeEventListener('message', receive); window.removeEventListener('studio:workspace-ready', announceReady) } }
}
