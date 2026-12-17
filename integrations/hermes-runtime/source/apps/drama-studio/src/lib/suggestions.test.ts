import { expect, test } from 'vitest'
import { availableSuggestions, splitSuggestions } from './suggestions'
import type { Conversation } from './transcript'

const choices = [
  { label: '继续下一批新纲', prompt: '请继续第 21—24 集新纲，沿用已确认的改编方向。' },
  { label: '调整这一批', prompt: '我想调整第 17—20 集。请先列出可以调整的重点，等我补充意见后再修改。' },
  { label: '回顾整体进度', prompt: '请梳理目前已验收的新纲和尚未完成的故事线。' }
]
const block = '\n\n```studio-suggestions\n' + JSON.stringify(choices) + '\n```'

test('流式正文保留阶段说明，建议协议不进入正文，完成后接受有边界的实际选项', () => {
  const text = '第 17—20 集新纲已验收。'
  for (let index = 1; index <= block.length; index++) {
    const parsed = splitSuggestions(text + block.slice(0, index), true)
    expect(parsed.text).not.toMatch(/studio-suggestions|"label"|"prompt"/)
    expect(parsed.suggestions).toEqual([])
  }
  expect(splitSuggestions(text + block)).toEqual({ text, suggestions: choices })
  expect(splitSuggestions(text + block.replace('studio-suggestions\n', 'studio-suggestions \t\n'))).toEqual({ text, suggestions: choices })
  expect(splitSuggestions(text + '\n\n```studio-suggest')).toEqual({ text, suggestions: [] })
  expect(splitSuggestions(text + '\n\n```studio-suggestions\nNOT_JSON\n```')).toEqual({ text, suggestions: [] })
  expect(splitSuggestions(text + '\n\n```studio-suggestions\n' + JSON.stringify([...choices, choices[0]]) + '\n```').suggestions).toEqual(choices)
  expect(splitSuggestions(text + '\n\n```studio-suggestions\n' + JSON.stringify(choices.slice(0, 2)) + '\n```').suggestions).toEqual(choices.slice(0, 2))
  expect(splitSuggestions('正文中的普通代码：\n```json\n{"label":"原文"}\n```').text).toContain('"label":"原文"')
})

test('只为最新已完成回复提供建议，执行中、后台任务、失败和新用户消息都不会沿用旧选项', () => {
  const state: Conversation = { runtimeId: 's', running: false, error: '', entries: [
    { id: 'u', role: 'user', text: '继续新纲', calls: [] },
    { id: 'a', role: 'assistant', text: '第 17—20 集新纲已验收。' + block, calls: [] }
  ] }
  expect(availableSuggestions(state)).toMatchObject({ entryId: 'a', suggestions: choices })
  expect(availableSuggestions({ ...state, running: true })).toBeNull()
  expect(availableSuggestions({ ...state, asyncPending: 1 })).toBeNull()
  expect(availableSuggestions({ ...state, error: '中断' })).toBeNull()
  expect(availableSuggestions({ ...state, entries: [...state.entries, { id: 'next', role: 'user', text: '修改人物', calls: [] }] })).toBeNull()
  const previous = { ...state, entries: [{ id: 'old', role: 'assistant' as const, text: '接下来，你可以：\n- **继续后续新纲**：请继续写后续新纲。', calls: [] }] }
  expect(availableSuggestions(previous)?.entryId).toBe('old')
  // 回复里没有任何可选建议时不再补通用卡片。
  expect(availableSuggestions({ ...state, entries: [{ id: 'plain', role: 'assistant' as const, text: '下一步可以继续后续新纲，也可以修改这一批。', calls: [] }] })).toBeNull()
})

