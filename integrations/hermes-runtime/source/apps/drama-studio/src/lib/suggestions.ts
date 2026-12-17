import type { Conversation } from './transcript'
import { conversationSelection } from './capabilities'
import { scriptSuggestions } from './script-suggestions'

export interface NextStepSuggestion { label: string; prompt: string; recommended?: boolean }
export interface SuggestionMessage { text: string; suggestions: NextStepSuggestion[] }
export interface AvailableSuggestions { entryId: string; suggestions: NextStepSuggestion[] }

const MARKER = 'studio-suggestions'

function uniqueSuggestions(values: unknown[]): NextStepSuggestion[] {
  const result: NextStepSuggestion[] = []
  for (const item of values) {
    if (!item || typeof item !== 'object' || !('label' in item) || !('prompt' in item)
      || typeof item.label !== 'string' || typeof item.prompt !== 'string') continue
    const label = item.label.trim(), prompt = item.prompt.trim()
    if (!label || label.length > 40 || /[\r\n]/.test(label) || !prompt || prompt.length > 1200) continue
    if (result.some(row => row.prompt === prompt || row.label === label)) continue
    result.push({ label, prompt, ...('recommended' in item && item.recommended === true && !result.some(row => row.recommended) ? { recommended: true } : {}) })
    if (result.length === 5) break
  }
  return result
}

