import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { FileAttachResult } from '../../../shared/src/gateway-contract.generated'
import { CAPABILITIES } from '../lib/capabilities'
import { Workspace, type WorkspaceApi, type WorkspaceProjects } from './workspace'

const attachment: FileAttachResult = { attached: true, uploaded: true, name: '原稿.md', path: '/workspace/uploads/原稿.md', ref_path: '/workspace/uploads/原稿.md', ref_text: '[文件：原稿.md](/workspace/uploads/原稿.md)' }
const command = { action: '调用', capability: CAPABILITIES.find(row => row.id === 'gm3-1')! }
function pending<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
function fixture(profile = 'account-a', options: { submit?: () => Promise<unknown>; upload?: () => Promise<FileAttachResult>; aliases?: Record<string, string> } = {}) {
  let selected: string | null = null
  const projects: WorkspaceProjects = { load: async () => {}, selected: () => selected, select: id => { selected = id }, owner: () => null, attach: async () => true }
  const api: WorkspaceApi = { profile, materials: async () => ({ project: null, sources: [] }), rpc: (async (method, params) => {
    if (method === 'session.list') return { sessions: [{ id: 'A' }, { id: 'B' }, { id: 'created' }] }
    if (method === 'session.active_list') return { sessions: [] }
    if (method === 'model.options') return { model: 'gpt-6', provider: 'primary', providers: [{ slug: 'primary', name: '创作模型', models: ['gpt-6'] }] }
    if (method === 'session.resume') {
      const id = options.aliases?.[String((params as { session_id: string }).session_id)] ?? String((params as { session_id: string }).session_id)
      return { session_id: `runtime-${id}`, stored_session_id: id, messages: [], message_count: 0, running: false, info: { model: 'gpt-6', provider: 'primary' } }
    }
    if (method === 'session.create') return { session_id: 'runtime-created', stored_session_id: 'created', messages: [], message_count: 0, info: { model: 'gpt-6', provider: 'primary' } }
    if (method === 'prompt.submit') return options.submit ? options.submit() : { status: 'streaming' }
    if (method === 'file.attach') return options.upload ? options.upload() : attachment
    if (method === 'subagent.list') return { subagents: [] }
    if (method === 'session.events.since') return { events: [] }
    throw new Error(`草稿测试不应调用 ${method}`)
  }) as WorkspaceApi['rpc'] }
  const workspace = new Workspace(api, projects, undefined, { browserDrafts: true })
  workspace.connection.set('open')
  return { workspace, api }
}
beforeEach(() => localStorage.clear())
afterEach(() => vi.restoreAllMocks())

it('刷新恢复最后会话及其他会话、项目中的文字、上传附件和能力命令', async () => {
  const { workspace } = fixture()
  await workspace.initialize()
  workspace.editComposer({ text: '未归项目的草稿' })
  workspace.newConversation('project-a')
  workspace.editComposer({ text: '甲项目草稿' })
  workspace.newConversation('project-b')
  workspace.editComposer({ text: '乙项目草稿' })
  await workspace.open('A')
  workspace.editComposer({ text: '甲会话草稿', attachments: [attachment], capabilityCommands: [command] })
  await workspace.open('B')
  workspace.editComposer({ text: '乙会话草稿' })
  const restored = fixture().workspace
  await restored.initialize()
  expect(restored.session.get().storedId).toBe('B')
  expect(restored.composer.get().text).toBe('乙会话草稿')
  await restored.open('A')
  expect(restored.composer.get()).toMatchObject({ text: '甲会话草稿', attachments: [attachment], capabilityCommands: [command], busy: false })
  restored.newConversation('project-a')
  expect(restored.composer.get().text).toBe('甲项目草稿')
  restored.newConversation('project-b')
  expect(restored.composer.get().text).toBe('乙项目草稿')
  restored.newConversation(null)
  expect(restored.composer.get().text).toBe('未归项目的草稿')
})

