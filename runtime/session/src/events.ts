/**
 * Session 已提交事件与待写入事件的数据契约。
 *
 * 日志层分配 eventId、sessionId、seq 和 createdAt；Turn 与 Step 由运行层决定。
 * 事件覆盖生命周期、模型块与完整消息、工具结果、审批、上下文增量、摘要和文件变化。
 * 调用方通过追加结果引用已提交事件的身份，不自行推算日志序号。
 */

import { parseCommandEntry, serializeCommandEntry } from "../../tools/src/shell/command-permissions.ts"
import type {
  AssistantBlockDelta,
  AssistantContentBlock,
  BlockType,
  ModelRef,
  ModelTextBlock,
  UnifiedToolDefinition,
  Usage,
} from "../../model/src/types.ts"
import type { SessionLoadedMCPTool } from "../../mcp/src/types.ts"
import type { AppError } from "../../error/src/types.ts"
import type { ToolResult } from "../../tools/src/types.ts"
import type { CurrentSessionBaseline } from "./session-state.ts"

/** 事件基类。 */
export interface EventBase {
  /** 日志分配的事件唯一身份。 */
  eventId: string
  /** 事件或记录所属的 Session 身份。 */
  sessionId: string
  /** 日志为当前 Session 分配的事件序号。 */
  seq: number
  /** 事件创建时间字符串。 */
  createdAt: string

  /** 运行层分配的 Turn 编号。 */
  turn?: number
  /** Turn 内由运行层分配的 Step 编号。 */
  step?: number
}

/**
 * 由 SessionEventLog 分配的身份字段。
 *
 * 与 `EventBase` 的 `turn` / `step` 区分开：Turn 与 Step 由调用方（SessionRuntime / AgentLoop）
 * 决定，不是日志分配的。
 */
type EventIdentity = "eventId" | "sessionId" | "seq" | "createdAt"

/** 项目关联目录中的普通文件，由主进程验证后用于只读预览。 */
export interface FileReference {
  /** 所属项目。 */
  projectId: string
  /** 项目配置中的关联目录。 */
  directoryPath: string
  /** 从关联目录到文件的斜杠分隔路径。 */
  relativePath: string
  /** 发送给模型的绝对路径。 */
  absolutePath: string
  /** 标签显示的文件名。 */
  name: string
}

/** 引用在首个文本块中的位置，长度由 absolutePath 决定。 */
export interface MessageFileReference extends FileReference {
  /** 零基 UTF-16 偏移。 */
  offset: number
}

/** 用户消息的模型文本及仅供展示的引用位置。 */
export interface UserMessageContent {
  /** 当前消息或上下文记录的内容。 */
  content: ModelTextBlock[]
  /** 仅结构化 Composer 消息携带，按文本位置排列。 */
  fileReferences?: MessageFileReference[]
}

/** V1 入口用户输入：模型用于确定 turn/start.model，不写入 user/message。 */
export interface UserMessageInput extends UserMessageContent {
  /** 本次输入选定的完整模型引用。 */
  model: ModelRef
}

/** 新 Turn 的固定模型。 */
export interface TurnStartEvent extends EventBase {
  type: "turn/start"
  /** 运行层分配的 Turn 编号。 */
  turn: number
  /** 本次输入选定的完整模型引用。 */
  model: ModelRef
}

/** 进入模型历史的用户消息或宿主通知。 */
export interface UserMessageEvent extends EventBase {
  type: "user/message"
  /** 运行层分配的 Turn 编号。 */
  turn: number
  /** 宿主持久化的通知来源，用户输入省略此字段。 */
  origin?: "team_issue" | "tool_result"
  /** Issue IDs paired with the durable unread deliveries consumed by this message. */
  issueIds?: number[]
  /** Stable unread delivery IDs in the same order as issueIds. */
  deliveryIds?: string[]
  message: UserMessageContent & {
    id: string
    role: "user"
  }
}

/** Turn / Step 的终态原因。 */
export type StepEndReason = "completed" | "stopped" | "error"

