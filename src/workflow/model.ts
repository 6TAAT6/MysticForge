export type StageId = 'source' | 'synopsis' | 'characters' | 'outline' | 'script' | 'score' | 'quality';
export type SourceKind = 'novel' | 'script' | 'outline';
export type SourceFile = {name:string;format:string;characters:number;warnings:string[]};
export type Chapter = { id: string; title: string; body: string; number: number };
export type StageDoc = { text: string; status: 'empty' | 'draft' | 'confirmed' | 'stale'; revision: number; confirmedAt: number | null };
export type WorkflowDoc = { version: 1; projectId: string; sourceName: string; chapters: Chapter[]; selectedChapterIds: string[]; stages: Record<StageId, StageDoc>; updatedAt: number };
export type Settings = { episodeCount:number; episodeMinutes:number; genre:string };
export type PendingJob = { id:string; stage:StageId; revision:number; mode:'novel'|'review' };
export type ReviewState = { script:string; revision:number; score:string; quality:string; scoreStale:boolean; qualityStale:boolean };
export type WorkflowState = { sourceKind?:SourceKind; indexedSourceKind?:SourceKind; sourceText?:string; sourceFiles?:SourceFile[]; waitingJobs?:PendingJob[]; recovered?:{jobId:string;text:string;stage:StageId}[]; sourceWarnings?:string[]; sourceSha256?:string; doc:WorkflowDoc; settings:Settings; review:ReviewState; pending:PendingJob|null };

const order: StageId[] = ['source', 'synopsis', 'characters', 'outline', 'script', 'score', 'quality'];
// 存档继续保留全部旧阶段，页面流程与新请求只使用当前模式的阶段。
export function workflowStages(review=false):StageId[]{return review?['source','score','quality']:order.filter(stage=>stage!=='score'&&stage!=='quality');}
export function workflowDisplayStage(stage:StageId,review=false):StageId{return workflowStages(review).includes(stage)?stage:review?'source':'script';}
const labels: Record<StageId, string> = { source: '原文章节', synopsis: '故事梗概', characters: '人物设计', outline: '分集大纲', script: '剧本正文', score: '剧本评分', quality: '质量检查' };
const heading = /^(?:第\s*[零〇一二三四五六七八九十百千万两壹贰叁肆伍陆柒捌玖拾佰仟\d０-９]+\s*[章节回]|chapter\s+\d+(?=[\s:：.．\-–—]|$)).*$/i;

export function splitChapters(text: string): Chapter[] {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return [];
  const chapters: Chapter[] = [];
  let title = '';
  let lines: string[] = [];
  const append = (fallback: string) => {
    const body = lines.join('\n').trim();
    if (title || body) {
      const number = chapters.length + 1;
      chapters.push({ id: `chapter-${number}`, title: title || fallback, body, number });
    }
    lines = [];
  };
  for (const line of normalized.split('\n')) {
    if (heading.test(line.trim())) {
      append('前言');
      title = line.trim();
    } else {
      lines.push(line);
    }
  }
  append('全文');
  return chapters;
}

export function chapterRange(chapters: Chapter[], from: number, to: number): string[] {
  if (!chapters.length) return [];
  const first = Number.isFinite(from) ? Math.trunc(from) : 1;
  const last = Number.isFinite(to) ? Math.trunc(to) : chapters.length;
  const clamp = (value: number) => Math.min(chapters.length, Math.max(1, value));
  return chapters.slice(clamp(Math.min(first, last)) - 1, clamp(Math.max(first, last))).map(chapter => chapter.id);
}

function nextTimestamp(doc: WorkflowDoc): number {
  return Math.max(Date.now(), doc.updatedAt + 1);
}

function hasSourceContent(doc: WorkflowDoc): boolean {
  const selected = new Set(doc.selectedChapterIds);
  return doc.chapters.some(chapter => selected.has(chapter.id) && chapter.body.trim().length > 0);
}

function invalidateAfter(stages: WorkflowDoc['stages'], stage: StageId): WorkflowDoc['stages'] {
  const updated = { ...stages };
  for (const id of order.slice(order.indexOf(stage) + 1)) {
    if (stages[id].text.trim()) updated[id] = { ...stages[id], status: 'stale', confirmedAt: null };
  }
  return updated;
}

export function createWorkflow(projectId: string): WorkflowDoc {
  if (!projectId.trim()) throw new Error('项目编号不能为空');
  const stages = Object.fromEntries(order.map(stage => [stage, { text: '', status: 'empty', revision: 0, confirmedAt: null }])) as WorkflowDoc['stages'];
  return { version: 1, projectId, sourceName: '', chapters: [], selectedChapterIds: [], stages, updatedAt: Date.now() };
}

export function setStageText(doc: WorkflowDoc, stage: StageId, text: string): WorkflowDoc {
  if (stage === 'source') {
    if (text) throw new Error('原文请通过导入文件和选择章节修改');
    return doc;
  }
  if (doc.stages[stage].text === text) return doc;
  return replaceStageText(doc, stage, text);
}