/** 引用和代码只作为正文展示，不从中推导待发送的选择。 */
function suggestionProse(text: string): string {
  const lines: string[] = []
  let fence = ''
  let historicalLevel = 0
  for (const line of text.split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = ''
      continue
    }
    if (marker) { fence = marker[1]; continue }
    const heading = /^\s*(#{1,6})\s+(.+)$/.exec(line)
    if (historicalLevel && heading && heading[1].length <= historicalLevel) historicalLevel = 0
    if (heading && /^(?:历史|回顾|此前|之前|旧方案|旧方向|示例|引用)/.test(heading[2])) historicalLevel = heading[1].length
    if (historicalLevel) continue
    if (/^\s*>/.test(line) || /^\s*(?:#{1,6}\s*)?(?:此前|之前|当时|曾经|历史|上次|引用|示例)/.test(line)) continue
    lines.push(line)
  }
  return lines.join('\n').replace(/\*\*/g, '')
}

function offeredPlans(text: string): NextStepSuggestion[] {
  const prose = suggestionProse(text)
  const questions = prose.split(/[。！？\n]/).filter(line =>
    (/(?:请选择|请(?:直接)?(?:选择|确认是否采用)|可以(?:直接)?选择|或选择|停在方案选择|等待.{0,12}选择|可直接指示切换)/.test(line)
      || /(?:请|可以)(?:直接)?回复/.test(line) && /(?:方向|方案)\s*[一二三四五1-5A-E]|\b[A-E]\b/.test(line))
    && !/^\s*[“「"]/.test(line)
    && !/(?:此前|之前|当时|曾经|历史|上次).{0,20}(?:说|回复|要求|选择)/.test(line))
  if (!questions.length) return []
  interface Plan { selector: string; display: string; label: string; order: number; recommended: boolean }
  const numbers = '一二三四五'
  const identity = (kind: string, code: string) => {
    const normalized = numbers[Number(code) - 1] || code
    const letter = /^[A-E]$/.test(normalized)
    return { key: kind + normalized, selector: kind + (letter ? ' ' : '') + normalized,
      display: kind === '方案' && letter ? ` ${normalized}` : kind + normalized,
      order: letter ? normalized.charCodeAt(0) - 65 : numbers.indexOf(normalized) }
  }
  const references = (value: string) => [...value.matchAll(/(方向|方案)\s*([一二三四五1-5A-E])/g)]
    .map(match => identity(match[1], match[2]))
  const resolved = new Set(prose.split(/[。；;，\n]/).flatMap(line =>
    /(?:已(?:经)?(?:选择|选定|采用|拒绝|取消|放弃)|不再采用)/.test(line) ? references(line).map(row => row.key) : []))
  const titles = new Map<string, Plan>()
  const addTitle = (kind: string, code: string, raw: string) => {
    const selected = identity(kind, code)
    if (resolved.has(selected.key) || titles.has(selected.key)) return
    const cleaned = raw.replace(/[【（(](?:重点)?(?:推荐|优先)[】）)]/g, '').trim()
    const label = /^【([^】]+)】/.exec(cleaned)?.[1] ?? cleaned
    if (label) titles.set(selected.key, { ...selected, label, recommended: /推荐|优先/.test(raw) })
  }
  for (const line of prose.split(/\r?\n/)) {
    const heading = line.replace(/^\s*(?:#{1,6}\s*|[-*+]\s+|[1-5][.、)）]\s+)?/, '')
    const before = /^(方向|方案)\s*([一二三四五1-5A-E])[．.、:：)）｜|]\s*(.{1,80})$/.exec(heading)
    const after = /^(.{1,80}?)[（(](方向|方案)\s*([一二三四五1-5A-E])[）)](?:[【（(]推荐[】）)])?$/.exec(heading)
    const letter = /^([A-E])[．.、:：)）｜|]\s*(.{1,80})$/.exec(heading)
    if (before) addTitle(before[1], before[2], before[3])
    else if (after) addTitle(after[2], after[3], after[1])
    else if (letter) addTitle('方案', letter[1], letter[2])
  }
  // 仅从明确待选的当前句补充短标题；完整正文中的正式标题优先。
  for (const line of questions) {
    for (const match of line.matchAll(/[【「](方向|方案)\s*([一二三四五1-5A-E])[：:]\s*([^】」\n]{1,80})[】」]/g)) {
      addTitle(match[1], match[2], match[3])
    }
    for (const match of line.matchAll(/([^，。；;：:、【】（）()\n]{1,40})[（(](方向|方案)\s*([一二三四五1-5A-E])[）)]/g)) {
      const title = match[1].trim().replace(/^(?:(?:若|如果)?更?倾向于?|或(?:者)?(?:选择|采用)?|还是)\s*/, '')
      addTitle(match[2], match[3], title)
    }
  }
  for (const match of prose.matchAll(/(?:推荐|优先)(?:采用|选择)?[【（(\s]*(方向|方案)\s*([一二三四五1-5A-E])/g)) {
    const title = titles.get(identity(match[1], match[2]).key)
    if (title) title.recommended = true
  }
  const requested = new Map(questions.flatMap(line => references(line)).map(row => [row.key, row]))
  for (const line of questions) for (const match of line.matchAll(/\b([A-E])\b/g)) {
    const selected = identity('方案', match[1])
    if (!titles.has(selected.key)) titles.set(selected.key, { ...selected, label: '', recommended: false })
    requested.set(selected.key, selected)
  }
  const offered = [...titles.entries()].filter(([key]) => !resolved.has(key) && (requested.size < 2 || requested.has(key)))
    .map(([, title]) => title).sort((a, b) => a.order - b.order)
  if (offered.length < 2 || offered.length > 5) return []
  return uniqueSuggestions(offered.map(title => ({
    label: `选择${title.display}${title.label ? ` · ${title.label}` : ''}`.slice(0, 30),
    prompt: `我选择你刚才提供的${title.selector}${title.label ? `（${title.label}）` : ''}。`,
    ...(title.recommended ? { recommended: true } : {})
  })))
}

function parseSuggestions(source: string): NextStepSuggestion[] {
  if (source.length > 10000) return []
  let values: unknown
  const normalized = source.trim().replace(/^json[ \t]*\r?\n/i, '')
    .replace(/("(?:\\.|[^"\\])*")|,\s*([}\]])/g, (_match, quoted: string | undefined, closing: string) => quoted ?? closing)
  try { values = JSON.parse(normalized) } catch { return [] }
  if (values && typeof values === 'object') {
    for (const key of ['suggestions', 'options', 'items']) {
      if (key in values) { values = values[key as keyof typeof values]; break }
    }
  }
  return Array.isArray(values) ? uniqueSuggestions(values) : []
}

/** 只解析约定的展示片段，正文和原始记录不回写；普通代码块保持原样。 */
export function splitSuggestions(text: string, streaming = false): SuggestionMessage {
  const opening = /(?:^|\n)[ \t]*(`{3,}|~{3,})[ \t]*studio-suggestions[ \t]*(?:\r?\n|$)/gi
  const fragments: string[] = []
  const choices: NextStepSuggestion[] = []
  let cursor = 0
  for (let match = opening.exec(text); match; match = opening.exec(text)) {
    fragments.push(text.slice(cursor, match.index))
    const contentStart = match.index + match[0].length
    const content = text.slice(contentStart)
    const closing = new RegExp('\\r?\\n[ \\t]*' + match[1][0] + '{' + match[1].length + ',}[ \\t]*(?=\\r?\\n|$)').exec(content)
    if (!closing) return { text: fragments.join('').trimEnd(), suggestions: streaming ? [] : uniqueSuggestions(choices) }
    if (!streaming) choices.push(...parseSuggestions(content.slice(0, closing.index)))
    cursor = contentStart + closing.index + closing[0].length
    opening.lastIndex = cursor
  }
  fragments.push(text.slice(cursor))
  const visible = fragments.join('')
  const lineStart = visible.lastIndexOf('\n') + 1
  const tail = visible.slice(lineStart).trim().toLowerCase()
  const fenced = /^(?:`{3,}|~{3,})[ \t]*(.*)$/.exec(tail)
  const partial = fenced && MARKER.startsWith(fenced[1]) && (streaming || fenced[1].startsWith('studio-'))
  return { text: partial ? visible.slice(0, lineStart).trimEnd() : cursor ? visible.trimEnd() : visible, suggestions: uniqueSuggestions(choices) }
}

function proseSuggestions(text: string): NextStepSuggestion[] {
  const prose = suggestionProse(text)
  const quoted = [...prose.matchAll(/(?:可以(?:直接)?(?:回复|发送|输入|说)|请(?:直接)?(?:回复|发送))[：:\s]*[“「"]([^”」"\n]{2,1200})[”」"]/g)]
    .map(match => ({ label: match[1].slice(0, 30), prompt: match[1] }))
  if (quoted.length) return uniqueSuggestions(quoted)
  const heading = /(?:^|\n)(?:#{1,6}[ \t]*)?(?:接下来[，,]?你可以|下一步(?:建议|可以)?|推荐(?:提示词|操作)|你可以(?:选择)?)[：:]?[ \t]*\r?\n/.exec(prose)
  if (!heading) return []
  const choices: NextStepSuggestion[] = []
  for (const line of prose.slice(heading.index + heading[0].length).split(/\r?\n/)) {
    if (!line.trim()) continue
    const item = /^[ \t]*(?:[-*+]|[1-5][.、）)])[ \t]+(.+)$/.exec(line)
    if (!item) break
    const value = item[1].replace(/\*\*/g, '').trim()
    const named = /^([^：:]{1,40})[：:]\s*(.+)$/.exec(value)
    const prompt = (named?.[2] ?? value).replace(/^[“「"]|[”」"]$/g, '')
    choices.push({ label: (named?.[1] ?? prompt).slice(0, 30), prompt })
  }
  return uniqueSuggestions(choices)
}

/** 模型漏写卡片协议时，只为当前明确请求的原作分析提供待点击的阶段动作。 */
function analysisSuggestions(conversation: Conversation, text: string): NextStepSuggestion[] {
  if (!conversationSelection(conversation.entries).agent) return []
  const request = conversation.entries.findLast(row => row.role === 'user')?.text.trim() ?? ''
  if (!/^(?:[?？]+|(?:请|帮我)?(?:完整改编|分析原作|原作分析|原作理解)[。！!\s]*)$/.test(request)) return []
  const prose = suggestionProse(text)
  const heading = /^#{1,3}\s+《([^》\n]{1,80})》[^\n]*(?:原作理解|原作分析|原作.{0,8}资产分析)[^\n]*$/m.exec(prose)
  if (!heading) return []
  const title = `《${heading[1]}》`
  const headings = [...prose.matchAll(/^(#{2,4})\s+([^\n]+)\n/gm)]
  const sections = headings.filter((match, index) => {
    const next = headings.slice(index + 1).find(row => row[1].length <= match[1].length)
    const body = prose.slice(match.index + match[0].length, next?.index)
    return body.replace(/^#{1,6}\s+[^\n]+$/gm, '').trim().length > 0
  }).map(match => match[2])
  const hasPeople = sections.some(label => /人物|角色/.test(label))
  const hasEvents = sections.some(label => /逐集|分集|戏剧资产/.test(label))
  const hasMechanisms = sections.some(label => /机制|期待兑现/.test(label))
  if (!hasPeople || !hasEvents || !hasMechanisms || !/[。！？.!?][”」』）)*\s]*$/.test(prose.trimEnd())) {
    return [{ label: '补全当前原作分析', prompt: `请继续补全${title}当前尚未完成的原作分析，从上次未完成的位置接着写，不要重写已有部分，不进入改编方向或剧本正文。`, recommended: true }]
  }
  return [
    { label: '生成改编方向', prompt: `请基于本对话中${title}的原稿与已有原作分析，提出三套不同的改编方向，沿用当前创作设置和我的要求；如还有必要的分析缺项，先补齐缺项，不重复已有内容。此步只提供方向供我选择，不直接写剧本正文。`, recommended: true },
    { label: '调整原作分析', prompt: `我想调整${title}的原作分析。请先列出故事梗概、人物关系、逐集事件和改编机制这几个可调整部分，供我选择具体修改点，不直接重写全文。` }
  ]
}

export function availableSuggestions(conversation: Conversation): AvailableSuggestions | null {
  if (conversation.running || conversation.error || (conversation.asyncPending ?? 0) > 0
    || conversation.turn && conversation.turn.state !== 'complete') return null
  const index = conversation.entries.findLastIndex(row => row.role === 'assistant')
  const userIndex = conversation.entries.findLastIndex(row => row.role === 'user')
  if (index < 0 || userIndex > index) return null
  const entry = conversation.entries[index]
  if (entry.pending) return null
  const parsed = splitSuggestions(entry.text)
  if (parsed.suggestions.length) return { entryId: entry.id, suggestions: parsed.suggestions }
  if (!parsed.text.trim()) return null
  const plans = offeredPlans(parsed.text)
  const prose = plans.length ? plans : proseSuggestions(parsed.text)
  const analysis = prose.length ? prose : analysisSuggestions(conversation, parsed.text)
  const suggestions = analysis.length ? analysis : scriptSuggestions(conversation, suggestionProse)
  // 所有推导选项仍由用户点击，不补已确认/已保存前提，也不自动推进阶段。
  return suggestions.length ? { entryId: entry.id, suggestions } : null
}
