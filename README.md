# Codeup Auto — 云效迭代 AI 研发工作台

本地运行的 Web 工作台：从阿里云云效（Projex）拉取迭代中的需求 / 缺陷，调度本机 **Antigravity CLI (`agy`) / Codex CLI (`codex`) / Pi CLI (`pi`)** 在隔离 Git Worktree（或主目录直连模式）完成**只读方案规划 → 编码实现 → 双 AI 实时交叉 Review & 自动修复（支持断点续跑）→ Diff 审阅、本地验收、提交 / 合并与云效评论回写**。

> **隐私安全设计**：所有凭证、数据库、Worktree 与上传截图均保存在本机 `.data/` 与 `.local/`（已加入 `.gitignore`），完全本地运行，不上传任何第三方服务器。

---

## 环境要求（3 分钟就绪）

> **电脑没装 Node.js？** 直接前往 [GitHub Releases](https://github.com/zby909/codeup-auto/releases/latest) 下载对应系统的 **免装 Node 便携版**（内置 Node 22 LTS + 预编译产物），解压双击即可启动，**跳过 Node / pnpm 安装**。

| 依赖 | 最低要求 | 说明 |
| --- | --- | --- |
| **Node.js** | **便携版无需安装**；源码版需 **>= 22.13.0**（推荐 22 LTS 或 24 LTS） | 使用 Node 内置 `node:sqlite`，无需额外装数据库或 C++ 编译环境 |
| **Git** | >= 2.20 | 用于创建隔离 Worktree、计算 Diff 与分支交付 |
| **AI CLI** | **至少安装以下 1 款**并完成登录 | `agy`（Antigravity CLI）、`codex`（OpenAI Codex CLI）、`pi`（Pi Coding Agent） |
| **pnpm** | 可选（便携版无需） | 源码版如未全局安装，一键启动脚本会自动通过 `corepack` / `npx` 调用 |

### 安装常用 AI CLI（按需装 1~2 款，装 2 款即可开启双 AI 互审）

```bash
# 1. Codex CLI（OpenAI / ChatGPT Pro）
npm install -g @openai/codex

# 2. Pi CLI（多模型）
npm install -g @mariozechner/pi-coding-agent

# 3. Antigravity CLI (agy)：按公司/官方 Antigravity 客户端指引安装即可
```

---

## 快速启动

### 方式一：免装 Node 便携版（推荐给未装 Node 的后端同事）

前往 [GitHub Releases 最新版本](https://github.com/zby909/codeup-auto/releases/latest) 按系统下载，解压后双击即可启动（无需安装 Node.js / pnpm，无需编译）：

| 系统平台 | 下载文件名 | 解压后启动方式 |
| --- | --- | --- |
| **Windows (x64)** | `codeup-auto-portable-win-x64.zip` | 双击 **`启动工作台.cmd`** |
| **macOS Apple Silicon (M1~M4)** | `codeup-auto-portable-mac-arm64.tar.gz` | 双击 **`start.command`**（首次若遇安全提示，右键 →「打开」） |
| **macOS Intel (x64)** | `codeup-auto-portable-mac-x64.tar.gz` | 双击 **`start.command`**（首次若遇安全提示，右键 →「打开」） |

- 便携版内置 `.runtime/node`（Node 22 LTS），同时**完整支持工作台内「一键更新并重启」**——更新时只拉取轻量预编译包（约几百 KB），自动保留 `.data/`、`.local/` 与 `.runtime/`，无需重下大包。
- 默认访问地址：http://127.0.0.1:4318（如端口被占用，可在启动前设置环境变量 `PORT=4319`）

### 方式二：源码双击一键启动（本机已有 Node >= 22.13.0）

- **Windows**：直接双击项目根目录的 **`启动工作台.cmd`**
- **macOS**：首次右键 →「打开」或终端执行 `chmod +x start.command && ./start.command`，之后可直接双击 **`start.command`**

### 方式三：命令行启动（开发 / 源码调试）

```bash
# 首次安装依赖并构建
pnpm setup

# 启动服务并自动打开浏览器
pnpm start:open

# 或开发模式热更新（前端 http://127.0.0.1:5178 + 后端 http://127.0.0.1:4318）
pnpm dev
```

---

## 首次打开 3 步配置

首次启动打开 http://127.0.0.1:4318 后，页面顶部会自动展示 **「首次使用 3 步就绪」** 引导条（未配置云效时也可直接体验演示数据或创建「本地任务」）：

1. **① 配置云效个人访问令牌（支持多公司主体一键切换）**
   - 前往 [云效个人访问令牌页面](https://account-devops.aliyun.com/settings/personalAccessToken)（或云效右上角头像 →「个人设置」→「个人访问令牌」）新建 Token。
   - **最小权限清单（遵循最小授权原则，仅以下 2 项需「读写」，其余全部「只读」即可）**：

     | 权限分组 | 权限项 | 所需级别 | 用途说明 |
     | --- | --- | --- | --- |
     | **组织管理** | 组织 / 用户成员信息 | **只读** | 识别当前登录身份、组织 ID 与「与我相关」筛选 |
     | **项目协作** | **工作项** | **读写**（必需） | 拉取需求/缺陷列表与详情、直接切换云效任务状态 |
     | **项目协作** | **工作项评论** | **读写**（必需） | 读取评论上下文、在工作台发表/回写云效评论 |
     | **项目协作** | 项目、迭代、工作项类型、工作项工作流、工作项附件、工作项文件 | **只读**（必需） | 拉取项目/迭代、获取可流转状态、直读原单截图与附件 |
     | **代码管理（Codeup）** | 合并请求（MR） | **读写**（可选） | **仅**在工作台点击「创建 MR」时需要；若只用本地 Commit / Push / 本地合并分支，**可不开通代码管理权限** |

   - 在工作台右上角 **「设置 → 云效连接」** 添加 1 个或多个公司主体（各自保存独立 Token、接入域名、组织 ID 及上次选中的项目/迭代），支持一键「测试连接」并在顶部栏随时切换公司主体；本机 `.local/云效token.txt` 会自动识别为默认主体。

2. **② 绑定本地代码仓库**
   - 在 **「设置 → 本地代码仓库」** 点击 **「选择目录」** 弹窗选取本地 Git 仓库（自动检测 `.git` 与 `develop` 分支），填写可选的验收命令（如 `pnpm typecheck && pnpm build`）和仓库规范即可。

3. **③ 确认本机 AI 引擎**
   - 在 **「设置 → AI 引擎」** 可查看自动检测到的 `AGY / Codex / Pi` 版本状态，并按需配置默认执行引擎与模型；Pi CLI 直接沿用本机配置。

---

## 核心能力速览

- **隔离 Worktree / 主目录直连双模式**：默认基于 `develop` 在 `.data/worktrees/` 建独立分支工作（自动同步 `.env` 与本地依赖软链，不污染主仓库）；也可按需切换主目录直连模式。
- **分级分支保护护栏**：AI 自主编码始终禁止直改 `main` / `master` / `prod/*` / `release/*`；人工交付合并时支持自由选择目标分支（如 `develop`、`uat/*`、`staging` 或经二次确认后的 `release/*` 流水线分支），合并推送后自动切回原开发分支。
- **全过程上下文感知与运行中追问**：完整展示工作项负责人、验证人（测试负责）与参与者；支持任务级补充说明、粘贴多图、拖入蓝湖 `.html / .mhtml / .md` 文档并在下轮自动增量同步；AI 回复期间不锁输入框，支持 **「加入排队」（Enter）** 与 **「立即打断执行」（Ctrl+Enter）**，中途切换不同 AI 引擎会自动交接任务上下文。
- **双 AI 实时交叉验证 + 断点续跑**：选定另一款引擎作为 Reviewer，与 Coder 实时来回审查与自动修复，并携带用户最高优先级补充意见；若中途中止、报错或服务重启，可一键从中断轮次/阶段无缝断点续跑。
- **可控人工交付**：Diff 默认折叠按需单文件查看，一键运行校验命令、独立 **AI 生成 Commit** 与 **AI 生成云效评论**（优先使用本机 `Pi / Codex CLI` 生成，未安装时自动回退智能模板）、指定目标分支一键合并推送与云效状态/评论回写。
- **内置在线检查与一键秒更**：每次推送自动由 GitHub Actions 构建轻量预编译 Release 包（`codeup-auto-prebuilt.zip`）以及三大平台的免装 Node 便携包（含 SHA-256 校验）；同事无论通过 **便携版**、`git clone` 还是源码包安装，点击「一键更新并重启」均可优先拉取预编译包免编译秒更（严格保留 `.data/`、`.local/`、`.runtime/` 与 Worktree），并在原桌面窗口平滑重启。

---

## 安全分享给同事

切勿直接手动打包整个文件夹（容易把 `.data/` 个人数据库或 `.local/` 令牌一起发出去）。推荐以下两种方式：

1. **直接发 GitHub Release 链接（最省心，免装 Node）**：让同事前往 [Releases 最新版](https://github.com/zby909/codeup-auto/releases/latest) 下载对应系统的便携包即可。
2. **本地打包分享压缩包**：

```bash
# 轻量源码包（约几百 KB，需同事本机有 Node >= 22.13）
pnpm pack:share

# 或在本地直接打出免装 Node 便携包（需先 pnpm build）
pnpm pack:portable -- --target=win-x64        # Windows x64（约 37 MB）
pnpm pack:portable -- --target=mac-arm64      # macOS M 芯片
pnpm pack:portable -- --all                   # 一次打包全部平台
```

所有打包脚本均会**自动剔除 `.data/`、`.local/`、`node_modules/`、`.env*` 并执行隐私自检**。同事解压后双击 `启动工作台.cmd`（Windows）或 `start.command`（macOS）即可使用。

---

## 常见问题

- **为什么运行长时间任务时建议用「启动工作台.cmd」或独立终端？**
  - 独立桌面终端里运行的进程不会因编辑器重启被中断，且支持一键唤起系统资源管理器、Windows Terminal / macOS Terminal 与 VS Code。
- **4318 端口已被占用怎么办？**
  - Windows PowerShell：`$env:PORT=4319; .\启动工作台.cmd`
  - macOS / Linux：`PORT=4319 ./start.command`