test('待选方案时直接提供实际 A B C 选项，普通回复提供不虚构进度的安全建议', () => {
  const state = (text: string): Conversation => ({ runtimeId: 's', running: false, error: '', entries: [{ id: 'answer', role: 'assistant', text, calls: [] }] })
  const screenshot = '本步已完成正式状态核对，并明确当前停在方案选择，而不是新纲续写。你可以回复“继续《山有木兮木有枝》，选A”，或选择B、C；若想调整，可以说“保留A的古装边城背景，但减少军械术语”。'
  const options = availableSuggestions(state(screenshot))!.suggestions
  expect(options.map(row => row.label)).toEqual(['选择 A', '选择 B', '选择 C'])
  expect(options[1].prompt).toContain('方案 B')
  expect(options.map(row => row.prompt).join('')).not.toContain('核对当前项目')
  const named = availableSuggestions(state('## A．古装边城\n说明。\n## B．现代家族\n说明。\n请选择 A 或 B。'))!.suggestions
  expect(named.map(row => row.label)).toEqual(['选择 A · 古装边城', '选择 B · 现代家族'])
  const marked = availableSuggestions(state('## A．古装边城【推荐】\n说明。\n## B．现代家族\n说明。\n请选择 A 或 B。'))!.suggestions
  expect(marked.find(row => row.recommended)?.label).toBe('选择 A · 古装边城')
  const structured = splitSuggestions('正文。\n\n```studio-suggestions\n' + JSON.stringify([
    { label: '采用推荐方向', prompt: '按推荐方向继续。', recommended: true },
    { label: '改成另一个方向', prompt: '改用另一方向。' }
  ]) + '\n```')
  expect(structured.suggestions[0].recommended).toBe(true)
  expect(splitSuggestions('正文。\n\n```studio-suggestions\n' + JSON.stringify([
    { label: '方案一', prompt: '一。', recommended: true },
    { label: '方案二', prompt: '二。', recommended: true }
  ]) + '\n```').suggestions.filter(row => row.recommended)).toHaveLength(1)
  expect(availableSuggestions(state('已按你选择的方案 A 保存草稿，方案 B 和 C 不再采用。'))?.suggestions.map(row => row.label) ?? []).not.toContain('选择 B')
  expect(availableSuggestions(state('原稿已收到。'))).toBeNull()
})


test('协议格式轻微偏差与无效单项不会丢掉其他建议，流式协议仍不会泄露到正文', () => {
  const valid = choices.slice(0, 2)
  const source = '\n\n~~~ Studio-Suggestions \n' + JSON.stringify({ suggestions: [valid[0], { label: '无效项' }, valid[0], valid[1]] }) + '\n  ~~~'
  expect(splitSuggestions('正文。' + source)).toEqual({ text: '正文。', suggestions: valid })
  expect(splitSuggestions('正文。' + source, true)).toEqual({ text: '正文。', suggestions: [] })
  expect(splitSuggestions('正文。\n\n```studio-suggestions\nNOT_JSON\n```' + source)).toEqual({ text: '正文。', suggestions: valid })
  const onlyProtocol = { runtimeId: 's', running: false, error: '', entries: [{ id: 'answer', role: 'assistant' as const, text: source, calls: [] }] }
  expect(availableSuggestions(onlyProtocol)?.suggestions).toEqual(valid)
  const precise = [{ label: '保留我指定的人名', prompt: '我选择方案 B，但保留本轮已明确要求的人名，不采用默认更名。' }]
  expect(availableSuggestions({ ...onlyProtocol, entries: [{ ...onlyProtocol.entries[0], text: '请选择 A 或 B。\n\n```studio-suggestions\n' + JSON.stringify(precise) + '\n```' }] })?.suggestions).toEqual(precise)
  const tolerant = '正文。\n\n```studio-suggestions\njson\n{"options":' + JSON.stringify(valid).replace('}]', '},]') + '}\n```'
  expect(splitSuggestions(tolerant).suggestions).toEqual(valid)
  const punctuation = [{ label: '保留原始标点', prompt: '请保留文中的 ,} 和 ,] 标点，不要改动。' }]
  expect(splitSuggestions('正文。\n```studio-suggestions\n' + JSON.stringify(punctuation) + '\n```').suggestions).toEqual(punctuation)
})

