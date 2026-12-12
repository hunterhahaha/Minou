<div align="center">

<img src="resources/minou.png" width="96" height="96" alt="Minou 标志" />

# Minou

**本地优先的编程智能体：集 Electron 桌面工作台与无界面 Node.js CLI 于一体。**

[English](README.md) · **简体中文**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-24%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white)](package.json)
[![Electron](https://img.shields.io/badge/Electron-Desktop-47848F?style=flat-square&logo=electron&logoColor=white)](package.json)
[![Status](https://img.shields.io/badge/Status-V1%20持续开发中-orange?style=flat-square)](docs/project-overview.md)

[核心特性](#核心特性) · [支持的供应商](#支持的供应商) · [快速开始](#快速开始) · [命令行使用](#命令行使用) · [系统架构](#系统架构) · [本地数据](#本地数据与安全) · [项目文档](#项目文档)

</div>

---

Minou 在本机运行，直接接入你自己的模型和搜索服务 API Key。**Electron 桌面工作台**与**无界面 Node.js CLI** 复用同一套 TypeScript Agent Runtime——统一提供多协议模型流式调用、并发工具调度、权限与沙箱边界、MCP 连接、技能、项目记忆以及可崩溃恢复的 SQLite 事件日志。

> [!NOTE]
> 项目目前处于 V1 持续开发阶段，通过源码构建运行（`private: true`），暂未提供打包后的桌面安装包。当前主要在 Windows 上完成验证；代码包含部分 macOS / Linux 路径，但尚未在所有平台上完整端到端验证。

## 核心特性

### 桌面工作台
- **项目与对话管理：**支持独立对话（`default`）与多目录关联的 Project 分组；支持流式 Markdown、可折叠的思考与工具过程、运行中 FIFO 消息排队、随时中断以及首轮自动生成对话标题。
- **富文本输入与 `@` 文件引用：**基于 Tiptap 构建输入器，支持 ripgrep 驱动的 `@` 工作区文件检索，发送时展开为已校验的绝对路径，并在历史记录中渲染为可点击的文件标签。
- **一体化分栏工作台：**对话右侧可拖拽展开分栏面板，支持多类标签页：
  - 只读**文件浏览器与预览器**（代码语法高亮、Markdown 渲染、栅格图片预览，以及基于 `pdfjs-dist` 的 PDF 预览）。
  - 单轮文件变更 **Patch Diff 查看器**。
  - **内置网页浏览器**（基于隔离沙箱会话的 `WebContentsView`）。
  - 实时只读的**团队成员对话记录**。
- **日常开发效率：**支持项目 Git 本地分支查看与切换（`git switch`）、上下文窗口占用率与缓存命中率实时展示、浅色/深色主题切换、快捷搜索（`Ctrl/Cmd+K`）、侧栏折叠（`Ctrl/Cmd+B`）、新建对话（`Ctrl/Cmd+Shift+O`）、打开设置（`Ctrl/Cmd+,`），以及原生系统托盘与单实例窗口控制。

### 团队模式（多智能体协作）
- **Router 与成员协作。** 从桌面发起团队对话，创建成员、定向派发任务或让成员自主认领，并在工作区 Issue 中跟进交付和验收。
- **持久化 Issue 通知。** 定向通知可立即唤醒空闲接收人。空闲检查未读的间隔可在 **设置 → 团队协作** 调整。
- **成员历史与恢复。** 在 Router 页打开只读成员对话，或恢复异常中断的成员。成员继承 Router 的沙箱边界，触发审批时由模型审核。

### 多协议与多厂商模型网关
- **三种标准协议：**原生支持 **Anthropic Messages**、**OpenAI Chat Completions** 和 **OpenAI Responses**。
- **专用厂商 Adapter：**内置 11 个厂商专用转换器与 3 个协议通用兜底转换器，分别适配各厂商推理字段与思考档位、跨轮原生思考 / 加密推理项回放、统一口径的 Token 与缓存用量统计，以及首次有效输出前的自动重试（最多 3 次）。
- **预设目录与自定义接入：**内置 21 个供应商创建预设（含国内外地区入口与 Coding Plan 端点），同时支持任意兼容上述三种协议的自定义供应商、端点、请求头与模型规格。

### 内置编程、终端与联网工具

| 类别 | 工具名称 | 核心能力 |
| --- | --- | --- |
| **文件系统** | `glob`、`grep`、`read`、`write`、`edit` | 内置 ripgrep 检索；按行/列分页读取并保护 Unicode 代理对；唯一精确文本替换与单轮变更追踪 |
| **Shell 与终端** | `shell`、`terminal_open`、`terminal_input` | 基于随附 PowerShell 7 的单次命令执行与持久化交互式 PTY（`node-pty`，桌面端共享 32 路 LRU 终端池） |
| **联网检索与抓取** | `web_search`、`web_fetch` | 可配置搜索服务商与 JMESPath 映射；HTTP/HTTPS 抓取支持最多 5 次重定向、5 MiB 流式上限、HTML 转 Markdown 及超长正文自动落盘 |
| **MCP 生态** | `tool_search`、`mcp_list_tools`、`mcp_load_tools` | 支持 STDIO 与 Streamable HTTP 服务，BM25 检索并按需载入工具，按模型窗口 5% 预算自动 LRU 淘汰 |
| **技能与记忆** | `skill_load`、`memory_list`、`memory_read`、`memory_write` | Global / Project 两级 `SKILL.md`（Project 覆盖 Global）；同项目跨对话共享 Markdown 记忆并按需读写 |
| **权限与团队** | `request_permissions`、`issue_*`、`team_member_*` | 桌面会话级授权申请，团队模式下按角色开放 Issue 和成员工具 |

工具调度器会对连续的共享只读调用（`glob`、`grep`、`read`、`skill_load`、`memory_list`、`memory_read`、`mcp_list_tools`、`web_search`、`web_fetch`）实行**同轮并发**，而写操作、进程工具与动态 MCP 工具默认**独占串行**，兼顾速度与安全。

### 安全边界、系统级沙箱与审批
- **操作系统级进程隔离（桌面端）：**集成 `@microsoft/mxc-sdk`，支持 Windows 11 24H2+ `processcontainer` 与 Linux `bubblewrap`。启动探测失败时自动降级为受阻模式，要求进程工具经人工显式确认后才以原生方式运行。
- **会话级权限表：**桌面新对话默认处于工作区只读，未授权路径与进程网络默认拒绝。模型可通过 `request_permissions` 逐项申请持久路径/网络权限、发起单次 `temporary` 临时权限，或显式请求 `unrestricted` 无沙箱命令（需人工审核完整命令）。
- **四种权限模式：**

| 模式 | 主要行为 |
| --- | --- |
| `sandbox-read-only` | 工作区目录只读（桌面默认）；写入、越界访问及命令需授权或审批 |
| `sandbox-full-access` | 工作区目录读写（CLI 默认）；越界路径、进程执行与 MCP 调用按审批规则处理 |
| `auto` | 沿用工作区读写边界，触发审批时交由本轮模型执行**独立自动审核**（显式 `unrestricted` 仍走人工审批） |
| `full-access` | 直接放行内置文件、进程及 MCP 调用，不弹出人工审批 |

- **加固的 Electron 通信边界：**启用 `contextIsolation: true`、`nodeIntegration: false`，主进程严格校验可信主 frame 与入口文档来源，拦截异常导航并将外链交由系统浏览器打开。

### 上下文管理与崩溃恢复
- **`AGENTS.md` 基线与增量更新：**自动载入工作区 `AGENTS.md` 作为系统提示基线，并在规则文件变化时以 `context_update` 增量回放。
- **桌面自动上下文压缩：**在每步请求前评估上下文占用压力，触发独立摘要请求（`summary/start` → `summary/end`）并折叠 MCP 工具快照，同时保留完整原始事件日志。
- **只追加 SQLite 事件日志：**已提交的 Turn、内容块、工具结果与文件变更持久化在 `events.sqlite` 中，应用异常重启后可自动恢复会话状态并收尾中断轮次。

## 支持的供应商

### 模型供应商与 Adapter

首次启动的供应商数据库为空（**BYOK，使用你自己的 API Key**）。可在设置中选择内置预设快速建档，或按三种标准协议添加任意自定义供应商。

| 厂商 / Adapter | 支持协议 | 内置创建预设 |
| --- | --- | --- |
| **Anthropic** | `anthropic_messages` | Anthropic |
| **OpenAI** | `responses`、`chat_completions` | OpenAI |
| **DeepSeek** | `chat_completions`、`responses`、`anthropic_messages` | DeepSeek |
| **阿里云百炼（Qwen）** | `responses`、`chat_completions`、`anthropic_messages` | 北京、新加坡、弗吉尼亚、中国香港 |
| **GLM（智谱 BigModel / Z.AI）** | `chat_completions`、`responses`、`anthropic_messages` | BigModel API / Coding Plan、Z.AI API / Coding Plan |
| **Kimi（月之暗面）** | `chat_completions` | 国内 / 国际（标准 API 与 Coding Plan） |
| **MiniMax** | `responses`、`chat_completions` | 国内 / 国际 |
| **Gemini** | `chat_completions` | Google AI Studio（OpenAI 兼容入口） |
| **xAI** | `responses`、`chat_completions` | xAI |
| **OpenRouter** | `chat_completions` | OpenRouter |
| **NVIDIA** | `chat_completions` | NVIDIA NIM |
| **通用协议兜底** | `anthropic_messages`、`chat_completions`、`responses` | 任意兼容自定义供应商 |

### 搜索服务商

在 **设置 → 搜索服务** 中配置并启用唯一搜索服务（存储于 `.minou/web-search.sqlite`），内置 **Tavily**、**DeepSeek Search**、**Exa** 与 **Bocha（博查）** 四个预置模板。

## 快速开始

### 环境要求
- **Windows x64 / ARM64** 需要安装 Go 并将 `go` 加入 PATH。`npm run dev`、`npm start`、`npm run build` 和 `npm run build:cli` 会自动编译 Shell runner。直接运行 Shell 测试前请先执行 `npm run build:shell-runner`。
- **Node.js 24+**（需支持内置 `node:sqlite`）与 **npm**
- 位于 `resources/powershell` 的 **PowerShell 7**（供 `shell` 与 `terminal_*` 工具调用）

在 **Windows x64** 环境下，可在仓库根目录执行随附脚本自动准备 PowerShell 7（详见 [resources/powershell/README.md](resources/powershell/README.md)）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\setup-pwsh.ps1
```

### 安装与启动桌面端

```powershell
npm ci
npm start
```

- `npm start` 会执行完整构建（主进程、preload、CLI 与 Vite 前端）并打开 Electron 桌面窗口。
- 日常开发前端页面可使用 `npm run dev` 启用 Vite HMR 热更新（修改主进程或 preload 后需重启命令）。

### 首次配置

1. 打开 **设置 → 模型**（`Ctrl/Cmd+,`），选择内置预设或添加自定义供应商（协议、接口地址、API Key）。
2. 添加或确认该供应商下的模型并设置默认模型；按需配置推理等级与请求字段。
3. *（可选）* 在设置中配置 **MCP 服务**、**技能**、**搜索服务** 以及 **团队协作唤醒参数**。
4. 创建或选择 **项目** 及其关联目录（或直接使用默认工作区），选择**普通对话**或**团队模式**以及权限模式，即可开始执行任务。

## 命令行使用

CLI 在独立 Node.js 进程中运行，不启动 Electron 窗口，适用于本地脚本、CI 流水线及外部 Benchmark 调用。先在桌面端配置好模型，然后编译 CLI：

```powershell
npm run build:cli
node dist/src/cli/main.js run --help
```

如需直接使用简短的 `minou` 命令，可在仓库根目录执行 `npm link`：

```powershell
npm link
minou run --help
```

### 使用示例

**执行单轮任务、流式输出 JSONL 事件，并保存回答与运行结果：**

```powershell
minou run `
  --prompt "说明当前项目结构并核对 README 与 package.json 中的启动命令" `
  --workspace . `
  --output ./answer.txt `
  --outputjson ./run.json `
  1> ./events.jsonl
```

**继续已有 CLI 会话（沿用首次 `run` 保存的工作区、模型与工具配置）：**

```powershell
minou continue --session-id <session-uuid> --prompt "基于上一轮结果，补充检查 CLI 退出码说明"
```

**启用模块隔离、内置工具白名单与模型自动审核：**

```powershell
minou run `
  --prompt "排查 runtime/model 中的错误处理边界" `
  --workspace . `
  --isolate skill,memory,mcp `
  --restrict-system-tools true `
  --system-tools glob,grep,read `
  --sandbox-mode auto `
  --max-steps 30 `
  --timeout 600
```

### 常用参数与退出码

支持 `--modelid`、`--supportreason <true|false>`、`--reasoning-level`、`--workspace`、`--max-steps`（默认 `100`）、`--timeout`（默认 `1800` 秒）、`--isolate <skill,memory,mcp>`、`--mcp-config <path>`、`--use-configured-mcp <true|false>`、`--restrict-system-tools`、`--system-tools`、`--sandbox-mode`、`--auto-approve-groups`、`--auto-approve-tools`、`--output`、`--outputjson` 等参数。

| 退出码 | `status` | `stop_reason` | 含义 |
| ---: | --- | --- | --- |
| `0` | `completed` | `finished` | 模型正常完成任务 |
| `2` | `failed` | `invalid_request` | 参数无效、模型缺失或 Adapter 路由错误 |
| `10` | `stopped` | `max_steps` | 达到 `--max-steps` 步数上限 |
| `124` | `stopped` | `timeout` | 达到 `--timeout` 总超时限制 |
| `130` | `stopped` | `interrupted` | 收到 `SIGINT` / `SIGTERM` 中断 |
| `1` | `stopped` / `failed` | `model_incomplete` / `error` | 模型未完成、运行异常、资源清理或输出失败 |

完整参数、JSONL 事件结构、单次 MCP 配置、自动批准组和错误排查见 [CLI 使用说明](docs/cli-usage.md)。

## 系统架构

```mermaid
flowchart LR
  UI["React 渲染进程（桌面工作台）"] --> Preload["Preload（contextBridge）"]
  Preload --> Main["Electron 主进程（IPC / TeamMode）"]
  Main --> Session["SessionRuntime"]
  CLI["独立 Node CLI"] --> Loop["共享 runAgentLoop"]
  Session --> Loop
  Loop --> Gateway["模型网关（11 个厂商 + 3 个通用 Adapter）"]
  Loop --> Scheduler["ToolScheduler 与 ToolExecutor"]
  Scheduler --> Builtins["文件 / MXC Shell 与 PTY / 联网 / 技能 / 记忆 / 团队工具"]
  Scheduler --> MCP["MCPManager（STDIO 与 Streamable HTTP）"]
  Session --> Store["SQLite 事件日志与 Meta"]
  CLI --> Store
```

### 仓库结构

```text
Minou/
├── src/
│   ├── main/          # Electron 启动、可信 IPC、SQLite 存储、TeamMode、Git 与文件查看器
│   ├── preload/       # contextBridge 窄接口（minou、minouWindow、minouBrowser）
│   ├── renderer/      # React + Vite 工作区、Tiptap 输入器、分栏工作台与设置页
│   └── cli/           # Headless CLI 入口、Protocol V1 与会话设置库
├── runtime/
│   ├── agent/         # SessionRuntime、runAgentLoop、模型自动审核
│   ├── model/         # 统一模型类型、Adapter 路由、11 个厂商与 3 个通用协议转换器
│   ├── session/       # SQLite 事件日志、Meta、状态恢复、文件变更追踪与 TeamStore
│   ├── context/       # 桌面上下文自动摘要压缩
│   ├── tools/         # 工具注册与调度、MXC 沙箱、文件/Shell/PTY/联网/MCP/技能/记忆/团队工具
│   ├── mcp/           # MCP 客户端管理、BM25 工具搜索与 5% 窗口预算淘汰
│   ├── skill/         # Global / Project 技能来源管理与加载
│   ├── memory/        # 按项目隔离的 Markdown 长期记忆管理
│   └── network/       # Undici Dispatcher 与网络重试（及 error/、credential/）
├── scripts/           # Vite/Electron 开发启动脚本与 Windows PowerShell 7 准备脚本
├── resources/         # 应用与托盘图标、随附 PowerShell 7 目录
├── docs/              # 项目概览、架构、配置持久化、CLI、Adapter 与开发文档
└── test/              # 主进程、preload、真实 Electron 渲染层与 CLI 集成测试
```

## 本地数据与安全

Windows 桌面端所有数据集中保存在 `%USERPROFILE%\.minou`；macOS、Linux 桌面端与 CLI 在未设置 `USERPROFILE` 时自动回退到用户主目录的 `.minou`：

```text
.minou/
├── config.json              # 全局 V2 配置（MCP 服务、运行模式、Team 唤醒参数）
├── desktop-settings.json    # 窗口关闭偏好（最小化到托盘或退出）
├── providers.sqlite         # 模型供应商、模型规格、默认模型与 API Key
├── web-search.sqlite        # 搜索服务商配置与 JMESPath 映射
├── workspace.sqlite         # Project/default 分组、关联目录与对话索引
├── meta.sqlite              # 会话 Meta、持久权限与用量统计
├── events.sqlite            # 桌面普通对话与 Team 协作事件日志
├── skills/                  # Global 技能注册表与 SKILL.md 目录
├── sessions/<group>/        # 分组内置工作区、项目 memory.md、项目技能与会话派生状态
└── logs/cli/<session-id>/   # CLI 独立事件日志、会话设置库与工具输出文件
```

> [!IMPORTANT]
> `providers.sqlite` 与 `web-search.sqlite` 中的 API Key 以本机明文形式保存。请妥善保管 `.minou` 目录，切勿上传到公共仓库，并在代码库中运行智能体前仔细确认任务范围与权限模式。

## 开发与验证

```powershell
npm run dev          # 编译主进程/preload 并启动 Vite HMR 与 Electron
npm run typecheck    # 运行 TypeScript 类型检查（主进程/测试 + 渲染层）
npm run build        # 完整构建（tsc + vite build）
npm run build:cli    # 编译 TypeScript 产物（包含 CLI）
npm run test:cli     # 编译并运行 CLI 协议与真实子进程集成测试
```

项目使用 Node 原生 `node:assert/strict` 与 `--experimental-strip-types` 进行定向模块测试，并包含覆盖真实 Electron 进程的 `.cjs` 集成测试，具体入口见 [开发与验证指南](docs/development.md)。

## 项目文档

| 文档 | 内容说明 |
| --- | --- |
| [项目概览](docs/project-overview.md) | 已实现能力清单、技术栈组成与当前边界 |
| [架构与执行流程](docs/architecture.md) | 进程边界、Turn/Step 生命周期、协议、Team Mode 与恢复机制 |
| [配置与持久化](docs/configuration-and-storage.md) | `.minou` 目录结构、SQLite 表结构、模型与搜索预置说明 |
| [CLI 使用说明](docs/cli-usage.md) | Headless CLI 启动参数、JSONL 事件、隔离、审批与退出码 |
| [新增模型 Adapter](docs/model-adapter-guide.md) | 如何实现并注册新的厂商模型转换器 |
| [开发与验证指南](docs/development.md) | 源码定位、工程命令与各模块定向测试入口 |
| [界面设计约定](DESIGN.md) | 前端设计 Token、布局、交互、可访问性与验收规范 |
| [开发规则](AGENTS.md) | 仓库工程约束、工作流程与交付规范 |

## 当前边界

- **仅源码运行：**暂未提供面向终端用户的 `.exe` / `.dmg` / `.AppImage` 桌面安装包构建脚本。
- **配置入口在桌面端：**模型与搜索服务商通过桌面设置界面维护，CLI 暂未提供模型配置子命令。
- **CLI 能力范围：**CLI 按单次命令逐轮执行（`run` / `continue`），不挂接桌面 IPC、消息队列和桌面 Session 级自动上下文压缩。
- **Shell 后端：**进程与终端工具统一使用 `resources/powershell` 中的 PowerShell 7，暂未提供独立 Bash 后端。

## 许可证

基于 [MIT License](LICENSE) 开源。
