<div align="center">

<img src="./docs/assets/hero-banner.jpg" alt="Codeup Auto — Local-First Multi-Agent AI Engineering Workbench" width="100%" />

<br />

# Codeup Auto

### 本地自托管的多引擎 AI 研发 & QA 测试闭环工作台

直连云效需求 / 缺陷单与 **Testhub 测试用例库**，统一调度本机 **`AGY` · `Codex` · `Claude Code` · `Pi`** 在隔离 Git Worktree、非 Git 目录或独立测试沙盒中完成  
**需求/用例分析 → 编码实现 / AI 实测 → 双 AI 实时交叉审查 → 无扰 Worktree 路由合并、一键提云效缺陷与回写**

<p>
  <a href="https://github.com/zby909/codeup-auto/releases/latest">
    <img src="https://img.shields.io/github/v/release/zby909/codeup-auto?label=Release&color=2563EB&style=for-the-badge" alt="Latest Release" />
  </a>
  <a href="https://github.com/zby909/codeup-auto/actions/workflows/release.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/zby909/codeup-auto/release.yml?label=CI%20%26%20Release&style=for-the-badge" alt="Build & Release" />
  </a>
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-475569?style=for-the-badge" alt="MIT License" />
  </a>
</p>

<p>
  <img src="https://img.shields.io/badge/Engines-AGY%20%7C%20Codex%20%7C%20Claude%20Code%20%7C%20Pi-6366F1?style=flat-square" alt="Multi-Agent Engines" />
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS-0F172A?style=flat-square" alt="Windows & macOS" />
  <img src="https://img.shields.io/badge/Runtime-Zero--Node%20Portable%20%7C%20Node%2022.13%2B-10B981?style=flat-square" alt="Portable or Node 22.13+" />
  <img src="https://img.shields.io/badge/Privacy-100%25%20Local--First-059669?style=flat-square" alt="Local First" />
</p>

<p>
  <a href="https://github.com/zby909/codeup-auto/releases/latest"><strong>⬇️ 下载免装 Node 便携版</strong></a>
  &nbsp;·&nbsp;
  <a href="#产品实景预览">产品实景</a>
  &nbsp;·&nbsp;
  <a href="#为什么选择-codeup-auto">对比优势</a>
  &nbsp;·&nbsp;
  <a href="#工作流架构">工作流架构</a>
  &nbsp;·&nbsp;
  <a href="#四引擎支持矩阵">多引擎矩阵</a>
  &nbsp;·&nbsp;
  <a href="#快速开始">快速开始</a>
</p>

<br />

<table>
  <tr>
    <td align="center" width="25%">
      <strong>4 大引擎</strong><br />
      <sub>AGY · Codex · Claude · Pi 统一调度与无缝接力</sub>
    </td>
    <td align="center" width="25%">
      <strong>0 依赖启动</strong><br />
      <sub>Win / Mac 便携包内置 Node 22，解压双击即用</sub>
    </td>
    <td align="center" width="25%">
      <strong>100% 本地隐私</strong><br />
      <sub>纯 <code>127.0.0.1</code> 运行，Token 与代码永不外传</sub>
    </td>
    <td align="center" width="25%">
      <strong>250+ 项自动化单测</strong><br />
      <sub>覆盖多目录隔离、真实 Git 合并护栏、更新通知与多引擎</sub>
    </td>
  </tr>
</table>

</div>

---

## 为什么选择 Codeup Auto？

日常用 Coding Agent 处理真实迭代需求时，卡点往往不是「模型不会写代码」，而是**上下文搬运、多任务分支冲突、单模型盲区，以及收尾交付琐碎易错**：