it('升级前写入的浏览器草稿照常恢复，内存键仍是 v2.4.0 维护快照所用的会话标识和项目键', async () => {
  const key = 'drama-studio:drafts:v1:"legacy"'
  localStorage.setItem(key, JSON.stringify({ version: 1, active: ['session', 'A'], drafts: [
    [['session', 'A'], { text: '旧版会话草稿', attachments: [attachment], capabilityCommands: [{ action: '调用', id: 'gm3-1' }] }],
    [['draft', 'project-a'], { text: '旧版项目草稿', attachments: [], capabilityCommands: [] }],
    [['draft', null], { text: '旧版未归项目草稿', attachments: [], capabilityCommands: [] }]] }))
  const { workspace } = fixture('legacy')
  await workspace.initialize()
  expect(workspace.session.get().storedId).toBe('A')
  expect(workspace.composer.get()).toMatchObject({ text: '旧版会话草稿', attachments: [attachment], capabilityCommands: [command] })
  const snapshot = workspace.maintenanceDraftSnapshot()
  expect(snapshot.selectedKey).toBe('A')
  expect(snapshot.drafts.map(row => [row.key, row.storedId, row.projectId, row.composer.text])).toEqual(expect.arrayContaining([
    ['A', 'A', null, '旧版会话草稿'], ['new:project-a', '', 'project-a', '旧版项目草稿'], ['new:recent', '', null, '旧版未归项目草稿']]))
  workspace.newConversation('project-a')
  expect(workspace.composer.get().text).toBe('旧版项目草稿')
  workspace.editComposer({ text: '升级后改写' })
  const saved = JSON.parse(localStorage.getItem(key)!)
  expect(saved.active).toEqual(['draft', 'project-a'])
  expect(saved.drafts).toEqual(expect.arrayContaining([[['draft', 'project-a'], { text: '升级后改写', attachments: [], capabilityCommands: [] }],
    [['session', 'A'], { text: '旧版会话草稿', attachments: [attachment], capabilityCommands: [{ action: '调用', id: 'gm3-1' }] }]]))
})

it('未初始化退出不覆盖已有草稿，重置后按实际账号恢复且不串号', async () => {
  const { workspace, api } = fixture()
  await workspace.initialize()
  workspace.editComposer({ text: '甲账号的草稿', capabilityCommands: [command] })
  const untouched = fixture().workspace
  expect(untouched.persistDrafts()).toBe(true)
  untouched.reset()
  api.profile = ''
  workspace.reset()
  expect(workspace.composer.get().text).toBe('')
  api.profile = 'account-b'
  await workspace.initialize()
  expect(workspace.composer.get().text).toBe('')
  workspace.editComposer({ text: '乙账号的草稿' })
  workspace.reset()
  api.profile = 'account-a'
  await workspace.initialize()
  expect(workspace.composer.get()).toMatchObject({ text: '甲账号的草稿', capabilityCommands: [command] })
  const accountB = fixture('account-b').workspace
  await accountB.initialize()
  expect(accountB.composer.get().text).toBe('乙账号的草稿')
})

it('新会话创建后提交失败仍恢复原稿，确认提交成功后刷新不复活', async () => {
  const { workspace } = fixture('submission', { submit: async () => { throw new Error('连接中断') } })
  await workspace.initialize()
  workspace.newConversation('project-a')
  workspace.editComposer({ text: '尚未确认提交的原稿', capabilityCommands: [command] })
  await workspace.send()
  expect(workspace.session.get().storedId).toBe('created')
  const restored = fixture('submission').workspace
  await restored.initialize()
  expect(restored.session.get().storedId).toBe('created')
  expect(restored.composer.get()).toMatchObject({ text: '尚未确认提交的原稿', capabilityCommands: [command] })
  await restored.send()
  expect(restored.composer.get().text).toBe('')
  const sent = fixture('submission').workspace
  await sent.initialize()
  expect(sent.composer.get()).toMatchObject({ text: '', attachments: [], capabilityCommands: [] })
  sent.newConversation('project-a')
  expect(sent.composer.get().text).toBe('')
})

it('返回保存拒绝进行中的上传和提交，上传完成后的附件能恢复', async () => {
  const upload = pending<FileAttachResult>(), submission = pending<unknown>()
  const { workspace } = fixture('busy', { upload: () => upload.promise, submit: () => submission.promise })
  await workspace.initialize()
  workspace.editComposer({ text: '上传中的原稿' })
  const attaching = workspace.attach([new File(['原稿正文'], '原稿.md', { type: 'text/markdown' })])
  expect(workspace.persistDrafts()).toBe(false)
  upload.resolve(attachment)
  await attaching
  expect(workspace.persistDrafts()).toBe(true)
  const restored = fixture('busy').workspace
  await restored.initialize()
  expect(restored.composer.get().attachments).toEqual([attachment])
  const sending = workspace.send()
  expect(workspace.persistDrafts()).toBe(false)
  submission.resolve({ status: 'streaming' })
  await sending
  expect(workspace.persistDrafts()).toBe(true)
  const sent = fixture('busy').workspace
  await sent.initialize()
  expect(sent.composer.get()).toMatchObject({ text: '', attachments: [], capabilityCommands: [] })
})