/** Turn 结束；异常恢复只会补写 `reason = "error"`。 */
export interface TurnEndEvent extends EventBase {
  type: "turn/end"
  /** 运行层分配的 Turn 编号。 */
  turn: number
  reason: StepEndReason
}

/** Step 开始。 */
export interface StepStartEvent extends EventBase {
  type: "step/start"
  /** 运行层分配的 Turn 编号。 */
  turn: number
  /** Turn 内由运行层分配的 Step 编号。 */
  step: number
}

/** Step 结束。 */
export interface StepEndEvent extends EventBase {
  type: "step/end"
  /** 运行层分配的 Turn 编号。 */
  turn: number
  /** Turn 内由运行层分配的 Step 编号。 */
  step: number
  reason: StepEndReason
}

/** 模型流：块开始。 */
export interface AssistantBlockStartEvent extends EventBase {
  type: "assistant/block_start"
  /** 运行层分配的 Turn 编号。 */
  turn: number
  /** Turn 内由运行层分配的 Step 编号。 */
  step: number
  blockId: string
  index: number
  blockType: BlockType
}

/** 模型流：块增量。 */
export interface AssistantBlockDeltaEvent extends EventBase {
  type: "assistant/block_delta"
  /** 运行层分配的 Turn 编号。 */
  turn: number
  /** Turn 内由运行层分配的 Step 编号。 */
  step: number
  blockId: string
  delta: AssistantBlockDelta
}

/** 模型流：块结束。 */
export interface AssistantBlockEndEvent extends EventBase {
  type: "assistant/block_end"
  /** 运行层分配的 Turn 编号。 */
  turn: number
  /** Turn 内由运行层分配的 Step 编号。 */
  step: number
  blockId: string
  index: number
  block: AssistantContentBlock
}

/** 本 Step 的消息身份与结束元数据，内容块由同一 Step 的 BlockEnd 保存。 */
export interface AssistantMessageEvent extends EventBase {
  type: "assistant/message"
  /** 运行层分配的 Turn 编号。 */
  turn: number
  /** Turn 内由运行层分配的 Step 编号。 */
  step: number
  message: {
    id: string
    role: "assistant"
  }
  /** 本次输入选定的完整模型引用。 */
  model: ModelRef
  /** 本次正常模型请求的统一用量，供 Session 统计。 */
  usage?: Usage
  /** 产生本次用量的模型上下文上限，取自执行该请求的 Adapter。 */
  contextWindow?: number
  finishReason?: string
}

/** 工具结果。`toolCallEventId` 指向对应工具调用块的 `assistant/block_end.eventId`。 */
export interface ToolResultEvent extends EventBase {
  type: "tool/result"
  /** 运行层分配的 Turn 编号。 */
  turn: number
  /** Turn 内由运行层分配的 Step 编号。 */
  step: number
  toolCallEventId: string
  toolCallId: string
  blockId: string
  result: ToolResult
}

/** 项目命令审批展示及写回使用的快照。 */
export interface ShellCommandApprovalPayload {
  /** 完整执行命令。 */
  command: string
  /** 已解析的终端种类。 */
  shell: import("../../tools/src/shell/command-permissions.ts").ShellKind
  /** 本次实际启动的权限作用域。 */
  executionScope: import("../../tools/src/shell/command-permissions.ts").ActiveExecutionScope
  /** 去重后的持久化候选。 */
  candidates: readonly import("../../tools/src/shell/command-permissions.ts").CommandApprovalCandidate[]
  /** 超出候选数上限时合并为整条精确命令。 */
  degradedToFullCommand: boolean
  /** 已放行的子命令数量。 */
  autoAllowedCount: number
}

/**
 * 校验日志恢复或 IPC 收到的项目命令审批数据。
 * @param value 事件中的审批数据。
 * @returns 候选及其关联的命令、终端和作用域合法时为真。
 */