| 研发环节 | 传统手工切 CLI 终端 | 使用 Codeup Auto 工作台 |
| :--- | :--- | :--- |
| **需求上下文** | 手动复制云效标题、评论、截图与原型文档；中途改需求 AI 不知道 | 直连云效多主体/迭代，完整展示**动态与评论时间线**、自动代理图片（智能去重）、视频暂停截帧、清洗 HTML/MHTML，**中途改动自动增量 Diff 同步** |
| **多任务 & 多仓库并行** | 主目录频繁 `git stash` / 切分支；前后端分仓需求需人工来回切换 | **一键隔离 Worktree & 多工作目录联动**（1 主仓 + 最多 4 联动仓 / 非 Git / 只读参考目录），自动识别 Vite / Monorepo 独立装依赖，交付清理后遇返工可**一键重建续聊** |
| **质量把关** | 单模型易遗漏或过度防御；手动复制 Diff 去另一个模型 Review 再搬回修改 | **双 AI 实时交叉验证**（Reviewer ⇄ Coder 自动闭环至 `PASS`），中途随时人工插话裁决、断线续跑 |
| **核验与交付** | 截图放临时目录打不开；主仓库一改代码就合不了 `develop`、易出多余 `merge commit` | 回复内**本地截图灯箱左右切换预览**、一键提云效缺陷（自动带图与关联 Bug）；**Worktree 路由无扰合并（不碰主仓库脏文件）** + 自动 Rebase → FF + 云效防重回写 |
| **QA 自动化实测** | 测试手动翻用例、贴 Token 登录、逐条截图再整理缺陷单 | 原生集成 **Testhub 用例库** + **独立测试沙盒（免绑 Git 仓）** + 测试环境预设（Token/Cookie/CDP 复用与秒登）+ 自动识别实测结论与一键提 Bug |

---

## 产品实景预览

### `01` 任务简报 / 用例简报 — 上下文中枢、可配置快捷指令与实时增量同步

> 直连云效多公司主体、迭代与 **Testhub 测试用例库**，聚合负责人、验证人与参与者；支持 `Ctrl+V` 贴图、视频暂停截帧、`.html / .mhtml / .md` 需求文档自动清洗，以及可自定义增删排序、重复点击一键撤销的快捷指令。

<p align="center">
  <img src="./docs/assets/preview-01-context.png" alt="01 需求与补充：任务筛选、可配置快捷指令与云效上下文" width="100%" />
</p>

### `02` AI 规划与编码 — 多引擎流式编排、双 AI 互审与本地截图直览

> 支持先只读 `Plan` 出方案再一键切 `Execute` 写代码、运行中排队追问与 `Ctrl+Enter` 立即打断插队、跨引擎热切换无损交接上下文；AI 浏览器核验生成的本地截图可直接点开缩放灯箱预览，代码文件链接（含 `#L行号`）直跳 VS Code。

<p align="center">
  <img src="./docs/assets/preview-02-coding.png" alt="02 AI 规划与编码：本地截图预览链接、双 AI 互审 PASS 结论与悬浮追问框" width="100%" />
</p>

### `03` 审阅交付 — Diff 验收、双 AI 闭环修复与无扰 Worktree 路由交付

> 内置单文件语法高亮 Diff 与安全回滚；双 AI 互审支持自定义互审快捷指令（如「禁止过度防御」）与全量/未提交范围切换；交付区提供仓库级分支护栏、发布分支二次确认、**不依赖主仓库干净状态的 Worktree 路由合并（自动 Rebase → Fast-Forward）**与防重复云效回写。

<p align="center">
  <img src="./docs/assets/preview-03-delivery.png" alt="03 审阅与交付：语法高亮 Diff、分支护栏与双 AI 实时交叉验证" width="100%" />
</p>

### `04` 深色模式 & 多引擎控制中心 — 4 CLI 自动探测、模型下拉与三套快捷指令

> 内置浅色 / 深色 / 跟随系统三态主题；自动扫描本机 4 大 CLI 版本、全局 Skills / Plugins / MCP 与可用模型目录（仅作用于工作台默认启动项，绝不改动本机 CLI 配置），并统一管理「01 需求补充」「01 用例测试」与「03 互审 / 修复」三套快捷指令（区分系统自带 / 自定义来源标记）。

<p align="center">
  <img src="./docs/assets/preview-04-settings-dark.png" alt="04 深色模式与设置中心：4 大 CLI 自动检测、默认模型下拉与快捷指令管理" width="100%" />
</p>

> [!TIP]
> 以上 4 张预览图均截取自内置**离线演示模式**（零真实业务数据），下载启动后不配任何 Token 即可直接体验全套界面与交互；当前版本已进一步升级极简科技风 Titanium × Cobalt 主题、Testhub 测试工作台、一键提缺陷、Worktree 路由无扰合并、主动更新通知（浮窗 + 桌面提醒）与手机/FRP 响应式滚动收起适配。

