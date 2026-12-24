import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Chrome,
  Clock,
  FlaskConical,
  KeyRound,
  Loader2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  XCircle,
} from 'lucide-react';
import { api } from '../api';
import { confirmDialog } from './ConfirmDialogHost';
import type {
  CdpStatusResult,
  SafeTestEnvProfile,
  TestAuthType,
  TestBrowserMode,
  TestStorageKind,
} from '../types';

interface StorageDraftRow {
  id?: string;
  storage: TestStorageKind;
  key: string;
  value: string;
  has_value: boolean;
  value_masked: string;
  jwtLabel: string;
  jwtExpired: boolean;
  jwtSoon: boolean;
}

interface TestEnvSettingsTabProps {
  profiles: SafeTestEnvProfile[];
  onProfilesChange: (next: SafeTestEnvProfile[]) => void;
}

const INPUT_CLS =
  'w-full bg-white border border-[#E4E4E7] rounded-md px-3 py-1.5 text-xs text-[#111113] placeholder:text-[#71717A] focus:outline-none focus:border-[#18181B] transition';

function browserModeLabel(mode: TestBrowserMode, cdpPort: number): string {
  if (mode === 'fresh_headed') return '新开独立浏览器（非无头可见 · 支持并行）';
  if (mode === 'fresh_headless') return '新开独立浏览器（无头静默 · 支持并行）';
  return `复用本机调试浏览器（CDP :${cdpPort || 9222}）`;
}

function browserModeShort(mode: TestBrowserMode, cdpPort: number): string {
  if (mode === 'fresh_headed') return '独立可见 · 可并行';
  if (mode === 'fresh_headless') return '独立无头 · 可并行';
  return `CDP :${cdpPort || 9222}`;
}