function replaceStageText(doc: WorkflowDoc, stage: StageId, text: string): WorkflowDoc {
  const stages = invalidateAfter(doc.stages, stage);
  stages[stage] = { text, status: text.trim() ? 'draft' : 'empty', revision: doc.stages[stage].revision + 1, confirmedAt: null };
  return { ...doc, stages, updatedAt: nextTimestamp(doc) };
}

export function setGeneratedStageText(doc: WorkflowDoc, stage: StageId, text: string): WorkflowDoc {
  if (stage === 'source') throw new Error('原文请通过导入文件和选择章节修改');
  return replaceStageText(doc, stage, text);
}

export function setWorkflowSettings(state: WorkflowState, settings: Settings): WorkflowState {
  const previous = state.settings;
  if (previous.episodeCount === settings.episodeCount && previous.episodeMinutes === settings.episodeMinutes && previous.genre === settings.genre) return state;
  const doc = { ...state.doc, stages: invalidateAfter(state.doc.stages, 'source'), updatedAt: nextTimestamp(state.doc) };
  const review = { ...state.review, revision: state.review.revision + 1, scoreStale: Boolean(state.review.score), qualityStale: Boolean(state.review.quality) };
  return { ...state, settings, doc, review };
}

export function restoreReviewState(value: unknown): ReviewState | null {
  if (!isRecord(value) || typeof value.script !== 'string' || typeof value.score !== 'string' || typeof value.quality !== 'string'
    || typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 0) return null;
  return { script: value.script, revision: value.revision, score: value.score, quality: value.quality,
    scoreStale: value.scoreStale === true, qualityStale: value.qualityStale === true };
}

export function confirmStage(doc: WorkflowDoc, stage: StageId): WorkflowDoc {
  for (const earlier of order.slice(0, order.indexOf(stage))) {
    if (doc.stages[earlier].status !== 'confirmed') throw new Error(`请先确认${labels[earlier]}`);
  }
  if (stage === 'source' ? !hasSourceContent(doc) : !doc.stages[stage].text.trim()) {
    throw new Error(stage === 'source' ? '请至少选中一个包含正文内容的章节' : `请先填写${labels[stage]}内容`);
  }
  if (doc.stages[stage].status === 'confirmed') return doc;
  const timestamp = nextTimestamp(doc);
  return { ...doc, stages: { ...doc.stages, [stage]: { ...doc.stages[stage], status: 'confirmed', confirmedAt: timestamp } }, updatedAt: timestamp };
}

function sourceChanged(doc: WorkflowDoc): WorkflowDoc {
  const stages = invalidateAfter(doc.stages, 'source');
  stages.source = { text: '', status: hasSourceContent(doc) ? 'draft' : 'empty', revision: doc.stages.source.revision + 1, confirmedAt: null };
  return { ...doc, stages, updatedAt: nextTimestamp(doc) };
}

export function setSourceKind(state:WorkflowState,sourceKind:SourceKind):WorkflowState {
  if ((state.sourceKind||'novel')===sourceKind) return state;
  return {...state,sourceKind,doc:sourceChanged(state.doc)};
}

export function setSource(doc: WorkflowDoc, sourceName: string, text: string): WorkflowDoc {
  const chapters = splitChapters(text);
  const selectedChapterIds = chapters.map(chapter => chapter.id);
  const sameContent = chapters.length === doc.chapters.length && chapters.every((chapter, index) => {
    const old = doc.chapters[index];
    return chapter.title === old.title && chapter.body === old.body && chapter.id === old.id;
  });
  const sameSelection = selectedChapterIds.length === doc.selectedChapterIds.length
    && selectedChapterIds.every((id, index) => id === doc.selectedChapterIds[index]);
  if (sameContent && sameSelection) {
    return sourceName === doc.sourceName ? doc : { ...doc, sourceName, updatedAt: nextTimestamp(doc) };
  }
  return sourceChanged({ ...doc, sourceName, chapters, selectedChapterIds });
}

