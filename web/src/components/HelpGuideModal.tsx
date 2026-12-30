import { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  BookOpen,
  Check,
  Copy,
  Cpu,
  ExternalLink,
  FlaskConical,
  FolderGit2,
  HelpCircle,
  KeyRound,
  Keyboard,
  Rocket,
  ShieldCheck,
  Sparkles,
  Workflow,
  X,
} from 'lucide-react';

import { copyTextSafe } from '../utils/clipboard';
import { YUNXIAO_PAT_URL } from '../utils/constants';

export type HelpGuideSection = 'quickstart' | 'yunxiao' | 'workflow' | 'cli' | 'faq';

interface HelpGuideModalProps {
  open: boolean;
  initialSection?: HelpGuideSection;
  onClose: () => void;
  onOpenSettings: (tab: 'repos' | 'test-envs' | 'yunxiao' | 'ai') => void;
}

const NAV_ITEMS: Array<{
  id: HelpGuideSection;
  label: string;
  desc: string;
  Icon: typeof Rocket;
}> = [
  { id: 'quickstart', label: '快速上手', desc: '3 步完成首次配置', Icon: Rocket },
  { id: 'yunxiao', label: '云效 Token 与权限', desc: '获取路径与最小授权', Icon: KeyRound },
  { id: 'workflow', label: '研发工作流', desc: '规划、追问与交付', Icon: Workflow },
  { id: 'cli', label: 'AI 引擎', desc: 'AGY / Codex / Claude / Pi', Icon: Cpu },
  { id: 'faq', label: '快捷键与常见问题', desc: '效率操作与排查', Icon: HelpCircle },
];

const YUNXIAO_PERMISSIONS: Array<{
  group: string;
  items: string;
  level: 'rw' | 'ro' | 'opt';
  levelLabel: string;
  usage: string;
}> = [
  {
    group: '项目协作',
    items: '工作项',
    level: 'rw',
    levelLabel: '读写（必需）',
    usage: '拉取需求/缺陷详情、在工作台切换云效任务状态，以及一键创建云效缺陷（Bug）',
  },
  {
    group: '项目协作',
    items: '工作项评论',
    level: 'rw',
    levelLabel: '读写（必需）',
    usage: '读取评论上下文，并在工作台发表进度或自测评论',
  },
  {
    group: '项目协作',
    items: '工作项相关项',
    level: 'opt',
    levelLabel: '读写（关联 Bug/需求必选）',
    usage: '仅在「提云效缺陷」时勾选关联已有 Bug / 需求 / 父项时需要；不关联其他工作项可不开通',
  },
  {
    group: '组织管理',
    items: '组织 / 用户成员信息',
    level: 'ro',
    levelLabel: '只读（必需）',
    usage: '识别当前登录人身份、自动获取组织 ID、支持「与我相关」筛选与成员列表回退',
  },
  {
    group: '项目协作',
    items: '项目、项目成员、迭代、工作项类型、工作项工作流、工作项附件、工作项文件',
    level: 'ro',
    levelLabel: '只读（必需）',
    usage: '切换项目/迭代、拉取负责人/验证者/参与者列表、读取可流转状态及原单截图与附件',
  },
  {
    group: '测试管理（Testhub）',
    items: '测试用例库、用例目录、测试用例',
    level: 'opt',
    levelLabel: '只读（测试人员必选）',
    usage: '仅使用「测试用例库」拉取测试步骤、目录树并执行 AI 实测时需要（保持只读不改云效用例）',
  },
  {
    group: '代码管理（Codeup）',
    items: '合并请求（MR）',
    level: 'opt',
    levelLabel: '读写（可选）',
    usage: '仅在工作台点击「创建 MR」时需要；日常仅用本地 Commit / Push / 本地合并可不开通',
  },
];

