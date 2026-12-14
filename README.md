<div align="center">

<img src="./docs/assets/hero-banner.jpg" alt="Codeup Auto — Local-First Multi-Agent AI Engineering Workbench" width="100%" />

<br />

# Codeup Auto

**本地自托管的多引擎 AI 研发闭环工作台**  
从云效需求/缺陷单出发，统一调度本机 `AGY / Codex / Claude Code / Pi` 在隔离 Git Worktree 中完成  
**方案规划 → 编码实现 → 双 AI 实时交叉审查 → 线性 Fast-Forward 交付与云效回写**

<p>
  <a href="https://github.com/zby909/codeup-auto/releases/latest">
    <img src="https://img.shields.io/github/v/release/zby909/codeup-auto?include_prereleases&label=Release&color=2563EB&style=flat-square" alt="Latest Release" />
  </a>
  <a href="https://github.com/zby909/codeup-auto/actions/workflows/release.yml">
    <img src="https://github.com/zby909/codeup-auto/actions/workflows/release.yml/badge.svg" alt="Build & Release" />
  </a>
  <img src="https://img.shields.io/badge/Engines-AGY%20%7C%20Codex%20%7C%20Claude%20Code%20%7C%20Pi-6366F1?style=flat-square" alt="Multi-Agent Engines" />
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS-0F172A?style=flat-square" alt="Windows & macOS" />
  <img src="https://img.shields.io/badge/Runtime-Zero--Node%20Portable%20%7C%20Node%2022.13.0%2B-10B981?style=flat-square" alt="Portable or Node 22.13.0+" />
  <img src="https://img.shields.io/badge/Privacy-100%25%20Local--First-059669?style=flat-square" alt="Local First" />
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-475569?style=flat-square" alt="MIT License" />
  </a>
</p>

<p>
  <a href="#产品实景预览">产品实景</a> ·
  <a href="#端到端工作流架构">工作流架构</a> ·
  <a href="#核心能力">核心能力</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#首次使用-3-步配置">3 步配置</a> ·
  <a href="#安全分享与工程保障">安全保障</a>
</p>

</div>

---

## 为什么做 Codeup Auto？

日常使用 Coding Agent 处理真实迭代需求时，常见痛点并不是「模型不会写代码」，而是**上下文割裂、并行开发互相覆盖、缺少自动互相把关、以及最后 Git 交付和工单回写琐碎易错**：

- 每次开任务都要手动复制云效需求、评论、截图与原型/需求文档，需求中途改了 AI 也不知道；
- 在同一个主目录里同时修多个 Bug 容易分支打架，而手工建 Worktree 在 Windows/Vite/Monorepo 下经常遇到依赖联接报错或 `commit-msg` 钩子崩溃；
- 单模型容易盲区或过度防御编程，手工把 Diff 搬去另一个模型 Review 再搬回来修复非常耗时；
- 交付时还要反复确认有没有误切 `main`/`release/*`、有没有产生多余 `merge commit`、以及手动回写云效评论和状态。

**Codeup Auto** 把这条完整研发链路沉淀成了一个**完全运行在开发者本机（`127.0.0.1`）的轻量 Web 工作台**：所有 Token、SQLite 数据库、Worktree 与截图均留在本机，不经过任何第三方中转服务。

---

## 产品实景预览

### `01` 需求与补充 — 上下文中枢与实时增量同步
直连云效多主体/多项目/多迭代，聚合负责人、验证人与参与者；支持 `Ctrl+V` 贴图、视频附件暂停截帧、`.html / .mhtml / .md` 需求与原型文档自动清洗为 Markdown（兼容蓝湖、飞书、网页另存为），以及可自定义增删排序的快捷指令一键注入。任务中途修改云效原单或补充要求，会在下轮追问时自动做增量同步。

<img src="./docs/assets/preview-01-context.png" alt="01 需求与补充：任务筛选、人工补充要求快捷指令与云效上下文" width="100%" />

### `02` AI 规划与编码 — 多引擎流式编排、双 AI 互审与本地截图直览
统一调度 `AGY / Codex / Claude Code / Pi`（自动探测本机可用模型、默认模型、思考强度、权限档位与全局 Skills / Plugins / MCP）；支持先只读 `Plan` 出方案再一键切 `Execute` 写代码、运行中排队追问 / `Ctrl+Enter` 立即打断插队、跨引擎热切换自动交接上下文，并支持直接在 AI 回复中**点击本地实机核验截图弹出可缩放灯箱预览**、**点击本地代码文件链接（含 `#L行号`）直跳 VS Code**。

