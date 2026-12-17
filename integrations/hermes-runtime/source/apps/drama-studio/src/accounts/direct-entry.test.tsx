import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { AuthGate } from './AuthGate'
import { AccountsSettings } from './AccountsSettings'
import { $currentUser, clearAuthentication, studioRequest, type StudioUser } from './api'

const user: StudioUser = { id: 'copy-writer', username: 'copy-writer', display_name: '工作台创作者', role: 'employee', enabled: true, created_at: '2026-10-23', profile: 'copy-profile' }
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
afterEach(() => { cleanup(); clearAuthentication(); vi.unstubAllGlobals() })

test('独立副本自动建立正常会话，后续写入携带CSRF，不显示登录表单', async () => {
  const authenticated = vi.fn()
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/studio/auth/direct-entry') return json({ user, csrfToken: 'copy-csrf' })
    expect(new Headers(init?.headers).get('X-Studio-CSRF')).toBe('copy-csrf')
    return json({ ok: true })
  })
  vi.stubGlobal('fetch', fetcher)
  render(<AuthGate direct onAuthenticated={authenticated}><div>完整创作工作区</div></AuthGate>)
  await screen.findByText('完整创作工作区')
  await waitFor(() => expect(authenticated).toHaveBeenCalledWith(user))
  expect(screen.queryByLabelText('账号')).toBeNull()
  await studioRequest('/fixture-write', 'POST', {})
  expect(fetcher.mock.calls[0][0]).toBe('/studio/auth/direct-entry')
})

test('免登录入口失败可重试，服务错误不会落入账号密码页面', async () => {
  let fail = true
  vi.stubGlobal('fetch', async () => fail ? json({ error: '暂时无法连接服务，请稍后重试。' }, 503) : json({ user, csrfToken: 'copy-csrf' }))
  render(<AuthGate direct><div>完整创作工作区</div></AuthGate>)
  await screen.findByRole('alert')
  expect(screen.queryByLabelText('密码')).toBeNull()
  fail = false
  fireEvent.click(screen.getByRole('button', { name: '重新连接' }))
  await screen.findByText('完整创作工作区')
})

test('副本会话失效后重新建立会话并重新连接工作区', async () => {
  const authenticated = vi.fn(), disconnected = vi.fn()
  const fetcher = vi.fn(async () => json({ user, csrfToken: 'copy-csrf' }))
  vi.stubGlobal('fetch', fetcher)
  render(<AuthGate direct onAuthenticated={authenticated} onLogout={disconnected}><div>完整创作工作区</div></AuthGate>)
  await screen.findByText('完整创作工作区')
  await act(async () => { window.dispatchEvent(new Event('studio:auth-expired')) })
  await waitFor(() => expect(authenticated).toHaveBeenCalledTimes(2))
  expect(disconnected).toHaveBeenCalledTimes(1)
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(screen.queryByLabelText('账号')).toBeNull()
})

test('免登录账号的系统设置不提供退出登录和修改密码，普通账号照旧', () => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', '') }
  $currentUser.set({ ...user, workbench_direct: true })
  const direct = render(<AccountsSettings onClose={() => {}} />)
  expect(screen.getByRole('heading', { name: '个人账号' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: '退出登录' })).toBeNull()
  expect(screen.queryByRole('heading', { name: '修改密码' })).toBeNull()
  expect(screen.queryByLabelText('当前密码')).toBeNull()
  direct.unmount()
  $currentUser.set(user)
  render(<AccountsSettings onClose={() => {}} />)
  expect(screen.getByRole('button', { name: '退出登录' })).toBeTruthy()
  expect(screen.getByRole('heading', { name: '修改密码' })).toBeTruthy()
})
