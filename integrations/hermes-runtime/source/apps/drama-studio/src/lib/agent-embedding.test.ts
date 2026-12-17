import { afterEach, expect, test, vi } from 'vitest'
import { startAgentEmbedding } from './agent-embedding'

let dispose = () => {}
afterEach(() => { dispose(); vi.restoreAllMocks() })

test('只有真实工作区就绪才通知父页，且指定精确来源', () => {
  const parent = { postMessage: vi.fn() } as unknown as Window
  let ready = false
  const bridge = startAgentEmbedding({ parent, parentOrigin: 'http://192.168.10.52:18076', isReady: () => ready, persist: () => true })
  dispose = bridge.dispose
  bridge.announceReady()
  expect(parent.postMessage).not.toHaveBeenCalled()
  ready = true; bridge.announceReady()
  expect(parent.postMessage).toHaveBeenCalledWith({ type: 'tiangong-agent-ready' }, 'http://192.168.10.52:18076')
})

test('拒绝外部窗口及异常消息，保存成功后才确认退出，异常明确失败', () => {
  const parent = { postMessage: vi.fn() } as unknown as Window
  const persist = vi.fn(() => true)
  const bridge = startAgentEmbedding({ parent, parentOrigin: 'http://192.168.10.52:18076', isReady: () => true, persist })
  dispose = bridge.dispose
  const send = (data: unknown, origin = 'http://192.168.10.52:18076', source = parent) => window.dispatchEvent(new MessageEvent('message', { source, origin, data }))
  const request = { type: 'tiangong-agent-prepare-exit', requestId: 'exit-1' }
  send(request, 'https://other.invalid'); send(request, undefined, window); send({ ...request, extra: 1 }); send({ ...request, requestId: '' })
  expect(persist).not.toHaveBeenCalled()
  send(request)
  expect(parent.postMessage).toHaveBeenLastCalledWith({ type: 'tiangong-agent-exit-result', requestId: 'exit-1', ok: true }, 'http://192.168.10.52:18076')
  persist.mockImplementation(() => { throw new Error('存储不足') })
  send({ ...request, requestId: 'exit-2' })
  expect(parent.postMessage).toHaveBeenLastCalledWith({ type: 'tiangong-agent-exit-result', requestId: 'exit-2', ok: false }, 'http://192.168.10.52:18076')
})