export function isShellCommandApproval(value: unknown): value is ShellCommandApprovalPayload {
  const isRecord = (input: unknown): input is Record<string, unknown> =>
    typeof input === "object" && input !== null && !Array.isArray(input)
  if (!isRecord(value) || typeof value.command !== "string" || !value.command.trim() || value.command.includes("\0") ||
      (value.executionScope !== "sandbox" && value.executionScope !== "unrestricted") ||
      typeof value.degradedToFullCommand !== "boolean" || typeof value.autoAllowedCount !== "number" ||
      !Number.isSafeInteger(value.autoAllowedCount) || value.autoAllowedCount < 0 ||
      !Array.isArray(value.candidates) || value.candidates.length < 1 || value.candidates.length > 4) return false
  if (value.degradedToFullCommand && value.candidates.length !== 1) return false
  const command = value.command.trim()
  return value.candidates.every(candidate => {
    if (!isRecord(candidate) || (candidate.matchType !== "exact" && candidate.matchType !== "prefix")) return false
    const rule = parseCommandEntry(candidate.entry, candidate.matchType)
    return rule && value.shell === rule.shell && candidate.shell === rule.shell && candidate.pattern === rule.pattern &&
      candidate.entry === serializeCommandEntry(rule.shell, rule.pattern) &&
      (!value.degradedToFullCommand || (rule.matchType === "exact" && rule.pattern === command))
  })
}

/** 人工 MCP 审批与持久化使用的工具定义快照。 */
export interface McpToolApprovalPayload {
  /** 连接配置的 Server 身份。 */ serverId: string
  /** 发起调用的原始工具名。 */ originalToolName: string
  /** 发起调用时的定义哈希。 */ definitionHash: string
  /** 审批发起时该 Server 的完整工具清单。 */ serverTools: Array<{ originalToolName: string; definitionHash: string }>
  /** 项目权限表就绪，可提供持久化选项。 */ canPersist: boolean
}

/** @param name 模型工具名。 @returns 是否属于动态 MCP 工具的命名空间。 */
export function isDynamicMcpToolName(name: unknown): name is string {
  return typeof name === "string" && name.length > 5 && name.startsWith("mcp__")
}

/**
 * 校验 MCP 审批负载及其与冻结工具清单的关联。
 * @param value 审批事件中的负载。
 * @returns 负载完整、工具条目唯一且包含当前定义时为真。
 */
export function isMcpToolApprovalPayload(value: unknown): value is McpToolApprovalPayload {
  const isRecord = (input: unknown): input is Record<string, unknown> =>
    typeof input === "object" && input !== null && !Array.isArray(input)
  const isName = (input: unknown): input is string => typeof input === "string" && input.trim().length > 0
  const isHash = (input: unknown): input is string => typeof input === "string" && /^[0-9a-f]{64}$/.test(input)
  if (!isRecord(value) || !isName(value.serverId) || !isName(value.originalToolName) || !isHash(value.definitionHash) ||
      typeof value.canPersist !== "boolean" || !Array.isArray(value.serverTools)) return false
  const snapshot = new Map<string, string>()
  for (const entry of value.serverTools as unknown[]) {
    if (!isRecord(entry) || !isName(entry.originalToolName) || !isHash(entry.definitionHash) ||
        snapshot.has(entry.originalToolName)) return false
    snapshot.set(entry.originalToolName, entry.definitionHash)
  }
  return snapshot.get(value.originalToolName) === value.definitionHash
}

/** 工具执行前的审批请求。 */
export interface ApprovalRequestEvent extends EventBase {
  /** 就绪项目的人工命令审批数据。 */
  commandApproval?: ShellCommandApprovalPayload
  /** 动态 MCP 工具的调用定义、Server 快照及持久化能力。 */
  mcpApproval?: McpToolApprovalPayload
  /** 本项显式授权的生效范围；其他审批按原有工具契约处理。 */
  permissionScope?: import("../../tools/src/security/permissions.ts").ApprovalScope
  type: "approval/request"
  /** 运行层分配的 Turn 编号。 */
  turn: number
  /** Turn 内由运行层分配的 Step 编号。 */
  step: number
  approvalId: string
  toolCallEventId: string
  toolCallId: string
  blockId: string
  toolName: string
  arguments: unknown
  reason?: string
}

