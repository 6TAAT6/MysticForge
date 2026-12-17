import { afterEach, expect, test, vi } from 'vitest'
import { atom } from 'nanostores'

vi.mock('../accounts/api', () => ({ $currentUser: atom({ id: 'copy-user', role: 'employee' }) }))
// v2.4.0 的同步会订阅 studio.models.changed 事件，桩需提供 onAny 及其退订函数。
vi.mock('../lib/gateway', () => ({ gateway: { connectionState: 'open', onAny: vi.fn(() => () => {}) } }))
vi.mock('../lib/workspace-update', () => ({ $updateAvailable: atom(false), checkWorkspaceUpdate: vi.fn(async () => false) }))
vi.mock('../employee-access/api', () => ({ loadEmployeeConversations: vi.fn(), resetEmployeeConversations: vi.fn() }))
vi.mock('./workspace', () => ({
  connectWorkspace: vi.fn(async () => {}),
  workspace: {
    connection: atom('open'), preparing: atom(false), composer: atom({ busy: false }),
    navigation: atom({ loading: false, error: '模型目录读取失败' }), models: atom({ providers: [] }),
    synchronize: vi.fn(async () => {}), refreshModels: vi.fn(async () => {}),
  },
}))

import { gateway } from '../lib/gateway'
import { workspace } from './workspace'
import { startWorkspaceSync, stopWorkspaceSync } from './workspace-sync'
afterEach(() => { stopWorkspaceSync(); vi.useRealTimers(); vi.restoreAllMocks() })

test('首次模型目录失败后，历史刷新不能误报就绪；真正恢复模型后才开放父页', async () => {
  vi.useFakeTimers()
  const ready = vi.fn()
  window.addEventListener('studio:workspace-ready', ready)
  try {
    startWorkspaceSync()
    await vi.advanceTimersByTimeAsync(0)
    expect(ready).not.toHaveBeenCalled()
    vi.mocked(workspace.synchronize).mockImplementation(async () => { workspace.navigation.set({ sessions: [], loading: false, error: '' }) })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(ready).not.toHaveBeenCalled()
    vi.mocked(workspace.synchronize).mockImplementation(async () => {
      workspace.models.set({ providers: [{ slug: 'copy-models', name: '副本模型', models: ['configured-model'] }] })
    })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(ready).toHaveBeenCalledOnce()
  } finally { window.removeEventListener('studio:workspace-ready', ready) }
})

test('模型目录变更事件刷新出可用模型后立即开放父页，不等下一次轮询', async () => {
  vi.useFakeTimers()
  const ready = vi.fn()
  window.addEventListener('studio:workspace-ready', ready)
  try {
    workspace.navigation.set({ sessions: [], loading: false, error: '' })
    workspace.models.set({ providers: [] })
    vi.mocked(workspace.synchronize).mockImplementation(async () => {})
    vi.mocked(workspace.refreshModels).mockImplementation(async () => {
      workspace.models.set({ providers: [{ slug: 'copy-models', name: '副本模型', models: ['configured-model'] }] })
    })
    startWorkspaceSync()
    await vi.advanceTimersByTimeAsync(0)
    expect(ready).not.toHaveBeenCalled()
    const onModels = vi.mocked(gateway.onAny).mock.calls.at(-1)![0] as (event: { type: string }) => void
    onModels({ type: 'studio.models.changed' })
    await vi.advanceTimersByTimeAsync(0)
    expect(ready).toHaveBeenCalledOnce()
  } finally { window.removeEventListener('studio:workspace-ready', ready) }
})