<img src="./docs/assets/preview-02-coding.png" alt="02 AI 规划与编码：工具执行流、双 AI 互审结论与悬浮追问框" width="100%" />

### `03` 审阅与交付 — Diff 审阅、双 AI 交叉验证与线性 Git 交付
内置单文件 Diff 审阅与安全回滚、自定义校验命令一键验收；支持自由配对 Reviewer 与 Coder 开启自动闭环修复直到 `PASS`（互审快捷指令同样支持自定义增删改与排序）；交付区自带仓库级可配置分支护栏、发布分支二次确认、独占 Worktree 分支合并前自动 Rebase（保持 Fast-Forward 零多余 `merge commit`）、AI 生成 Commit/评论草稿（支持 Pi / Codex / Claude Code 自动回退）与云效一键回写。

<img src="./docs/assets/preview-03-delivery.png" alt="03 审阅与交付：语法高亮 Diff、双 AI 实时交叉验证与分支护栏" width="100%" />

---

## 端到端工作流架构

```mermaid
flowchart LR
    A["☁️ 云效 Projex / 本地任务\n多主体 · 迭代 · 富文本 · 截图/视频"] --> B["01 需求与补充\n人工高优补充 · 可配置快捷指令\n文档清洗 · 增量 Diff 同步"]
    B --> C["02 AI 规划与编码\nAGY / Codex / Claude Code / Pi\nGit Worktree 并行隔离"]
    C --> D["🔄 双 AI 实时交叉验证\nReviewer ⇄ Coder 自动闭环\n中途人工插话 · 断点续跑"]
    D -->|"NEEDS_FIX 自动修复"| C
    D -->|"PASS 通过"| E["03 审阅与交付\nDiff 验收 · 自动 Rebase + FF 合并\n防重复回写云效评论与状态"]
    E -.->|"清理 Worktree 省空间\n返工时一键重建续聊"| C
```

---