/** 人工或模型决定及调用取消状态。 */
export type ApprovalDecision = "approved" | "approved_and_persist" | "approved_and_persist_server" | "denied" | "cancelled"

/** 审批结果；恢复未完成审批时补写 `cancelled`。 */
export interface ApprovalResultEvent extends EventBase {
  type: "approval/result"
  /** 运行层分配的 Turn 编号。 */
  turn: number
  /** Turn 内由运行层分配的 Step 编号。 */
  step: number
  approvalId: string
  decision: ApprovalDecision
}

export type SkillScope = "global" | "project"

/**
 * 记录首次载入到对话中的一个 Skill 来源。
 *
 * 已有来源的启用状态变化保存在 Session Meta，不产生模型通知。
 */
export interface SkillContextChange {
  /**
   * 此事件只表示新增载入记录。
   */
  type: "new"
  /**
   * Skill 文件夹名；允许与其他来源的记录同名。
   */
  name: string
  /**
   * 当时载入的 Skill 文件夹绝对路径。
   */
  path: string
  /**
   * 当时载入的来源作用域。
   */
  scope: SkillScope
  /**
   * 当时实际注入模型的截断描述，用于历史回放和派生状态修复。
   */
  description: string
}

/** 已有 Session 在 Turn 开始前提交的固定上下文增量。 */
export interface ContextUpdateEvent extends EventBase {
  type: "context_update"
  /** 运行层分配的 Turn 编号。 */
  turn: number
  source:
    | { type: "agents_md"; path: string; hash: string; fullContent: string }
    | { type: "memory_md"; path: string; hash: string; mode: "diff" | "full"; fullContent: string }
    | { type: "skill"; changes: SkillContextChange[] }
  /** 当前消息或上下文记录的内容。 */
  content: string
}

/** 不属于 ToolResult 的独立 Runtime 错误。 */
export interface AppErrorEvent extends EventBase {
  type: "app/error"
  /** 运行层分配的 Turn 编号。 */
  turn?: number
  /** Turn 内由运行层分配的 Step 编号。 */
  step?: number
  error: AppError
  sourceEventId?: string
}

/** 一次工具载入提交的新增记录，定义是当时对模型公开的快照。 */
export interface McpToolsAddedEvent extends EventBase {
  type: "mcp/tools_added"
  turn: number
  step: number
  toolCallEventId: string
  tools: { entry: SessionLoadedMCPTool; definition: UnifiedToolDefinition }[]
}

/** 同一次工具载入实际移出已载入集合的名称。 */
export interface McpToolsRemovedEvent extends EventBase {
  type: "mcp/tools_removed"
  turn: number
  step: number
  toolCallEventId: string
  toolNames: string[]
}

/** 载入操作的有序批次，移除先于新增。 */
export type McpToolChangeInput = Omit<McpToolsAddedEvent, EventIdentity> | Omit<McpToolsRemovedEvent, EventIdentity>

/** 压缩尝试开始；不改变上下文，只有同一 summaryId 的 end 成功提交才生效。 */
export interface SummaryStartEvent extends EventBase {
  type: "summary/start"
  /** 运行层分配的 Turn 编号。 */
  turn: number
  /** 本次压缩尝试的配对身份。 */
  summaryId: string
  /** 累计覆盖起点；再次压缩继承最近已提交 Summary 的起点。 */
  fromEventSeq: number
  /** 写入 start 前捕获的输入历史截止事件。 */
  throughEventSeq: number
}