---

## 工作流架构

```mermaid
flowchart LR
    A["☁️ 云效 Projex / 本地任务\n多主体 · 迭代 · 富文本 · 截图/视频"] --> B["01 需求与补充\n高优补充 · 可排序快捷指令\n文档清洗 · 增量 Diff 同步"]
    B --> C["02 AI 规划与编码\nAGY / Codex / Claude / Pi\nGit Worktree 并行隔离"]
    C --> D["🔄 双 AI 实时交叉验证\nReviewer ⇄ Coder 自动闭环\n中途人工插话 · 断点续跑"]
    D -->|"NEEDS_FIX 自动修复"| C
    D -->|"PASS 通过"| E["03 审阅与交付\nDiff 验收 · 自动 Rebase + FF 合并\n防重复回写云效评论与状态"]
    E -.->|"清理 Worktree 省空间\n返工时一键重建续聊"| C
```

---

## 四引擎支持矩阵

按需安装本机任意 1 款即可开始开发，安装 2 款即可自由配对开启 **双 AI 实时交叉验证**（默认引擎未安装时自动回退到首个可用 CLI）：

| 能力维度 | Antigravity (`agy`) | Codex CLI (`codex`) | Claude Code (`claude`) | Pi CLI (`pi`) |
| :--- | :---: | :---: | :---: | :---: |
| **可用模型 & 本机默认自动探测** | ✅ `agy models` | ✅ `~/.codex` 缓存 | ✅ 别名 + `~/.claude` + 自定义 ID | ✅ `pi --list-models` + 本地配置 |
| **思考 / 推理强度档位** | ✅ 自动最高档 | ✅ 自动最高档 | ✅ `low` ~ `max` | ✅ `off` ~ `max` |
| **只读 Plan 强护栏** | ✅ 拒绝写入与写命令 | ✅ `read-only` 沙箱 | ✅ `plan` + 禁写/禁 Shell | ✅ 仅只读工具集 |
| **全局 Skills / Plugins / MCP 扫描** | ✅ | ✅ | ✅ | ✅ |
| **双 AI 互审 & 跨引擎热切换** | ✅ | ✅ | ✅ | ✅ |
| **AI 交付草稿自动生成** | — | ✅ 自动回退 | ✅ 自动回退 | ✅ 优先调用 |

---