function CopyableCommand({ label, cmd }: { label: string; cmd: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    const ok = await copyTextSafe(cmd);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  };

  return (
    <div className="rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] px-3.5 py-2.5 flex items-center justify-between gap-3">
      <div className="min-w-0">
        <div className="text-[11px] text-[#71717A] mb-0.5">{label}</div>
        <code className="block text-[11.5px] font-mono text-[#111113] break-all">{cmd}</code>
      </div>
      <button
        type="button"
        onClick={() => void handleCopy()}
        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-[11px] font-medium text-[#52525B] hover:text-[#111113] shrink-0 cursor-pointer transition"
      >
        {copied ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
        <span>{copied ? '已复制' : '复制'}</span>
      </button>
    </div>
  );
}

export function HelpGuideModal({
  open,
  initialSection = 'quickstart',
  onClose,
  onOpenSettings,
}: HelpGuideModalProps) {
  const [section, setSection] = useState<HelpGuideSection>(initialSection);
  const backdropDownRef = useRef(false);

  useEffect(() => {
    if (open) {
      setSection(initialSection);
    }
  }, [open, initialSection]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  if (!open) return null;

  const jumpToSettings = (tab: 'repos' | 'test-envs' | 'yunxiao' | 'ai') => {
    onClose();
    onOpenSettings(tab);
  };

  return (
    <div
      data-codeup-overlay="true"
      className="fixed inset-0 z-50 bg-slate-950/30 backdrop-blur-[2px] flex items-center justify-center p-0 sm:p-4"
      onMouseDown={(e) => {
        backdropDownRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const shouldClose = backdropDownRef.current && e.target === e.currentTarget;
        backdropDownRef.current = false;
        if (shouldClose) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="工作台使用说明与配置手册"
        className="w-full h-dvh sm:h-auto sm:max-w-4xl sm:max-h-[88dvh] rounded-none sm:rounded-xl border-0 sm:border border-[#E4E4E7] bg-white shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="px-4 sm:px-6 py-3.5 border-b border-[#E4E4E7] bg-white flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <h2 className="text-[15px] font-semibold tracking-[-0.015em] text-[#111113]">
              工作台使用说明与配置手册
            </h2>
            <span className="hidden sm:inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#F4F4F5] border border-[#E4E4E7] text-[#52525B] text-[10.5px] font-medium">
              <BookOpen className="w-3 h-3 text-[#71717A]" />
              <span>Codeup Auto</span>
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-md text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] cursor-pointer transition"
            aria-label="关闭使用说明"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body: Left section rail + Right scrollable doc */}
        <div className="flex-1 flex min-h-0 overflow-hidden flex-col md:flex-row">
          <nav
            aria-label="使用说明目录"
            className="md:w-56 shrink-0 border-b md:border-b-0 md:border-r border-[#E4E4E7] bg-[#FAFAFA] p-2 flex md:flex-col gap-0.5 overflow-x-auto md:overflow-y-auto no-scrollbar"
          >
            {NAV_ITEMS.map(({ id, label, desc, Icon }) => {
              const active = section === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setSection(id)}
                  className={`text-left px-3 py-2 rounded-lg border transition cursor-pointer shrink-0 md:shrink flex items-start gap-2.5 ${
                    active
                      ? 'border-[#E4E4E7] bg-white text-[#111113] shadow-xs'
                      : 'border-transparent hover:bg-[#F4F4F5] text-[#52525B] hover:text-[#111113]'
                  }`}
                >
                  <Icon
                    className={`w-4 h-4 mt-0.5 shrink-0 ${
                      active ? 'text-[#111113]' : 'text-[#71717A]'
                    }`}
                  />
                  <div className="min-w-0">
                    <div className="text-xs font-semibold leading-snug">{label}</div>
                    <div className="text-[10.5px] text-[#71717A] hidden md:block mt-0.5">
                      {desc}
                    </div>
                  </div>
                </button>
              );
            })}
          </nav>

          <div className="flex-1 overflow-y-auto p-4 sm:p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] space-y-5 text-xs text-[#3F3F46] leading-relaxed">
            {section === 'quickstart' && (
              <>
                <div className="space-y-1.5">
                  <h3 className="text-[15px] font-semibold text-[#111113] tracking-[-0.015em]">
                    3 步完成首次配置
                  </h3>
                  <p className="text-[#52525B]">
                    工作台完全运行在你本机，所有凭证、数据库、Worktree 与上传截图均仅保存在本机{' '}
                    <code className="px-1.5 py-0.5 rounded bg-[#F4F5F7] border border-[#E5E7EB] text-[#052563] font-mono text-[11px]">
                      .data/
                    </code>{' '}
                    目录，不上传任何第三方服务器。
                  </p>
                </div>

                <div className="space-y-3">
                  <div className="rounded-2xl border border-[#E5E7EB] bg-[#F8FAFC] p-4 flex items-start justify-between gap-4 flex-wrap">
                    <div className="space-y-1 min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-[#EEF4FF] border border-[#DCE8FF] text-[#052563] font-mono text-[11px] font-semibold">
                          1
                        </span>
                        <span className="font-semibold text-[#171717]">配置云效个人访问令牌</span>
                      </div>
                      <p className="text-[11.5px] text-[#52525B] pl-7">
                        在云效新建个人访问令牌（仅需「工作项」「工作项评论」2 项读写，其余只读），填入「设置 → 云效连接」并测试连接，支持添加多个公司主体随时切换。
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0 pl-7 sm:pl-0">
                      <button
                        type="button"
                        onClick={() => setSection('yunxiao')}
                        className="btn-jdix-secondary px-3 py-1 text-[11.5px]"
                      >
                        <span>查看权限清单</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => jumpToSettings('yunxiao')}
                        className="btn-jdix-primary px-3 py-1 text-[11.5px]"
                      >
                        <span>去配置</span>
                        <ArrowRight className="w-3 h-3" />
                      </button>
                    </div>
                  </div>

                  <div className="rounded-2xl border border-[#E5E7EB] bg-[#F8FAFC] p-4 flex items-start justify-between gap-4 flex-wrap">
                    <div className="space-y-1 min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-[#EEF4FF] border border-[#DCE8FF] text-[#052563] font-mono text-[11px] font-semibold">
                          2
                        </span>
                        <span className="font-semibold text-[#171717]">绑定本地 Git 代码仓库</span>
                      </div>
                      <p className="text-[11.5px] text-[#52525B] pl-7">
                        通过弹窗选取本机项目目录（自动识别默认开发分支如{' '}
                        <code className="font-mono text-[#052563]">develop</code>），可配置验收命令（如{' '}
                        <code className="font-mono text-[#052563]">pnpm typecheck && pnpm build</code>）与仓库编码规范。
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => jumpToSettings('repos')}
                      className="btn-jdix-secondary px-3 py-1 text-[11.5px] shrink-0 ml-7 sm:ml-0"
                    >
                      <FolderGit2 className="w-3.5 h-3.5" />
                      <span>绑定仓库</span>
                    </button>
                  </div>

                  <div className="rounded-2xl border border-[#E5E7EB] bg-[#F8FAFC] p-4 flex items-start justify-between gap-4 flex-wrap">
                    <div className="space-y-1 min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-[#EEF4FF] border border-[#DCE8FF] text-[#052563] font-mono text-[11px] font-semibold">
                          3
                        </span>
                        <span className="font-semibold text-[#171717]">确认本机 AI CLI 引擎</span>
                      </div>
                      <p className="text-[11.5px] text-[#52525B] pl-7">
                        至少安装并登录 1 款 CLI（AGY / Codex / Claude Code / Pi）即可开始编码；安装 2 款即可开启「双 AI 实时交叉验证」自动互审修复。
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => jumpToSettings('ai')}
                      className="btn-jdix-secondary px-3 py-1 text-[11.5px] shrink-0 ml-7 sm:ml-0"
                    >
                      <Cpu className="w-3.5 h-3.5" />
                      <span>查看检测状态</span>
                    </button>
                  </div>
                </div>

                <div className="rounded-xl border border-sky-200 bg-sky-50/75 px-4 py-3 text-[11.5px] text-sky-900 flex items-start justify-between gap-3 flex-wrap">
                  <div className="flex items-start gap-2.5 flex-1 min-w-0">
                    <FlaskConical className="w-4 h-4 text-sky-600 shrink-0 mt-0.5" />
                    <div className="space-y-1">
                      <div>
                        <strong>测试人员无代码快速上手（无需拉取 Git 仓库）：</strong>
                      </div>
                      <ol className="list-decimal pl-4 space-y-0.5 text-[11px] text-sky-800/95">
                        <li>配置云效 Token 时额外勾选「测试管理（Testhub）」只读权限；</li>
                        <li>
                          在「设置 → 测试环境」添加入口 URL、<strong>新开独立浏览器 + localStorage Token 秒登</strong>（支持并行）或<strong>一键启动调试浏览器</strong>；
                        </li>
                        <li>
                          无论是「测试用例库」还是「研发工作项（需求生用例 / Bug 复测）」，工作目录选<strong>免绑仓库（独立测试沙盒）</strong>即可直接启动 AI 实测。
                        </li>
                      </ol>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => jumpToSettings('test-envs')}
                    className="btn-jdix-secondary px-3 py-1 text-[11.5px] shrink-0"
                  >
                    <FlaskConical className="w-3.5 h-3.5" />
                    <span>去配测试环境</span>
                  </button>
                </div>

                <div className="rounded-xl border border-emerald-200 bg-emerald-50/75 px-4 py-3 text-[11.5px] text-emerald-800 flex items-start gap-2.5">
                  <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                  <div>
                    <strong>无云效也可直接使用：</strong>
                    点击顶栏「+ 本地任务」可直接创建本地需求/缺陷并调度 AI 编码，左侧「本地工作项」支持独立折叠与归类管理，不受云效连接限制。
                  </div>
                </div>
              </>
            )}

            {section === 'yunxiao' && (
              <>
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div className="space-y-1">
                    <h3 className="text-[15px] font-semibold text-[#111113] tracking-[-0.015em]">
                      云效个人访问令牌（Token）获取与权限建议
                    </h3>
                    <p className="text-[#52525B]">
                      遵循最小授权原则：仅需开启 <strong>2 项读写权限</strong>，其余相关模块全部选{' '}
                      <strong>只读</strong> 即可满足日常需求拉取、状态流转与评论回写。
                    </p>
                  </div>
                  <a
                    href={YUNXIAO_PAT_URL}
                    target="_blank"
                    rel="noreferrer"
                    className="btn-jdix-primary px-3.5 py-1.5 text-xs shrink-0"
                  >
                    <span>直达云效令牌页</span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                </div>

                {/* Step by step acquisition */}
                <div className="rounded-2xl border border-[#DCE8FF] bg-[#EEF4FF]/65 p-4 space-y-2.5">
                  <div className="text-xs font-semibold text-[#052563] flex items-center gap-1.5">
                    <KeyRound className="w-3.5 h-3.5 text-[#0757F3]" />
                    <span>如何获取云效 Token（30 秒完成）</span>
                  </div>
                  <ol className="list-decimal pl-5 space-y-1.5 text-[11.5px] text-[#3F3F46]">
                    <li>
                      登录阿里云云效，点击右上角<strong>个人头像 → 个人设置 → 个人访问令牌</strong>（或直接点击上方「直达云效令牌页」按钮）。
                    </li>
                    <li>
                      点击<strong>新建令牌</strong>，填写名称（如 <code className="px-1 py-0.5 rounded bg-white border border-[#DCE8FF] font-mono text-[#052563]">codeup-auto</code>），设置合适的过期时间（如 90 天或 180 天）。
                    </li>
                    <li>
                      按下方「推荐最小权限清单」勾选权限后点击保存，<strong>立即复制生成的 <code className="font-mono text-[#052563]">pt-...</code> 令牌</strong>（明文仅创建时展示一次）。
                    </li>
                    <li>
                      回到本工作台「设置 → 云效连接」粘贴令牌，点击<strong>测试连接</strong>会自动校验并识别组织 ID，再点「添加并切换使用」即可。
                    </li>
                  </ol>
                </div>

                {/* Recommended Permission Matrix */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-xs font-semibold text-[#171717]">推荐最小权限清单</span>
                    <span className="text-[11px] text-[#71717A]">
                      未列出的权限（如流水线、制品库、知识库等）均无需勾选
                    </span>
                  </div>

                  <div className="overflow-x-auto rounded-2xl border border-[#E5E7EB]">
                    <table className="min-w-full border-collapse text-[11.5px]">
                      <thead className="bg-[#F8FAFC] text-[#52525B] border-b border-[#E5E7EB]">
                        <tr>
                          <th className="px-3.5 py-2.5 text-left font-semibold whitespace-nowrap">权限分组</th>
                          <th className="px-3.5 py-2.5 text-left font-semibold">权限项</th>
                          <th className="px-3.5 py-2.5 text-left font-semibold whitespace-nowrap">推荐级别</th>
                          <th className="px-3.5 py-2.5 text-left font-semibold">用途说明</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#F1F5F9] bg-white">
                        {YUNXIAO_PERMISSIONS.map((row) => (
                          <tr key={`${row.group}-${row.items}`} className="hover:bg-[#F8FAFC]">
                            <td className="px-3.5 py-2.5 font-medium text-[#171717] whitespace-nowrap">
                              {row.group}
                            </td>
                            <td className="px-3.5 py-2.5 font-medium text-[#27272A]">{row.items}</td>
                            <td className="px-3.5 py-2.5 whitespace-nowrap">
                              <span
                                className={`inline-flex items-center px-2 py-0.5 rounded-full border text-[10.5px] font-semibold ${
                                  row.level === 'rw'
                                    ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                                    : row.level === 'ro'
                                      ? 'bg-[#EEF4FF] border-[#DCE8FF] text-[#052563]'
                                      : 'bg-[#F4F5F7] border-[#E5E7EB] text-[#52525B]'
                                }`}
                              >
                                {row.levelLabel}
                              </span>
                            </td>
                            <td className="px-3.5 py-2.5 text-[#52525B]">{row.usage}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div className="rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3 text-[11.5px] text-amber-900 space-y-1">
                  <div className="font-semibold">多公司主体与安全说明</div>
                  <p className="text-amber-800/90">
                    支持在「设置 → 云效连接」配置多个不同组织/公司主体的 Token 并在顶栏一键切换，也支持通过环境变量{' '}
                    <code className="px-1 py-0.5 rounded bg-white border border-amber-200 font-mono text-amber-900">
                      YUNXIAO_TOKEN
                    </code>
                    {' '}注入默认令牌。所有令牌仅保存在本机，绝不会随 <code className="font-mono">pnpm pack:share</code> 打包泄露。
                  </p>
                </div>

                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => jumpToSettings('yunxiao')}
                    className="btn-jdix-primary px-4 py-1.5 text-xs"
                  >
                    <span>前往「云效连接」填写 Token</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </>
            )}

            {section === 'workflow' && (
              <>
                <div className="space-y-1.5">
                  <h3 className="text-[15px] font-semibold text-[#111113] tracking-[-0.015em]">
                    三阶段 AI 研发闭环
                  </h3>
                  <p className="text-[#52525B]">
                    每条任务都会自动记住对应的本地仓库、目录模式、AI 引擎、最高思考强度与互审偏好。
                  </p>
                </div>

                <div className="space-y-3">
                  <div className="rounded-2xl border border-[#E5E7EB] bg-[#F8FAFC] p-4 space-y-1.5">
                    <div className="flex items-center gap-2 text-[#171717] font-semibold">
                      <span className="font-mono text-[11px] px-2 py-0.5 rounded-full bg-[#EEF4FF] text-[#052563]">
                        01
                      </span>
                      <span>任务简报 / 用例简报（最高优先级上下文）</span>
                    </div>
                    <ul className="list-disc pl-5 space-y-1 text-[11.5px] text-[#52525B]">
                      <li>
                        在「人工补充要求」区写下约束、直接 <strong>Ctrl+V 粘贴截图</strong>，或拖入{' '}
                        <code className="font-mono text-[#052563]">.html / .mhtml / .md</code> 需求/原型文档（兼容蓝湖、飞书、网页另存为，自动清洗提取文本）；快捷指令支持再次点击一键撤销移除。
                      </li>
                      <li>
                        中途新增的补充要求会在下一次追问或双 AI 互审时自动增量同步给 AI，无需重开会话。
                      </li>
                      <li>
                        支持切换「研发工作项」与「测试用例库（Testhub）」双视图，搜索工作项的<strong>负责人、验证人（测试负责）与参与者</strong>。
                      </li>
                    </ul>
                  </div>

                  <div className="rounded-2xl border border-[#E5E7EB] bg-[#F8FAFC] p-4 space-y-1.5">
                    <div className="flex items-center gap-2 text-[#171717] font-semibold">
                      <span className="font-mono text-[11px] px-2 py-0.5 rounded-full bg-[#EEF4FF] text-[#052563]">
                        02
                      </span>
                      <span>执行会话 / 测试会话（不锁输入框 + 排队插队 + 一键提缺陷）</span>
                    </div>
                    <ul className="list-disc pl-5 space-y-1 text-[11.5px] text-[#52525B]">
                      <li>
                        复杂需求建议先点<strong>「只读出方案」</strong>（硬性禁写代码），确认方案无误再一键转入<strong>「开始编码」</strong>；测试会话支持自动识别实测结论并一键打开<strong>「提云效缺陷」</strong>弹窗（带入报告、Markdown 预览、实测截图内嵌与关联 Bug）。
                      </li>
                      <li>
                        AI 正在回答期间依然可以直接输入追问：按 <strong>Enter</strong> 加入排队（本轮结束自动顺延执行），按{' '}
                        <strong>Ctrl+Enter</strong> 立即打断当前输出并插队执行；排队项支持编辑、立即执行或删除。
                      </li>
                      <li>
                        追问时可在输入框左下角随时切换其他 AI 引擎/模型，工作台会自动把前期上下文和代码改动交接给新引擎；同一任务下支持新建多条相互隔离的独立会话（各带独立补充配置与多工作目录组合）。
                      </li>
                      <li>
                        手机端通过 FRP 访问时，向下滑动对话区会自动收起底部追问输入框以扩大阅读视野，向上滑动或点右下角快捷按钮即可呼出。
                      </li>
                    </ul>
                  </div>

                  <div className="rounded-2xl border border-[#E5E7EB] bg-[#F8FAFC] p-4 space-y-1.5">
                    <div className="flex items-center gap-2 text-[#171717] font-semibold">
                      <span className="font-mono text-[11px] px-2 py-0.5 rounded-full bg-[#EEF4FF] text-[#052563]">
                        03
                      </span>
                      <span>审阅交付（双 AI 互审 + Worktree 路由无扰合并）</span>
                    </div>
                    <ul className="list-disc pl-5 space-y-1 text-[11.5px] text-[#52525B]">
                      <li>
                        <strong>隔离 Worktree / 主目录直连 / 独立测试沙盒</strong>：研发任务默认隔离 Worktree 并行开发，不污染主仓库；非 Git 目录或测试人员可免绑仓库使用独立沙盒。
                      </li>
                      <li>
                        <strong>双 AI 实时交叉验证</strong>：指定另一款引擎作为 Reviewer，支持「代码审查」与「浏览器实测审查（禁改源码但可启动项目/调浏览器验证）」，自动完成多轮「审查 → 修复 → 复核」，中断后支持一键断点续跑。
                      </li>
                      <li>
                        <strong>独立 AI 文案与不碰主仓库的本地合并</strong>：Commit 与云效评论均支持独立 AI 一键生成；合并目标分支优先复用干净的已有 Worktree 或自动在独立临时合并 Worktree 内执行 Rebase → Fast-Forward，<strong>主仓库有未提交改动也能放心合并推送</strong>，且始终保护 <code className="font-mono text-[#052563]">main / master / prod/*</code>。
                      </li>
                    </ul>
                  </div>
                </div>
              </>
            )}

            {section === 'cli' && (
              <>
                <div className="space-y-1.5">
                  <h3 className="text-[15px] font-semibold text-[#111113] tracking-[-0.015em]">
                    本机 AI CLI 配置
                  </h3>
                  <p className="text-[#52525B]">
                    工作台直接调度你本机已登录的 Coding CLI，至少安装 1 款即可编码，装 2 款即可启用双 AI 互审。
                  </p>
                </div>

                <div className="space-y-2.5">
                  <CopyableCommand
                    label="Codex CLI（OpenAI / ChatGPT Pro，支持隔离沙箱与多档推理强度）"
                    cmd="npm install -g @openai/codex"
                  />
                  <CopyableCommand
                    label="Claude Code CLI（Anthropic 官方编码代理，支持 Plan 只读规划、Opus/Sonnet 与 Skills/MCP）"
                    cmd="npm install -g @anthropic-ai/claude-code"
                  />
                  <CopyableCommand
                    label="Pi CLI（多模型，官方 1.x 新包内置原生 pi mcp；旧包 @mariozechner/pi-coding-agent 已停更）"
                    cmd="npm install -g @earendil-works/pi-coding-agent@latest"
                  />
                  <div className="rounded-xl border border-[#E5E7EB] bg-[#F8FAFC] px-3.5 py-2.5">
                    <div className="text-[11px] font-medium text-[#171717] mb-0.5">
                      Antigravity CLI (agy)
                    </div>
                    <div className="text-[11.5px] text-[#52525B]">
                      随 Antigravity 客户端安装并完成登录后即可自动识别，自动继承系统代理与全量可选模型 / 思考强度。
                    </div>
                  </div>
                </div>

                <div className="rounded-2xl border border-[#DCE8FF] bg-[#EEF4FF]/55 p-4 space-y-2.5">
                  <div className="space-y-1">
                    <div className="text-xs font-semibold text-[#052563]">
                      可选：为 Pi CLI 接入浏览器实测能力（chrome-devtools-mcp）
                    </div>
                    <p className="text-[11.5px] text-[#3F3F46]">
                      纯写代码、跑单测与 Git 交付<strong>无需安装</strong>。如果希望 Pi 自动打开页面实测交互、查看控制台/网络报错并截图验收，可先安装 Chrome 与{' '}
                      <code className="px-1 py-0.5 rounded bg-white border border-[#DCE8FF] font-mono text-[#052563]">
                        chrome-devtools-mcp
                      </code>
                      ，再通过 Pi 1.x 内置的 <code className="font-mono text-[#052563]">pi mcp add</code> 注册（装完运行{' '}
                      <code className="font-mono text-[#052563]">pi mcp list</code> 看到 <code className="font-mono text-[#052563]">connected</code> 即可）：
                    </p>
                  </div>
                  <CopyableCommand
                    label="1. 安装 chrome-devtools-mcp（Windows / macOS 通用）"
                    cmd="npm install -g chrome-devtools-mcp@latest"
                  />
                  <CopyableCommand
                    label="2a. Windows PowerShell 注册到 Pi（直连 node + 真实 JS 入口，避免 .cmd 封装问题）"
                    cmd={`$pkg = Join-Path (npm root -g).Trim() 'chrome-devtools-mcp'; $bin = (Get-Content (Join-Path $pkg 'package.json') -Raw | ConvertFrom-Json).bin.'chrome-devtools-mcp'; $entry = [IO.Path]::GetFullPath((Join-Path $pkg $bin)); pi mcp add chrome-devtools --env CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS=1 --env CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY=1 '--' (Get-Command node).Source $entry --headless --isolated --no-usageStatistics --no-performanceCrux; pi mcp list`}
                  />
                  <CopyableCommand
                    label="2b. macOS / Linux 注册到 Pi"
                    cmd="pi mcp add chrome-devtools --env CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS=1 --env CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY=1 -- chrome-devtools-mcp --headless --isolated --no-usageStatistics --no-performanceCrux && pi mcp list"
                  />
                  <p className="text-[11px] text-[#52525B]">
                    提示：默认采用无头隔离浏览器，不干扰日常 Chrome；若需复用已登录的本机 Chrome 调试端口，可将参数中的{' '}
                    <code className="font-mono text-[#052563]">--headless --isolated</code> 替换为{' '}
                    <code className="font-mono text-[#052563]">--browserUrl http://127.0.0.1:9222</code>（或 Chrome 144+ 用{' '}
                    <code className="font-mono text-[#052563]">--auto-connect</code>）重新执行一次覆盖即可。旧包用户请先{' '}
                    <code className="font-mono text-[#052563]">npm uninstall -g @mariozechner/pi-coding-agent</code> 再安装新版。
                  </p>
                </div>

                <div className="rounded-xl border border-[#E4E4E7] bg-[#FAFAFA] p-4 space-y-1.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[#111113]">
                    <Sparkles className="w-3.5 h-3.5 text-[#52525B]" />
                    <span>交付草稿自动生成说明</span>
                  </div>
                  <p className="text-[11.5px] text-[#52525B]">
                    在「审阅与交付」点击自动生成 Commit 信息或云效评论草稿时，工作台会优先调用你本机已配置好的 Pi CLI / Codex CLI / Claude Code CLI 提炼改动；若未安装或离线则自动回退到内置模板。
                  </p>
                </div>

                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => jumpToSettings('ai')}
                    className="btn-jdix-primary px-4 py-1.5 text-xs"
                  >
                    <span>前往「AI 引擎」检查状态</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </>
            )}

            {section === 'faq' && (
              <>
                <div className="space-y-1.5">
                  <h3 className="text-[15px] font-semibold text-[#111113] tracking-[-0.015em]">
                    快捷键、同事分享与常见问题
                  </h3>
                </div>

                <div className="rounded-2xl border border-[#E5E7EB] overflow-hidden">
                  <div className="px-4 py-2.5 bg-[#F8FAFC] border-b border-[#E5E7EB] flex items-center gap-1.5 text-xs font-semibold text-[#171717]">
                    <Keyboard className="w-3.5 h-3.5 text-[#0757F3]" />
                    <span>常用快捷键</span>
                  </div>
                  <div className="divide-y divide-[#F1F5F9] bg-white text-[11.5px]">
                    {[
                      { keys: 'Ctrl + K', desc: '聚焦左侧任务 / 测试用例搜索框' },
                      { keys: 'Ctrl + B', desc: '快速收起 / 展开左侧任务栏' },
                      { keys: 'Alt + 1 / 2 / 3', desc: '在「任务简报」「执行会话」「审阅交付」间快速切换' },
                      { keys: 'Enter', desc: '发送追问；若 AI 正在回复中则自动「加入排队」' },
                      { keys: 'Ctrl + Enter', desc: 'AI 回复中「立即打断并插队执行」新追问' },
                      { keys: 'Shift + Enter', desc: '追问输入框内换行' },
                      { keys: 'Ctrl + V', desc: '在「人工补充要求」或「追问框」直接粘贴截图' },
                      { keys: 'Esc', desc: '关闭当前弹窗、抽屉或下拉菜单' },
                    ].map((s) => (
                      <div key={s.keys} className="px-4 py-2 flex items-center justify-between gap-3">
                        <span className="text-[#52525B]">{s.desc}</span>
                        <kbd className="px-2 py-0.5 rounded-md border border-[#E5E7EB] bg-[#F4F5F7] font-mono text-[11px] font-semibold text-[#052563] shrink-0">
                          {s.keys}
                        </kbd>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="space-y-2.5">
                  <div className="rounded-xl border border-[#E5E7EB] bg-[#F8FAFC] p-3.5 space-y-1">
                    <div className="font-semibold text-[#171717]">
                      Q：为什么点击「打开目录 / 终端」没反应？
                    </div>
                    <p className="text-[11.5px] text-[#52525B]">
                      请通过项目根目录双击 <code className="font-mono text-[#052563]">启动工作台.cmd</code>（Windows）或{' '}
                      <code className="font-mono text-[#052563]">start.command</code>（macOS）在真实桌面会话中启动服务；在隔离后台子终端里启动的进程会被系统阻止弹出桌面窗口。
                    </p>
                  </div>

                  <div className="rounded-xl border border-[#E5E7EB] bg-[#F8FAFC] p-3.5 space-y-1">
                    <div className="font-semibold text-[#171717]">
                      Q：如何安全把工作台分享给同事（不泄露我的 Token 和记录）？
                    </div>
                    <p className="text-[11.5px] text-[#52525B]">
                      切勿直接打包整个目录，在项目根目录运行{' '}
                      <code className="px-1.5 py-0.5 rounded bg-white border border-[#E5E7EB] font-mono text-[#052563]">
                        pnpm pack:share
                      </code>
                      ，会在 <code className="font-mono">release/</code> 下生成自动剔除{' '}
                      <code className="font-mono">.data/</code>、<code className="font-mono">.local/</code>、
                      <code className="font-mono">node_modules/</code> 并完成隐私自检的干净压缩包。
                    </p>
                  </div>

                  <div className="rounded-xl border border-[#E5E7EB] bg-[#F8FAFC] p-3.5 space-y-1">
                    <div className="font-semibold text-[#171717]">
                      Q：如何获取新版本更新通知与一键升级？
                    </div>
                    <p className="text-[11.5px] text-[#52525B]">
                      工作台启动后会自动静默检查更新，此后每 30 分钟及切回标签页时自动刷新；发现新版本会在页面右上角弹出更新卡片并在顶栏 / 移动端底栏亮起更新提示（若已授权桌面通知，还会跨页签去重发送系统提醒）。点击「查看并更新 → 一键更新并重启」即可原地秒更，严格保留本机数据与 Token。
                    </p>
                  </div>

                  <div className="rounded-xl border border-[#E5E7EB] bg-[#F8FAFC] p-3.5 space-y-1">
                    <div className="font-semibold text-[#171717]">
                      Q：4318 端口被占用怎么切换端口？
                    </div>
                    <p className="text-[11.5px] text-[#52525B]">
                      启动前设置环境变量 <code className="font-mono text-[#052563]">PORT=4319</code>（Windows PowerShell：
                      <code className="font-mono text-[#052563]">$env:PORT=4319; .\启动工作台.cmd</code>）。
                    </p>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