export function setIndexedSource(doc: WorkflowDoc, sourceName: string, chapters: Chapter[]): WorkflowDoc {
  if (typeof sourceName !== 'string' || !Array.isArray(chapters)) throw new Error('章节索引格式不正确');
  const ids = new Set<string>();
  const checked: Chapter[] = [];
  for (const candidate of chapters) {
    if (!isRecord(candidate) || typeof candidate.id !== 'string' || !candidate.id.trim()
      || ids.has(candidate.id) || typeof candidate.title !== 'string'
      || typeof candidate.body !== 'string' || candidate.number !== checked.length + 1) {
      throw new Error('章节索引包含无效章节、重复编号或缺失正文');
    }
    ids.add(candidate.id);
    checked.push({ id: candidate.id, title: candidate.title, body: candidate.body, number: candidate.number });
  }
  const selectedChapterIds = checked.map(chapter => chapter.id);
  const sameContent = checked.length === doc.chapters.length && checked.every((chapter, index) => {
    const old = doc.chapters[index];
    return chapter.id === old.id && chapter.title === old.title && chapter.body === old.body;
  });
  const sameSelection = selectedChapterIds.length === doc.selectedChapterIds.length
    && selectedChapterIds.every((id, index) => id === doc.selectedChapterIds[index]);
  if (sameContent && sameSelection) {
    return sourceName === doc.sourceName ? doc : { ...doc, sourceName, updatedAt: nextTimestamp(doc) };
  }
  return sourceChanged({ ...doc, sourceName, chapters: checked, selectedChapterIds });
}

export function setSelection(doc: WorkflowDoc, ids: string[]): WorkflowDoc {
  const requested = new Set(ids);
  const selectedChapterIds = doc.chapters.filter(chapter => requested.has(chapter.id)).map(chapter => chapter.id);
  if (selectedChapterIds.length === doc.selectedChapterIds.length && selectedChapterIds.every((id, index) => id === doc.selectedChapterIds[index])) return doc;
  return sourceChanged({ ...doc, selectedChapterIds });
}

export function selectedSourceText(doc: WorkflowDoc, indexedKind:SourceKind='novel'): string {
  const selected = new Set(doc.selectedChapterIds);
  if(indexedKind!=='novel')return doc.chapters.filter(chapter=>selected.has(chapter.id)).map(chapter=>chapter.body).join('');
  return fullSourceText({ ...doc, chapters: doc.chapters.filter(chapter => selected.has(chapter.id)) });
}

export function fullSourceText(doc: WorkflowDoc): string {
  return doc.chapters.map(chapter => [chapter.title, chapter.body].filter(Boolean).join('\n')).join('\n\n');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function validateWorkflow(value: unknown): WorkflowDoc | null {
  try {
    if (!isRecord(value) || value.version !== 1 || typeof value.projectId !== 'string' || !value.projectId.trim()
      || typeof value.sourceName !== 'string' || !Array.isArray(value.chapters) || !Array.isArray(value.selectedChapterIds)
      || !isRecord(value.stages) || !isTimestamp(value.updatedAt)) return null;
    const chapters: Chapter[] = [];
    const ids = new Set<string>();
    for (const candidate of value.chapters) {
      if (!isRecord(candidate) || typeof candidate.id !== 'string' || !candidate.id.trim() || ids.has(candidate.id)
        || typeof candidate.title !== 'string' || typeof candidate.body !== 'string'
        || candidate.number !== chapters.length + 1) return null;
      ids.add(candidate.id);
      chapters.push({ id: candidate.id, title: candidate.title, body: candidate.body, number: candidate.number });
    }
    const selectedChapterIds: string[] = [];
    const selected = new Set<string>();
    for (const id of value.selectedChapterIds) {
      if (typeof id !== 'string' || !ids.has(id) || selected.has(id)) return null;
      selected.add(id);
      selectedChapterIds.push(id);
    }
    const inSourceOrder = chapters.filter(chapter => selected.has(chapter.id)).map(chapter => chapter.id);
    if (inSourceOrder.some((id, index) => id !== selectedChapterIds[index])) return null;
    const stages = {} as WorkflowDoc['stages'];
    for (const stage of order) {
      const candidate = value.stages[stage];
      if (!isRecord(candidate) || typeof candidate.text !== 'string' || typeof candidate.status !== 'string'
        || !['empty', 'draft', 'confirmed', 'stale'].includes(candidate.status)
        || typeof candidate.revision !== 'number' || !Number.isSafeInteger(candidate.revision) || candidate.revision < 0
        || (candidate.confirmedAt !== null && !isTimestamp(candidate.confirmedAt))) return null;
      if (candidate.status === 'confirmed' ? candidate.confirmedAt === null : candidate.confirmedAt !== null) return null;
      const hasContent = stage === 'source'
        ? chapters.some(chapter => selected.has(chapter.id) && chapter.body.trim().length > 0)
        : candidate.text.trim().length > 0;
      if ((candidate.status === 'empty') === hasContent) return null;
      if (stage === 'source' && (candidate.text !== '' || candidate.status === 'stale')) return null;
      if (candidate.status === 'confirmed' && order.slice(0, order.indexOf(stage)).some(id => stages[id].status !== 'confirmed')) return null;
      stages[stage] = { text: candidate.text, status: candidate.status as StageDoc['status'], revision: candidate.revision, confirmedAt: candidate.confirmedAt as number | null };
    }
    return { version: 1, projectId: value.projectId, sourceName: value.sourceName, chapters, selectedChapterIds, stages, updatedAt: value.updatedAt };
  } catch {
    return null;
  }
}
