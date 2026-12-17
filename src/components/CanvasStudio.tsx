import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  Film,
  Lightbulb,
  Loader2,
  Mic,
  Plus,
  Save,
  Sparkles,
  Trash2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  CanvasDocument,
  CanvasNodeItem,
  CanvasNodeType,
  ProjectRecord,
} from '../../shared/types';
import { api, ApiError } from '../lib/api';
import {
  clearRestorePosition,
  peekRestorePosition,
  useAppVersion,
} from '../stores/version';

export interface EmergencyDraftSaveOutcome {
  hasDirty: boolean;
  saved: boolean;
  label: string;
  backupText: string;
}

export interface CanvasStudioProps {
  userId: string;
  project: ProjectRecord;
  onBack: () => void;
  onProjectSaved: (updated: ProjectRecord) => void;
  onToast: (message: string) => void;
  registerExitGuard: (guard: (() => Promise<boolean>) | null) => void;
  registerEmergencyDraftSaver: (saver: (() => EmergencyDraftSaveOutcome) | null) => void;
}

const NODE_META: Record<CanvasNodeType, { label: string; badge: string }> = {
  idea: { label: '创意灵感', badge: '灵感' },
  script: { label: '剧情分场', badge: '剧情' },
  visual: { label: '画面分镜', badge: '分镜' },
  audio: { label: '配音音效', badge: '音频' },
};

interface CanvasEmergencyDraft {
  userId: string;
  projectId: string;
  baseUpdatedAt: number;
  doc: CanvasDocument;
  savedAt: number;
}

export function canvasDraftKey(userId: string, projectId: string): string {
  return `mysticforge_canvas_draft:${userId}:${projectId}`;
}