export function TestEnvSettingsTab({
  profiles,
  onProfilesChange,
}: TestEnvSettingsTabProps) {
  const [editingId, setEditingId] = useState('');
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [browserMode, setBrowserMode] = useState<TestBrowserMode>('fresh_headed');
  const [cdpPort, setCdpPort] = useState('9222');
  const [authType, setAuthType] = useState<TestAuthType>('storage');
  const [storageRows, setStorageRows] = useState<StorageDraftRow[]>([
    {
      storage: 'localStorage',
      key: '',
      value: '',
      has_value: false,
      value_masked: '',
      jwtLabel: '',
      jwtExpired: false,
      jwtSoon: false,
    },
  ]);
  const [loginUrl, setLoginUrl] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [hasSavedPassword, setHasSavedPassword] = useState(false);
  const [passwordMasked, setPasswordMasked] = useState('');
  const [clearPassword, setClearPassword] = useState(false);
  const [extraNotes, setExtraNotes] = useState('');

  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState('');
  const [err, setErr] = useState('');
  const [okMsg, setOkMsg] = useState('');

  // Inline quick token refresh for an existing card
  const [quickTokenEnvId, setQuickTokenEnvId] = useState('');
  const [quickTokenEntryId, setQuickTokenEntryId] = useState('');
  const [quickTokenValue, setQuickTokenValue] = useState('');
  const [updatingToken, setUpdatingToken] = useState(false);

  // CDP probe & launch state
  const [cdpProbePort, setCdpProbePort] = useState('9222');
  const [cdpStatus, setCdpStatus] = useState<CdpStatusResult | null>(null);
  const [probingCdp, setProbingCdp] = useState(false);
  const [launchingCdp, setLaunchingCdp] = useState(false);
  const cdpSeqRef = useRef(0);

  const probeCdp = async (portVal?: string) => {
    const num = Number(portVal ?? cdpProbePort) || 9222;
    const seq = ++cdpSeqRef.current;
    setProbingCdp(true);
    try {
      const res = await api.getCdpStatus(num);
      if (seq !== cdpSeqRef.current) return;
      setCdpStatus(res);
    } catch (e) {
      if (seq !== cdpSeqRef.current) return;
      setCdpStatus({
        reachable: false,
        port: num,
        error: e instanceof Error ? e.message : String(e),
      });
    } finally {
      if (seq === cdpSeqRef.current) {
        setProbingCdp(false);
      }
    }
  };

  useEffect(() => {
    void probeCdp('9222');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const resetForm = () => {
    setEditingId('');
    setName('');
    setBaseUrl('');
    setBrowserMode('fresh_headed');
    setCdpPort('9222');
    setAuthType('storage');
    setStorageRows([
      {
        storage: 'localStorage',
        key: '',
        value: '',
        has_value: false,
        value_masked: '',
        jwtLabel: '',
        jwtExpired: false,
        jwtSoon: false,
      },
    ]);
    setLoginUrl('');
    setUsername('');
    setPassword('');
    setHasSavedPassword(false);
    setPasswordMasked('');
    setClearPassword(false);
    setExtraNotes('');
    setErr('');
    setOkMsg('');
  };

  const handleEdit = (p: SafeTestEnvProfile) => {
    setEditingId(p.id);
    setName(p.name);
    setBaseUrl(p.base_url || '');
    setBrowserMode(p.browser_mode);
    setCdpPort(String(p.cdp_port || 9222));
    setAuthType(p.auth_type);
    setStorageRows(
      p.storage_entries.length > 0
        ? p.storage_entries.map((e) => ({
            id: e.id,
            storage: e.storage,
            key: e.key,
            value: '',
            has_value: e.has_value,
            value_masked: e.value_masked,
            jwtLabel: e.jwt.label,
            jwtExpired: e.jwt.expired,
            jwtSoon: e.jwt.soonExpiring,
          }))
        : [
            {
              storage: 'localStorage',
              key: '',
              value: '',
              has_value: false,
              value_masked: '',
              jwtLabel: '',
              jwtExpired: false,
              jwtSoon: false,
            },
          ]
    );
    setLoginUrl(p.login_url || '');
    setUsername(p.username || '');
    setPassword('');
    setHasSavedPassword(p.has_password);
    setPasswordMasked(p.password_masked || '');
    setClearPassword(false);
    setExtraNotes(p.extra_notes || '');
    setErr('');
    setOkMsg('');
  };

  const handleAddStorageRow = () => {
    setStorageRows((prev) => [
      ...prev,
      {
        storage: 'localStorage',
        key: '',
        value: '',
        has_value: false,
        value_masked: '',
        jwtLabel: '',
        jwtExpired: false,
        jwtSoon: false,
      },
    ]);
  };

  const handleUpdateStorageRow = (idx: number, patch: Partial<StorageDraftRow>) => {
    setStorageRows((prev) => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  };

  const handleRemoveStorageRow = (idx: number) => {
    setStorageRows((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleSave = async () => {
    setErr('');
    setOkMsg('');
    if (!name.trim()) {
      setErr('请填写测试环境名称（例如：Staging · Admin）');
      return;
    }
    const parsedPort = Number(cdpPort) || 9222;
    const cleanedRows = storageRows
      .filter((r) => r.key.trim() || r.value.trim())
      .map((r) => ({
        ...(r.id ? { id: r.id } : {}),
        storage: r.storage,
        key: r.key.trim(),
        value: r.value,
        keep_existing: !r.value && r.has_value,
      }));

    if (authType === 'storage') {
      for (const row of cleanedRows) {
        if (!row.key) {
          setErr('请为已填写值的存储项补全 Key 名称（例如 DashboardAdmin_token）');
          return;
        }
      }
    }

    setSaving(true);
    try {
      const res = await api.saveTestEnvProfile({
        ...(editingId ? { id: editingId } : {}),
        name: name.trim(),
        base_url: baseUrl.trim(),
        browser_mode: browserMode,
        cdp_port: parsedPort,
        auth_type: authType,
        storage_entries: authType === 'storage' ? cleanedRows : [],
        login_url: authType === 'credentials' ? loginUrl.trim() : '',
        username: authType === 'credentials' ? username.trim() : '',
        password: authType === 'credentials' ? password : '',
        clear_password: authType === 'credentials' ? clearPassword : false,
        extra_notes: extraNotes.trim(),
      });
      onProfilesChange(res.testEnvProfiles);
      const savedMsg = editingId
        ? `已更新测试环境「${res.profile.name}」`
        : `已保存测试环境「${res.profile.name}」`;
      resetForm();
      setOkMsg(savedMsg);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (p: SafeTestEnvProfile) => {
    const ok = await confirmDialog({
      title: '删除测试环境预设',
      message: `确认删除测试环境「${p.name}」吗？\n\n已跑过的历史会话记录仍会保留，但后续新任务将不再默认选中该环境。`,
      confirmLabel: '确认删除',
      tone: 'danger',
    });
    if (!ok) return;
    setDeletingId(p.id);
    setErr('');
    try {
      const res = await api.deleteTestEnvProfile(p.id);
      onProfilesChange(res.testEnvProfiles);
      if (editingId === p.id) resetForm();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setDeletingId('');
    }
  };

  const handleQuickTokenSave = async (env: SafeTestEnvProfile) => {
    const val = quickTokenValue.trim();
    if (!val) return;
    setUpdatingToken(true);
    setErr('');
    try {
      const entry = quickTokenEntryId
        ? env.storage_entries.find((e) => e.id === quickTokenEntryId)
        : env.storage_entries.length === 1
          ? env.storage_entries[0]
          : undefined;
      if (quickTokenEntryId && !entry) {
        setErr('目标存储项已变更或已删除，请刷新或重新选择要更新的 Key');
        return;
      }
      if (!entry && env.storage_entries.length > 1) {
        setErr('该环境包含多个存储项，请明确选择要更新的 Key');
        return;
      }
      const res = await api.patchTestEnvToken(env.id, {
        entryId: entry?.id,
        key: entry?.key || 'token',
        storage: entry?.storage || 'localStorage',
        value: val,
      });
      onProfilesChange(res.testEnvProfiles);
      setQuickTokenEnvId('');
      setQuickTokenEntryId('');
      setQuickTokenValue('');
      setOkMsg(`已刷新「${env.name}」的登录 Token`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setUpdatingToken(false);
    }
  };

  const handleLaunchCdp = async (portVal?: number, initialUrl?: string) => {
    const port = portVal || Number(cdpProbePort) || 9222;
    const seq = ++cdpSeqRef.current;
    setLaunchingCdp(true);
    setErr('');
    try {
      const res = await api.launchCdpBrowser({ port, initialUrl });
      if (seq !== cdpSeqRef.current) return;
      setCdpStatus(res);
      if (res.reachable) {
        setOkMsg(
          res.launched
            ? `已启动调试浏览器（端口 ${port}，登录态持久化保存在独立 Profile 目录）`
            : `端口 ${port} 调试浏览器已在运行，可直接复用`
        );
      } else if (res.error) {
        setErr(res.error);
      }
    } catch (e) {
      if (seq !== cdpSeqRef.current) return;
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === cdpSeqRef.current) {
        setLaunchingCdp(false);
      }
    }
  };

  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-sky-200 bg-sky-50/70 px-3.5 py-2.5 text-[11.5px] text-sky-900 leading-relaxed space-y-1">
        <div className="font-semibold flex items-center gap-1.5">
          <FlaskConical className="w-3.5 h-3.5 text-sky-700 shrink-0" />
          <span>测试环境预设：配置一次，所有用例 &amp; 需求/Bug 实测一键复用</span>
        </div>
        <p className="text-[11px] text-sky-800/90">
          支持<strong>新开独立可见浏览器 + localStorage Token 秒登</strong>（天然支持多用例并行不抢页面），或
          <strong>复用本机调试浏览器（CDP 端口）</strong>。JWT 令牌会自动在本地解析过期时间并提前预警，密钥不会明文回传前端。
        </p>
      </div>

      {/* CDP Quick Status & 1-Click Launcher Bar */}
      <div className="rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] px-3.5 py-2.5 flex items-center justify-between gap-2.5 flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          <Chrome className="w-4 h-4 text-[#52525B] shrink-0" />
          <div className="text-[11.5px] min-w-0">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="font-semibold text-[#111113]">本机调试浏览器 (CDP)</span>
              <input
                type="number"
                min={1024}
                max={65535}
                value={cdpProbePort}
                onChange={(e) => setCdpProbePort(e.target.value)}
                onBlur={() => void probeCdp()}
                className="w-20 h-6 bg-white border border-[#E4E4E7] rounded px-1.5 font-mono text-[11px] text-[#111113]"
                title="CDP 调试端口"
              />
              {probingCdp ? (
                <span className="inline-flex items-center gap-1 text-[11px] text-[#71717A]">
                  <Loader2 className="w-3 h-3 animate-spin" />
                  探测中...
                </span>
              ) : cdpStatus?.reachable ? (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10.5px] font-medium">
                  <CheckCircle2 className="w-3 h-3" />
                  <span>
                    已就绪{typeof cdpStatus.tabsCount === 'number' ? ` · ${cdpStatus.tabsCount} 个标签页` : ''}
                  </span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-800 text-[10.5px] font-medium">
                  <XCircle className="w-3 h-3" />
                  <span>未开启</span>
                </span>
              )}
            </div>
            <div className="text-[10.5px] text-[#71717A] mt-0.5">
              使用「复用调试端口」环境时，可一键拉起带持久化登录态的 Chrome / Edge，无需手敲启动命令。
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            disabled={probingCdp}
            onClick={() => void probeCdp()}
            className="h-7 px-2.5 rounded-md border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-[11px] font-medium text-[#52525B] inline-flex items-center gap-1 cursor-pointer transition disabled:opacity-50"
          >
            <RefreshCw className={`w-3 h-3 ${probingCdp ? 'animate-spin' : ''}`} />
            <span>检测</span>
          </button>
          <button
            type="button"
            disabled={launchingCdp}
            onClick={() =>
              void handleLaunchCdp(
                Number(cdpProbePort) || 9222,
                baseUrl.trim() || profiles[0]?.base_url || ''
              )
            }
            className="h-7 px-2.5 rounded-md bg-[#18181B] hover:bg-[#27272A] text-white text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer transition disabled:opacity-50"
          >
            {launchingCdp ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <Play className="w-3 h-3 fill-current" />
            )}
            <span>{cdpStatus?.reachable ? '确认调试窗口' : '一键启动调试浏览器'}</span>
          </button>
        </div>
      </div>

      {/* Saved Test Env Cards */}
      <div className="space-y-2">
        <div className="text-xs font-medium text-[#111113]">
          已保存的测试环境（{profiles.length}）
        </div>
        {profiles.length === 0 ? (
          <div className="rounded-lg border border-dashed border-[#E4E4E7] bg-[#FAFAFA] px-4 py-6 text-center text-xs text-[#71717A]">
            暂未配置测试环境预设。在下方添加后，即可在测试用例或需求/Bug 启动区直接下拉复用。
          </div>
        ) : (
          profiles.map((p) => {
            const isEditing = editingId === p.id;
            const isQuickOpen = quickTokenEnvId === p.id;
            return (
              <div
                key={p.id}
                className={`rounded-lg border p-3 space-y-2 transition ${
                  isEditing ? 'border-[#2563EB] bg-[#EFF6FF]/40' : 'border-[#E4E4E7] bg-white'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-xs font-semibold text-[#111113]">{p.name}</span>
                      <span className="px-1.5 py-0.5 rounded bg-[#F4F4F5] border border-[#E4E4E7] text-[10px] font-mono text-[#52525B]">
                        {browserModeShort(p.browser_mode, p.cdp_port)}
                      </span>
                      {p.jwt_summary.status === 'expired' && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-rose-50 border border-rose-200 text-rose-700 text-[10px] font-medium">
                          <AlertTriangle className="w-2.5 h-2.5" />
                          <span>{p.jwt_summary.label}</span>
                        </span>
                      )}
                      {p.jwt_summary.status === 'soon' && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-800 text-[10px] font-medium">
                          <Clock className="w-2.5 h-2.5" />
                          <span>{p.jwt_summary.label}</span>
                        </span>
                      )}
                      {p.jwt_summary.status === 'valid' && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10px] font-medium">
                          <ShieldCheck className="w-2.5 h-2.5" />
                          <span>{p.jwt_summary.label}</span>
                        </span>
                      )}
                    </div>
                    {p.base_url && (
                      <div className="text-[11px] font-mono text-[#52525B] truncate" title={p.base_url}>
                        {p.base_url}
                      </div>
                    )}
                    <div className="flex items-center gap-2 flex-wrap text-[10.5px] text-[#71717A]">
                      {p.auth_type === 'storage' && p.storage_entries.length > 0 ? (
                        <span>
                          存储注入：{p.storage_entries.map((e) => `${e.storage}.${e.key}`).join('、')}
                        </span>
                      ) : p.auth_type === 'credentials' ? (
                        <span>账号登录：{p.username || '（已配置登录信息）'}</span>
                      ) : (
                        <span>无额外登录态注入</span>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    {p.auth_type === 'storage' && p.storage_entries.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          if (isQuickOpen) {
                            setQuickTokenEnvId('');
                          } else {
                            setQuickTokenEnvId(p.id);
                            setQuickTokenEntryId(p.storage_entries[0]?.id || '');
                            setQuickTokenValue('');
                          }
                        }}
                        className="h-7 px-2 rounded-md border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-[11px] font-medium text-[#2563EB] inline-flex items-center gap-1 cursor-pointer transition"
                        title="快速粘贴更新该环境的 Token"
                      >
                        <KeyRound className="w-3 h-3" />
                        <span>更新 Token</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleEdit(p)}
                      className="h-7 px-2 rounded-md border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-[11px] text-[#52525B] inline-flex items-center gap-1 cursor-pointer transition"
                    >
                      <Pencil className="w-3 h-3" />
                      <span>编辑</span>
                    </button>
                    <button
                      type="button"
                      disabled={deletingId === p.id}
                      onClick={() => void handleDelete(p)}
                      className="h-7 px-2 rounded-md border border-[#E4E4E7] bg-white hover:bg-rose-50 hover:border-rose-200 text-[11px] text-rose-600 inline-flex items-center gap-1 cursor-pointer transition disabled:opacity-50"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>

                {isQuickOpen && (
                  <div className="pt-2 border-t border-[#F0F0F2] flex items-center gap-1.5 flex-wrap">
                    {p.storage_entries.length > 1 && (
                      <select
                        value={quickTokenEntryId}
                        onChange={(e) => setQuickTokenEntryId(e.target.value)}
                        className="h-7 rounded-md border border-[#E4E4E7] bg-white px-2 text-[11px] font-mono text-[#111113]"
                      >
                        {p.storage_entries.map((e) => (
                          <option key={e.id} value={e.id}>
                            {e.key}
                          </option>
                        ))}
                      </select>
                    )}
                    <input
                      type="password"
                      value={quickTokenValue}
                      onChange={(e) => setQuickTokenValue(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleQuickTokenSave(p);
                      }}
                      placeholder={`粘贴新的 ${p.storage_entries.find((e) => e.id === quickTokenEntryId)?.key || 'Token'} 值...`}
                      className="flex-1 min-w-[180px] h-7 rounded-md border border-[#E4E4E7] bg-white px-2.5 text-[11px] font-mono text-[#111113] focus:outline-none focus:border-[#18181B]"
                    />
                    <button
                      type="button"
                      disabled={updatingToken || !quickTokenValue.trim()}
                      onClick={() => void handleQuickTokenSave(p)}
                      className="h-7 px-2.5 rounded-md bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-[11px] font-medium cursor-pointer disabled:opacity-50"
                    >
                      {updatingToken ? '更新中...' : '保存'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setQuickTokenEnvId('')}
                      className="h-7 px-2 rounded-md text-[11px] text-[#71717A] hover:text-[#111113] cursor-pointer"
                    >
                      取消
                    </button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Add / Edit Form */}
      <div className="rounded-xl border border-[#E4E4E7] bg-[#FAFAFA] p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-[#111113]">
            {editingId ? '编辑测试环境预设' : '新增测试环境预设'}
          </span>
          {editingId && (
            <button
              type="button"
              onClick={resetForm}
              className="text-[11px] text-[#71717A] hover:text-[#111113] cursor-pointer"
            >
              取消编辑
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block text-[11px] font-medium text-[#52525B] mb-1">
              环境名称 <span className="text-rose-500">*</span>
            </label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="如：Staging · Admin / Dev · 普通用户"
              className={INPUT_CLS}
            />
          </div>
          <div>
            <label className="block text-[11px] font-medium text-[#52525B] mb-1">
              测试入口地址（URL）
            </label>
            <input
              type="text"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://dashboard-admin.staging.example.com/"
              className={`${INPUT_CLS} font-mono`}
            />
          </div>
        </div>

        {/* Browser Launch Strategy */}
        <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_120px] gap-3">
          <div>
            <label className="block text-[11px] font-medium text-[#52525B] mb-1">
              浏览器启动方式
            </label>
            <select
              value={browserMode}
              onChange={(e) => setBrowserMode(e.target.value as TestBrowserMode)}
              className={`${INPUT_CLS} cursor-pointer`}
            >
              <option value="fresh_headed">{browserModeLabel('fresh_headed', 9222)}</option>
              <option value="fresh_headless">{browserModeLabel('fresh_headless', 9222)}</option>
              <option value="cdp_reuse">复用本机调试浏览器（CDP 端口 · 复用已有登录态）</option>
            </select>
          </div>
          {browserMode === 'cdp_reuse' && (
            <div>
              <label className="block text-[11px] font-medium text-[#52525B] mb-1">CDP 端口</label>
              <input
                type="number"
                min={1024}
                max={65535}
                value={cdpPort}
                onChange={(e) => setCdpPort(e.target.value)}
                className={`${INPUT_CLS} font-mono`}
              />
            </div>
          )}
        </div>

        {/* Auth Type */}
        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <label className="text-[11px] font-medium text-[#52525B]">登录态注入方式</label>
            <div className="inline-flex rounded-md border border-[#E4E4E7] bg-white p-0.5 text-[11px]">
              {(
                [
                  ['storage', 'Token / Storage 注入'],
                  ['credentials', '账号密码登录'],
                  ['none', '无需注入'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setAuthType(id)}
                  className={`px-2.5 py-1 rounded transition cursor-pointer ${
                    authType === id
                      ? 'bg-[#18181B] text-white font-medium'
                      : 'text-[#52525B] hover:text-[#111113]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {authType === 'storage' && (
            <div className="space-y-2 rounded-lg border border-[#E4E4E7] bg-white p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-[#71717A]">
                  打开入口同源地址后，AI 将按以下键值写入浏览器存储并刷新进入登录态：
                </span>
                <button
                  type="button"
                  onClick={handleAddStorageRow}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[#E4E4E7] bg-[#FAFAFA] hover:bg-[#F4F4F5] text-[11px] font-medium text-[#111113] cursor-pointer shrink-0"
                >
                  <Plus className="w-3 h-3" />
                  <span>添加一项</span>
                </button>
              </div>
              {storageRows.map((row, idx) => (
                <div key={row.id || idx} className="space-y-1.5 rounded-md border border-[#F4F4F5] sm:border-0 p-2 sm:p-0 bg-[#FAFAFA] sm:bg-transparent">
                  <div className="grid grid-cols-1 sm:grid-cols-[112px_minmax(0,1fr)_minmax(0,1.4fr)_28px] gap-1.5 items-center">
                    <div className="flex items-center gap-1.5 sm:contents">
                      <select
                        value={row.storage}
                        onChange={(e) =>
                          handleUpdateStorageRow(idx, {
                            storage: e.target.value as TestStorageKind,
                          })
                        }
                        className="flex-1 sm:flex-none h-7.5 rounded-md border border-[#E4E4E7] bg-white sm:bg-[#FAFAFA] px-1.5 text-[11px] font-mono text-[#111113]"
                      >
                        <option value="localStorage">localStorage</option>
                        <option value="sessionStorage">sessionStorage</option>
                        <option value="cookie">cookie</option>
                      </select>
                      <button
                        type="button"
                        onClick={() => handleRemoveStorageRow(idx)}
                        className="sm:hidden h-7.5 w-7.5 rounded-md border border-[#E4E4E7] bg-white hover:bg-rose-50 text-[#71717A] hover:text-rose-600 inline-flex items-center justify-center cursor-pointer shrink-0"
                        title="删除此项"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <input
                      type="text"
                      value={row.key}
                      onChange={(e) => handleUpdateStorageRow(idx, { key: e.target.value })}
                      placeholder="Key，如 DashboardAdmin_token"
                      className="h-7.5 rounded-md border border-[#E4E4E7] bg-white px-2 text-[11px] font-mono text-[#111113] focus:outline-none focus:border-[#18181B]"
                    />
                    <input
                      type="password"
                      value={row.value}
                      onChange={(e) => handleUpdateStorageRow(idx, { value: e.target.value })}
                      placeholder={
                        row.has_value
                          ? `已保存 (${row.value_masked})，留空保持不变`
                          : '粘贴 Token / JWT 值...'
                      }
                      className="h-7.5 rounded-md border border-[#E4E4E7] bg-white px-2 text-[11px] font-mono text-[#111113] focus:outline-none focus:border-[#18181B]"
                    />
                    <button
                      type="button"
                      onClick={() => handleRemoveStorageRow(idx)}
                      className="hidden sm:inline-flex h-7.5 w-7 items-center justify-center rounded-md text-[#71717A] hover:text-rose-600 hover:bg-rose-50 cursor-pointer"
                      title="移除此项"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  {row.jwtLabel && !row.value && (
                    <div
                      className={`text-[10.5px] pl-1 ${
                        row.jwtExpired
                          ? 'text-rose-600 font-medium'
                          : row.jwtSoon
                            ? 'text-amber-700 font-medium'
                            : 'text-emerald-700'
                      }`}
                    >
                      当前已存 JWT 状态：{row.jwtLabel}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {authType === 'credentials' && (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 rounded-lg border border-[#E4E4E7] bg-white p-3">
              <div>
                <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                  登录页 URL（可选）
                </label>
                <input
                  type="text"
                  value={loginUrl}
                  onChange={(e) => setLoginUrl(e.target.value)}
                  placeholder="留空默认使用入口地址"
                  className={`${INPUT_CLS} font-mono`}
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-[#52525B] mb-1">测试账号</label>
                <input
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="admin@example.com"
                  className={INPUT_CLS}
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                  测试密码
                </label>
                <input
                  type="password"
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (e.target.value) setClearPassword(false);
                  }}
                  placeholder={
                    hasSavedPassword && !clearPassword
                      ? `已保存 (${passwordMasked})，留空不变`
                      : '输入测试密码'
                  }
                  className={INPUT_CLS}
                />
                {hasSavedPassword && !password && (
                  <label className="inline-flex items-center gap-1 mt-1 text-[10.5px] text-[#71717A] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={clearPassword}
                      onChange={(e) => setClearPassword(e.target.checked)}
                    />
                    <span>清除已保存密码</span>
                  </label>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Extra Notes */}
        <div>
          <label className="block text-[11px] font-medium text-[#52525B] mb-1">
            环境专属补充说明（可选，如 Apifox 环境名、默认租户、测试数据约定）
          </label>
          <textarea
            rows={2}
            value={extraNotes}
            onChange={(e) => setExtraNotes(e.target.value)}
            placeholder="如：接口校验请使用 Apifox 的 Vera-Staging 环境；涉及删除类操作仅限操作 test_ 前缀数据。"
            className={`${INPUT_CLS} resize-y`}
          />
        </div>

        {err && (
          <div className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-[11.5px] text-rose-700">
            {err}
          </div>
        )}
        {okMsg && (
          <div className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-[11.5px] text-emerald-700">
            {okMsg}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          {editingId && (
            <button
              type="button"
              onClick={resetForm}
              className="h-8 px-3 rounded-md border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-xs text-[#52525B] cursor-pointer"
            >
              取消
            </button>
          )}
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSave()}
            className="h-8 px-4 rounded-md bg-[#18181B] hover:bg-[#27272A] text-white text-xs font-medium cursor-pointer disabled:opacity-50 inline-flex items-center gap-1.5"
          >
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            <span>{editingId ? '保存修改' : '保存测试环境'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