it('浏览器无法保存时返回失败并保留当前正文，恢复存储后可重试', async () => {
  const { workspace } = fixture('quota')
  await workspace.initialize()
  workspace.editComposer({ text: '存储失败前的内容' })
  const save = Storage.prototype.setItem
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key.includes('drafts')) throw new DOMException('容量不足', 'QuotaExceededError')
    return save.call(this, key, value)
  })
  workspace.editComposer({ text: '必须保留的新内容' })
  expect(workspace.persistDrafts()).toBe(false)
  expect(workspace.composer.get().text).toBe('必须保留的新内容')
  vi.restoreAllMocks()
  expect(workspace.persistDrafts()).toBe(true)
  const restored = fixture('quota').workspace
  await restored.initialize()
  expect(restored.composer.get().text).toBe('必须保留的新内容')
})

it('会话压缩更换标识后迁移草稿，删除会话和成功发送不会复活旧标识的草稿', async () => {
  const aliases: Record<string, string> = {}
  const { workspace } = fixture('aliases', { aliases })
  await workspace.initialize()
  await workspace.open('A')
  workspace.editComposer({ text: '压缩前的草稿' })
  aliases.A = 'A2'
  await workspace.open('A', { background: true })
  expect(workspace.composer.get().text).toBe('压缩前的草稿')
  await workspace.send()
  const restored = fixture('aliases', { aliases }).workspace
  await restored.open('A')
  expect(restored.composer.get().text).toBe('')
  restored.editComposer({ text: '删除前草稿' })
  restored.forgetConversation('A2')
  const deleted = fixture('aliases', { aliases }).workspace
  await deleted.open('A')
  expect(deleted.composer.get().text).toBe('')
})

it('刷新自动回到最后未发送的项目草稿，单独能力命令也保留，只有空白的文字不算草稿', async () => {
  const { workspace } = fixture('active-project')
  await workspace.initialize()
  workspace.newConversation('project-a')
  workspace.editComposer({ text: '  \n', capabilityCommands: [command] })
  const restored = fixture('active-project').workspace
  await restored.initialize()
  expect(restored.projects?.selected()).toBe('project-a')
  expect(restored.composer.get()).toMatchObject({ text: '  \n', capabilityCommands: [command] })
  restored.editComposer({ text: '' })
  const commandOnly = fixture('active-project').workspace
  await commandOnly.initialize()
  expect(commandOnly.composer.get()).toMatchObject({ text: '', capabilityCommands: [command] })
  commandOnly.editComposer({ text: ' \n ', capabilityCommands: [] })
  const blank = fixture('active-project').workspace
  await blank.initialize()
  expect(blank.composer.get()).toMatchObject({ text: '', capabilityCommands: [] })
  const signedOut = fixture('blank-exit').workspace
  signedOut.editComposer({ text: '   ' })
  expect(signedOut.persistDrafts()).toBe(true)
})

it('认证清除后旧账号仍有未写入浏览器的草稿时，返回握手先重试写入，写不进去就不放行', async () => {
  const { workspace, api } = fixture('pending-exit')
  await workspace.initialize()
  workspace.editComposer({ text: '认证清除前已保存的内容' })
  const set = Storage.prototype.setItem
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key.includes('drafts')) throw new DOMException('容量不足', 'QuotaExceededError')
    return set.call(this, key, value)
  })
  workspace.editComposer({ text: '尚未写入的新输入' })
  api.profile = ''
  workspace.reset()
  expect(workspace.composer.get().text).toBe('')
  expect(workspace.persistDrafts()).toBe(false)
  vi.restoreAllMocks()
  expect(workspace.persistDrafts()).toBe(true)
  const restored = fixture('pending-exit').workspace
  await restored.initialize()
  expect(restored.composer.get().text).toBe('尚未写入的新输入')
  api.profile = 'pending-exit'
  await workspace.initialize()
  expect(workspace.composer.get().text).toBe('尚未写入的新输入')
})

it('认证清除时旧草稿记录没读出来，返回握手不覆盖原记录也不放行，重新认证后合并保存', async () => {
  const { workspace, api } = fixture('pending-unread')
  await workspace.initialize()
  workspace.newConversation('project-a')
  workspace.editComposer({ text: '已保存的甲项目草稿' })
  const key = 'drama-studio:drafts:v1:"pending-unread"', original = localStorage.getItem(key)
  api.profile = ''; workspace.reset()
  const get = Storage.prototype.getItem
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
    if (key.includes('drafts')) throw new DOMException('暂时不可读', 'SecurityError')
    return get.call(this, key)
  })
  api.profile = 'pending-unread'; await workspace.initialize()
  workspace.newConversation(null)
  workspace.editComposer({ text: '读不出旧记录时的新输入' })
  api.profile = ''; workspace.reset()
  vi.restoreAllMocks()
  expect(workspace.persistDrafts()).toBe(false)
  expect(localStorage.getItem(key)).toBe(original)
  api.profile = 'pending-unread'; await workspace.initialize()
  expect(workspace.persistDrafts()).toBe(true)
  const restored = fixture('pending-unread').workspace
  await restored.initialize()
  restored.newConversation('project-a')
  expect(restored.composer.get().text).toBe('已保存的甲项目草稿')
  restored.newConversation(null)
  expect(restored.composer.get().text).toBe('读不出旧记录时的新输入')
})

