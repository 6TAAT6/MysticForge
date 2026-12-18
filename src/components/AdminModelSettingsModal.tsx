import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Coins,
  KeyRound,
  Loader2,
  PlugZap,
  Plus,
  ReceiptText,
  Search,
  Server,
  Shield,
  ShieldCheck,
  Trash2,
  UserPlus,
  Users,
  X,
  XCircle,
} from 'lucide-react';
import type { AdminUserSummary, CreditLedgerItem } from '../../shared/types';
import { api, ApiError } from '../lib/api';
import { creditBizLabel, formatFullTime, parseStrictCreditDelta } from '../model';

type ProviderProtocol =
  | 'openai'
  | 'comfyui'
  | 'volcengine'
  | 'gemini'
  | 'anthropic'
  | 'modelscope'
  | 'runninghub';

type ModelKind = 'text' | 'image' | 'video';
export type AdminConsoleTab = 'members' | 'providers' | 'models';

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
    keyHint: '免密钥可留空',
    modelHint: '例如：flux1-dev.safetensors / sd_xl_base_1.0.safetensors',
  },
  {
    id: 'openai',
    label: 'OpenAI 兼容',
    name: '主力 OpenAI 兼容网关',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    placeholderUrl: 'https://your-gateway.example.com/v1',
    keyHint: '填写渠道 API Key',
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
    modelHint: '例如：doubao-seedance-1-0-pro / ep-xxxx',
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

function makeIdempotencyKey(): string {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `adm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function AdminModelSettingsModal({
  currentUserId,
  initialTab = 'members',
  onClose,
  onToast,
  onModelsChanged,
  onOwnCreditsChanged,
}: {
  currentUserId?: string;
  initialTab?: AdminConsoleTab;
  onClose: () => void;
  onToast: (message: string) => void;
  onModelsChanged?: () => void;
  onOwnCreditsChanged?: (credits: number) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<AdminConsoleTab>(initialTab);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const el = dialogRef.current;
    if (el && !el.open) el.showModal();
    return () => {
      if (el?.open) el.close();
    };
  }, []);

  // 员工与积分状态
  const [users, setUsers] = useState<AdminUserSummary[]>([]);
  const [memberSearch, setMemberSearch] = useState('');
  const [memberFormMode, setMemberFormMode] = useState<'adjust' | 'create'>('adjust');
  const [targetPhone, setTargetPhone] = useState('');
  const [adjustDelta, setAdjustDelta] = useState('500');
  const [adjustNote, setAdjustNote] = useState('管理员发放创作积分');
  const pendingAdjustKeyRef = useRef<{ signature: string; key: string } | null>(null);

  // 新建员工表单
  const [newPhone, setNewPhone] = useState('');
  const [newNickname, setNewNickname] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState<'member' | 'admin'>('member');
  const [newCredits, setNewCredits] = useState('200');

  // 查看员工流水 / 重置密码行内态
  const [ledgerUserId, setLedgerUserId] = useState<string | null>(null);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [ledgerItems, setLedgerItems] = useState<CreditLedgerItem[]>([]);
  const [resetPwdUserId, setResetPwdUserId] = useState<string | null>(null);
  const [resetPwdValue, setResetPwdValue] = useState('');

  // 模型渠道与画布模型状态
  const [providers, setProviders] = useState<AdminProviderItem[]>([]);
  const [models, setModels] = useState<AdminModelItem[]>([]);
  const [probeMap, setProbeMap] = useState<Record<string, ProviderProbeState>>({});

  // 渠道表单
  const [editingProviderId, setEditingProviderId] = useState<string | undefined>(undefined);
  const [editingOriginalBaseUrl, setEditingOriginalBaseUrl] = useState('');
  const [editingOriginalProtocol, setEditingOriginalProtocol] = useState<ProviderProtocol>('openai');
  const [editingHasApiKey, setEditingHasApiKey] = useState(false);
  const [providerName, setProviderName] = useState('');
  const [providerProtocol, setProviderProtocol] = useState<ProviderProtocol>('openai');
  const [providerBaseUrl, setProviderBaseUrl] = useState('');
  const [providerApiKey, setProviderApiKey] = useState('');
  const [providerEnabled, setProviderEnabled] = useState(true);

  // 模型表单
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
      const [usersResult, providerResult] = await Promise.allSettled([
        api.getAdminUsers(),
        api.listAdminAiProviders(),
      ]);
      const errors: string[] = [];

      if (usersResult.status === 'fulfilled') {
        const nextUsers = usersResult.value.users || [];
        setUsers(nextUsers);
        if (currentUserId) {
          const self = nextUsers.find((u) => u.id === currentUserId);
          if (self) onOwnCreditsChanged?.(self.credits);
        }
        setTargetPhone((prev) => prev || nextUsers[0]?.phone || '');
      } else {
        const err = usersResult.reason;
        errors.push(err instanceof ApiError ? err.message : '加载员工列表失败');
      }

      if (providerResult.status === 'fulfilled') {
        const nextProviders = providerResult.value.providers || [];
        setProviders(nextProviders);
        setModels(providerResult.value.models || []);
        setModelProviderId((prev) =>
          nextProviders.some((p) => p.id === prev) ? prev : (nextProviders[0]?.id || ''),
        );
      } else {
        const err = providerResult.reason;
        errors.push(err instanceof ApiError ? err.message : '加载模型渠道失败');
      }

      if (errors.length > 0) setError(errors.join('；'));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '加载管理后台数据失败');
    } finally {
      setLoading(false);
    }
  }, [currentUserId, onOwnCreditsChanged]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const filteredUsers = useMemo(() => {
    const q = memberSearch.trim().toLowerCase();
    if (!q) return users;
    return users.filter(
      (u) =>
        u.nickname.toLowerCase().includes(q) ||
        u.phone.includes(q) ||
        u.maskedPhone.includes(q),
    );
  }, [memberSearch, users]);

  const totalCredits = useMemo(() => users.reduce((sum, u) => sum + u.credits, 0), [users]);
  const adminCount = useMemo(() => users.filter((u) => u.role === 'admin').length, [users]);

  const submitCreditAdjust = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const parsedDelta = parseStrictCreditDelta(adjustDelta);
    if (parsedDelta === null) {
      setError('请输入非零纯整数积分');
      return;
    }
    const cleanPhone = targetPhone.trim();
    if (!/^1[3-9]\d{9}$/.test(cleanPhone)) {
      setError('请选择或输入正确的 11 位员工手机号');
      return;
    }
    const cleanNote = adjustNote.trim();
    if (!cleanNote) {
      setError('请填写积分变动备注');
      return;
    }
    const signature = `${cleanPhone}|${parsedDelta}|${cleanNote}`;
    if (!pendingAdjustKeyRef.current || pendingAdjustKeyRef.current.signature !== signature) {
      pendingAdjustKeyRef.current = { signature, key: makeIdempotencyKey() };
    }
    setSaving(true);
    try {
      const res = await api.adminAdjustCredits({
        targetPhone: cleanPhone,
        delta: parsedDelta,
        note: cleanNote,
        idempotencyKey: pendingAdjustKeyRef.current.key,
      });
      pendingAdjustKeyRef.current = null;
      onToast(`已为 ${res.targetUser.nickname} ${parsedDelta > 0 ? `+${parsedDelta}` : parsedDelta} 积分`);
      await loadData();
      if (ledgerUserId && ledgerUserId === res.targetUser.id) {
        void toggleUserLedger(res.targetUser.id, true);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status >= 400 && err.status < 500) {
        pendingAdjustKeyRef.current = null;
      }
      setError(err instanceof ApiError ? err.message : '调整积分失败');
    } finally {
      setSaving(false);
    }
  };

  const submitCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const phone = newPhone.trim();
    if (!/^1[3-9]\d{9}$/.test(phone)) {
      setError('请输入有效的 11 位手机号');
      return;
    }
    if (newPassword.length < 6) {
      setError('初始密码至少 6 位');
      return;
    }
    const initialCredits = Math.max(0, Math.floor(Number(newCredits) || 0));
    setSaving(true);
    try {
      const res = await api.adminCreateUser({
        phone,
        password: newPassword,
        nickname: newNickname.trim() || undefined,
        role: newRole,
        initialCredits,
      });
      onToast(`已开通账号「${res.user.nickname}」（✦ ${res.user.credits}）`);
      setNewPhone('');
      setNewNickname('');
      setNewPassword('');
      setNewRole('member');
      setNewCredits('200');
      setTargetPhone(res.user.phone);
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '创建员工账号失败');
    } finally {
      setSaving(false);
    }
  };

  const toggleUserRole = async (target: AdminUserSummary) => {
    const nextRole = target.role === 'admin' ? 'member' : 'admin';
    setSaving(true);
    setError('');
    try {
      await api.adminUpdateUser(target.id, { role: nextRole });
      onToast(`已将「${target.nickname}」设为${nextRole === 'admin' ? '主管理员' : '普通员工'}`);
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '修改角色失败');
    } finally {
      setSaving(false);
    }
  };

  const submitResetPassword = async (target: AdminUserSummary) => {
    if (resetPwdValue.length < 6) {
      setError('新密码至少 6 位');
      return;
    }
    setSaving(true);
    setError('');
    try {
      await api.adminUpdateUser(target.id, { password: resetPwdValue });
      onToast(`已重置「${target.nickname}」的登录密码`);
      setResetPwdUserId(null);
      setResetPwdValue('');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '重置密码失败');
    } finally {
      setSaving(false);
    }
  };

  const toggleUserLedger = async (userId: string, forceReload = false) => {
    if (!forceReload && ledgerUserId === userId) {
      setLedgerUserId(null);
      return;
    }
    setLedgerUserId(userId);
    setLedgerLoading(true);
    try {
      const res = await api.getAdminUserLedger(userId);
      setLedgerItems(res.ledger || []);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '读取员工积分流水失败');
    } finally {
      setLedgerLoading(false);
    }
  };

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
    if (endpointChanged && editingHasApiKey && providerProtocol !== 'comfyui' && !providerApiKey.trim()) {
      setError('修改渠道地址或协议时必须重新填写 API 密钥');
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
      setProbeMap((prev) => ({ ...prev, [item.id]: { testing: false, ok: false, message } }));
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
    setModelCost(provider.protocol === 'comfyui' ? '5' : '10');
    setModelEnabled(true);
    onToast(`已带入模型「${discoveredModel}」，确认积分定价后添加即可`);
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
      onToast(editingModelId ? '模型配置已更新' : '已添加平台模型');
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
    <dialog
      ref={dialogRef}
      className="dialog admin-model-modal admin-console-modal"
      aria-labelledby="admin-console-heading"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && (e.clientX !== 0 || e.clientY !== 0)) {
          const r = e.currentTarget.getBoundingClientRect();
          if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
            onClose();
          }
        }
      }}
    >
      <div className="dialog-head">
        <div className="admin-model-title-wrap">
          <ShieldCheck size={19} />
          <div>
            <h2 id="admin-console-heading">主管理员后台</h2>
          </div>
        </div>
        <button type="button" className="icon-button" aria-label="关闭管理后台" onClick={onClose}>
          <X size={18} />
        </button>
      </div>

        <div className="admin-model-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'members'}
            className={`admin-model-tab ${tab === 'members' ? 'active' : ''}`}
            onClick={() => setTab('members')}
          >
            <Users size={15} />
            <span>员工与积分（{users.length}）</span>
          </button>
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
            <span>模型定价（{models.length}）</span>
          </button>
        </div>

        {error && <div className="form-error" role="alert">{error}</div>}

        {loading ? (
          <div className="admin-model-loading">
            <Loader2 size={20} className="spin" />
            <span>正在加载管理数据…</span>
          </div>
        ) : tab === 'members' ? (
          <div className="admin-members-wrap">
            <div className="admin-kpi-row">
              <div className="admin-kpi-card">
                <span>注册成员</span>
                <strong>{users.length}</strong>
              </div>
              <div className="admin-kpi-card">
                <span>主管理员</span>
                <strong>{adminCount}</strong>
              </div>
              <div className="admin-kpi-card">
                <span>全员可用积分</span>
                <strong>✦ {totalCredits.toLocaleString('zh-CN')}</strong>
              </div>
            </div>

            <div className="admin-model-grid">
              <div className="admin-model-form">
                <div className="admin-subtab-row">
                  <button
                    type="button"
                    className={`admin-subtab ${memberFormMode === 'adjust' ? 'active' : ''}`}
                    onClick={() => { setMemberFormMode('adjust'); setError(''); }}
                  >
                    <Coins size={14} />
                    <span>发放 / 扣减积分</span>
                  </button>
                  <button
                    type="button"
                    className={`admin-subtab ${memberFormMode === 'create' ? 'active' : ''}`}
                    onClick={() => { setMemberFormMode('create'); setError(''); }}
                  >
                    <UserPlus size={14} />
                    <span>开通员工账号</span>
                  </button>
                </div>

                {memberFormMode === 'adjust' ? (
                  <form className="admin-inline-form" onSubmit={submitCreditAdjust}>
                    <label>
                      <span>目标员工手机号</span>
                      <input
                        value={targetPhone}
                        onChange={(e) => setTargetPhone(e.target.value)}
                        placeholder="在右侧点选员工，或直接输入 11 位手机号"
                        required
                      />
                    </label>
                    <label>
                      <span>变动积分（正数发放，负数扣减）</span>
                      <input
                        value={adjustDelta}
                        onChange={(e) => setAdjustDelta(e.target.value)}
                        placeholder="例如 500 或 -100"
                        required
                      />
                    </label>
                    <div className="admin-preset-bar">
                      {['+100', '+500', '+1000', '+5000', '-100'].map((val) => (
                        <button
                          key={val}
                          type="button"
                          className="admin-preset-chip"
                          onClick={() => setAdjustDelta(val.replace('+', ''))}
                        >
                          {val}
                        </button>
                      ))}
                    </div>
                    <label>
                      <span>备注</span>
                      <input
                        value={adjustNote}
                        onChange={(e) => setAdjustNote(e.target.value)}
                        placeholder="例如：本月创作额度发放"
                        required
                      />
                    </label>
                    <div className="admin-model-form-actions">
                      <button type="submit" className="primary" disabled={saving}>
                        {saving ? '提交中…' : '确认调账'}
                      </button>
                    </div>
                  </form>
                ) : (
                  <form className="admin-inline-form" onSubmit={submitCreateUser}>
                    <label>
                      <span>手机号</span>
                      <input
                        value={newPhone}
                        onChange={(e) => setNewPhone(e.target.value)}
                        placeholder="11 位手机号"
                        required
                      />
                    </label>
                    <label>
                      <span>员工姓名 / 昵称</span>
                      <input
                        value={newNickname}
                        onChange={(e) => setNewNickname(e.target.value)}
                        placeholder="例如：剪辑组-小林"
                      />
                    </label>
                    <label>
                      <span>初始登录密码</span>
                      <input
                        type="password"
                        autoComplete="new-password"
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                        placeholder="至少 6 位"
                        required
                      />
                    </label>
                    <div className="admin-model-two-col">
                      <label>
                        <span>账号权限</span>
                        <select value={newRole} onChange={(e) => setNewRole(e.target.value as 'member' | 'admin')}>
                          <option value="member">员工（仅积分使用）</option>
                          <option value="admin">主管理员（最高权限）</option>
                        </select>
                      </label>
                      <label>
                        <span>初始积分</span>
                        <input
                          type="number"
                          min={0}
                          step={1}
                          value={newCredits}
                          onChange={(e) => setNewCredits(e.target.value)}
                        />
                      </label>
                    </div>
                    <div className="admin-model-form-actions">
                      <button type="submit" className="primary" disabled={saving}>
                        {saving ? '开通中…' : '立即开通账号'}
                      </button>
                    </div>
                  </form>
                )}
              </div>

              <div className="admin-model-list">
                <div className="admin-list-head">
                  <h3>员工列表</h3>
                  <div className="admin-search-box">
                    <Search size={13} />
                    <input
                      value={memberSearch}
                      onChange={(e) => setMemberSearch(e.target.value)}
                      placeholder="搜姓名或手机号…"
                    />
                  </div>
                </div>

                {filteredUsers.length === 0 ? (
                  <div className="admin-model-empty">没有匹配的账号</div>
                ) : (
                  filteredUsers.map((member) => {
                    const isSelf = member.id === currentUserId;
                    const showingLedger = ledgerUserId === member.id;
                    const resettingPwd = resetPwdUserId === member.id;
                    return (
                      <div className="admin-model-row admin-model-row--stack" key={member.id}>
                        <div className="admin-model-row-main">
                          <div className="admin-model-row-info">
                            <div className="admin-model-row-head">
                              <strong>{member.nickname}</strong>
                              <span className={`admin-role-pill ${member.role === 'admin' ? 'is-admin' : ''}`}>
                                {member.role === 'admin' ? '主管理员' : '员工'}
                              </span>
                              <span className="admin-model-cost">✦ {member.credits.toLocaleString('zh-CN')}</span>
                            </div>
                            <small>
                              {member.phone} · 注册于 {formatFullTime(member.createdAt)}
                            </small>
                          </div>
                          <div className="admin-model-row-actions">
                            <button
                              type="button"
                              className="secondary admin-test-btn"
                              onClick={() => {
                                setMemberFormMode('adjust');
                                setTargetPhone(member.phone);
                              }}
                            >
                              <Coins size={12} />
                              <span>调积分</span>
                            </button>
                            <button
                              type="button"
                              className="secondary admin-test-btn"
                              onClick={() => void toggleUserLedger(member.id)}
                            >
                              <ReceiptText size={12} />
                              <span>{showingLedger ? '收起流水' : '流水'}</span>
                            </button>
                            <button
                              type="button"
                              className="secondary admin-test-btn"
                              onClick={() => {
                                setResetPwdUserId(resettingPwd ? null : member.id);
                                setResetPwdValue('');
                              }}
                            >
                              <KeyRound size={12} />
                              <span>改密</span>
                            </button>
                            {!isSelf && (
                              <button
                                type="button"
                                className="secondary admin-test-btn"
                                disabled={saving}
                                onClick={() => void toggleUserRole(member)}
                              >
                                <Shield size={12} />
                                <span>{member.role === 'admin' ? '降为员工' : '设管理员'}</span>
                              </button>
                            )}
                          </div>
                        </div>

                        {resettingPwd && (
                          <div className="admin-inline-reset">
                            <input
                              type="password"
                              autoComplete="new-password"
                              value={resetPwdValue}
                              onChange={(e) => setResetPwdValue(e.target.value)}
                              placeholder="输入新密码（至少 6 位）"
                            />
                            <button
                              type="button"
                              className="primary"
                              disabled={saving}
                              onClick={() => void submitResetPassword(member)}
                            >
                              确认重置
                            </button>
                          </div>
                        )}

                        {showingLedger && (
                          <div className="admin-member-ledger">
                            {ledgerLoading ? (
                              <small>正在加载流水…</small>
                            ) : ledgerItems.length === 0 ? (
                              <small>暂无积分流水记录</small>
                            ) : (
                              ledgerItems.slice(0, 12).map((row) => (
                                <div className="admin-ledger-row" key={row.id}>
                                  <div>
                                    <span>{row.note || creditBizLabel(row.bizType)}</span>
                                    <small>{formatFullTime(row.createdAt)}</small>
                                  </div>
                                  <strong className={row.delta > 0 ? 'plus' : 'minus'}>
                                    {row.delta > 0 ? `+${row.delta}` : row.delta}
                                    <small>余 {row.balanceAfter}</small>
                                  </strong>
                                </div>
                              ))
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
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
                    ? '（选填）'
                    : editingProviderId
                      ? '（留空保留原密钥）'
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
                <div className="admin-model-empty">暂未添加渠道</div>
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
                                : '未填写（请补填后方可供员工调用）'}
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
              <h3>{editingModelId ? '编辑模型' : '新增平台模型'}</h3>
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
                <span>显示名称</span>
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
                <span>请求路由标识（选填）</span>
                <input
                  value={modelRequestKey}
                  onChange={(e) => setModelRequestKey(e.target.value)}
                  placeholder="留空同上游模型 ID"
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
                  <span>画布单次积分消耗</span>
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
                <span>
                  {modelKind === 'text'
                    ? '启用此文本模型（智能画布按上表积分计费；支持主流文本协议的模型同时供剧本智能体按任务档位 5/15 积分调用）'
                    : '启用此模型（供智能画布按上表配置的积分调用）'}
                </span>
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
                <div className="admin-model-empty">暂未配置模型</div>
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
    </dialog>
  );
}
