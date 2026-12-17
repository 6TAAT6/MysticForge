import { atom } from 'nanostores'
import type { FileAttachResult } from '../../../shared/src/gateway-contract.generated'
import { CAPABILITIES, type CapabilityCommand } from '../lib/capabilities'

export type DraftScope = readonly ['session', string] | readonly ['draft', string | null]
export interface ComposerDraft { text: string; attachments: FileAttachResult[]; capabilityCommands?: CapabilityCommand[] }
export interface DraftSnapshot { active: DraftScope | null; drafts: Map<string, ComposerDraft> }
export const draftScopeKey = (scope: DraftScope) => JSON.stringify(scope)
// 与 v2.4.0 的维护草稿判断一致：只有空白的文字不算草稿，不落盘，也不阻止返回工作台。
export const hasDraftContent = (draft: ComposerDraft) => Boolean(draft.text.trim() || draft.attachments.length || draft.capabilityCommands?.length)

const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const identifier = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f]/.test(value)
function parseScope(value: unknown): DraftScope | undefined {
  if (!Array.isArray(value) || value.length !== 2) return
  if (value[0] === 'session' && identifier(value[1])) return ['session', value[1]]
  if (value[0] === 'draft' && (value[1] === null || identifier(value[1]))) return ['draft', value[1]]
}

function parseDraft(value: unknown): ComposerDraft | undefined {
  if (!record(value) || typeof value.text !== 'string' || !Array.isArray(value.attachments) || !Array.isArray(value.capabilityCommands)) return
  const attachments: FileAttachResult[] = []
  for (const item of value.attachments) {
    if (!record(item) || item.attached !== true || typeof item.uploaded !== 'boolean'
      || ['name', 'path', 'ref_path', 'ref_text'].some(key => typeof item[key] !== 'string' || !item[key])) return
    attachments.push({ attached: true, uploaded: item.uploaded, name: item.name as string, path: item.path as string,
      ref_path: item.ref_path as string, ref_text: item.ref_text as string })
  }
  const commands: CapabilityCommand[] = []
  for (const item of value.capabilityCommands) {
    if (!record(item) || typeof item.action !== 'string' || !['调用', '启用', '使用', '停用', '确认切换为'].includes(item.action)) return
    const capability = CAPABILITIES.find(row => row.id === item.id)
    if (!capability) return
    commands.push({ action: item.action, capability })
  }
  return { text: value.text, attachments, capabilityCommands: commands }
}

/** 只保存未发送的内容和已上传附件引用，不保存文件正文、账号凭据或运行状态。 */
export class SessionDraftStore {
  readonly error = atom('')
  private key(profile: string) { return `drama-studio:drafts:v1:${JSON.stringify(profile)}` }
  clearErrors() { this.error.set('') }

  read(profile: string): DraftSnapshot | null {
    try {
      if (!identifier(profile)) throw new Error('草稿账号尚未确认')
      const raw = localStorage.getItem(this.key(profile))
      if (raw === null) { this.error.set(''); return { active: null, drafts: new Map() } }
      const value: unknown = JSON.parse(raw)
      if (!record(value) || value.version !== 1 || !Array.isArray(value.drafts)) throw new Error('草稿格式无效')
      const active = value.active === null ? null : parseScope(value.active)
      if (active === undefined) throw new Error('草稿归属无效')
      const drafts = new Map<string, ComposerDraft>()
      for (const item of value.drafts) {
        if (!Array.isArray(item) || item.length !== 2) throw new Error('草稿条目无效')
        const scope = parseScope(item[0]), draft = parseDraft(item[1])
        if (!scope || !draft || drafts.has(draftScopeKey(scope))) throw new Error('草稿条目无效')
        drafts.set(draftScopeKey(scope), draft)
      }
      this.error.set('')
      return { active, drafts }
    } catch {
      this.error.set('未能读取此账号的浏览器草稿。为保护已有内容，暂不覆盖草稿记录，请保留当前页面后重试。')
      return null
    }
  }

  save(profile: string, snapshot: DraftSnapshot): boolean {
    try {
      if (!identifier(profile) || snapshot.active !== null && !parseScope(snapshot.active)) throw new Error('草稿归属无效')
      const drafts: unknown[] = []
      for (const [key, draft] of snapshot.drafts) {
        const scope = parseScope(JSON.parse(key))
        const content = { text: draft.text, attachments: draft.attachments,
          capabilityCommands: (draft.capabilityCommands ?? []).map(item => ({ action: item.action, id: item.capability.id })) }
        if (!scope || !parseDraft(content)) throw new Error('草稿内容无效')
        if (hasDraftContent(draft)) drafts.push([scope, content])
      }
      localStorage.setItem(this.key(profile), JSON.stringify({ version: 1, active: snapshot.active, drafts }))
      this.error.set('')
      return true
    } catch {
      this.error.set('未发送内容尚未保存到此浏览器。请保留当前页面，检查浏览器存储后重试返回。')
      return false
    }
  }
}