it('损坏的草稿记录不覆盖原始数据，也不会被当成已保存而允许退出', async () => {
  const { workspace } = fixture('corrupt')
  await workspace.initialize()
  workspace.editComposer({ text: '原始草稿' })
  const key = Object.keys(localStorage).find(key => key.includes('drafts'))!
  const invalid = '{"version":1,"active":["draft",null],"drafts":[[["draft",null],{"text":"损坏的附件草稿","attachments":[{"attached":true}],"capabilityCommands":[]}]]}'
  localStorage.setItem(key, invalid)
  const restored = fixture('corrupt').workspace
  await restored.initialize()
  restored.editComposer({ text: '仍留在页面上的新内容' })
  expect(restored.persistDrafts()).toBe(false)
  expect(restored.composer.get().text).toBe('仍留在页面上的新内容')
  expect(localStorage.getItem(key)).toBe(invalid)
})

it('读取存储暂时失败后重试保存恢复旧项目草稿，同时保留本页新输入', async () => {
  const { workspace } = fixture('read-retry')
  await workspace.initialize()
  workspace.newConversation('project-a')
  workspace.editComposer({ text: '保留甲项目草稿' })
  workspace.newConversation(null)
  const get = Storage.prototype.getItem
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
    if (key.includes('drafts')) throw new DOMException('暂时不可读', 'SecurityError')
    return get.call(this, key)
  })
  const restored = fixture('read-retry').workspace
  await restored.initialize()
  restored.editComposer({ text: '读取失败期间的新输入' })
  expect(restored.persistDrafts()).toBe(false)
  vi.restoreAllMocks()
  expect(restored.persistDrafts()).toBe(true)
  restored.newConversation('project-a')
  expect(restored.composer.get().text).toBe('保留甲项目草稿')
  restored.newConversation(null)
  expect(restored.composer.get().text).toBe('读取失败期间的新输入')
})

it('存储失败时自动重新认证保留旧账号内存草稿，新账号看不到且成功提交的内容不复活', async () => {
  const { workspace, api } = fixture('recover-a')
  await workspace.initialize()
  await workspace.open('A')
  workspace.editComposer({ text: '即将提交的内容' })
  const set = Storage.prototype.setItem
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key.includes('drafts')) throw new DOMException('容量不足', 'QuotaExceededError')
    return set.call(this, key, value)
  })
  await workspace.send()
  workspace.newConversation('project-a')
  workspace.editComposer({ text: '尚未落盘的新输入', attachments: [attachment], capabilityCommands: [command] })
  expect(workspace.persistDrafts()).toBe(false)
  api.profile = ''
  workspace.reset()
  expect(workspace.composer.get().text).toBe('')
  api.profile = 'recover-b'
  await workspace.initialize()
  expect(workspace.composer.get().text).toBe('')
  workspace.reset()
  api.profile = 'recover-a'
  await workspace.initialize()
  expect(workspace.projects?.selected()).toBe('project-a')
  expect(workspace.composer.get()).toMatchObject({ text: '尚未落盘的新输入', attachments: [attachment], capabilityCommands: [command] })
  vi.restoreAllMocks()
  expect(workspace.persistDrafts()).toBe(true)
  await workspace.open('A')
  expect(workspace.composer.get().text).toBe('')
})

it('连续认证重置夹杂存储读取失败时，仍保留完整内存快照中的已删除会话清除结果', async () => {
  const { workspace, api } = fixture('repeated-reset')
  await workspace.initialize()
  await workspace.open('A')
  workspace.editComposer({ text: '删除会话后不能复活' })
  const set = Storage.prototype.setItem, get = Storage.prototype.getItem
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key.includes('drafts')) throw new DOMException('容量不足', 'QuotaExceededError')
    return set.call(this, key, value)
  })
  workspace.forgetConversation('A')
  workspace.newConversation('project-a')
  workspace.editComposer({ text: '另一份未发送稿' })
  api.profile = ''; workspace.reset()
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
    if (key.includes('drafts')) throw new DOMException('暂时不可读', 'SecurityError')
    return get.call(this, key)
  })
  api.profile = 'repeated-reset'; await workspace.initialize()
  expect(workspace.composer.get().text).toBe('另一份未发送稿')
  api.profile = ''; workspace.reset()
  vi.restoreAllMocks()
  api.profile = 'repeated-reset'; await workspace.initialize()
  expect(workspace.composer.get().text).toBe('另一份未发送稿')
  await workspace.open('A')
  expect(workspace.composer.get().text).toBe('')
})