test('纯文字行动建议生成可操作卡片；回复里没有建议时不补通用卡片', () => {
  const state = (text: string): Conversation => ({ runtimeId: 's', running: false, error: '', entries: [
    { id: 'u', role: 'user', text: '帮我修改作文，沿用当前对话已经确认的要求。', calls: [] },
    { id: 'a', role: 'assistant', text, calls: [] }
  ] })
  const quoted = availableSuggestions(state('作文已经调整好了。你可以回复“把这篇作文改得更像学生写的”，也可以说“再补一个真实事例”。'))!.suggestions
  expect(quoted.map(row => row.prompt)).toEqual(['把这篇作文改得更像学生写的', '再补一个真实事例'])
  const listed = availableSuggestions(state('作文已经调整好了。\n\n接下来，你可以：\n- **改写成议论文**：请用同一主题改写成议论文。\n- **增加真实事例**：请根据上文补充真实事例，不编造来源。'))!.suggestions
  expect(listed.map(row => row.label)).toEqual(['改写成议论文', '增加真实事例'])
  expect(listed[1].prompt).toBe('请根据上文补充真实事例，不编造来源。')
  // 通用卡片的长提示词被“填入编辑”后会和用户的真实要求拼在一起，模型常转去回答卡片的问题，因此不再补。
  for (const text of ['作文已调整完成。', '请补充你想修改的重点。', '正文。\n```studio-suggestions\nNOT_JSON\n```']) {
    expect(availableSuggestions(state(text))).toBeNull()
  }
})


// 真实回复中的方向标题和确认尾段；世界规则与后续建议不能变成选择授权。
const directionReply = "### 方向一：【现代顶级亿万富豪言情 · 隐秘婚约与萌宝寻父】（Billionaire Secret Marriage & The Hidden Heirs）\n### 方向二：【西方超自然狼人言情 · 狼王命定与白金幼崽】（Werewolf: The Alpha King’s Secret Pups）\n世界规则名称《暗夜法典》只是方向二的设定，不是待选方向标题。\n### 方向三：【暗黑豪门复仇言情 · 黑帮教父的契约娇妻】（The Mafia Don’s Vow）\n重点推荐【方向一：现代顶级亿万富豪言情】。\n## 五、待确认决策与下一步建议\n1. **核心方向确认**：请确认是否采用**【方向一：现代顶级亿万富豪言情】**作为正式大纲与正文的改编基准；若更倾向于狼人奇幻（方向二）或暗黑黑帮（方向三），可直接指示切换。\n2. **集数与篇幅规划**：若需首批扩写，建议按标准批次推进第 1—3 集剧本初稿。"

const directionState = (text: string): Conversation => ({ runtimeId: 'directions', running: false, error: '', entries: [
  { id: 'request', role: 'user', text: '给我三个改编方向。', calls: [] },
  { id: 'directions', role: 'assistant', text, calls: [] }
] })