## 核心能力

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🤖 多引擎统一编排 & 热切换</h3>
      <ul>
        <li>原生集成 <strong>Antigravity (<code>agy</code>)</strong>、<strong>Codex CLI (<code>codex</code>)</strong>、<strong>Claude Code (<code>claude</code>)</strong>、<strong>Pi CLI (<code>pi</code>)</strong>，自动扫描本机模型目录、真实默认模型与全局 Skills / Plugins / MCP（绝不改动本机 CLI 配置；默认引擎未装时自动回退首个可用引擎）。</li>
        <li>支持 <strong>只读 Plan → 一键 Execute</strong>，运行中不锁输入框，支持 <code>Enter</code> 排队与 <code>Ctrl+Enter</code> 立即打断执行；AI 回复里的<strong>本地验证截图可直接点开灯箱缩放预览</strong>，代码文件链接直跳 VS Code 对应行。</li>
        <li>对话中途切换不同引擎自动触发<strong>上下文无损交接</strong>（12,000 字内联 + 超长回复自动落盘 <code>.md</code> 供新引擎读取）。</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>🌿 Git Worktree 隔离 & 返工续聊</h3>
      <ul>
        <li>支持<strong>隔离 Worktree</strong> 与<strong>主目录直连</strong>双模式，多任务并行开发互不污染主仓库。</li>
        <li>自动识别 Vite / Module Federation / pnpm monorepo，支持自动独立安装依赖，规避目录联接越界与缓存冲突。</li>
        <li>任务交付清理 Worktree 释放磁盘后，遇测试返工支持<strong>「一键重建 Worktree 继续此会话」</strong>，保留完整历史对话与追问上下文。</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🔁 双 AI 实时交叉验证</h3>
      <ul>
        <li>自由指定另一款引擎作为 <strong>Reviewer</strong>，与 <strong>Coder</strong> 自动来回审查修复（支持单轮 / 固定轮 / 循环直至 <code>PASS</code>）。</li>
        <li>支持<strong>全量分支</strong>或<strong>仅未提交改动</strong>审查范围，内置轻量防过度防御护栏，并提供<strong>可自定义增删与排序</strong>的互审快捷指令。</li>
        <li>互审期间支持随时<strong>人工插话裁决</strong>（下一棒注入 / 立即打断当前棒），异常中断可一键<strong>断点续跑</strong>。</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>🛡️ 可控 Git 交付 & 工程护栏</h3>
      <ul>
        <li>支持<strong>仓库级自定义分支护栏</strong>（默认锁死 <code>main / master / prod/*</code>，<code>release/*</code> 合并需二次确认，支持通配符自定义或按仓关闭），合并前自动拦截未解决冲突。</li>
        <li>推送前自动线性 sync；Worktree 独占分支合并目标分支前<strong>默认无冲突自动 Rebase → Fast-Forward</strong>，保持清爽线性提交历史。</li>
        <li>兼容 linked worktree 下的 <code>commit-msg</code> 钩子问题，且永不跳过 <code>pre-commit</code> 质量校验。</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>📋 云效全流程协同</h3>
      <ul>
        <li>支持多公司主体 Token 切换、按负责人/验证人/参与者检索、状态多选与<strong>切回窗口自动静默刷新</strong>。</li>
        <li>自动代理下载原单图片与附件，支持视频附件<strong>暂停截帧</strong>一键喂给 AI，拖入 HTML/MHTML 原型或需求文档自动清洗表格。</li>
        <li>独立 AI 生成 Commit 与云效评论草稿（按本机已装 Pi / Codex / Claude Code 自动回退），内置<strong>防重复发表评论</strong>保护与一键状态流转。</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>🚀 零依赖便携版 & 一键在线秒更</h3>
      <ul>
        <li>GitHub Actions 自动产出 <strong>Windows / macOS (Apple Silicon & Intel) 免装 Node 便携包</strong>，解压双击即用。</li>
        <li>工作台内置版本检测与<strong>一键在线更新并重启</strong>，优先使用预编译包，保留 <code>.data/</code>、<code>.local/</code> 与 <code>.runtime/</code>。</li>
        <li>内置存储管理面板，支持隐藏 Windows 子进程窗口和清理 POSIX 进程组，提供自动化回归测试。</li>
      </ul>
    </td>
  </tr>
</table>

---

## 快速开始

### 方式一：免装 Node 便携版（推荐，解压即用）

> 电脑没装 Node.js / pnpm？直接前往 [GitHub Releases 最新版](https://github.com/zby909/codeup-auto/releases/latest) 下载对应系统的便携包（内置 Node 22 LTS + 预编译产物），解压双击即可启动：

| 系统平台 | 下载文件 | 解压后启动方式 |
| :--- | :--- | :--- |
| **Windows (x64)** | `codeup-auto-portable-win-x64.zip` | 双击 **`启动工作台.cmd`** |
| **macOS Apple Silicon (M1~M4)** | `codeup-auto-portable-mac-arm64.tar.gz` | 双击 **`start.command`**（首次若遇安全提示，右键 →「打开」） |
| **macOS Intel (x64)** | `codeup-auto-portable-mac-x64.tar.gz` | 双击 **`start.command`**（首次若遇安全提示，右键 →「打开」） |

默认访问地址：`http://127.0.0.1:4318`（若端口被占用，可提前设置 `PORT=4319`）。

### 方式二：源码一键启动 / 本地开发

需要本机已安装 **Node.js >= 22.13.0**（使用内置 `node:sqlite`，免装外部数据库与 C++ 编译链）与 **Git >= 2.20**：

```bash
# 克隆仓库
git clone https://github.com/zby909/codeup-auto.git
cd codeup-auto

# 首次安装依赖并构建
pnpm run setup

# 启动生产服务并自动打开浏览器（也可直接双击 启动工作台.cmd 或 start.command）
pnpm start:open

# 或开发模式热更新（前端 http://127.0.0.1:5178 + 后端 http://127.0.0.1:4318）
pnpm dev

# 回归测试（会先编译服务端）
pnpm test
```

多开开发实例时，请为每个实例单独设置后端端口 `PORT`、前端端口 `WEB_PORT` 和绝对路径 `CODEUP_DATA_DIR`。如果环境中已有 `CODEUP_DB_PATH`，也要为新实例指定独立数据库或取消该变量。前端会将 `/api` 转发到对应的后端端口。

### 安装 AI CLI（按需安装 1~2 款，装 2 款即可开启双 AI 互审）

```bash
# Claude Code CLI（Anthropic 官方编码代理）
npm install -g @anthropic-ai/claude-code

# Codex CLI（OpenAI / ChatGPT Pro）
npm install -g @openai/codex

# Pi CLI（多模型 Coding Agent）
npm install -g @mariozechner/pi-coding-agent

# Antigravity CLI (agy)：按官方客户端指引安装并登录即可
```

---

## 首次使用 3 步配置

打开 `http://127.0.0.1:4318` 后，页面顶部会展示 **「首次使用 3 步就绪」** 引导条（未配置云效时可直接体验内置演示数据或新建「本地任务」）：

1. **配置云效个人访问令牌**：前往 [云效个人访问令牌](https://account-devops.aliyun.com/settings/personalAccessToken) 新建 Token，在工作台 **「设置 → 云效连接」** 添加 1 个或多个公司主体并点击「测试连接」（也支持通过环境变量 `YUNXIAO_TOKEN` 注入默认令牌）。
2. **绑定本地代码仓库**：在 **「设置 → 本地代码仓库」** 选取本地 Git 仓库，按需配置默认基准分支、受保护主干/发布分支护栏规则、依赖隔离策略（`auto / install / link / none`）与验收命令（如 `pnpm typecheck && pnpm build`）。
3. **确认 AI 引擎与快捷指令**：在 **「设置 → AI 引擎」** 确认已探测到的 `AGY / Codex / Claude Code / Pi` 版本，从本机自动拉取的模型列表下拉选择默认模型（也支持自定义模型 ID 兜底），并可按个人习惯管理「01 需求补充」与「03 互审 / 修复」两套快捷指令。

<details>
<summary><strong>点击展开：云效个人访问令牌最小权限清单（仅 2 项需读写，其余全只读）</strong></summary>

<br />

| 权限分组 | 权限项 | 所需级别 | 用途说明 |
| :--- | :--- | :--- | :--- |
| **组织管理** | 组织 / 用户成员信息 | **只读** | 识别当前登录身份、组织 ID 与「与我相关」筛选 |
| **项目协作** | **工作项** | **读写**（必需） | 拉取需求/缺陷列表与详情、直接切换云效任务状态 |
| **项目协作** | **工作项评论** | **读写**（必需） | 读取评论上下文、在工作台发表/回写云效评论 |
| **项目协作** | 项目、迭代、工作项类型、工作项工作流、工作项附件、工作项文件 | **只读**（必需） | 拉取项目/迭代、获取可流转状态、直读原单截图与附件 |
| **代码管理（Codeup）** | 合并请求（MR） | **读写**（可选） | **仅**在工作台点击「创建 MR」时需要；若只用本地 Commit / Push / 合并分支可不开通 |

</details>

---

## 安全分享与工程保障

- **100% 本地隐私优先**：所有 Token、SQLite 数据库（`.data/`）、Worktree、素材与日志均保存在本机且已写入 `.gitignore`；HTTP 服务仅允许回环 Host/Origin 访问，防御 DNS Rebinding 与跨站请求。
- **数据与仓库防误操作**：内置 `.data-owner.json` 数据库目录归属锁、Worktree 归属令牌、未提交改动脏检查、工作区写锁互斥（提交 / 合并 / 依赖安装 / 在线自更新互不干扰）。
- **干净分享给同事**：切勿手动压缩整个工作目录。推荐直接分享 [GitHub Releases 最新版](https://github.com/zby909/codeup-auto/releases/latest)，或使用内置脱敏打包命令（自动剔除 `.data/`、`.local/`、`node_modules/`、`.env*` 并执行隐私核验）：

```bash
pnpm pack:share                              # 源码分享包，包含 README 配图
pnpm pack:portable -- --target=win-x64       # 本地构建 Windows 免装 Node 便携包
pnpm pack:portable -- --all                  # 构建 Windows + macOS 全平台便携包
```

### 技术栈

| 层级 | 选型 |
| :--- | :--- |
| **后端运行时** | Node.js 22.13.0+（原生 `node:sqlite`）、Express 5、TypeScript、Server-Sent Events (SSE) |
| **前端工作台** | React 19、Vite 6、Tailwind CSS v4、Lucide Icons |
| **质量与验证** | `node:test`（覆盖真实临时 Git 仓库、Worktree、Hooks、多引擎协议、事件流与 SQLite 队列）、GitHub Actions 双版本 CI 与自动 Release |

---

<details>
<summary><strong>常见问题（FAQ）</strong></summary>

<br />

- **为什么长时间运行任务建议用 `启动工作台.cmd` 或独立终端启动？**  
  独立桌面终端进程不会因编辑器重启而被终止，且支持一键打开系统资源管理器、终端与 VS Code。
- **4318 端口已被占用怎么办？**  
  - Windows PowerShell：`$env:PORT=4319; .\启动工作台.cmd`
  - macOS / Linux：`PORT=4319 ./start.command`
- **从开发源码目录迁移到便携版怎么保留历史数据？**  
  先关闭旧工作台，将 `.data/workbench.db`（及如有 `-wal`/`-shm`）、`.data/uploads/`、`.data/run-assets/`、`.data/pi-sessions/` 和 `.local/` 拷入新目录（**不要拷贝 `.data-owner.json`、锁文件与 `worktrees/`**），再启动新包即可；清理过的历史会话如需返工，点击对话底部的「重建 Worktree 继续此会话」即可保留原上下文继续开发。

</details>