function readCanvasDraft(userId: string, projectId: string): CanvasEmergencyDraft | null {
  try {
    const raw = sessionStorage.getItem(canvasDraftKey(userId, projectId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CanvasEmergencyDraft>;
    if (
      parsed.userId === userId &&
      parsed.projectId === projectId &&
      typeof parsed.baseUpdatedAt === 'number' &&
      parsed.doc &&
      Array.isArray(parsed.doc.nodes)
    ) {
      return parsed as CanvasEmergencyDraft;
    }
  } catch {
    // 忽略损坏草稿
  }
  return null;
}

function writeVerifiedCanvasDraft(draft: CanvasEmergencyDraft): boolean {
  const key = canvasDraftKey(draft.userId, draft.projectId);
  const serialized = JSON.stringify(draft);
  try {
    sessionStorage.setItem(key, serialized);
    return sessionStorage.getItem(key) === serialized;
  } catch {
    return false;
  }
}

function clearCanvasDraft(userId: string, projectId: string): void {
  try {
    sessionStorage.removeItem(canvasDraftKey(userId, projectId));
  } catch {
    // 忽略
  }
}

export default function CanvasStudio({
  userId,
  project,
  onBack,
  onProjectSaved,
  onToast,
  registerExitGuard,
  registerEmergencyDraftSaver,
}: CanvasStudioProps) {
  const { registerBeforeUpdateHook } = useAppVersion();

  // 初始化时检查是否恢复自本账号同项目的应急草稿：若有，标记为未同步并保留原始服务端基线
  const initialDraft = useRef<CanvasEmergencyDraft | null>(readCanvasDraft(userId, project.id));

  const [doc, setDoc] = useState<CanvasDocument>(() =>
    initialDraft.current ? initialDraft.current.doc : project.canvasData,
  );
  const [dirty, setDirty] = useState(() => Boolean(initialDraft.current));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(() =>
    initialDraft.current ? '已恢复本地应急草稿，请点击保存以同步到云端' : '',
  );
  const [conflictLatest, setConflictLatest] = useState<ProjectRecord | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const docRef = useRef(doc);
  docRef.current = doc;
  const revRef = useRef(initialDraft.current ? 1 : 0);
  const syncedRevRef = useRef(0);
  const baseUpdatedAtRef = useRef(
    initialDraft.current ? initialDraft.current.baseUpdatedAt : project.updatedAt,
  );
  const inflightRef = useRef<
    Promise<{ ok: true } | { ok: false; reason: 'save_failed' | 'conflict' | 'hard_blocked'; message: string }> | null
  >(null);

  const dragRef = useRef<{
    nodeId: string;
    startClientX: number;
    startClientY: number;
    origX: number;
    origY: number;
  } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 热更新刷新后恢复 .canvas-stage 双轴滚动位置
  useEffect(() => {
    const restore = peekRestorePosition();
    if (!restore || restore.hash !== window.location.hash) return;
    if (restore.containerSelector === '.canvas-stage' && stageRef.current) {
      stageRef.current.scrollLeft = restore.containerLeft;
      stageRef.current.scrollTop = restore.containerTop;
      clearRestorePosition();
    }
  }, []);

  // 按项目串行保存队列：仅在送出的修订号仍等于最新修订号时才清除脏标记，若期间有新输入自动接力续存
  const flushSaveQueue = useCallback(
    async (
      force = false,
    ): Promise<{ ok: true } | { ok: false; reason: 'save_failed' | 'conflict' | 'hard_blocked'; message: string }> => {
      if (inflightRef.current) {
        const prevResult = await inflightRef.current;
        if (!prevResult.ok && !force) return prevResult;
        if (revRef.current === syncedRevRef.current && !force) return { ok: true };
      }

      const run = async (): Promise<
        { ok: true } | { ok: false; reason: 'save_failed' | 'conflict' | 'hard_blocked'; message: string }
      > => {
        while (revRef.current > syncedRevRef.current || force) {
          const submittedRev = revRef.current;
          const submittedDoc = docRef.current;
          const expectedUpdatedAt = baseUpdatedAtRef.current;
          const useForce = force;
          force = false;

          if (mountedRef.current) {
            setSaving(true);
            setSaveError('');
          }
          try {
            const res = await api.updateProject(project.id, {
              canvasData: submittedDoc,
              expectedUpdatedAt: useForce ? undefined : expectedUpdatedAt,
              force: useForce,
            });
            baseUpdatedAtRef.current = res.project.updatedAt;
            syncedRevRef.current = Math.max(syncedRevRef.current, submittedRev);
            onProjectSaved(res.project);

            if (revRef.current === syncedRevRef.current) {
              clearCanvasDraft(userId, project.id);
              if (mountedRef.current) {
                setDirty(false);
                setConflictLatest(null);
                setSaveError('');
              }
              return { ok: true };
            }
            // 保存期间有新输入，继续下一轮循环发送最新修订
          } catch (err) {
            if (err instanceof ApiError && err.status === 409) {
              const latest = (err.latest as ProjectRecord) || null;
              const msg = '画布已在其他标签页更新，请核对最新内容或确认覆盖保存。';
              if (mountedRef.current) {
                setConflictLatest(latest);
                setSaveError(msg);
              }
              return { ok: false, reason: 'conflict', message: msg };
            }
            if (err instanceof ApiError && err.status === 401) {
              const storedOk = writeVerifiedCanvasDraft({
                userId,
                projectId: project.id,
                baseUpdatedAt: baseUpdatedAtRef.current,
                doc: docRef.current,
                savedAt: Date.now(),
              });
              const msg = storedOk
                ? '登录已失效，画布草稿已暂存本地，重新登录后可继续恢复。'
                : '登录已失效且本地草稿写入失败，已阻止刷新以防丢稿。';
              if (mountedRef.current) setSaveError(msg);
              return { ok: false, reason: storedOk ? 'save_failed' : 'hard_blocked', message: msg };
            }
            const msg = err instanceof ApiError ? err.message : '保存失败，请重试';
            if (mountedRef.current) {
              setSaveError(msg);
            }
            return { ok: false, reason: 'save_failed', message: msg };
          } finally {
            if (mountedRef.current) setSaving(false);
          }
        }
        return { ok: true };
      };

      const promise = run().finally(() => {
        if (inflightRef.current === promise) {
          inflightRef.current = null;
        }
      });
      inflightRef.current = promise;
      return promise;
    },
    [onProjectSaved, project.id, userId],
  );

  // 自动保存（仅在非冲突状态下于输入停止 1.2 秒后保存）
  useEffect(() => {
    if (!dirty || conflictLatest) return;
    const timer = setTimeout(() => {
      void flushSaveQueue(false);
    }, 1200);
    return () => clearTimeout(timer);
  }, [conflictLatest, dirty, doc, flushSaveQueue]);

  // 热更新前防丢稿钩子：先等待并冲刷串行保存队列；失败且用户确认本地兜底时，必须验证本地草稿读回成功才放行刷新
  useEffect(() => {
    return registerBeforeUpdateHook(async ({ allowLocalFallback }) => {
      if (revRef.current === syncedRevRef.current && !inflightRef.current) return { ok: true };
      const res = await flushSaveQueue(false);
      if (res.ok && revRef.current === syncedRevRef.current) return { ok: true };
      if (allowLocalFallback) {
        const storedOk = writeVerifiedCanvasDraft({
          userId,
          projectId: project.id,
          baseUpdatedAt: baseUpdatedAtRef.current,
          doc: docRef.current,
          savedAt: Date.now(),
        });
        if (!storedOk) {
          return {
            ok: false,
            reason: 'hard_blocked',
            message: '浏览器无法写入本地应急草稿，已阻止刷新以防丢稿，请先手动备份后再更新。',
          };
        }
        return { ok: true };
      }
      return res.ok
        ? { ok: false, reason: 'save_failed', message: '仍有最新画布输入未同步完成，请重试更新。' }
        : res;
    });
  }, [flushSaveQueue, project.id, registerBeforeUpdateHook, userId]);

  // 注册离开画布守卫（拦截浏览器后退与直接切哈希，保护未保存编辑）
  useEffect(() => {
    registerExitGuard(async () => {
      if (revRef.current === syncedRevRef.current && !inflightRef.current) return true;
      const res = await flushSaveQueue(false);
      if (res.ok && revRef.current === syncedRevRef.current) return true;
      onToast('画布仍有未保存内容或冲突，已留在当前页保护你的编辑');
      return false;
    });
    return () => registerExitGuard(null);
  }, [flushSaveQueue, onToast, registerExitGuard]);

  // 注册同步 401 应急保稿器：会话失效卸载编辑器前先按原用户+项目+基线写盘并回读校验
  useEffect(() => {
    registerEmergencyDraftSaver(() => {
      if (revRef.current === syncedRevRef.current) {
        return { hasDirty: false, saved: true, label: project.name, backupText: '' };
      }
      const saved = writeVerifiedCanvasDraft({
        userId,
        projectId: project.id,
        baseUpdatedAt: baseUpdatedAtRef.current,
        doc: docRef.current,
        savedAt: Date.now(),
      });
      return {
        hasDirty: true,
        saved,
        label: `画布「${project.name}」`,
        backupText: JSON.stringify(docRef.current, null, 2),
      };
    });
    return () => registerEmergencyDraftSaver(null);
  }, [project.id, project.name, registerEmergencyDraftSaver, userId]);

  const mutateDoc = (updater: (prev: CanvasDocument) => CanvasDocument) => {
    revRef.current += 1;
    setDoc((prev) => updater(prev));
    setDirty(true);
  };

  const addNode = (type: CanvasNodeType) => {
    const count = doc.nodes.length;
    const newNode: CanvasNodeItem = {
      id: `node-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      type,
      title: `${NODE_META[type].label} #${count + 1}`,
      content: '',
      x: 72 + (count % 3) * 320,
      y: 80 + Math.floor(count / 3) * 230,
    };
    mutateDoc((prev) => ({ ...prev, nodes: [...prev.nodes, newNode] }));
  };

  const updateNode = (id: string, patch: Partial<CanvasNodeItem>) => {
    mutateDoc((prev) => ({
      ...prev,
      nodes: prev.nodes.map((n) => (n.id === id ? { ...n, ...patch } : n)),
    }));
  };

  const removeNode = (id: string) => {
    mutateDoc((prev) => ({
      ...prev,
      nodes: prev.nodes.filter((n) => n.id !== id),
    }));
  };

  const setZoom = (delta: number) => {
    mutateDoc((prev) => ({
      ...prev,
      viewport: {
        ...prev.viewport,
        zoom: Math.max(0.6, Math.min(1.5, Number((prev.viewport.zoom + delta).toFixed(2)))),
      },
    }));
  };

  const handleLoadRemoteLatest = () => {
    if (!conflictLatest) return;
    baseUpdatedAtRef.current = conflictLatest.updatedAt;
    syncedRevRef.current = revRef.current;
    docRef.current = conflictLatest.canvasData;
    setDoc(conflictLatest.canvasData);
    setDirty(false);
    setConflictLatest(null);
    setSaveError('');
    clearCanvasDraft(userId, project.id);
    onProjectSaved(conflictLatest);
    onToast('已载入云端最新画布');
  };

  const handleBack = async () => {
    if (revRef.current > syncedRevRef.current || inflightRef.current) {
      const res = await flushSaveQueue(false);
      if (!res.ok) {
        onToast('画布保存遇到冲突或网络异常，请先处理后再返回');
        return;
      }
    }
    onBack();
  };

  const handlePointerDownHeader = (e: React.PointerEvent, node: CanvasNodeItem) => {
    if ((e.target as HTMLElement).closest('button, input, textarea')) return;
    dragRef.current = {
      nodeId: node.id,
      startClientX: e.clientX,
      startClientY: e.clientY,
      origX: node.x,
      origY: node.y,
    };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const handlePointerMoveHeader = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    const zoom = doc.viewport.zoom || 1;
    const dx = Math.round((e.clientX - drag.startClientX) / zoom);
    const dy = Math.round((e.clientY - drag.startClientY) / zoom);
    updateNode(drag.nodeId, {
      x: Math.max(20, drag.origX + dx),
      y: Math.max(20, drag.origY + dy),
    });
  };

  const handlePointerEndHeader = () => {
    dragRef.current = null;
  };

  const nodeIcon = (type: CanvasNodeType) => {
    if (type === 'idea') return <Lightbulb size={14} />;
    if (type === 'script') return <Sparkles size={14} />;
    if (type === 'visual') return <Film size={14} />;
    return <Mic size={14} />;
  };

  return (
    <div className="canvas-studio">
      <header className="canvas-studio-bar">
        <button type="button" className="secondary canvas-back-btn" onClick={() => void handleBack()}>
          <ArrowLeft size={15} />
          <span>返回工作台</span>
        </button>

        <div className="canvas-studio-title">
          <strong>{project.name}</strong>
          <span>{project.style} · 玄机智能画布</span>
        </div>

        <div className="canvas-studio-tools">
          <div className="canvas-add-group" role="group" aria-label="添加画布节点">
            {(['idea', 'script', 'visual', 'audio'] as CanvasNodeType[]).map((t) => (
              <button key={t} type="button" className="canvas-chip-btn" onClick={() => addNode(t)}>
                <Plus size={13} />
                <span>{NODE_META[t].badge}</span>
              </button>
            ))}
          </div>

          <div className="canvas-zoom-group">
            <button type="button" className="icon-button" onClick={() => setZoom(-0.1)} aria-label="缩小画布">
              <ZoomOut size={15} />
            </button>
            <span>{Math.round((doc.viewport.zoom || 1) * 100)}%</span>
            <button type="button" className="icon-button" onClick={() => setZoom(0.1)} aria-label="放大画布">
              <ZoomIn size={15} />
            </button>
          </div>

          <span className={`canvas-save-state ${saveError ? 'error' : dirty ? 'dirty' : 'saved'}`}>
            {saving ? (
              <>
                <Loader2 size={13} className="spin" /> 保存中…
              </>
            ) : saveError ? (
              saveError
            ) : dirty ? (
              '有未保存更改'
            ) : (
              <>
                <CheckCircle2 size={13} /> 已同步云端
              </>
            )}
          </span>

          {conflictLatest ? (
            <>
              <button type="button" className="secondary canvas-save-btn" onClick={handleLoadRemoteLatest}>
                载入远端最新
              </button>
              <button
                type="button"
                className="primary canvas-save-btn"
                disabled={saving}
                onClick={() => void flushSaveQueue(true)}
              >
                <Save size={14} />
                <span>覆盖远端</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              className="primary canvas-save-btn"
              disabled={saving || (!dirty && !saveError)}
              onClick={() => void flushSaveQueue(false)}
            >
              <Save size={14} />
              <span>{saveError ? '重试保存' : '保存'}</span>
            </button>
          )}
        </div>
      </header>

      <div ref={stageRef} className="canvas-stage">
        <div
          className="canvas-board"
          style={{
            transform: `scale(${doc.viewport.zoom || 1})`,
            transformOrigin: '0 0',
          }}
        >
          {doc.nodes.length === 0 ? (
            <div className="canvas-empty-hint">
              <Sparkles size={28} />
              <p>画布还是空的，点击上方「+ 灵感 / 剧情 / 分镜 / 音频」添加第一张创意卡片吧。</p>
            </div>
          ) : (
            doc.nodes.map((node) => (
              <section
                key={node.id}
                className={`canvas-node node-${node.type}`}
                style={{ left: node.x, top: node.y }}
              >
                <div
                  className="canvas-node-head"
                  onPointerDown={(e) => handlePointerDownHeader(e, node)}
                  onPointerMove={handlePointerMoveHeader}
                  onPointerUp={handlePointerEndHeader}
                  onPointerCancel={handlePointerEndHeader}
                >
                  <span className="node-type-pill">
                    {nodeIcon(node.type)}
                    {NODE_META[node.type].badge}
                  </span>
                  <input
                    className="node-title-input"
                    value={node.title}
                    maxLength={48}
                    aria-label="节点标题"
                    onChange={(e) => updateNode(node.id, { title: e.target.value })}
                  />
                  <button
                    type="button"
                    className="icon-button node-delete"
                    aria-label={`删除节点 ${node.title}`}
                    onClick={() => removeNode(node.id)}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
                <textarea
                  className="node-body-input"
                  value={node.content}
                  maxLength={4000}
                  placeholder="在这里写下镜头创意、台词灵感或声音节奏…"
                  aria-label="节点内容"
                  onChange={(e) => updateNode(node.id, { content: e.target.value })}
                />
              </section>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
