import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Loader2, PlugZap, Plus, Server, SlidersHorizontal, Trash2, X, XCircle } from 'lucide-react';
import { api, ApiError } from '../lib/api';

type ProviderProtocol =
  | 'openai'
  | 'comfyui'
  | 'volcengine'
  | 'gemini'
  | 'anthropic'
  | 'modelscope'
  | 'runninghub';

type ModelKind = 'text' | 'image' | 'video';

interface AdminProviderItem {
  id: string;
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  hasApiKey: boolean;
  maskedApiKey: string;
  enabled: boolean;
  updatedAt: string;
}

interface AdminModelItem {
  id: number;
  providerId: string;
  modelName: string;
  requestModelKey: string;
  displayLabel: string;
  kind: ModelKind;
  creditCost: number;
  enabled: boolean;
  updatedAt: string;
}

interface ProviderProbeState {
  testing?: boolean;
  ok?: boolean;
  latencyMs?: number;
  message?: string;
  systemInfo?: string;
  models?: string[];
}

const PROTOCOL_LABELS: Record<ProviderProtocol, string> = {
  openai: 'OpenAI 兼容接口',
  comfyui: '本地 ComfyUI',
  volcengine: '火山方舟 Ark',
  gemini: 'Google Gemini',
  anthropic: 'Anthropic Claude',
  modelscope: '魔搭 ModelScope',
  runninghub: 'RunningHub 工作流',
};

const PROTOCOL_PRESETS: Array<{
  id: string;
  label: string;
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  placeholderUrl: string;
  keyHint: string;
  modelHint: string;
}> = [
  {
    id: 'comfyui',
    label: '本地 ComfyUI',
    name: '本机 ComfyUI 算力',
    protocol: 'comfyui',
    baseUrl: 'http://127.0.0.1:8188',
    placeholderUrl: 'http://127.0.0.1:8188 或局域网地址',
    keyHint: '本地 ComfyUI 可留空免密钥（若反向代理加了鉴权再填）',
    modelHint: '例如：flux1-dev.safetensors / sd_xl_base_1.0.safetensors',
  },
  {
    id: 'openai',
    label: 'OpenAI 兼容',
    name: '主力 OpenAI 兼容网关',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    placeholderUrl: 'https://your-gateway.example.com/v1',
    keyHint: '填写渠道 API Key（Bearer）',
    modelHint: '例如：gpt-4.1-mini / gpt-image-1 / sora-2',
  },
  {
    id: 'volcengine',
    label: '火山方舟',
    name: '火山方舟 Ark',
    protocol: 'volcengine',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    placeholderUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    keyHint: '填写火山方舟 API Key',
    modelHint: '例如：doubao-seedance-1-0-pro / ep-xxxx 接入点',
  },
  {
    id: 'gemini',
    label: 'Gemini',
    name: 'Google Gemini',
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    placeholderUrl: 'https://generativelanguage.googleapis.com/v1beta',
    keyHint: '填写 Gemini API Key',
    modelHint: '例如：gemini-2.5-flash / gemini-2.5-flash-image',
  },
  {
    id: 'anthropic',
    label: 'Claude',
    name: 'Anthropic Claude',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    placeholderUrl: 'https://api.anthropic.com/v1',
    keyHint: '填写 Anthropic API Key',
    modelHint: '例如：claude-sonnet-4-20250514',
  },
  {
    id: 'modelscope',
    label: '魔搭社区',
    name: '魔搭 ModelScope',
    protocol: 'modelscope',
    baseUrl: 'https://api-inference.modelscope.cn/v1',
    placeholderUrl: 'https://api-inference.modelscope.cn/v1',
    keyHint: '填写魔搭 Access Token',
    modelHint: '例如：Qwen/Qwen-Image / Qwen/Qwen2.5-72B-Instruct',
  },
  {
    id: 'runninghub',
    label: 'RunningHub',
    name: 'RunningHub 云端工作流',
    protocol: 'runninghub',
    baseUrl: 'https://www.runninghub.cn',
    placeholderUrl: 'https://www.runninghub.cn',
    keyHint: '填写 RunningHub OpenAPI Key',
    modelHint: '填写 RunningHub 工作流 ID（workflowId）',
  },
];