test.each([
  { name: '真实标题与确认尾段', text: directionReply, selectors: ['方向一', '方向二', '方向三'],
    titles: ['现代顶级亿万富豪言情 · 隐秘婚约与萌宝寻父', '西方超自然狼人言情 · 狼王命定与白金幼崽', '暗黑豪门复仇言情 · 黑帮教父的契约娇妻'], recommended: '方向一' },
  { name: '仅截图确认尾段', text: '1. **核心方向确认**：请确认是否采用**【方向一：现代顶级亿万富豪言情】**作为正式大纲与正文的改编基准；若更倾向于狼人奇幻（方向二）或暗黑黑帮（方向三），可直接指示切换。',
    selectors: ['方向一', '方向二', '方向三'], titles: ['现代顶级亿万富豪言情', '狼人奇幻', '暗黑黑帮'] },
  { name: '标题前置后置混合', text: '### 方向一：现代顶级亿万富豪言情\n### 狼人奇幻（方向二）\n### 暗黑黑帮（方向三）\n请确认是否采用方向一；若更倾向方向二或方向三，可直接指示切换。',
    selectors: ['方向一', '方向二', '方向三'], titles: ['现代顶级亿万富豪言情', '狼人奇幻', '暗黑黑帮'] },
  { name: '中文方案编号', text: '**方案一：都市悬疑**\n**奇幻冒险（方案二）**\n请选择方案一或方案二。',
    selectors: ['方案一', '方案二'], titles: ['都市悬疑', '奇幻冒险'] },
  { name: '已有字母方案', text: '## A．古装边城【推荐】\n## B．现代家族\n请选择 A 或 B。',
    selectors: ['方案 A', '方案 B'], titles: ['古装边城', '现代家族'], recommended: '方案 A' }
])('明确待选的方向生成只确认选择的卡片：$name', ({ text, selectors, titles, recommended }) => {
  const available = availableSuggestions(directionState(text))
  expect(available?.entryId).toBe('directions')
  expect(available?.suggestions.map(row => row.prompt)).toEqual(selectors.map((selector, index) =>
    `我选择你刚才提供的${selector}（${titles[index]}）。`))
  expect(available?.suggestions.every(row => row.label.length <= 30)).toBe(true)
  expect(available?.suggestions.find(row => row.recommended)?.prompt).toBe(recommended
    ? `我选择你刚才提供的${recommended}（${titles[selectors.indexOf(recommended)]}）。` : undefined)
  expect(available?.suggestions.map(row => row.prompt).join('')).not.toMatch(/直接生成|第1[—-]3集|再继续|暗夜法典/)
})

const simpleDirections = '### 方向一：现代言情\n### 方向二：狼人奇幻\n### 方向三：暗黑黑帮'
const explicitChoice = { label: '保留指定人名', prompt: '我选择方向二，但保留已确认的人名。' }
test.each([
  { name: '波浪代码围栏中的引用', text: '这是旧示例：\n~~~text\n' + simpleDirections + '\n请选择方向一或方向二。\n~~~', expected: [] },
  { name: '未闭合代码围栏不变成选择', text: '代码示例：\n```text\n' + simpleDirections + '\n请选择方向一或方向二。', expected: [] },
  { name: '历史回复提示不回退成普通建议', text: '此前的提示是：可以回复“选择方向一”，这里只是历史记录。', expected: [] },
  { name: 'Markdown 引用中的选项', text: (simpleDirections + '\n请选择方向一或方向二。').split('\n').map(line => '> ' + line).join('\n'), expected: [] },
  { name: '历史方向加通用修改意见不构成选择', text: '之前的备选方向如下，本轮仅回顾：\n' + simpleDirections + '\n请回复你的修改意见。', expected: [] },
  { name: '历史章节中的旧选择不重新激活', text: '## 历史方案记录\n' + simpleDirections + '\n请选择方向一或方向二。\n## 当前状态\n这一轮只记录用户意见。', expected: [] },
  { name: '历史叙述中的选择指令', text: simpleDirections + '\n此前我说过“请选择方向一或方向二”，这只是历史记录。', expected: [] },
  { name: '已有决定不再给旧方向', text: simpleDirections + '\n你已经选择方向一，方向二和方向三不再采用。请回复你想调整的细节。', expected: [] },
  { name: '拒绝的选项不混入仍待选项', text: '### 方向一：现代言情（已拒绝）\n### 方向二：狼人奇幻\n### 方向三：暗黑黑帮\n请选择方向二或方向三。',
    expected: ['我选择你刚才提供的方向二（狼人奇幻）。', '我选择你刚才提供的方向三（暗黑黑帮）。'] },
  { name: '结构化选项优先', text: directionReply + '\n```studio-suggestions\n' + JSON.stringify([explicitChoice]) + '\n```', expected: [explicitChoice.prompt] },
  { name: '新用户消息使历史卡片过期', text: directionReply, afterUser: true, expected: [] },
  { name: '生成中不暴露选项', text: directionReply, running: true, expected: [] },
  { name: '后台任务未完成不暴露选项', text: directionReply, asyncPending: 1, expected: [] },
  { name: '待完成回复不暴露选项', text: directionReply, pending: true, expected: [] }
])('方向识别保持来源和完成状态边界：$name', ({ text, expected, afterUser, running, asyncPending, pending }) => {
  const state = directionState(text)
  if (afterUser) state.entries.push({ id: 'new-request', role: 'user', text: '我有新的修改意见。', calls: [] })
  if (running) state.running = true
  if (asyncPending) state.asyncPending = asyncPending
  if (pending) state.entries[1].pending = true
  expect(availableSuggestions(state)?.suggestions.map(row => row.prompt) ?? []).toEqual(expected)
})