## 核心能力全景

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🤖 多引擎统一编排 & 热切换</h3>
      <ul>
        <li>原生集成 <code>agy</code> / <code>codex</code> / <code>claude</code> / <code>pi</code>，下拉即选本机模型目录，绝不改动你原有的 CLI 配置文件。</li>
        <li>支持 <strong>只读 Plan → 一键 Execute</strong>、运行中 <code>Enter</code> 排队与 <code>Ctrl+Enter</code> 立即打断插队，中途切引擎自动触发 <strong>12,000 字无损上下文交接</strong>。</li>
        <li>AI 回复里的<strong>本地验证截图点开即灯箱缩放预览</strong>，代码文件链接（含 <code>#L行号</code>）点击直跳 VS Code。</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>🌿 Git Worktree 隔离、多仓库联动 & 返工续聊</h3>
      <ul>
        <li>支持<strong>隔离 Worktree</strong>、<strong>主目录直连</strong>与<strong>多工作目录联动</strong>（1 主目录 + 0~4 联动目录，支持可写仓库、非 Git 目录与只读参考目录），按工作项自动记忆目录组合，多需求并行互不污染主仓库。</li>
        <li>自动识别 Vite / Module Federation / pnpm monorepo，支持离线优先独立装依赖，规避目录联接越界与缓存冲突。</li>
        <li>交付后清理 Worktree 释放磁盘，遇测试返工支持<strong>「一键重建 Worktree 继续此会话」</strong>，保留全部历史对话与追问上下文。</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🔁 双 AI 实时交叉验证</h3>
      <ul>
        <li>自由组合 Reviewer 与 Coder 自动循环审查修复（单轮 / 固定轮 / 循环直至 <code>PASS</code>），支持<strong>只读代码审查</strong>与<strong>浏览器实测审查</strong>（禁改源码但可启服务/调浏览器验证）。</li>
        <li>支持<strong>全量分支</strong>或<strong>仅未提交改动</strong>审查范围，内置轻量防过度防御护栏，并提供<strong>可自定义增删排序</strong>的互审快捷指令。</li>
        <li>互审期间随时<strong>人工插话裁决</strong>（下一棒注入 / 立即打断当前棒），异常中断支持一键<strong>断点续跑</strong>。</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>🛡️ 仓库级分支护栏 & Worktree 路由无扰合并</h3>
      <ul>
        <li>支持<strong>按仓库自定义分支护栏</strong>（默认锁死 <code>main / master / prod/*</code>，<code>release/*</code> 二次确认；支持通配符或填 <code>none</code> 单仓关闭）。</li>
        <li>本地合并自动路由到目标分支的干净 Worktree 或独立临时合并 Worktree 执行 <strong>Rebase → Fast-Forward</strong>，<strong>主仓库有未提交改动也不受干扰</strong>，全程零多余 <code>merge commit</code>。</li>
        <li>兼容 linked worktree 下的 <code>commit-msg</code> 钩子问题，永不跳过 <code>pre-commit</code> 质量校验，并内置自动 rebase 树校验与异常提交隔离保护。</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>📋 云效全流程协同 & QA 自动化实测</h3>
      <ul>
        <li>支持多公司主体 Token 切换、环境变量 <code>YUNXIAO_TOKEN</code> 注入、<strong>工作项动态与评论时间线</strong>、<strong>Testhub 测试用例库只读集成</strong>、按负责人/验证人/参与者检索与切回窗口自动静默刷新。</li>
        <li>内置<strong>测试环境预设</strong>（独立浏览器 / 复用 CDP 调试端口 / Token 秒登与过期提醒）、支持<strong>非 Git 目录与免绑仓库独立测试沙盒</strong>。</li>
        <li>AI 实测截图支持<strong>灯箱左右切换预览</strong>，并可<strong>一键提云效缺陷（Bug）</strong>（自动带入报告、Markdown 分栏预览、截图内嵌、参与者多选与关联已有 Bug/需求）。</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>🚀 零依赖便携版 & 一键在线秒更</h3>
      <ul>
        <li>GitHub Actions 自动产出 <strong>Windows / macOS (Apple Silicon & Intel) 免装 Node 便携包</strong>，解压双击即用。</li>
        <li>内置<strong>主动更新通知</strong>（30 分钟静默巡检、切回自动刷新、右上角更新卡片、顶栏/底栏脉冲提醒与跨页签去重系统桌面通知）及<strong>一键在线秒更并重启</strong>，原地更新严格保留 <code>.data/</code>、<code>.local/</code> 与 <code>.runtime/</code>。</li>
        <li>内置存储清理与合并临时工作区诊断面板、手机/FRP 向下滚动自动收起输入框优化、Windows 孙进程防黑框闪窗与 250+ 项自动化回归测试。</li>
      </ul>
    </td>
  </tr>
</table>

---

## 快速开始

### 方式一：免装 Node 便携版（推荐，解压即用）

前往 [**GitHub Releases 最新版**](https://github.com/zby909/codeup-auto/releases/latest) 下载对应系统的便携包（内置 Node 22 LTS + 预编译产物），**无需安装 Node.js / pnpm**，解压双击即可使用：

| 系统平台 | 下载包 | 启动方式 |
| :--- | :--- | :--- |
| **Windows (x64)** | `codeup-auto-portable-win-x64.zip` | 解压后双击 **`启动工作台.cmd`** |
| **macOS Apple Silicon (M1~M4)** | `codeup-auto-portable-mac-arm64.tar.gz` | 解压后双击 **`start.command`** |
| **macOS Intel (x64)** | `codeup-auto-portable-mac-x64.tar.gz` | 解压后双击 **`start.command`** |

> [!IMPORTANT]
> - 默认访问地址为 `http://127.0.0.1:4318`（端口冲突时可提前设置 `PORT=4319`）。
> - macOS 首次双击 `start.command` 如遇系统安全提示，右键点击该文件 → **「打开」** 即可。
> - 后续发布新版本时无需重下大包，在工作台顶栏点击 **「有新版本 → 一键更新并重启」** 即可原地秒更。

### 首次使用 3 步配置

1. **连接云效（或直接体验本地任务）**：前往 [云效个人访问令牌](https://account-devops.aliyun.com/settings/personalAccessToken) 生成 Token，在 **「设置 → 云效连接」** 添加公司主体并点击「测试连接」（也支持环境变量 `YUNXIAO_TOKEN`）。
2. **绑定本地仓库**：在 **「设置 → 本地代码仓库」** 选取本地 Git 目录，按需调整基准分支、分支护栏规则、依赖隔离模式与验收命令（如 `pnpm typecheck && pnpm build`）。
3. **确认 AI 引擎与快捷指令**：在 **「设置 → AI 引擎」** 核对已探测到的 CLI 与模型列表，按习惯调整「01 需求补充」「01 用例测试」与「03 互审 / 修复」三套快捷指令（清晰标注系统自带与自定义来源）即可开工。

<details>
<summary><strong>点击展开：方式二 · 源码启动与本地开发（需 Node.js &gt;= 22.13.0）</strong></summary>

<br />

```bash
# 克隆仓库并安装依赖、构建
git clone https://github.com/zby909/codeup-auto.git
cd codeup-auto
pnpm run setup

# 启动生产服务并自动打开浏览器（也可直接双击 启动工作台.cmd 或 start.command）
pnpm start:open

# 开发模式热更新（前端 http://127.0.0.1:5178 + 后端 http://127.0.0.1:4318）
pnpm dev

# 运行全量自动化回归测试（会先编译服务端）
pnpm test
```

> 多开本地开发实例时，请为每个实例分别设置独立的 `PORT`、`WEB_PORT` 与绝对路径 `CODEUP_DATA_DIR`（若环境变量存在 `CODEUP_DB_PATH` 请同步隔离或取消）。

</details>

<details>
<summary><strong>点击展开：安装本机 AI CLI 命令参考（按需安装 1~2 款）</strong></summary>

<br />

```bash
# Claude Code CLI（Anthropic 官方编码代理）
npm install -g @anthropic-ai/claude-code

# Codex CLI（OpenAI / ChatGPT Pro）
npm install -g @openai/codex

# Pi CLI（多模型 Coding Agent，官方新包 1.x 内置原生 `pi mcp` 管理）
# 注：旧包 @mariozechner/pi-coding-agent 已停更于 0.73.1，如曾安装请先卸载再装新包
npm install -g @earendil-works/pi-coding-agent@latest

# 可选：为 Pi 接入 chrome-devtools MCP（仅需让 AI 打开浏览器实测页面与截图时安装；纯写代码无需安装）
npm install -g chrome-devtools-mcp@latest
# macOS / Linux：
pi mcp add chrome-devtools --env CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS=1 --env CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY=1 -- chrome-devtools-mcp --headless --isolated --no-usageStatistics --no-performanceCrux
# Windows PowerShell（直接用 node 启动真实 JS 入口，避免 .cmd 封装问题）：
# $pkg = Join-Path (npm root -g).Trim() 'chrome-devtools-mcp'
# $entry = [IO.Path]::GetFullPath((Join-Path $pkg (Get-Content "$pkg\package.json" -Raw | ConvertFrom-Json).bin.'chrome-devtools-mcp'))
# pi mcp add chrome-devtools --env CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS=1 --env CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY=1 '--' (Get-Command node).Source $entry --headless --isolated --no-usageStatistics --no-performanceCrux
pi mcp list   # 看到 chrome-devtools: connected 即生效

# Antigravity CLI (agy)：按官方客户端指引安装并登录即可
```

</details>

<details>
<summary><strong>点击展开：云效个人访问令牌最小权限清单（基础 2 项读写，测试 / 关联缺陷 / MR 按需加选）</strong></summary>

<br />

| 权限分组 | 权限项 | 所需级别 | 用途说明 |
| :--- | :--- | :--- | :--- |
| **组织管理** | 组织 / 用户成员信息 | **只读（必需）** | 识别当前登录身份、自动获取组织 ID、「与我相关」筛选与成员列表回退 |
| **项目协作** | **工作项** | **读写（必需）** | 拉取需求/缺陷列表与详情、切换云效任务状态、一键创建云效缺陷（Bug） |
| **项目协作** | **工作项评论** | **读写（必需）** | 读取评论上下文、在工作台发表/回写云效评论 |
| **项目协作** | 项目、项目成员、迭代、工作项类型、工作项工作流、工作项附件、工作项文件 | **只读（必需）** | 切换项目/迭代、拉取负责人/验证者/参与者列表、获取可流转状态、直读原单截图与附件 |
| **项目协作** | 工作项相关项 | **读写（关联 Bug/需求必选）** | 仅在「提云效缺陷」时勾选关联已有 Bug / 需求 / 父项时需要 |
| **测试管理（Testhub）** | 测试用例库、用例目录、测试用例 | **只读（测试人员必选）** | 仅使用「测试用例库」拉取目录树与测试步骤执行 AI 实测时需要（严格只读） |
| **代码管理（Codeup）** | 合并请求（MR） | **读写（可选）** | **仅**在工作台点击「创建 MR」时需要；只用本地 Commit / Push / 合并分支可不开通 |

</details>

---

## 安全隐私、打包分享与技术栈

- **100% 本地隐私优先**：所有 Token、SQLite 数据库（`.data/`）、Worktree 与素材均留在本机并写入 `.gitignore`；服务端仅允许回环 Host/Origin 访问，本地截图预览采用位图白名单 + `realpath` 目录围栏 + 同源资源策略。
- **防误操作工程护栏**：内置 `.data-owner.json` 数据库目录归属锁、Worktree 归属令牌、未提交改动脏检查与工作区写锁互斥。
- **技术栈**：`Node.js 22.13+ (node:sqlite)` · `Express 5` · `TypeScript` · `SSE` · `React 19` · `Vite 6` · `Tailwind CSS v4` · `node:test`。

<details>
<summary><strong>点击展开：打包分享命令 & 常见问题（FAQ）</strong></summary>

<br />

```bash
pnpm pack:share                              # 生成脱敏源码分享包（自动剔除 .data / .local / node_modules 并隐私核验）
pnpm pack:portable -- --target=win-x64       # 本地构建 Windows 免装 Node 便携包
pnpm pack:portable -- --all                  # 构建 Windows + macOS 全平台便携包
```

- **为什么长时间运行任务建议用 `启动工作台.cmd` 或独立终端启动？**  
  独立桌面终端进程不会因编辑器重启而被终止，且支持一键打开系统资源管理器、终端与 VS Code。
- **4318 端口已被占用怎么办？**  
  - Windows PowerShell：`$env:PORT=4319; .\启动工作台.cmd`
  - macOS / Linux：`PORT=4319 ./start.command`
- **从开发源码目录迁移到便携版怎么保留历史数据？**  
  先关闭旧工作台，将 `.data/workbench.db`（及如有 `-wal`/`-shm`）、`.data/uploads/`、`.data/run-assets/`、旧版遗留的 `.data/pi-sessions/`（如有，新 Pi 会话默认已写入 `~/.pi/agent/sessions/`）和 `.local/` 拷入新目录（**不要拷贝 `.data-owner.json`、锁文件与 `worktrees/`**），再启动新包即可；清理过的历史会话如需返工，点击对话底部的「重建 Worktree 继续此会话」即可保留工作台历史上下文继续开发（重建后会开启新 CLI 会话并自动交接上下文）。
- **Pi CLI 会话存放在哪里？如何被 CC-Switch 检测？**  
  新建 Pi 会话默认沿用 Pi CLI 原生存储目录（`~/.pi/agent/sessions/--<编码路径>--/`，并遵循 `PI_CODING_AGENT_SESSION_DIR` 与 `settings.json` 中的 `sessionDir` 配置，同时自动拦截指向当前工作区或只读参考目录的不安全重定向），可被 CC-Switch 及 `pi --resume` 直接识别。旧版 `.data/pi-sessions/` 中的历史会话仍支持原目录续跑；工作台「存储清理」与删除任务仅清理 `.data/pi-sessions/` 遗留文件，不会主动删除 Pi 全局会话。请注意原生会话会持久化完整任务提示词与测试环境信息，请妥善管理本机隐私及外部会话工具的访问权限。

</details>