/** 已完成的完整压缩结果；end 是正文与固定基线的唯一提交点。 */
export interface SummaryEndEvent extends EventBase {
  type: "summary/end"
  /** 运行层分配的 Turn 编号。 */
  turn: number
  /** 与对应 start 一致的压缩尝试身份。 */
  summaryId: string
  /** 压缩正文，回放时作为一条 user 消息。 */
  summary: string
  /** 累计覆盖起点；再次压缩继承旧 Summary 的起点。 */
  fromEventSeq: number
  /** 输入历史的截止事件；回放遮蔽此序号及以前的所有事件。 */
  throughEventSeq: number
  /** 压缩本身的 Usage，不进入正常 Agent Usage。 */
  usage?: Usage
  /** 最新 AGENTS.md / MEMORY.md / Skills 完整基线及 MCP 工具定义。 */
  baseline: Pick<CurrentSessionBaseline, "agentsmd" | "memorymd" | "skills" | "mcp">
}

export interface FileDiffHunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: string[]
}

export interface FileChange {
  /** 文件或来源的路径。 */
  path: string
  changeType: "created" | "modified" | "deleted"
  hunks: FileDiffHunk[]
  stats: { additions: number; deletions: number }
  /** 最近设置的文件变化说明。 */
  description?: string
}

/** Turn 结束前提交的最终文件变化。 */
export interface TurnFileChangesEvent extends EventBase {
  type: "turn/file_changes"
  /** 运行层分配的 Turn 编号。 */
  turn: number
  files: FileChange[]
}

export type TurnStartEventInput = Omit<TurnStartEvent, EventIdentity>
export type TurnEndEventInput = Omit<TurnEndEvent, EventIdentity>
export type UserMessageEventInput = Omit<UserMessageEvent, EventIdentity>
export type StepStartEventInput = Omit<StepStartEvent, EventIdentity>
export type StepEndEventInput = Omit<StepEndEvent, EventIdentity>
export type AssistantBlockStartEventInput = Omit<AssistantBlockStartEvent, EventIdentity>
export type AssistantBlockDeltaEventInput = Omit<AssistantBlockDeltaEvent, EventIdentity>

/** Assistant 块开始与增量的共同输入。 */
export type AssistantBlockStreamInput = AssistantBlockStartEventInput | AssistantBlockDeltaEventInput | {
  /** Clears transient output from a failed model attempt. */
  type: "assistant/stream_reset"
  /** Turn containing the failed attempt. */
  turn: number
  /** Step whose transient output should be cleared. */
  step: number
}

/** 仅在桌面活动 Step 的内存中存在的流事件。 */
export type AssistantBlockStreamEvent = AssistantBlockStreamInput & {
  /** 实时事件的去重身份。 */
  eventId: string
  /** 事件所属会话。 */
  sessionId: string
  /** 流事件生成时的时间。 */
  createdAt: string
  /** 同一 Step 内从 1 开始的流事件序号。 */
  streamSeq: number
  /** 生成此事件时最近一次已提交的持久化序号。 */
  afterSeq: number
}

/** 桌面 Runtime 按发布顺序交给主进程的两类事件。 */
export type SessionLiveEvent = SessionEvent | AssistantBlockStreamEvent
export type AssistantBlockEndEventInput = Omit<AssistantBlockEndEvent, EventIdentity>
export type AssistantMessageEventInput = Omit<AssistantMessageEvent, EventIdentity>

/** Commits all blocks and the message for one model response in order. */
export type AppendAssistantResponse = (
  blocks: readonly AssistantBlockEndEventInput[],
  message: AssistantMessageEventInput,
) => Promise<readonly SessionEvent[]>
export type ToolResultEventInput = Omit<ToolResultEvent, EventIdentity>
export type ApprovalRequestEventInput = Omit<ApprovalRequestEvent, EventIdentity>
export type ApprovalResultEventInput = Omit<ApprovalResultEvent, EventIdentity>
export type ContextUpdateEventInput = Omit<ContextUpdateEvent, EventIdentity>
export type AppErrorEventInput = Omit<AppErrorEvent, EventIdentity>
/** 待写入的压缩开始事件；持久化身份与序号由 Event Log 分配。 */
export type SummaryStartEventInput = Omit<SummaryStartEvent, EventIdentity>
/** 待写入的压缩提交事件；包含正文、覆盖区间和完整基线。 */
export type SummaryEndEventInput = Omit<SummaryEndEvent, EventIdentity>
export type TurnFileChangesEventInput = Omit<TurnFileChangesEvent, EventIdentity>