const KIND_LABELS: Record<ModelKind, string> = {
  text: '文本',
  image: '图像',
  video: '视频',
};

function findPreset(protocol: ProviderProtocol) {
  return PROTOCOL_PRESETS.find((item) => item.protocol === protocol) || PROTOCOL_PRESETS[1];
}

export function AdminModelSettingsModal({
  onClose,
  onToast,
  onModelsChanged,
}: {
  onClose: () => void;
  onToast: (message: string) => void;
  onModelsChanged?: () => void;
}) {
  const [tab, setTab] = useState<'providers' | 'models'>('providers');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [providers, setProviders] = useState<AdminProviderItem[]>([]);
  const [models, setModels] = useState<AdminModelItem[]>([]);
  const [probeMap, setProbeMap] = useState<Record<string, ProviderProbeState>>({});

  // 渠道表单状态
  const [editingProviderId, setEditingProviderId] = useState<string | undefined>(undefined);
  const [editingOriginalBaseUrl, setEditingOriginalBaseUrl] = useState('');
  const [editingOriginalProtocol, setEditingOriginalProtocol] = useState<ProviderProtocol>('openai');
  const [editingHasApiKey, setEditingHasApiKey] = useState(false);
  const [providerName, setProviderName] = useState('');
  const [providerProtocol, setProviderProtocol] = useState<ProviderProtocol>('openai');
  const [providerBaseUrl, setProviderBaseUrl] = useState('');
  const [providerApiKey, setProviderApiKey] = useState('');
  const [providerEnabled, setProviderEnabled] = useState(true);

  // 模型表单状态（独立保留 requestModelKey，编辑展示名/积分时不篡改原请求标识）
  const [editingModelId, setEditingModelId] = useState<number | undefined>(undefined);
  const [modelProviderId, setModelProviderId] = useState('');
  const [modelLabel, setModelLabel] = useState('');
  const [modelName, setModelName] = useState('');
  const [modelRequestKey, setModelRequestKey] = useState('');
  const [modelKind, setModelKind] = useState<ModelKind>('image');
  const [modelCost, setModelCost] = useState('10');
  const [modelEnabled, setModelEnabled] = useState(true);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.listAdminAiProviders();
      const nextProviders = res.providers || [];
      setProviders(nextProviders);
      setModels(res.models || []);
      // 按最新渠道列表校正当前选中的所属渠道，避免删除后残留失效 ID
      setModelProviderId((prev) =>
        nextProviders.some((p) => p.id === prev) ? prev : (nextProviders[0]?.id || ''),
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '加载模型渠道失败，请稍后重试');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const resetProviderForm = () => {
    setEditingProviderId(undefined);
    setEditingOriginalBaseUrl('');
    setEditingOriginalProtocol('openai');
    setEditingHasApiKey(false);
    setProviderName('');
    setProviderProtocol('openai');
    setProviderBaseUrl('');
    setProviderApiKey('');
    setProviderEnabled(true);
  };

  const resetModelForm = () => {
    setEditingModelId(undefined);
    setModelLabel('');
    setModelName('');
    setModelRequestKey('');
    setModelKind('image');
    setModelCost('10');
    setModelEnabled(true);
  };

  const applyPreset = (preset: (typeof PROTOCOL_PRESETS)[number]) => {
    setEditingProviderId(undefined);
    setEditingOriginalBaseUrl('');
    setEditingOriginalProtocol(preset.protocol);
    setEditingHasApiKey(false);
    setProviderName(preset.name);
    setProviderProtocol(preset.protocol);
    setProviderBaseUrl(preset.baseUrl);
    setProviderApiKey('');
    setProviderEnabled(true);
    setError('');
  };

  const submitProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedUrl = providerBaseUrl.trim().replace(/\/+$/, '');
    if (!providerName.trim() || !trimmedUrl) {
      setError('请填写渠道名称与接口地址');
      return;
    }
    const endpointChanged =
      Boolean(editingProviderId) &&
      (trimmedUrl !== editingOriginalBaseUrl.replace(/\/+$/, '') || providerProtocol !== editingOriginalProtocol);
    if (
      endpointChanged &&
      editingHasApiKey &&
      providerProtocol !== 'comfyui' &&
      !providerApiKey.trim()
    ) {
      setError('修改渠道地址或协议时必须重新填写 API 密钥，以防旧密钥发往新地址');
      return;
    }
    setSaving(true);
    setError('');
    try {
      await api.upsertAdminAiProvider({
        id: editingProviderId,
        name: providerName.trim(),
        protocol: providerProtocol,
        baseUrl: trimmedUrl,
        ...(providerApiKey.trim() ? { apiKey: providerApiKey.trim() } : {}),
        enabled: providerEnabled,
      });
      onToast(editingProviderId ? '渠道配置已更新' : '已新增模型渠道');
      resetProviderForm();
      await loadData();
      onModelsChanged?.();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '保存渠道失败');
    } finally {
      setSaving(false);
    }
  };

  const testProvider = async (item: AdminProviderItem) => {
    setProbeMap((prev) => ({ ...prev, [item.id]: { testing: true } }));
    try {
      const result = await api.testAdminAiProvider(item.id);
      setProbeMap((prev) => ({
        ...prev,
        [item.id]: {
          testing: false,
          ok: result.ok,
          latencyMs: result.latencyMs,
          message: result.message,
          systemInfo: result.systemInfo,
          models: result.models || [],
        },
      }));
      onToast(result.ok ? `${item.name} 测通成功（${result.latencyMs}ms）` : `${item.name} 连通异常：${result.message}`);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : '测试请求失败';
      setProbeMap((prev) => ({
        ...prev,
        [item.id]: { testing: false, ok: false, message },
      }));
    }
  };

  const quickBindModel = (provider: AdminProviderItem, discoveredModel: string) => {
    setTab('models');
    setEditingModelId(undefined);
    setModelProviderId(provider.id);
    setModelName(discoveredModel);
    setModelRequestKey(discoveredModel);
    const shortName = discoveredModel.replace(/\.(safetensors|ckpt|pt)$/i, '');
    setModelLabel(provider.protocol === 'comfyui' ? `本地 · ${shortName}` : shortName);
    setModelKind(provider.protocol === 'comfyui' || provider.protocol === 'runninghub' ? 'image' : 'text');
    setModelCost(provider.protocol === 'comfyui' ? '0' : '5');
    setModelEnabled(true);
    onToast(`已带入模型「${discoveredModel}」，确认后点击添加即可在画布使用`);
  };

  const removeProvider = async (item: AdminProviderItem) => {
    setSaving(true);
    setError('');
    try {
      await api.deleteAdminAiProvider(item.id);
      onToast(`已删除渠道「${item.name}」`);
      if (editingProviderId === item.id) resetProviderForm();
      await loadData();
      onModelsChanged?.();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '删除渠道失败');
    } finally {
      setSaving(false);
    }
  };

  const submitModel = async (e: React.FormEvent) => {
    e.preventDefault();
    const validProvider = providers.find((p) => p.id === modelProviderId) || providers[0];
    if (!validProvider) {
      setError('请先在「模型渠道」中添加至少一个渠道');
      return;
    }
    if (!modelName.trim() || !modelLabel.trim()) {
      setError('请填写模型标识与显示名称');
      return;
    }
    const costNum = Math.max(0, Math.floor(Number(modelCost) || 0));
    const effectiveKey = modelRequestKey.trim() || modelName.trim();
    setSaving(true);
    setError('');
    try {
      await api.upsertAdminAiModel({
        id: editingModelId,
        providerId: validProvider.id,
        modelName: modelName.trim(),
        requestModelKey: effectiveKey,
        displayLabel: modelLabel.trim(),
        kind: modelKind,
        creditCost: costNum,
        enabled: modelEnabled,
      });
      onToast(editingModelId ? '模型配置已更新' : '已添加画布模型');
      resetModelForm();
      await loadData();
      onModelsChanged?.();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '保存模型失败');
    } finally {
      setSaving(false);
    }
  };

  const removeModel = async (item: AdminModelItem) => {
    setSaving(true);
    setError('');
    try {
      await api.deleteAdminAiModel(item.id);
      onToast(`已删除模型「${item.displayLabel}」`);
      if (editingModelId === item.id) resetModelForm();
      await loadData();
      onModelsChanged?.();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '删除模型失败');
    } finally {
      setSaving(false);
    }
  };

  const providerMap = new Map(providers.map((p) => [p.id, p]));
  const activePreset = findPreset(providerProtocol);
  const selectedModelProvider = providerMap.get(modelProviderId);
  const modelPreset = selectedModelProvider ? findPreset(selectedModelProvider.protocol) : activePreset;

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="模型接口设置" onClick={onClose}>
      <div className="modal-card admin-model-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div className="admin-model-title-wrap">
            <SlidersHorizontal size={18} />
            <div>
              <h2>模型接口与多渠道算力设置</h2>
              <p>支持本地 ComfyUI 免密钥直连与火山方舟、Gemini、Claude、魔搭、RunningHub、OpenAI 多渠道统一调度。</p>
            </div>
          </div>
          <button type="button" className="icon-button" aria-label="关闭模型接口设置" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div className="admin-model-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'providers'}
            className={`admin-model-tab ${tab === 'providers' ? 'active' : ''}`}
            onClick={() => setTab('providers')}
          >
            <Server size={15} />
            <span>模型渠道（{providers.length}）</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'models'}
            className={`admin-model-tab ${tab === 'models' ? 'active' : ''}`}
            onClick={() => setTab('models')}
          >
            <Plus size={15} />
            <span>画布模型清单（{models.length}）</span>
          </button>
        </div>

        {error && <div className="form-error" role="alert">{error}</div>}

        {loading ? (
          <div className="admin-model-loading">
            <Loader2 size={20} className="spin" />
            <span>正在读取渠道与模型配置…</span>
          </div>
        ) : tab === 'providers' ? (
          <div className="admin-model-grid">
            <form className="admin-model-form" onSubmit={submitProvider}>
              <h3>{editingProviderId ? '编辑渠道' : '新增模型渠道'}</h3>
              <div className="admin-preset-bar" aria-label="常用渠道快捷模板">
                {PROTOCOL_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className={`admin-preset-chip ${providerProtocol === preset.protocol && !editingProviderId ? 'active' : ''}`}
                    onClick={() => applyPreset(preset)}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              <label>
                <span>渠道名称</span>
                <input
                  value={providerName}
                  onChange={(e) => setProviderName(e.target.value)}
                  placeholder="例如：本机 ComfyUI / 火山方舟 / 魔搭生图"
                  required
                />
              </label>
              <label>
                <span>协议类型</span>
                <select
                  value={providerProtocol}
                  onChange={(e) => {
                    const nextProtocol = e.target.value as ProviderProtocol;
                    setProviderProtocol(nextProtocol);
                    if (!editingProviderId && !providerBaseUrl.trim()) {
                      setProviderBaseUrl(findPreset(nextProtocol).baseUrl);
                    }
                  }}
                >
                  <option value="comfyui">本地 / 局域网 ComfyUI（免密钥直连）</option>
                  <option value="openai">OpenAI 兼容接口（/v1）</option>
                  <option value="volcengine">火山方舟 Ark（文本 / 生图 / 视频）</option>
                  <option value="gemini">Google Gemini（文本 / 生图）</option>
                  <option value="anthropic">Anthropic Claude（文本）</option>
                  <option value="modelscope">魔搭 ModelScope（文本 / 异步生图）</option>
                  <option value="runninghub">RunningHub 云端 ComfyUI 工作流</option>
                </select>
              </label>
              <label>
                <span>接口地址（Base URL）</span>
                <input
                  value={providerBaseUrl}
                  onChange={(e) => setProviderBaseUrl(e.target.value)}
                  placeholder={activePreset.placeholderUrl}
                  required
                />
              </label>
              <label>
                <span>
                  API 密钥
                  {providerProtocol === 'comfyui'
                    ? '（可选，本地默认免密钥）'
                    : editingProviderId
                      ? '（地址与协议不变时留空保留原密钥）'
                      : ''}
                </span>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={providerApiKey}
                  onChange={(e) => setProviderApiKey(e.target.value)}
                  placeholder={activePreset.keyHint}
                />
              </label>
              <label className="admin-model-check">
                <input
                  type="checkbox"
                  checked={providerEnabled}
                  onChange={(e) => setProviderEnabled(e.target.checked)}
                />
                <span>启用该渠道</span>
              </label>
              <div className="admin-model-form-actions">
                <button type="submit" className="primary" disabled={saving}>
                  {saving ? '保存中…' : editingProviderId ? '更新渠道' : '添加渠道'}
                </button>
                {editingProviderId && (
                  <button type="button" className="secondary" onClick={resetProviderForm}>
                    取消编辑
                  </button>
                )}
              </div>
            </form>

            <div className="admin-model-list">
              <h3>已配置渠道</h3>
              {providers.length === 0 ? (
                <div className="admin-model-empty">暂未添加渠道，可在左侧一键选用「本地 ComfyUI」或任意云端渠道模板。</div>
              ) : (
                providers.map((item) => {
                  const probe = probeMap[item.id];
                  return (
                    <div className="admin-model-row admin-model-row--stack" key={item.id}>
                      <div className="admin-model-row-main">
                        <div className="admin-model-row-info">
                          <div className="admin-model-row-head">
                            <strong>{item.name}</strong>
                            <span className="admin-model-tag">{PROTOCOL_LABELS[item.protocol] || item.protocol}</span>
                            <span className={`admin-model-status ${item.enabled ? 'on' : 'off'}`}>
                              {item.enabled ? '已启用' : '已停用'}
                            </span>
                          </div>
                          <small>{item.baseUrl}</small>
                          <small>
                            密钥：
                            {item.hasApiKey
                              ? item.maskedApiKey
                              : item.protocol === 'comfyui'
                                ? '免密钥直连'
                                : '未填写（仅可使用用户自备密钥）'}
                          </small>
                        </div>
                        <div className="admin-model-row-actions">
                          <button
                            type="button"
                            className="secondary admin-test-btn"
                            disabled={Boolean(probe?.testing)}
                            onClick={() => void testProvider(item)}
                          >
                            {probe?.testing ? <Loader2 size={13} className="spin" /> : <PlugZap size={13} />}
                            <span>{probe?.testing ? '测试中' : '测试连通'}</span>
                          </button>
                          <button
                            type="button"
                            className="secondary"
                            onClick={() => {
                              setEditingProviderId(item.id);
                              setEditingOriginalBaseUrl(item.baseUrl);
                              setEditingOriginalProtocol(item.protocol);
                              setEditingHasApiKey(item.hasApiKey);
                              setProviderName(item.name);
                              setProviderProtocol(item.protocol);
                              setProviderBaseUrl(item.baseUrl);
                              setProviderApiKey('');
                              setProviderEnabled(item.enabled);
                            }}
                          >
                            编辑
                          </button>
                          <button
                            type="button"
                            className="icon-button danger"
                            aria-label={`删除渠道 ${item.name}`}
                            disabled={saving}
                            onClick={() => void removeProvider(item)}
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      </div>
                      {probe && !probe.testing && (
                        <div className={`admin-probe-result ${probe.ok ? 'ok' : 'fail'}`}>
                          <div className="admin-probe-head">
                            {probe.ok ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
                            <span>
                              {probe.message}
                              {typeof probe.latencyMs === 'number' ? `（${probe.latencyMs}ms）` : ''}
                            </span>
                          </div>
                          {probe.systemInfo && <small className="admin-probe-meta">{probe.systemInfo}</small>}
                          {probe.ok && probe.models && probe.models.length > 0 && (
                            <div className="admin-probe-models">
                              <span className="admin-probe-models-label">点击模型一键带入配置：</span>
                              <div className="admin-probe-chips">
                                {probe.models.slice(0, 12).map((discovered) => (
                                  <button
                                    key={discovered}
                                    type="button"
                                    className="admin-probe-chip"
                                    onClick={() => quickBindModel(item, discovered)}
                                  >
                                    + {discovered}
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        ) : (
          <div className="admin-model-grid">
            <form className="admin-model-form" onSubmit={submitModel}>
              <h3>{editingModelId ? '编辑模型' : '新增画布模型'}</h3>
              <label>
                <span>所属渠道</span>
                <select
                  value={modelProviderId}
                  onChange={(e) => setModelProviderId(e.target.value)}
                  required
                >
                  {providers.length === 0 && <option value="">请先添加渠道</option>}
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}（{PROTOCOL_LABELS[p.protocol] || p.protocol}）
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <span>画布展示名称</span>
                <input
                  value={modelLabel}
                  onChange={(e) => setModelLabel(e.target.value)}
                  placeholder="例如：本机 Flux 绘图 / 火山视频主力"
                  required
                />
              </label>
              <label>
                <span>
                  {selectedModelProvider?.protocol === 'comfyui'
                    ? 'ComfyUI Checkpoint 文件名'
                    : selectedModelProvider?.protocol === 'runninghub'
                      ? 'RunningHub 工作流 ID（workflowId）'
                      : '上游模型 ID'}
                </span>
                <input
                  value={modelName}
                  onChange={(e) => setModelName(e.target.value)}
                  placeholder={modelPreset.modelHint}
                  required
                />
              </label>
              <label>
                <span>请求路由标识（选填，留空同上游模型 ID）</span>
                <input
                  value={modelRequestKey}
                  onChange={(e) => setModelRequestKey(e.target.value)}
                  placeholder="用于区分不同渠道的同名模型"
                />
              </label>
              <div className="admin-model-two-col">
                <label>
                  <span>能力类型</span>
                  <select value={modelKind} onChange={(e) => setModelKind(e.target.value as ModelKind)}>
                    <option value="text">文本（对话 / 润色 / Agent）</option>
                    <option value="image">图像（生图 / 改图）</option>
                    <option value="video">视频（图生 / 文生视频）</option>
                  </select>
                </label>
                <label>
                  <span>单次积分消耗</span>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    value={modelCost}
                    onChange={(e) => setModelCost(e.target.value)}
                  />
                </label>
              </div>
              <label className="admin-model-check">
                <input
                  type="checkbox"
                  checked={modelEnabled}
                  onChange={(e) => setModelEnabled(e.target.checked)}
                />
                <span>在画布模型下拉框中显示</span>
              </label>
              <div className="admin-model-form-actions">
                <button type="submit" className="primary" disabled={saving || providers.length === 0}>
                  {saving ? '保存中…' : editingModelId ? '更新模型' : '添加模型'}
                </button>
                {editingModelId && (
                  <button type="button" className="secondary" onClick={resetModelForm}>
                    取消编辑
                  </button>
                )}
              </div>
            </form>

            <div className="admin-model-list">
              <h3>已配置模型</h3>
              {models.length === 0 ? (
                <div className="admin-model-empty">暂未自定义模型，画布默认展示待配置提示清单。</div>
              ) : (
                models.map((item) => (
                  <div className="admin-model-row" key={item.id}>
                    <div className="admin-model-row-info">
                      <div className="admin-model-row-head">
                        <strong>{item.displayLabel}</strong>
                        <span className="admin-model-tag">{KIND_LABELS[item.kind] || item.kind}</span>
                        <span className="admin-model-cost">✦ {item.creditCost}</span>
                      </div>
                      <small>
                        {item.modelName}（标识：{item.requestModelKey}）· {providerMap.get(item.providerId)?.name || item.providerId}
                      </small>
                    </div>
                    <div className="admin-model-row-actions">
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => {
                          setEditingModelId(item.id);
                          setModelProviderId(item.providerId);
                          setModelLabel(item.displayLabel);
                          setModelName(item.modelName);
                          setModelRequestKey(item.requestModelKey);
                          setModelKind(item.kind);
                          setModelCost(String(item.creditCost));
                          setModelEnabled(item.enabled);
                        }}
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        className="icon-button danger"
                        aria-label={`删除模型 ${item.displayLabel}`}
                        disabled={saving}
                        onClick={() => void removeModel(item)}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
