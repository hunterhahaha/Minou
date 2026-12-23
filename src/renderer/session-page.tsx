/** 从工作区事件字典派生聊天页面；输入操作仅走 preload 的固定 Session API。 */
import { Component, Fragment, lazy, memo, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type Ref } from "react"
import { IconArrowDown, IconArrowUp, IconBrain, IconCheck, IconChevronDown, IconChevronRight, IconChevronUp, IconCode, IconCopy, IconDashboard, IconDatabase, IconFileCode, IconTerminal2, IconPlayerStop, IconShieldCheck, IconTool } from "@tabler/icons-react"
import { contextTokens, type AssistantContentBlock } from "../../runtime/model/src/types.ts"
import { preferredReasoningLevel } from "../../runtime/model/src/reasoning.ts"
import type { ApprovalDecision, FileChange, FileReference, McpToolApprovalPayload, SessionEvent, ShellCommandApprovalPayload, UserMessageContent } from "../../runtime/session/src/events.ts"
import { stepKey } from "../../runtime/session/src/events.ts"
import type { ProviderSummary, SandboxMode, SessionSettingsPatch } from "../preload/session-api.ts"
import { buildMessageJumpItems, errorMessage, formatTurnDuration, latestSessionPlan, sessionKey, WorkspaceSessionState, type ChatItem, type CompletedTurnDisplay } from "./session-state.ts"
import { MessageJumpRail } from "./message-jump-rail.tsx"
import { MarkdownContent } from "./markdown-content.tsx"
import { ComposerInput } from "./composer-input.tsx"
import { serializeComposerMessage } from "./composer-message.ts"
import { ComposerModelPicker } from "./composer-model-picker.tsx"
import { AskUserCard } from "./ask-user-card.tsx"

import { describeStructuredTool, StructuredToolResult, toolRecord } from "./tool-presentation.tsx"

const usageCountFormat = new Intl.NumberFormat("zh-CN")
const usagePercentFormat = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 })
/** 计划步骤的状态标签，用于同时提供文字和视觉反馈。 */
const planStatusLabels = { pending: "待处理", in_progress: "进行中", completed: "已完成" } as const
/** 文字与链接回调相同的正文复用已渲染的 Markdown。 */
const TranscriptMarkdown = memo(MarkdownContent)
const emptySessionEvents = [] as const
const emptyDisplays = [] as const
const ToolPatchDiff = lazy(async () => ({ default: (await import("@pierre/diffs/react")).PatchDiff }))

/**
 * 订阅文档根节点 `data-theme`，供内联 Diff 视图同步浅深色主题。
 * @returns 当前页面主题（`"light"` 或 `"dark"`）。
 */
function useDocumentTheme(): "light" | "dark" {
  return useSyncExternalStore((notify) => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return () => {}
    const observer = new MutationObserver(notify)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] })
    return () => observer.disconnect()
  }, () => (typeof document !== "undefined" && document.documentElement.dataset.theme === "dark" ? "dark" : "light"))
}

/** 兜底捕获单条 Diff 补丁解析异常，避免影响整个聊天页面。 */
class ToolDiffBoundary extends Component<{ fallback: string; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }
  /** @returns 标记进入纯文本降级分支。 */
  static getDerivedStateFromError() { return { failed: true } }
  override render() {
    if (this.state.failed) return <pre className="process-content tool-result-content"><code className="language-text">{this.props.fallback}</code></pre>
    return this.props.children
  }
}

/**
 * 渲染单条写工具返回的 unified diff 补丁，使用项目既有的 PatchDiff 组件。
 * @param props unified diff 补丁文本。
 * @returns 带限高滚动容器的 Diff 视图；补丁解析失败时降级为纯文本。
 */
function ToolDiffView({ patch }: { patch: string }) {
  const theme = useDocumentTheme()
  return <div className="tool-diff-card">
    <ToolDiffBoundary fallback={patch}>
      <Suspense fallback={<pre className="process-content tool-result-content"><code className="language-text">{patch}</code></pre>}>
        <ToolPatchDiff patch={patch} options={{ diffStyle: "unified", overflow: "wrap", themeType: theme }} />
      </Suspense>
    </ToolDiffBoundary>
  </div>
}

const commandApprovalOptions = ["approved", "approved_and_persist", "denied"] as const
const shellNames = { bash: "Bash", pwsh: "Pwsh", powershell: "PowerShell", cmd: "Cmd", zsh: "Zsh", sh: "Sh" }