/** 所有受支持的已提交 Session 事件联合。 */
export type SessionEvent =
  | McpToolsAddedEvent | McpToolsRemovedEvent
  | TurnStartEvent
  | TurnEndEvent
  | UserMessageEvent
  | StepStartEvent
  | StepEndEvent
  | AssistantBlockStartEvent
  | AssistantBlockDeltaEvent
  | AssistantBlockEndEvent
  | AssistantMessageEvent
  | ToolResultEvent
  | ApprovalRequestEvent
  | ApprovalResultEvent
  | ContextUpdateEvent
  | AppErrorEvent
  | SummaryStartEvent
  | SummaryEndEvent
  | TurnFileChangesEvent

/** 上层交给 SessionEventLog 的事件：内容齐备，只缺日志分配的身份字段。 */
export type SessionEventInput =
  | McpToolChangeInput
  | TurnStartEventInput
  | TurnEndEventInput
  | UserMessageEventInput
  | StepStartEventInput
  | StepEndEventInput
  | AssistantBlockStartEventInput
  | AssistantBlockDeltaEventInput
  | AssistantBlockEndEventInput
  | AssistantMessageEventInput
  | ToolResultEventInput
  | ApprovalRequestEventInput
  | ApprovalResultEventInput
  | ContextUpdateEventInput
  | AppErrorEventInput
  | SummaryStartEventInput
  | SummaryEndEventInput
  | TurnFileChangesEventInput

/**
 * 追加单条 Session 事件的异步出口。
 *
 * 返回已提交事件，供后续工具结果等记录引用真实 eventId；seq 由日志层分配。
 * @param event 尚未分配日志身份的完整事件输入。
 * @returns 已持久化并包含日志身份的事件。
 * @throws Error 校验或持久化失败时拒绝，调用方应停止依赖该事件的后续写入。
 */
export type AppendSessionEvent = (event: SessionEventInput) => Promise<SessionEvent>

/**
 * Validates the optional, paired unread delivery fields of a user event.
 * @param event Decoded user event.
 * @returns Whether the origin and both delivery fields satisfy the wire contract.
 */
export function hasValidTeamDelivery(event: Record<string, unknown>): boolean {
  const { origin, issueIds, deliveryIds } = event
  if (origin !== undefined && origin !== "team_issue" && origin !== "tool_result") return false
  if (issueIds === undefined && deliveryIds === undefined) return true
  return origin === "team_issue" && Array.isArray(issueIds) && Array.isArray(deliveryIds) &&
    issueIds.length > 0 && issueIds.length === deliveryIds.length &&
    issueIds.every((id) => Number.isSafeInteger(id) && id >= 0) &&
    deliveryIds.every((id) => typeof id === "string" && id.trim().length > 0) &&
    new Set(issueIds).size === issueIds.length && new Set(deliveryIds).size === deliveryIds.length
}

/**
 * 构造会话内的 Step 索引键。
 * @param turn Turn 编号。
 * @param step Step 编号。
 * @returns Turn 和 Step 的组合键。
 */
export function stepKey(turn: number, step: number): string {
  return `${turn}:${step}`
}

/**
 * 按 Step 归集已提交的完整块，保留块身份与原生回放数据。
 * @param events 单个会话的已提交事件。
 * @returns 按 Step 键索引的块事件，每组按块 index 排序。
 */
export function indexAssistantBlocks(events: readonly SessionEvent[]): Map<string, AssistantBlockEndEvent[]> {
  const steps = new Map<string, AssistantBlockEndEvent[]>()
  for (const event of events) {
    if (event.type !== "assistant/block_end") continue
    const key = stepKey(event.turn, event.step)
    const blocks = steps.get(key) ?? []
    blocks.push(event)
    steps.set(key, blocks)
  }
  for (const blocks of steps.values()) blocks.sort((left, right) => left.index - right.index)
  return steps
}