const analysisState = (text: string): Conversation => ({ runtimeId: 'analysis', running: false, error: '', entries: [
  { id: 'request', role: 'user', text: '完整改编', capabilities: { agent: 'coauthor-2-2', skills: [] }, calls: [] },
  { id: 'first', role: 'assistant', text: '# 《山有木兮木有枝》原作理解与资产分析\n\n## 故事梗概\n萧戟转而将对初月的占有欲', calls: [] },
  { id: 'question', role: 'user', text: '？', calls: [] },
  { id: 'analysis', role: 'assistant', text, calls: [] }
] })

test('已选Agent的原作分析漏卡片时，提供有当前正文依据的下一步且不宣称已确认或已保存', () => {
  const text = '# 《山有木兮木有枝》（77集）原作理解与资产分析报告\n\n## 一、故事梗概与核心规则\n初月逐步摆脱旧关系。\n\n## 二、主要人物与人物关系\n### 1. 初月\n初月与摄政王建立信任。\n\n## 三、全剧结构\n从代嫁推进到权力冲突。\n\n## 四、逐集核心戏剧资产\n### 第1—10集\n各集事件和转折保持来源。\n\n## 五、可迁移剧作机制\n以选择和行动兑现人物变化。'
  const state = analysisState(text)
  const result = availableSuggestions(state)!
  expect(result.entryId).toBe('analysis')
  expect(result.suggestions.map(item => item.label)).toEqual(['生成改编方向', '调整原作分析'])
  expect(result.suggestions[0].prompt).toContain('《山有木兮木有枝》')
  expect(result.suggestions.map(item => item.prompt).join('')).not.toMatch(/已确认|已保存|已通过|写第1|第1—3集/)
  expect(availableSuggestions({ ...state, running: true })).toBeNull()
  expect(availableSuggestions({ ...state, asyncPending: 1 })).toBeNull()
  expect(availableSuggestions({ ...state, entries: state.entries.map(row => row.role === 'user' ? { ...row, capabilities: undefined, text: '普通问题' } : row) })).toBeNull()
})

test('原作分析只有开头时只提供补全，不从引用、历史或用户取消中推导推进卡片', () => {
  const fragment = '# 《山有木兮木有枝》（77集）原作理解与资产分析\n\n## 一、故事梗概\n初月被迫代嫁。\n\n## 二、世界规则\n转而将对初月的占有欲'
  const state = analysisState(fragment)
  expect(availableSuggestions(state)?.suggestions.map(item => item.label)).toEqual(['补全当前原作分析'])
  expect(availableSuggestions(state)?.suggestions[0].prompt).toContain('不要重写已有部分')
  expect(availableSuggestions(analysisState(fragment.split('\n').map(line => '> ' + line).join('\n')))).toBeNull()
  const cancelled = { ...state, entries: state.entries.map(row => row.id === 'question' ? { ...row, text: '停止改编，只解释这句话。' } : row) }
  expect(availableSuggestions(cancelled)).toBeNull()
})