/** 三选一命令审批。请求变化时由父组件的 key 重置选择。 */
function CommandApprovalChoices({ approval, busy, onDecision }: {
  approval: ShellCommandApprovalPayload
  busy: boolean
  onDecision: (decision: Exclude<ApprovalDecision, "cancelled">) => void
}) {
  const [selected, setSelected] = useState(0)
  const optionGroup = useId()
  return <div className="command-approval-choices" onKeyDown={(event) => {
    if (busy || event.nativeEvent.isComposing || !event.currentTarget.contains(document.activeElement)) return
    if (!["ArrowUp", "ArrowDown", "Enter", "Escape"].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    if (event.key === "Escape") onDecision("denied")
    else if (event.key === "Enter") onDecision(commandApprovalOptions[selected])
    else {
      const next = (selected + (event.key === "ArrowDown" ? 1 : 2)) % 3
      setSelected(next)
      event.currentTarget.querySelectorAll<HTMLInputElement>('input[type="radio"]')[next]?.focus()
    }
  }}>
    <div className="approval-body">
      <pre className="process-content" tabIndex={0}><code className="language-text">{approval.command}</code></pre>
      {approval.autoAllowedCount > 0 && <p>另有 {approval.autoAllowedCount} 条子命令将自动放行</p>}
      <fieldset className="command-approval-options" disabled={busy}>
        <legend className="command-approval-legend">选择命令审批结果</legend>
        {["1. 仅允许本次", "2. 允许，且本项目中不再询问以下规则", "3. 拒绝"].map((label, index) =>
          <label key={label} className="command-approval-option">
            <input type="radio" name={optionGroup} checked={selected === index} onChange={() => setSelected(index)} />
            <span>{label}
              {index === 1 && <>
                {approval.degradedToFullCommand && <small>待授权子命令超过 4 条，已合并为整条精确规则</small>}
                <span className="command-approval-candidates" tabIndex={0}>{approval.candidates.map(candidate =>
                  <span key={candidate.entry + candidate.matchType}><code>{candidate.pattern}{candidate.matchType === "prefix" ? " *" : ""}</code></span>)}</span>
              </>}
            </span>
          </label>)}
      </fieldset>
    </div>
    <div className="approval-actions">
      <span role="status">{busy ? "正在确认…" : "↑/↓ 切换 · Enter 确认 · Esc 拒绝"}</span>
      <button className="settings-primary-button" disabled={busy} type="button" onClick={() => onDecision(commandApprovalOptions[selected])}>确认</button>
    </div>
  </div>
}

/**
 * 显示 MCP 参数及审批时冻结的 Server 工具清单。
 * @param props 审批快照、参数、忙碌状态和提交回调。
 * @returns 与审批浮层共用布局和键盘约定的选项。
 */
function McpApprovalChoices({ approval, args, busy, onDecision }: {
  approval: McpToolApprovalPayload
  args: unknown
  busy: boolean
  onDecision: (decision: Exclude<ApprovalDecision, "cancelled">) => void
}) {
  const [selected, setSelected] = useState(0)
  const optionGroup = useId()
  const options = approval.canPersist
    ? [["approved", "允许本次"], ["approved_and_persist", "始终允许此工具"],
      ["approved_and_persist_server", "始终允许此 MCP server"], ["denied", "拒绝本次"]] as const
    : [["approved", "允许本次"], ["denied", "拒绝本次"]] as const
  return <div className="command-approval-choices mcp-approval-choices" onKeyDown={(event) => {
    if (busy || event.nativeEvent.isComposing || !event.currentTarget.contains(document.activeElement)) return
    if (!["ArrowUp", "ArrowDown", "Enter", "Escape"].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    if (event.key === "Escape") onDecision("denied")
    else if (event.key === "Enter") onDecision(options[selected][0])
    else {
      const next = (selected + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length
      setSelected(next)
      event.currentTarget.querySelectorAll<HTMLInputElement>('input[type="radio"]')[next]?.focus()
    }
  }}>
    <div className="approval-body">
      <pre className="process-content" tabIndex={0} aria-label="MCP 工具参数"><code className="language-text">{printable(args)}</code></pre>
      {!approval.canPersist && <p>当前权限配置不可持久化。</p>}
      <fieldset className="command-approval-options" disabled={busy}>
        <legend className="command-approval-legend">选择 MCP 审批结果</legend>
        {options.map(([decision, label], index) =>
          <label key={decision} className="command-approval-option">
            <input type="radio" value={decision} name={optionGroup} checked={selected === index} onChange={() => setSelected(index)} />
            <span>{label}
              {decision === "approved_and_persist_server" && <>
                <small>审批时的 {approval.serverTools.length} 个工具</small>
                <span className="command-approval-candidates" tabIndex={0} aria-label="本次授权涵盖的工具">
                  {approval.serverTools.map(tool => <span key={tool.originalToolName}><code>{tool.originalToolName}</code></span>)}
                </span>
              </>}
            </span>
          </label>)}
      </fieldset>
    </div>
    <div className="approval-actions">
      <span role="status">{busy ? "正在确认…" : "↑/↓ 切换 · Enter 确认 · Esc 拒绝"}</span>
      <button className="settings-primary-button" disabled={busy} type="button" onClick={() => onDecision(options[selected][0])}>确认</button>
    </div>
  </div>
}

/** 已确定的 Session 权限展示。 */
export const sandboxLabels: Record<SandboxMode, string> = {
  "sandbox-full-access": "工作区读写", "sandbox-read-only": "工作区只读", auto: "自动审核", "full-access": "完全访问",
}
/** 聊天路由与 Workspace 的明确数据边界。 */
export interface SessionPageProps {
  /** 路由中的分组身份。 */
  projectId: string
  /** 路由中的对话身份。 */
  sessionId: string
  /** 工作区持有的跨路由缓存与操作状态。 */
  state: WorkspaceSessionState
  /** 已有 Provider 的模型选项。 */
  providers: ProviderSummary[]
  /** 打开已提交文件变更的差异。 */
  onOpenDiff(eventId: string, file: FileChange): void
  /** 在当前对话的浏览器标签中打开网页。 */
  onOpenWeb(url: string): void
  /** 打开助手正文中的本地文件链接。 */
  onOpenReplyFile(href: string): void
  /** 在当前对话的浏览器标签中预览项目文件。 */
  onOpenFile(reference: FileReference): void
}
/**
 * @param value 工具参数或结果。
 * @returns 人可读的文本。
 */
function printable(value: unknown): string { return typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "" }
/** 页面内使用的原始工具结果事件；不改变持久化事件结构。 */
type ToolResultEvent = Extract<SessionEvent, { type: "tool/result" }>
/**
 * 为当前会话内的工具调用生成无拼接歧义的展示关联键。
 * @param turn 调用所属轮次。
 * @param step 轮次内的模型请求编号。
 * @param toolCallId 模型生成的工具调用 ID。
 * @returns 仅供本次页面渲染使用的关联键。
 */
function toolDisplayKey(turn: number, step: number, toolCallId: string): string { return JSON.stringify([turn, step, toolCallId]) }
/**
 * 合并工具输出和未包含在输出中的错误信息，统一显示在结果框中。
 * @param result 已保存的工具结果。
 * @returns 原始输出，必要时附上错误信息。
 */
function toolResultText(result: ToolResultEvent["result"]): string {
  const text = result.content.filter((content) => content.type === "text").map((content) => content.text).join("\n\n")
  if (result.status !== "error" || text.includes(result.error.message)) return text
  return text ? text + "\n\n" + result.error.message : result.error.message
}

/**
 * 从工具输入与已配对结果派生摘要，原始内容仍在工具详情中显示。
 * @param block 工具调用块。
 * @param result 唯一关联的结果事件。
 * @param approval 关联审批的最终决定。
 * @param remote 记录在调用发生时的 MCP 服务与工具名称。
 * @returns 工具行的动作、对象、状态和分组汇总名称。
 */
function describeTool(block: Extract<AssistantContentBlock, { type: "tool_call" }>, result?: ToolResultEvent, approval?: ApprovalDecision, remote?: string) {
  const fields = toolRecord(block.arguments)
  const command = typeof fields.command === "string" ? fields.command : ""
  const code = result?.result.status === "error" ? result.result.error.code : undefined
  const approvalStatus = result?.result.status !== "success"
    ? approval === "cancelled" ? "审批已取消" : approval === "denied" ? "审批已拒绝" : ""
    : ""
  const status = approvalStatus || (code === "CANCELLED" ? "已取消" : result ? result.result.status === "success" ? "完成" : "失败" : "")
  const completed = result?.result.status === "success"
  if (block.name === "shell" && command) return {
    action: "", target: command, title: command, status, terminalInput: command,
    count: approvalStatus === "审批已取消" || code === "CANCELLED" ? "命令取消"
      : approvalStatus === "审批已拒绝" ? "命令被拒绝" : completed ? "运行命令" : "命令调用", Icon: IconTerminal2,
  }
  if (block.name === "shell_input" && typeof fields.chars === "string" &&
      typeof fields.sessionId === "number" && Number.isInteger(fields.sessionId) && fields.sessionId >= 1000 && fields.sessionId <= 9999) {
    const terminal = "#" + fields.sessionId
    const chars = fields.chars
    if (chars === "") return {
      action: "读取终端输出", target: terminal, title: terminal, status,
      terminalInput: chars, count: "读取终端输出", Icon: IconTerminal2,
    }
    const target = chars === "\r" ? "回车" : chars === "\u0003" ? "Ctrl+C" : chars.trim() || "空白输入"
    return {
      action: "向终端 " + terminal + " 发送", target, title: target, status,
      terminalInput: chars, count: "发送终端输入", Icon: IconTerminal2,
    }
  }
  const summary = describeStructuredTool(block.name, fields, completed, remote)
  return { ...summary, status: completed && summary.quiet ? "" : status }
}

/**
 * 在同一限高输出框内切换文本开头与本次工具返回的完整文本。
 * @param props 已保存的工具输出文本。
 * @returns 可滚动的输出预览及按需显示的展开按钮。
 */
function ShellOutput({ text }: { text: string }) {
  const outputRef = useRef<HTMLPreElement>(null)
  const outputId = useId()
  const [expanded, setExpanded] = useState(false)
  const preview = text.slice(0, 1200).split("\n", 12).join("\n").replace(/[\uD800-\uDBFF]$/u, "")
  const truncated = preview.length < text.length

  return <>
    <pre ref={outputRef} id={outputId} className="process-content tool-result-content shell-output"
      aria-label="命令输出" tabIndex={truncated ? 0 : undefined}><code className="language-text">{truncated && !expanded ? preview : text}</code></pre>
    {truncated && <button type="button" className="shell-output-toggle" aria-controls={outputId}
      aria-expanded={expanded} onClick={() => {
        if (outputRef.current) outputRef.current.scrollTop = 0
        setExpanded(!expanded)
      }}>
      {expanded ? "收起输出" : "显示完整输出"}
    </button>}
  </>
}

/** 当前工具调用关联的 Renderer 展示数据。 */
interface ToolDisplayContext {
  /** 唯一配对的工具结果。 */
  toolResult?: ToolResultEvent
  /** 用于工具摘要的最后一项审批决定。 */
  approval?: ApprovalDecision
  /** 调用当时已知的 MCP 身份。 */
  remote?: string
  /** 本次发现调用实际加载的工具。 */
  loadedTools?: readonly string[]
  /** 打开与该路径相符的本轮合计 Diff。 */
  openTurnDiff?: () => void
}
/**
 * 仅在首次挂载时应用默认展开状态的原生 details，后续展开与收起完全交由用户控制。
 * @param props 样式类名、首次挂载是否展开以及子内容。
 * @returns 保持原生折叠语义与键盘交互的 details 元素。
 */
function CollapsibleDetail({ className, defaultOpen = false, children }: {
  className: string
  defaultOpen?: boolean
  children: ReactNode
}) {
  const ref = useRef<HTMLDetailsElement>(null)
  useLayoutEffect(() => {
    if (defaultOpen && ref.current) ref.current.open = true
  }, [])
  return <details ref={ref} className={className}>{children}</details>
}

/**
 * 展示思考正文，在读者滚到底部后跟随流式追加。
 * @param props 当前思考块的完整文本。
 * @returns 保留原生展开交互的独立滚动区。
 */
function ThinkingBlock({ text }: { text: string }) {
  const content = useRef<HTMLPreElement>(null)
  const followsBottom = useRef(false)

  useLayoutEffect(() => {
    const node = content.current
    if (followsBottom.current && node?.clientHeight) node.scrollTop = node.scrollHeight
  }, [text])

  return <details className="chat-detail thinking-detail">
    <summary><IconBrain size={15} />思考过程</summary>
    <pre ref={content} className="process-content" tabIndex={0} onScroll={(event) => {
      const node = event.currentTarget
      if (node.clientHeight) followsBottom.current = node.scrollHeight - node.clientHeight - node.scrollTop <= 1
    }}><code className="language-text">{text}</code></pre>
  </details>
}

/**
 * 渲染正文、思考和工具详情。Shell 与终端交互共用输入原文及输出预览。
 * @param props Assistant 内容块、对应工具结果和审批决定，以及网页打开回调。
 * @returns Markdown 正文或思考/工具展开区域；结果不创建独立展开入口。
 */
function AssistantBlock({ block, toolResult, approval, remote, loadedTools, openTurnDiff, onOpenWeb, onOpenReplyFile }: ToolDisplayContext & { block: AssistantContentBlock; onOpenWeb: SessionPageProps["onOpenWeb"]; onOpenReplyFile: SessionPageProps["onOpenReplyFile"] }) {
  const [diffOpened, setDiffOpened] = useState(false)
  if (block.type === "text") return <div className="assistant-text"><TranscriptMarkdown text={block.text} onOpenWeb={onOpenWeb} onOpenReplyFile={onOpenReplyFile} /></div>
  if (block.type === "thinking") return <ThinkingBlock text={block.text} />
  const { action, target, title, status, Icon, terminalInput } = describeTool(block, toolResult, approval, remote)
  const shell = terminalInput !== undefined
  const fields = toolRecord(block.arguments)
  const writeTool = block.name === "write" || block.name === "edit"
  const fileIoTool = block.name === "read" || writeTool
  const searchTool = block.name === "glob" || block.name === "grep" || block.name === "web_search" || block.name === "tool_search"
  const directResultTool = fileIoTool || searchTool
  const omitArguments = directResultTool || block.name === "ask_user" || block.name === "update_plan"
  const output = toolResult ? toolResultText(toolResult.result) : ""
  const toolDiffs = writeTool && toolResult?.result.status === "success"
    ? toolResult.result.content
      .filter((content): content is Extract<typeof content, { type: "diff" }> => content.type === "diff" && content.diff.trim().length > 0)
      .map((content) => content.diff)
    : []
  const writeError = writeTool && toolResult?.result.status === "error"
  // Shell 在已结束的输出末尾附加 exit 行，溢出时再附加文件路径和续读提示。
  const exitCode = shell && toolResult?.result.status === "success"
    ? /\nexit (-?\d+)(?:\n完整输出：[^\r\n]+\n请使用 shell 从字节偏移 \d+ 继续读取。)?\s*$/.exec(output)?.[1]
    : undefined
  const shellFailed = shell && (toolResult?.result.status === "error" || (exitCode !== undefined && exitCode !== "0"))
  const shellSucceeded = shell && toolResult?.result.status === "success" && !shellFailed
  const summaryStatus = exitCode === undefined ? status : exitCode === "0" ? "完成" : "失败 · 退出码 " + exitCode
  const summaryIcon = shellFailed
    ? <span className="shell-status-dot" aria-hidden="true" />
    : shellSucceeded
      ? <IconCheck size={15} className="shell-status-check" aria-hidden="true" />
      : <Icon size={15} aria-hidden="true" />
  const summaryContent = <>
    {summaryIcon}
    {action && <span>{action}</span>}
    <span className="tool-summary-target" title={title}>{target}</span>
    {summaryStatus && <span className="tool-summary-status">{summaryStatus}</span>}
  </>
  // 写工具仅在存在 diff 内容块或执行报错时提供展开详情；无 diff 且未报错时不渲染展开内容。
  if (writeTool && !writeError && toolDiffs.length === 0) {
    return <div className="chat-detail tool-detail tool-detail-static">
      <div className="tool-summary-row">{summaryContent}</div>
    </div>
  }
  return <details className={"chat-detail tool-detail" + (shell ? " shell-detail" : "")}
    onToggle={writeTool && toolDiffs.length > 0 ? (event) => { if (event.currentTarget.open) setDiffOpened(true) } : undefined}>
    <summary>{summaryContent}</summary>
    {shell ? (Boolean(terminalInput) || Boolean(toolResult && output)) && <div className={"shell-card" + (shellFailed ? " shell-card-error" : "")}>
      {terminalInput && <pre className={"process-content shell-command" + (block.name === "shell" ? " shell-command-prompt" : "")}
        aria-label={block.name === "shell_input" ? "终端输入原文" : "命令原文"}><code className="language-text">{terminalInput}</code></pre>}
      {toolResult && output && <ShellOutput text={output} />}
    </div> : writeTool ? (writeError
      ? <pre className="process-content tool-result-content"><code className="language-text">{output}</code></pre>
      : diffOpened && toolDiffs.map((patch, index) => <ToolDiffView key={index} patch={patch} />)) : <>
      {!omitArguments && <>
        <div className="tool-section-label">调用参数</div>
        <pre className="process-content"><code className="language-text">{printable(block.arguments)}</code></pre>
      </>}
      {openTurnDiff && <button type="button" className="tool-result-link" onClick={openTurnDiff}>查看本轮文件变更</button>}
      {toolResult && <>
        {!directResultTool && <div className="tool-section-label">工具结果</div>}
        {toolResult.result.status === "success" ?
          <StructuredToolResult name={block.name} fields={fields} text={output} loadedTools={loadedTools} onOpenWeb={onOpenWeb} /> :
          <pre className="process-content tool-result-content"><code className="language-text">{output}</code></pre>}
      </>}
    </>}
  </details>
}
/**
 * 复制单条消息的正文原文；反馈仅保留在当前按钮，不改写 Session 或消息内容。
 * @param props 待复制原文及区分用户消息和 AI 回复的无障碍标签。
 * @returns 复制按钮与结果提示；没有可见正文时不显示操作。
 */
function MessageCopyButton({ text, label }: { text: string; label: "复制AI回复" | "复制用户消息" }) {
  const [copying, setCopying] = useState(false)
  const [result, setResult] = useState<{ text: string; status: "copied" | "error" } | null>(null)
  const outcome = result?.text === text ? result.status : null
  useEffect(() => {
    if (result?.status !== "copied") return
    const timer = setTimeout(() => setResult(null), 2000)
    return () => clearTimeout(timer)
  }, [result])
  /**
   * 将点击时的正文快照写入系统剪贴板，写入失败时保留可重试入口。
   * @returns 写入和本地反馈更新完成；剪贴板异常转成当前按钮旁的错误提示。
   */
  async function copyMessage(): Promise<void> {
    if (copying) return
    setCopying(true)
    setResult(null)
    try { await navigator.clipboard.writeText(text); setResult({ text, status: "copied" }) }
    catch { setResult({ text, status: "error" }) }
    finally { setCopying(false) }
  }
  if (!text.trim()) return null
  return <span className="message-copy-control">
    <button type="button" className="message-copy-button" aria-label={label} title={outcome === "copied" ? "已复制" : outcome === "error" ? "复制失败，请重试" : label} disabled={copying} onClick={() => void copyMessage()}>
      {outcome === "copied" ? <IconCheck size={16} stroke={1.6} aria-hidden="true" /> : <IconCopy size={16} stroke={1.6} aria-hidden="true" />}
    </button>
    <span className={outcome === "error" ? "message-copy-feedback message-copy-error" : "message-copy-feedback"} role={outcome === "error" ? "alert" : "status"}>{outcome === "copied" ? "已复制" : outcome === "error" ? "复制失败，请重试" : ""}</span>
  </span>
}
/**
 * 将消息中记录的路径范围替换为可点击的文件标签。
 * @param message 已发送或排队的文本及引用。
 * @param projectId 当前项目，用于校验引用。
 * @param onOpenFile 打开已校验的引用。
 * @returns 保持原文顺序的文本与 React 按钮。
 */
function messageBody(message: UserMessageContent, projectId: string, onOpenFile: SessionPageProps["onOpenFile"]) {
  const text = message.content.map((block) => block.text).join("\n")
  let end = 0
  const parts = (message.fileReferences ?? []).flatMap((file) => {
    if (file.projectId !== projectId || file.offset < end || !text.startsWith(file.absolutePath, file.offset)) return []
    const before = text.slice(end, file.offset)
    end = file.offset + file.absolutePath.length
    return <Fragment key={file.offset}>{before}<button className="file-reference-chip" type="button"
      title={file.absolutePath} aria-label={"预览 " + file.name} onClick={() => onOpenFile(file)}>{file.name}</button></Fragment>
  })
  return <>{parts}{text.slice(end)}</>
}

/** 聊天记录与只读成员页面共用的展示输入。 */
/**
 * 将秒级时间更新限制在工作耗时指示器。
 * @param props 当前会话、会话键及是否正在等用户回答。
 * @returns 对话进行中的状态提示。
 */
function WorkingIndicator({ state, session, waiting }: { state: WorkspaceSessionState; session: string; waiting: boolean }) {
  const elapsed = useSyncExternalStore(
    useCallback((notify: () => void) => state.observe(session, notify, true), [state, session]),
    () => {
      const elapsed = state.view(session).activeTurnElapsedMs
      return elapsed === undefined ? undefined : Math.floor(elapsed / 1000) * 1000
    },
  )
  return <div className="agent-working" role="status">{waiting
    ? <>等待你的回答{elapsed !== undefined && <span className="turn-duration turn-duration-live turn-duration-sep" data-turn-duration="live">正在工作 {formatTurnDuration(elapsed, true)}</span>}</>
    : <><span className="working-dots"><i /><i /><i /></span>{elapsed !== undefined ? <span className="turn-duration turn-duration-live" data-turn-duration="live">正在工作 {formatTurnDuration(elapsed, true)}</span> : "正在工作"}</>}</div>
}

interface SessionTranscriptProps extends Omit<SessionPageProps, "providers"> {
  /** 可交互会话的页边界，用于审批浮层测量。 */
  pageRef?: Ref<HTMLElement>
  /** 历史加载失败后的重试入口。 */
  onRetry(): void
  /** 普通会话和 Router 提供输入操作区。 */
  footer?: ReactNode
}

/**
 * 展示持久化记录和流式增量，在挂载期间管理滚动跟随。
 * @param props 对话缓存、文件和网页回调、可选操作区。
 * @returns 共用的聊天记录页面。
 */
export function SessionTranscript({ projectId, sessionId, state, onOpenDiff, onOpenWeb, onOpenReplyFile, onOpenFile, pageRef, onRetry, footer }: SessionTranscriptProps) {
  const key = sessionKey(projectId, sessionId)
  const history = state.sessionEventsByKey[key]
  const events = history ?? emptySessionEvents
  const hasHistory = state.has(key)
  const view = state.view(key)
  const control = view.control
  const endRef = useRef<HTMLDivElement>(null)
  const scrollingRef = useRef<HTMLDivElement>(null)
  const followsRef = useRef(true)
  const [showScrollToBottom, setShowScrollToBottom] = useState(false)
  const [activeJumpEventId, setActiveJumpEventId] = useState<string | null>(null)
  const blocks = history ? state.project(key) : emptyDisplays
  const committedEvents = state.committedEvents(key) ?? emptySessionEvents
  const jumpItems = useMemo(() => buildMessageJumpItems(blocks, projectId), [blocks, projectId])
  const { toolResults, toolApprovals, mcpCalls, loadedToolsByCall, fileChangesByTurn, messageCount } = useMemo(() => {
    /** null 表示结果身份存在歧义；保留这些事件的独立展示。 */
    const toolResults = new Map<string, ToolResultEvent | null>()
    for (const event of committedEvents) if (event.type === "tool/result") {
      const identity = toolDisplayKey(event.turn, event.step, event.toolCallId)
      toolResults.set(identity, toolResults.has(identity) ? null : event)
    }
    const approvalRequests = new Map(committedEvents.filter((event) => event.type === "approval/request").map((event) => [event.approvalId, event]))
    const toolApprovals = new Map<string, ApprovalDecision>()
    for (const event of committedEvents) {
      if (event.type !== "approval/result") continue
      const request = approvalRequests.get(event.approvalId)
      if (!request) continue
      const identity = toolDisplayKey(request.turn, request.step, request.toolCallId)

      toolApprovals.set(identity, event.decision)
    }
    const activeMcpTools = new Map<string, string>()
    const mcpCalls = new Map<string, string>()
    const loadedToolsByCall = new Map<string, string[]>()
    const fileChangesByTurn = new Map<number, Extract<SessionEvent, { type: "turn/file_changes" }>>()
    for (const event of committedEvents) {
      if (event.type === "mcp/tools_added") {
        const names = loadedToolsByCall.get(event.toolCallEventId) ?? []
        for (const { entry } of event.tools) {
          const label = entry.serverId + " · " + entry.originalToolName
          activeMcpTools.set(entry.name, label)
          names.push(label)
        }
        loadedToolsByCall.set(event.toolCallEventId, names)
      } else if (event.type === "mcp/tools_removed") {
        for (const name of event.toolNames) activeMcpTools.delete(name)
      } else if (event.type === "assistant/block_end" && event.block.type === "tool_call") {
        const label = activeMcpTools.get(event.block.name)
        if (label) mcpCalls.set(toolDisplayKey(event.turn, event.step, event.block.toolCallId), label)
      } else if (event.type === "turn/file_changes") {
        fileChangesByTurn.set(event.turn, event)
      }
    }
    return { toolResults, toolApprovals, mcpCalls, loadedToolsByCall, fileChangesByTurn,
      messageCount: committedEvents.filter((event) => event.type === "user/message").length }
  }, [committedEvents])
  const { toolCallCounts, pairedResultIds } = useMemo(() => {
    const toolCallCounts = new Map<string, number>()
    for (const display of blocks) {
      const items = display.kind === "completed-turn" ? display.process : [display]
      for (const item of items) if (item.kind === "assistant") for (const content of item.blocks) {
        if (content.type !== "tool_call" || !content.toolCallId) continue
        const identity = toolDisplayKey(item.turn, item.step, content.toolCallId)
        toolCallCounts.set(identity, (toolCallCounts.get(identity) ?? 0) + 1)
      }
    }
    const pairedResultIds = new Set<string>()
    for (const [identity, result] of toolResults) {
      if (result && toolCallCounts.get(identity) === 1) pairedResultIds.add(result.eventId)
    }
    return { toolCallCounts, pairedResultIds }
  }, [blocks, toolResults])
  const completedNodes = useMemo(() => new WeakMap<CompletedTurnDisplay, ReactNode>(),
    [committedEvents, key, projectId, onOpenFile, onOpenDiff, onOpenWeb, onOpenReplyFile])

  /**
   * 查询工具调用的结果和相关展示入口，沿用现有事件身份。
   * @param block 助手内容块。
   * @param turn 对应轮次。
   * @param step 对应步骤。
   * @returns 可直接传入工具卡片的上下文。
   */
  function toolContext(block: AssistantContentBlock, turn: number, step: number): ToolDisplayContext {
    if (block.type !== "tool_call") return {}
    const identity = toolDisplayKey(turn, step, block.toolCallId)
    const unique = toolCallCounts.get(identity) === 1
    const toolResult = unique ? toolResults.get(identity) ?? undefined : undefined
    const changes = fileChangesByTurn.get(turn)
    // 文件工具结果的第一行使用解析后的路径，与轮次 Diff 的路径一致。
    const output = toolResult?.result.content.find((content) => content.type === "text")?.text
    const path = output?.split("\n", 1)[0]
    const file = (block.name === "write" || block.name === "edit") && toolResult?.result.status === "success"
      ? changes?.files.find((change) => change.path === path) : undefined
    return { toolResult, approval: unique ? toolApprovals.get(identity) : undefined, remote: mcpCalls.get(identity),
      loadedTools: toolResult ? loadedToolsByCall.get(toolResult.toolCallEventId) : undefined,
      openTurnDiff: changes && file ? () => onOpenDiff(changes.eventId, file) : undefined }
  }
  const activeTurn = control?.phase === "running" ? control.currentTurn : undefined
  const waitingForAnswer = Boolean(control?.pendingAskUser)
  const showWorkingIndicator = control?.phase === "running"
  /**
   * 依据 `.chat-scroll` 当前滚动位置确定视口正在阅读的用户消息 ID。
   */
  const syncActiveJumpItem = useCallback(() => {
    const container = scrollingRef.current
    if (!container || jumpItems.length < 2) {
      setActiveJumpEventId(null)
      return
    }
    const nodes = [...container.querySelectorAll<HTMLElement>("[data-user-message-id]")]
    if (nodes.length === 0) {
      setActiveJumpEventId(null)
      return
    }
    const containerRect = container.getBoundingClientRect()
    const nearBottom = container.scrollHeight - container.scrollTop - container.clientHeight <= 40
    if (nearBottom && container.scrollTop > 8) {
      const last = nodes.at(-1)
      if (last && last.getBoundingClientRect().top < containerRect.bottom) {
        const lastId = last.dataset.userMessageId ?? null
        setActiveJumpEventId((current) => (current === lastId ? current : lastId))
        return
      }
    }
    const anchorY = containerRect.top + Math.max(80, containerRect.height * 0.3)
    let matched = nodes[0].dataset.userMessageId ?? null
    for (const node of nodes) {
      if (node.getBoundingClientRect().top <= anchorY) matched = node.dataset.userMessageId ?? matched
      else break
    }
    setActiveJumpEventId((current) => (current === matched ? current : matched))
  }, [jumpItems.length])
  /**
   * 跳转滚动至指定 `user/message` 节点，并在向上离开底部时暂停底部自动跟随。
   * @param eventId 目标 `user/message` 的事件 ID。
   */
  const jumpToMessage = useCallback((eventId: string) => {
    const container = scrollingRef.current
    if (!container) return
    const target = [...container.querySelectorAll<HTMLElement>("[data-user-message-id]")]
      .find((node) => node.dataset.userMessageId === eventId)
    if (!target) return
    const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight)
    const desiredTop = container.scrollTop + target.getBoundingClientRect().top - container.getBoundingClientRect().top - 16
    const targetTop = Math.max(0, Math.min(desiredTop, maxScrollTop))
    followsRef.current = container.scrollHeight - targetTop - container.clientHeight < 100
    setShowScrollToBottom(!followsRef.current)
    setActiveJumpEventId(eventId)
    const reducedMotion = (typeof document !== "undefined" && document.documentElement.dataset.reducedMotion === "reduce")
      || (typeof window !== "undefined" && typeof window.matchMedia === "function"
        && window.matchMedia("(prefers-reduced-motion: reduce)").matches)
    container.scrollTo({ top: targetTop, behavior: reducedMotion ? "auto" : "smooth" })
  }, [])
  useEffect(() => { followsRef.current = true; setShowScrollToBottom(false); endRef.current?.scrollIntoView() }, [key])
  useEffect(() => { if (followsRef.current) endRef.current?.scrollIntoView({ block: "end" }) }, [events.length, key])
  useEffect(() => {
    syncActiveJumpItem()
    const container = scrollingRef.current
    const observer = container && typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => syncActiveJumpItem()) : null
    if (container && observer) observer.observe(container)
    return () => { observer?.disconnect() }
  }, [events.length, key, syncActiveJumpItem])
  /**
   * @param event 展示所需的持久化事件。
   * @returns 对应消息、审批结果或可展开的纯文本事件详情；请求由输入区浮窗处理。
   */
  function eventView(event: SessionEvent) {
    if (event.type === "user/message") {
      const text = event.message.content.map((block) => block.text).join("\n")
      return <div className="user-message"><div className="user-bubble">{messageBody(event.message, projectId, onOpenFile)}</div><div className="message-actions user-message-actions"><MessageCopyButton text={text} label="复制用户消息" /></div></div>
    }
    if (event.type === "app/error") return <p className="chat-error" role="alert">{event.error.message}</p>
    if (event.type === "tool/result") return <details className="chat-detail"><summary>工具结果 · {event.result.status === "success" ? "完成" : "失败"}</summary>
      <pre className="process-content"><code className="language-text">{toolResultText(event.result)}</code></pre>
    </details>
    if (event.type === "turn/file_changes" && event.files.length > 0) {
      const totals = event.files.reduce(({ additions, deletions }, file) => ({
        additions: additions + file.stats.additions,
        deletions: deletions + file.stats.deletions,
      }), { additions: 0, deletions: 0 })
      const heading = <>
        <span>{event.files.length} 个已更改的文件</span>
        <span className="turn-file-stats">
          <span className="turn-file-added">+{totals.additions}</span>
          <span className="turn-file-removed">−{totals.deletions}</span>
        </span>
      </>
      const visibleFileCount = 4
      const files = event.files.map((file) => {
        const nameStart = Math.max(file.path.lastIndexOf("/"), file.path.lastIndexOf("\\")) + 1
        const status = { created: "新增", modified: "修改", deleted: "删除" }[file.changeType]
        return <li key={file.path}>
          <button type="button" title={status + " · " + file.path} onClick={() => onOpenDiff(event.eventId, file)}>
            <IconFileCode size={18} aria-hidden="true" />
            <span className="turn-file-name">{file.path.slice(nameStart)}</span>
            <span className="turn-file-directory">{file.path.slice(0, nameStart)}</span>
            <span className="turn-file-stats">
              {file.stats.additions > 0 && <span className="turn-file-added">+{file.stats.additions}</span>}
              {file.stats.deletions > 0 && <span className="turn-file-removed">−{file.stats.deletions}</span>}
            </span>
          </button>
        </li>
      })
      return <div className="turn-file-changes" aria-label="本轮变更文件">
        <div className="turn-file-changes-heading">{heading}</div>
        <ul>{files.slice(0, visibleFileCount)}</ul>
        {files.length > visibleFileCount && <details className="turn-file-overflow">
          <summary className="turn-file-changes-heading">
            <span className="turn-file-show-more">显示更多</span>
            <span className="turn-file-show-less">收起</span>
            <IconChevronRight className="turn-file-chevron" size={14} aria-hidden="true" />
          </summary>
          <ul>{files.slice(visibleFileCount)}</ul>
        </details>}
      </div>
    }
    if (event.type === "context_update") return <details className="chat-detail"><summary>上下文更新</summary><pre className="process-content"><code className="language-text">{event.content}</code></pre></details>
    return null
  }
  /**
   * 展示过程内容或未结束 Turn 的助手步骤；过程项不提供 AI 复制入口。
   * @param item 一个 Assistant Step 或原始事件展示项。
   * @returns 对应内容的展示容器；组件 key 在当前对话内稳定。
   */
  function itemView(item: ChatItem) {
    if (item.kind === "event" && (item.event.type === "approval/request" || item.event.type === "approval/result")) return null
    if (item.kind === "event" && pairedResultIds.has(item.id)) return null
    return <div className={"chat-entry " + (item.kind === "assistant" ? "assistant-entry" : "")}
      data-user-message-id={item.kind === "event" && item.event.type === "user/message" ? item.event.eventId : undefined}
      key={JSON.stringify([key, item.id])}>
      {item.kind === "assistant" ? item.blocks.map((content, index) =>
        <AssistantBlock block={content} key={item.blockPositions[index]} onOpenWeb={onOpenWeb} onOpenReplyFile={onOpenReplyFile}
          {...toolContext(content, item.turn, item.step)} />) : eventView(item.event)}
    </div>
  }
  /**
   * 判断单个过程条目是否会在聊天记录中渲染可见内容；不可见事件应先过滤，避免错误打断连续分组。
   * @param item 待判断的 Assistant Step 或持久化事件项。
   * @param excludeFileChanges 完成态将变更文件卡片放在最终正文下方，过程区内需排除。
   * @returns 该条目是否属于可见的过程内容。
   */
  function isVisibleProcessItem(item: ChatItem, excludeFileChanges: boolean): boolean {
    if (item.kind === "assistant") return true
    if (item.event.type === "app/error" || item.event.type === "context_update") return true
    if (item.event.type === "tool/result") return !pairedResultIds.has(item.id)
    if (item.event.type === "turn/file_changes") return !excludeFileChanges && item.event.files.length > 0
    return false
  }
  /**
   * 将连续的思考与工具行合并为可折叠组；仅单个独立思考块保持单行不包组，正文与独立事件结束当前组。
   * @param process 已过滤不可见事件的过程条目，运行中与完成态共用同一分组规则。
   * @param options 分组默认展开状态与当前区段的稳定锚点前缀。
   * @returns 按原顺序渲染的正文、独立思考块、事件条目与可折叠组。
   */
  function processView(process: ChatItem[], options: { defaultGroupOpen: boolean; anchorPrefix: string }) {
    const rows: ReactNode[] = []
    let run: { id: string; type: "thinking" | "tool_call"; label: string; node: ReactNode }[] = []
    let groupAnchor = options.anchorPrefix

    /** 将已收集的连续条目写入过程列表，并开始下一段。 */
    function flushRun(): void {
      if (run.length === 1 && run[0].type === "thinking") {
        rows.push(run[0].node)
      } else if (run.length > 0) {
        const counts = new Map<string, number>()
        for (const { label } of run) counts.set(label, (counts.get(label) ?? 0) + 1)
        rows.push(<CollapsibleDetail className="chat-detail process-group" defaultOpen={options.defaultGroupOpen}
          key={JSON.stringify([groupAnchor, "group"])}>
          <summary><IconTool size={15} aria-hidden="true" /><span>{[...counts].map(([label, count]) => label + " " + count + " 次").join(" · ")}</span></summary>
          <div className="process-group-body">{run.map(({ node }) => node)}</div>
        </CollapsibleDetail>)
      }
      run = []
    }

    for (const item of process) {
      if (item.kind === "event") {
        flushRun()
        rows.push(itemView(item))
        groupAnchor = JSON.stringify([options.anchorPrefix, item.id])
        continue
      }
      item.blocks.forEach((block, index) => {
        const id = JSON.stringify([key, item.id, item.blockPositions[index]])
        const context = toolContext(block, item.turn, item.step)
        const node = <div className="chat-entry assistant-entry" key={id}>
          <AssistantBlock block={block} {...context} onOpenWeb={onOpenWeb} onOpenReplyFile={onOpenReplyFile} />
        </div>
        if (block.type === "text") {
          flushRun()
          rows.push(node)
          groupAnchor = id
        } else {
          run.push({ id, type: block.type, label: block.type === "thinking" ? "思考" : describeTool(block, context.toolResult, context.approval, context.remote).count, node })
        }
      })
    }
    flushRun()
    return rows
  }
  const transcriptNodes = useMemo(() => {
    const workingIndicator = showWorkingIndicator
      ? <WorkingIndicator key={JSON.stringify([key, "agent-working"])} state={state} session={key} waiting={waitingForAnswer} /> : null
    const transcriptNodes: ReactNode[] = []
    let workingIndicatorPlaced = false
    let runningTurn: number | undefined
    let runningItems: ChatItem[] = []
    /** 将已收集的未结束 Turn 过程条目按运行中形态（外层不折叠、组默认展开）输出到对话流。 */
    function flushRunningTurn(): void {
      if (runningItems.length === 0) return
      const visible = runningItems.filter((item) => isVisibleProcessItem(item, false))
      const turn = runningTurn
      runningItems = []
      runningTurn = undefined
      if (visible.length === 0) return
      if (workingIndicator && !workingIndicatorPlaced && turn !== undefined && turn === activeTurn) {
        transcriptNodes.push(workingIndicator)
        workingIndicatorPlaced = true
      }
      transcriptNodes.push(...processView(visible, {
        defaultGroupOpen: true,
        anchorPrefix: JSON.stringify([key, "running", turn ?? "none"]),
      }))
    }
    for (const block of blocks) {
      if (block.kind === "completed-turn") {
        flushRunningTurn()
        const saved = completedNodes.get(block)
        if (saved) {
          transcriptNodes.push(saved)
          continue
        }
        const fileChanges = block.process.filter((item) => item.kind === "event" && item.event.type === "turn/file_changes" && item.event.files.length > 0)
        const process = block.process.filter((item) => isVisibleProcessItem(item, true))
        const durationLabel = block.durationMs !== undefined ? `工作了 ${formatTurnDuration(block.durationMs)}` : undefined
        const node = <div className="chat-entry assistant-entry" key={JSON.stringify([key, block.id])} data-turn={block.turn}>
          {process.length > 0 ? <details className="chat-detail turn-process">
            <summary>{durationLabel
              ? <span className="turn-duration process-title" data-turn-duration="completed" title={durationLabel}>{durationLabel}</span>
              : <span className="process-title">执行过程</span>}</summary>
            {processView(process, {
              defaultGroupOpen: false,
              anchorPrefix: JSON.stringify([key, "completed", block.turn]),
            })}
          </details> : durationLabel && <div className="message-label"><span className="turn-duration" data-turn-duration="completed" title={durationLabel}>{durationLabel}</span></div>}
          {block.finalAnswer.length > 0 && <div className="final-answer">
            {block.finalAnswer.map((content, index) => <AssistantBlock block={content} key={index} onOpenWeb={onOpenWeb} onOpenReplyFile={onOpenReplyFile} />)}
          </div>}
          {fileChanges.map((item) => itemView(item))}
          {block.finalAnswer.some((content) => content.text.trim()) && <div className="message-actions"><MessageCopyButton text={block.finalAnswer.map((content) => content.text).join("\n\n")} label="复制AI回复" /></div>}
        </div>
        completedNodes.set(block, node)
        transcriptNodes.push(node)
        continue
      }
      if (block.kind === "event" && block.event.type === "user/message") {
        flushRunningTurn()
        transcriptNodes.push(itemView(block))
        continue
      }
      const itemTurn = block.kind === "assistant" ? block.turn : block.event.turn
      if (runningItems.length > 0 && itemTurn !== runningTurn) flushRunningTurn()
      runningTurn = itemTurn
      runningItems.push(block)
    }
    flushRunningTurn()
    if (workingIndicator && !workingIndicatorPlaced) transcriptNodes.push(workingIndicator)
    return transcriptNodes
  }, [blocks, key, state, projectId, onOpenFile, onOpenDiff, onOpenWeb, onOpenReplyFile, activeTurn,
    showWorkingIndicator, waitingForAnswer, pairedResultIds, toolCallCounts, toolResults, toolApprovals, mcpCalls,
    loadedToolsByCall, fileChangesByTurn, completedNodes])
  return <section className="chat-page" ref={pageRef} data-project-id={projectId} data-session-id={sessionId}>
    <div className="session-topline"><span>对话记录 <small>{messageCount} 条消息</small></span><span className={`session-phase phase-${control?.phase ?? "loading"}`} role="status"><i className="status-dot" />{!control ? "正在同步" : control.phase === "running" ? "正在运行" : control.phase === "stopping" ? "正在停止" : "准备就绪"}</span></div>
    <div className="chat-viewport">
      <div className="chat-scroll" ref={scrollingRef} onScroll={() => {
        const node = scrollingRef.current
        if (node) { followsRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 100; setShowScrollToBottom(!followsRef.current) }
        syncActiveJumpItem()
      }}>
        <div className="chat-messages">
          {!hasHistory && <p role="status">{view.loading ? "正在加载对话…" : "等待加载对话"}</p>}
          {!footer && hasHistory && events.length === 0 && <p role="status">暂无对话记录。</p>}
          {view.loadError && <p className="chat-error" role="alert">{view.loadError} <button onClick={onRetry}>重试</button></p>}
          {transcriptNodes}
          <div ref={endRef} />
        </div>
      </div>
      {jumpItems.length >= 2 && <MessageJumpRail key={key} items={jumpItems} activeEventId={activeJumpEventId} onJump={jumpToMessage} />}
    </div>
    <div className={footer ? "chat-footer" : "chat-footer transcript-footer"}>
      {showScrollToBottom && <button type="button" className="scroll-to-bottom" aria-label="回到最新消息" title="回到最新消息" onClick={() => { followsRef.current = true; setShowScrollToBottom(false); endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" }) }}><IconArrowDown size={16} stroke={1.6} aria-hidden="true" /></button>}
      {footer}
      {!footer && view.operationError && <p className="chat-error" role="alert">{view.operationError}</p>}
    </div>
  </section>
}

/**
 * 渲染一个对话。加载由 SessionRoute 决定；此组件只读取字典并发送明确的用户操作。
 * @param props 联合身份、工作区状态、模型选项与浏览器打开回调。
 * @returns 消息、审批、Queue、权限与固定在底部的输入区。
 */
export const SessionPage = memo(function SessionPage({ projectId, sessionId, state, providers, onOpenDiff, onOpenWeb, onOpenReplyFile, onOpenFile }: SessionPageProps) {
  const usageTooltipId = useId()
  const key = sessionKey(projectId, sessionId)
  useSyncExternalStore(
    useCallback((notify: () => void) => state.observe(key, notify), [state, key]),
    () => state.version(key),
  )
  const events = state.committedEvents(key) ?? emptySessionEvents
  const hasHistory = state.has(key)
  const view = state.view(key)
  const control = view.control
  const plan = useMemo(() => latestSessionPlan(events), [events])
  const completedSteps = plan?.filter((item) => item.status === "completed").length
  const usage = useMemo(() => {
    let turns = 0
    let toolCalls = 0
    const callsByStep = new Map<string, number>()
    let latest: Extract<SessionEvent, { type: "assistant/message" }> | undefined
    let cacheRead = 0
    let cacheWrite = 0
    let uncachedInput = 0
    for (const event of events) {
      if (event.type === "turn/start") turns++
      if (event.type === "assistant/block_end" && event.block.type === "tool_call") {
        const key = stepKey(event.turn, event.step)
        callsByStep.set(key, (callsByStep.get(key) ?? 0) + 1)
      }
      if (event.type !== "assistant/message") continue
      toolCalls += callsByStep.get(stepKey(event.turn, event.step)) ?? 0
      if (!event.usage) continue
      latest = event
      cacheRead += event.usage.cacheReadTokens ?? 0
      cacheWrite += event.usage.cacheWriteTokens ?? 0
      uncachedInput += event.usage.inputTokens
    }
    const latestUsage = latest?.usage
    const total = cacheRead + uncachedInput + cacheWrite
    return {
      turns, toolCalls, model: latest?.model,
      contextWindow: latest?.contextWindow,
      latestContextTokens: latestUsage && contextTokens(latestUsage),
      cacheHitRate: latestUsage && (total === 0 ? 0 : cacheRead / total),
    }
  }, [events])
  const hasDraft = Boolean(serializeComposerMessage(state.draftsByKey[key]).content[0].text.trim())
  const showStop = control?.phase === "stopping" || (control?.phase === "running" && !hasDraft)
  const pageRef = useRef<HTMLElement>(null)
  const composerRef = useRef<HTMLDivElement>(null)
  const approvalRef = useRef<HTMLElement>(null)
  const [submittedApprovalId, setSubmittedApprovalId] = useState<string | null>(null)
  const [collapsedApprovalId, setCollapsedApprovalId] = useState<string | null>(null)
  const { committedMessageIds, pendingApprovals, endedTurns } = useMemo(() => {
    const committedMessageIds = new Set<string>()
    const approvalRequests = new Map<string, Extract<SessionEvent, { type: "approval/request" }>>()
    const approvalResults = new Set<string>()
    const endedTurns = new Set<number>()
    for (const event of events) {
      if (event.type === "user/message") committedMessageIds.add(event.message.id)
      if (event.type === "approval/request") approvalRequests.set(event.approvalId, event)
      if (event.type === "approval/result") approvalResults.add(event.approvalId)
      if (event.type === "turn/end") endedTurns.add(event.turn)
    }
    const pendingApprovals = new Map<number, Extract<SessionEvent, { type: "approval/request" }>>()
    for (const event of approvalRequests.values()) {
      if (!approvalResults.has(event.approvalId) && !pendingApprovals.has(event.turn)) pendingApprovals.set(event.turn, event)
    }
    return { committedMessageIds, pendingApprovals, endedTurns }
  }, [events])
  const queued = control?.pendingMessages
  const pendingMessages = useMemo(() => queued?.filter((message) => !committedMessageIds.has(message.messageId)) ?? [], [queued, committedMessageIds])
  const turnEnded = control?.currentTurn !== undefined && endedTurns.has(control.currentTurn)
  const pendingApproval = control?.phase === "running" && !turnEnded && control.currentTurn !== undefined
    ? pendingApprovals.get(control.currentTurn) : undefined
  const approvalCollapsed = pendingApproval !== undefined && collapsedApprovalId === pendingApproval.approvalId
  const pendingQuestion = control?.phase === "running" && !turnEnded ? control.pendingAskUser : undefined
  const approvalArgs = pendingApproval?.arguments as { tty?: unknown; operation?: { tty?: unknown } } | undefined
  const terminalApproval = pendingApproval?.toolName === "shell" &&
    (pendingApproval.permissionScope === "temporary" ? approvalArgs?.operation?.tty : approvalArgs?.tty) === true
  const modelOptions = providers.flatMap((provider) => provider.models.map((model) => ({
    providerId: provider.providerId, protocol: provider.protocol, modelId: model.modelId, name: model.name,
    contextWindow: model.contextWindow,
    supportsReasoning: model.supportsReasoning,
    reasoningLevels: model.reasoningLevels,
    providerName: provider.name,
  })))
  const selectedKey = control ? JSON.stringify([control.currentModel.providerId, control.currentModel.modelId]) : ""
  const currentModelOption = modelOptions.find((model) => JSON.stringify([model.providerId, model.modelId]) === selectedKey)
  const contextWindow = usage.model ? usage.contextWindow : currentModelOption?.contextWindow
  const contextUsage = usage.latestContextTokens !== undefined && contextWindow !== undefined
    ? usage.latestContextTokens / contextWindow : undefined
  const usageFromOtherModel = control && usage.model &&
    (usage.model.providerId !== control.currentModel.providerId || usage.model.modelId !== control.currentModel.modelId)
  useLayoutEffect(() => {
    const composer = composerRef.current, page = pageRef.current, dialog = approvalRef.current
    if (!pendingApproval || !composer || !page || !dialog) return
    /** 根据输入区上方的实际空间限制浮窗高度；输入区增高或窗口缩小时保留可见操作。 */
    const measure = () => composer.style.setProperty("--approval-space", Math.max(0, composer.getBoundingClientRect().top - page.getBoundingClientRect().top - 10) + "px")
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(page); observer.observe(composer)
    if (composer.parentElement) observer.observe(composer.parentElement)
    if (!composer.contains(document.activeElement)) {
      (pendingApproval.commandApproval || pendingApproval.mcpApproval ? dialog.querySelector<HTMLInputElement>('input[type="radio"]:checked') ?? dialog : dialog).focus()
    }
    return () => { observer.disconnect() }
  }, [key, pendingApproval?.approvalId])

  /**
   * @param action 一个 IPC 操作。
   * @returns 操作完成；失败显示在当前对话且保留草稿。
   */
  async function operate(action: () => Promise<unknown>): Promise<void> {
    if (state.view(key).busy) return
    state.setView(key, { busy: true, operationError: undefined })
    try { await action() }
    catch (error) { state.setView(key, { operationError: errorMessage(error) }) }
    finally { state.setView(key, { busy: false }) }
  }
  /**
   * @param retry 可选的未发送消息及其引用。
   * @returns 发送完成，成功时仅清理未改变的原草稿。
   */
  async function send(retry?: UserMessageContent): Promise<void> {
    const draft = state.draftsByKey[key]
    const message = retry ? { content: retry.content, ...(retry.fileReferences && { fileReferences: retry.fileReferences }) } : serializeComposerMessage(draft)
    if (!message.content.some((block) => block.text.trim()) || !control || control.phase === "stopping") return
    await operate(async () => {
      if (control.phase === "running") await window.minou.enqueueSessionMessage(projectId, sessionId, message)
      else await window.minou.continueSession(projectId, sessionId, message)
      if (!retry && state.draftsByKey[key] === draft) state.setDraft(key)
    })
  }
  /**
   * @param patch 后端确认后才显示的设置。
   * @returns 保存完成。
   */
  async function settings(patch: SessionSettingsPatch): Promise<void> {
    await operate(async () => {
      const next = await window.minou.updateSessionSettings(projectId, sessionId, patch)
      state.receive({ kind: "state", projectId, sessionId, control: next })
    })
  }
  /**
   * @param event 请求审批的持久化事件。
   * @param decision 用户的明确决定。
   * @returns 决定提交完成；已接受时等待结果事件移除浮窗，失效请求主动重新同步历史。
   */
  async function decide(event: Extract<SessionEvent, { type: "approval/request" }>, decision: Exclude<ApprovalDecision, "cancelled">): Promise<void> {
    if (pendingApproval?.approvalId !== event.approvalId || submittedApprovalId === event.approvalId) return
    const returnFocus = Boolean((event.commandApproval || event.mcpApproval) && approvalRef.current?.contains(document.activeElement))
    await operate(async () => {
      const result = await window.minou.decideSessionApproval(projectId, sessionId, event.approvalId, decision)
      if (result.accepted) {
        setSubmittedApprovalId(event.approvalId)
        if (approvalRef.current?.contains(document.activeElement) || (returnFocus && document.activeElement === document.body)) {
          composerRef.current?.querySelector<HTMLElement>(".composer-editor")?.focus()
        }
      } else {
        state.setView(key, { operationError: "这项审批已结束。" })
        await state.load(projectId, sessionId, true)
      }
    })
  }

  return <SessionTranscript projectId={projectId} sessionId={sessionId} state={state}
    onOpenDiff={onOpenDiff} onOpenWeb={onOpenWeb} onOpenReplyFile={onOpenReplyFile} onOpenFile={onOpenFile}
    pageRef={pageRef} onRetry={() => void state.load(projectId, sessionId, true).catch(() => {})}
    footer={<>
      {pendingMessages.length > 0 && <section className="queue-list" aria-label="待处理消息">{pendingMessages.map((message) =>
        <div key={message.messageId}><span>{message.status === "starting" ? "正在准备" : "排队中"}</span><p>{messageBody(message, projectId, onOpenFile)}</p></div>)}</section>}
      {control && control.discardedMessages.length > 0 && <section className="queue-list" aria-label="未发送消息">{control.discardedMessages.map((message) =>
        <div key={message.messageId}><span>未发送</span><p>{messageBody(message, projectId, onOpenFile)}</p><button disabled={view.busy || control.phase === "stopping"} onClick={() => void send(message)}>重试发送</button></div>)}</section>}
      {!pendingApproval && view.operationError && <p className="chat-error" role="alert">{view.operationError}</p>}
      {plan && plan.length > 0 && <details className="session-plan" key={key}>
        <summary aria-label={`任务，已完成 ${completedSteps} 项，共 ${plan.length} 项`}>
          <IconChevronRight size={14} aria-hidden="true" />
          <span>任务</span>
          <span className="session-plan-count">{completedSteps}/{plan.length}</span>
        </summary>
        <ol className="session-plan-steps" role="list">
          {plan.map(({ step, status }, index) => <li key={index} data-status={status}>
            <span>{step}</span>
            <span className="session-plan-status">{planStatusLabels[status]}</span>
          </li>)}
        </ol>
      </details>}
      {pendingQuestion && <AskUserCard key={pendingQuestion.requestId} request={pendingQuestion} onAnswer={async (answer) => {
        const result = await window.minou.answerSessionQuestion(projectId, sessionId, pendingQuestion.requestId, answer)
        if (!result.accepted) await state.load(projectId, sessionId, true)
      }} />}
      <div className="composer-anchor" ref={composerRef}>
      {pendingApproval && <section className="approval-popover" role="dialog" aria-modal="false" aria-labelledby="approval-title" tabIndex={-1} ref={approvalRef} key={pendingApproval.approvalId} data-approval-id={pendingApproval.approvalId} data-collapsed={approvalCollapsed ? "true" : undefined}>
        <div className="approval-heading"><IconShieldCheck size={19} /><div>
          <span>{pendingApproval.commandApproval
            ? <>{pendingApproval.commandApproval.executionScope === "sandbox" ? "沙箱内" : "完全访问"}{terminalApproval && " · 交互终端"}</>
            : pendingApproval.mcpApproval ? `MCP Server · ${pendingApproval.mcpApproval.serverId}` : "需要你的确认"}</span>
          <strong id="approval-title">{pendingApproval.commandApproval
            ? `${shellNames[pendingApproval.commandApproval.shell]} 命令`
            : pendingApproval.mcpApproval?.originalToolName ?? `工具访问需要批准：${pendingApproval.toolName}`}</strong>
        </div><button type="button" className="approval-collapse-button" aria-expanded={!approvalCollapsed} aria-label={approvalCollapsed ? "展开审批" : "收起审批"} title={approvalCollapsed ? "展开审批" : "收起审批"} onClick={() => setCollapsedApprovalId(approvalCollapsed ? null : pendingApproval.approvalId)}>{approvalCollapsed ? <IconChevronUp size={15} aria-hidden="true" /> : <IconChevronDown size={15} aria-hidden="true" />}<span>{approvalCollapsed ? "展开" : "收起"}</span></button></div>
        {pendingApproval.commandApproval ?
          <CommandApprovalChoices approval={pendingApproval.commandApproval}
            busy={Boolean(view.busy || submittedApprovalId === pendingApproval.approvalId)}
            onDecision={decision => void decide(pendingApproval, decision)} />
        : pendingApproval.mcpApproval ?
          <McpApprovalChoices approval={pendingApproval.mcpApproval} args={pendingApproval.arguments}
            busy={Boolean(view.busy || submittedApprovalId === pendingApproval.approvalId)}
            onDecision={decision => void decide(pendingApproval, decision)} />
        : <>
        <div className="approval-body">
          {pendingApproval.reason && <p>{pendingApproval.reason}</p>}
          <pre className="process-content"><code className="language-text">{printable(pendingApproval.arguments)}</code></pre>
        </div>
        <div className="approval-actions"><span role="status">{view.busy || submittedApprovalId === pendingApproval.approvalId ? "正在确认…" : pendingApproval.permissionScope === "persistent" ? "对此对话持续有效" : terminalApproval ? "在该终端存续期间有效" : "仅本次调用"}</span><button type="button" className="settings-secondary-button" disabled={view.busy || submittedApprovalId === pendingApproval.approvalId} onClick={() => void decide(pendingApproval, "denied")}>拒绝</button><button type="button" className="settings-primary-button" disabled={view.busy || submittedApprovalId === pendingApproval.approvalId} onClick={() => void decide(pendingApproval, "approved")}><IconCheck size={14} />批准</button></div>
        </>}
        {view.operationError && <p className="chat-error" role="alert">{view.operationError}</p>}
      </section>}
      <div className="composer">
        <ComposerInput key={key} projectId={projectId} label="消息内容" placeholder={control?.phase === "running" ? "输入下一条消息，发送后加入队列…" : "继续这段对话…"}
          value={state.draftsByKey[key]} onChange={(document) => state.setDraft(key, document)}
          onSend={() => void send()} onOpenFile={onOpenFile} />
        <div className="composer-toolbar">
          <div className="composer-controls">
            <ComposerModelPicker key={key} label="对话模型" options={modelOptions.map((model) => ({ key: JSON.stringify([model.providerId, model.modelId]), name: model.name, providerName: model.providerName, reasoningLevels: model.supportsReasoning ? model.reasoningLevels : [] }))}
              selectedKey={selectedKey} modelName={control?.currentModel.name ?? "选择模型"} reasoningLevel={control?.currentModel.reasoningLevel ?? ""}
              supportsReasoning={currentModelOption?.supportsReasoning ?? false} disabled={!control || Boolean(view.busy)}
              onModelChange={(selection, level) => {
                const model = modelOptions.find((item) => JSON.stringify([item.providerId, item.modelId]) === selection)
                if (model) { const { providerName: _provider, supportsReasoning: _supportsReasoning, contextWindow: _contextWindow, reasoningLevels, ...reference } = model; void settings({ model: {
                  ...reference, reasoningLevel: preferredReasoningLevel(reasoningLevels, level ?? control?.currentModel.reasoningLevel),
                } }) }
              }} onReasoningChange={(reasoningLevel) => { if (control) void settings({ model: { ...control.currentModel, reasoningLevel } }) }} />
          </div>
          <div className="composer-controls composer-controls-right">
            <div className="chat-selectors">
              <label className="chat-select-label chat-permission-select"><IconShieldCheck size={15} aria-hidden="true" /><select aria-label="对话权限" disabled={!control || view.busy} value={control?.sandboxMode ?? "sandbox-read-only"} onChange={(event) => void settings({ sandboxMode: event.target.value as SandboxMode })}>
                <optgroup label="权限">
                  {Object.entries(sandboxLabels).map(([mode, label]) => <option value={mode} key={mode}>{label}</option>)}
                </optgroup>
              </select></label>
            </div>
            <div className="session-usage-anchor">
              <button type="button" className="session-usage-trigger" aria-label="会话用量" aria-describedby={usageTooltipId}>
                <svg viewBox="0 0 20 20" aria-hidden="true" fill="none" strokeWidth="2.5">
                  <circle cx="10" cy="10" r="7" className="session-usage-track" />
                  {contextUsage !== undefined && contextUsage > 0 && <circle cx="10" cy="10" r="7" pathLength="100"
                    stroke="currentColor" strokeLinecap="round" strokeDasharray={`${Math.min(contextUsage * 100, 100)} 100`} transform="rotate(-90 10 10)" />}
                </svg>
              </button>
              <div id={usageTooltipId} className="session-usage-tooltip" role="tooltip">
                <ul className="session-usage">
                  <li><IconDashboard aria-hidden="true" /><span className="session-usage-metrics">
                    <span data-usage-metric="turns">轮数 {hasHistory ? usageCountFormat.format(usage.turns) : "—"}</span>
                    <span data-usage-metric="tools">工具调用 {hasHistory ? usageCountFormat.format(usage.toolCalls) : "—"}</span>
                  </span></li>
                  <li><IconDatabase aria-hidden="true" /><span className="session-usage-metrics">
                    <span data-usage-metric="context">上下文 {usage.latestContextTokens === undefined ? "—" : usageCountFormat.format(usage.latestContextTokens)}{usageFromOtherModel && "（来自其他模型）"} / {contextWindow === undefined ? "—" : usageCountFormat.format(contextWindow)} Token</span>
                    <span data-usage-metric="cache">缓存命中率 {usage.cacheHitRate === undefined ? "—" : usagePercentFormat.format(usage.cacheHitRate)}</span>
                  </span></li>
                  <li><span>上下文占用</span><span data-usage-metric="pressure">{contextUsage === undefined ? "—" : usagePercentFormat.format(contextUsage)}</span></li>
                </ul>
              </div>
            </div>
            <button type="button" className="send-button" aria-label={showStop ? (control?.phase === "stopping" ? "正在停止" : "停止") : (control?.phase === "running" ? "加入队列" : "发送消息")} title={showStop ? (control?.phase === "stopping" ? "正在停止" : "停止") : (control?.phase === "running" ? "加入队列" : "发送消息")} disabled={!control || view.busy || control.phase === "stopping" || (!showStop && !hasDraft)} onClick={() => { if (showStop) void operate(() => window.minou.stopSession(projectId, sessionId)); else void send() }}>{showStop ? <IconPlayerStop size={16} stroke={2} aria-hidden="true" /> : <IconArrowUp size={18} stroke={2} aria-hidden="true" />}</button>
          </div>
        </div>
      </div>
      </div>
      {control?.phase === "running" && <div className="composer-caption session-queue-caption"><span>发送的消息将加入队列</span></div>}
    </>} />
})
