import type { ModelRef } from "../../model/src/types.ts"
import type { ProjectId } from "./project-id.ts"
import type { SandboxMode } from "./session-state.ts"

/** 会话调度状态，与其负责的任务状态独立。 */
export type TeamStatus = "idle" | "running" | "closed" | "interrupted"

/** 由桌面宿主从共享数据库取得的 Team 会话身份。 */
export interface TeamIdentity {
  /** 可信外层 Project。 */
  projectId: ProjectId
  /** 当前会话的持久 ID。 */
  sessionId: string
  /** 所属 Router 的会话 ID。 */
  routerId: string
  /** Issue 及成员的隔离范围。 */
  workspaceId: string
  /** 当前会话的协作角色。 */
  role: "router" | "member"
  /** 初始化会话时使用的权限模式。 */
  sandboxMode: SandboxMode
  /** 成员创建时继承的模型。 */
  initialModel?: ModelRef
  /** 成员在所属 Workspace 内的唯一显示名称。 */
  name?: string
  /** 成员在创建时保存的系统提示词后缀。 */
  identityPrompt?: string
}

/** 宿主用于成员历史、恢复和模型成员列表的摘要。 */
export interface TeamMemberSummary {
  /** 用于宿主访问历史和恢复的持久 ID。 */
  sessionId: string
  /** 成员在 Workspace 内的唯一名称。 */
  name: string
  /** 创建时保存的职责描述。 */
  description: string
  /** 当前持久调度状态。 */
  status: TeamStatus
}

/** Router 为新成员填写的身份信息。 */
export interface TeamMemberInput {
  /** 去掉首尾空白后在 Workspace 内区分大小写且唯一，Router 为保留名。 */
  name: string
  /** 非空白职责描述，最多 50 个 Unicode 码点。 */
  description: string
  /** 宿主预先校验 token 预算的系统提示词后缀。 */
  identityPrompt: string
}

/** Team 成员创建时从当前 Router 会话继承的运行设置。 */
export interface TeamMemberSettings {
  /** 成员恢复缺失 Meta 时使用的模型。 */
  currentModel: ModelRef
  /** 成员恢复缺失 Meta 时使用的沙箱模式。 */
  sandboxMode: SandboxMode
}

/** 会话最近一次持久化的中断诊断。 */
export interface TeamInterruption {
  /** 导致本次中断的诊断文字。 */
  reason: string
  /** 中断结算的毫秒时间戳。 */
  at: number
  /** 能够取得时记录当时的 Turn 编号。 */
  turn?: number
}

/** 宿主按期望状态申请的会话变化。 */
export type TeamStatusChange =
  | { status: "idle" | "running" }
  | { status: "interrupted"; reason: string; turn?: number }

/** 持久任务状态。 */
export type TaskStatus = "todo" | "in_progress" | "pending_review" | "closed"

/** 任务发布和摘要共用的优先级。 */
export type TaskPriority = "low" | "normal" | "high"

/** 共用 Workspace 编号空间的 Issue 类别。 */
export type TeamIssueType = "task" | "notification" | "submission" | "rejection" | "acceptance"

/** 已由宿主检查 token 预算的 Issue 文本。 */
interface IssueText {
  /** 非空白标题。 */
  title: string
  /** 非空白正文。 */
  content: string
}

/** 普通发布入口可创建的工作任务和协作通知。 */
export type PublishIssueInput = IssueText & (
  | { type: "task"; assignee?: string | null; priority?: TaskPriority }
  | { type: "notification"; mentions: readonly string[] }
)

/** 提交和验收指令。验收必须指定本轮提交。 */
export type CreateIssueResultInput = IssueText & (
  | { type: "submission"; taskId: number }
  | { type: "rejection" | "acceptance"; taskId: number; submissionId: number }
)

/** Router 明确选择改派任务或直接设置状态。 */
export type ManageTaskInput =
  | { action: "reassign"; assignee: string | null }
  | { action: "set_status"; status: "todo" | "closed" }

/** 列表所用的可选筛选。名称为成员显示名或保留字 Router。 */
export interface ListIssueFilters {
  /** 省略时同时包含任务和普通通知。 */
  type?: "task" | "notification"
  /** 按发布者名称筛选。 */
  publisher?: string
  /** 匹配发布者、任务负责人或通知的明确接收人。 */
  related?: string
  /** 状态仅筛选任务。默认排除关闭任务。 */
  status?: TaskStatus
  /** 发布时间与编号的排序方向，默认降序。 */
  direction?: "asc" | "desc"
  /** 从 0 开始的页偏移。 */
  offset?: number
}

/** 所有持久 Issue 的共同字段，经对应权限检查后返回。 */
interface IssueBase extends IssueText {
  /** Issue 所属协作 Workspace。 */
  workspaceId: string
  /** Workspace 内的非负安全整数编号。 */
  id: number
  /** 发布者的持久会话 ID。 */
  authorId: string
  /** 发布时的毫秒时间戳。 */
  createdAt: number
}

/** 公开任务详情，交付正文须单独读取。 */
export interface TaskIssue extends IssueBase {
  type: "task"
  /** 当前负责人的持久会话 ID，未指定时为空。 */
  assigneeId: string | null
  /** 当前工作进度。 */
  status: TaskStatus
  /** 发布时设置的优先级。 */
  priority: TaskPriority
  /** 最近成功变更的毫秒时间戳。 */
  updatedAt: number
  /** 自上次重置以来已成功打回的次数。 */
  rejectionCount: 0 | 1 | 2
  /** 最近的历史交付编号，即使该交付已经失效仍可保留引用。 */
  latestSubmissionId: number | null
  /** 当前待验收时可用的唯一提交编号。 */
  activeSubmissionId: number | null
}

/** 公开通知详情，明确接收人仅影响投递。 */
export interface NotificationIssue extends IssueBase {
  type: "notification"
  /** 明确接收人的持久会话 ID，空数组表示广播。 */
  mentions: string[]
}

/** 按事件发生时的发布者和接收者授权的私有记录。 */
export type ResultIssue = IssueBase & {
  /** 父任务编号。 */
  taskId: number
  /** 事件发生时记录的接收人会话 ID。 */
  recipientId: string
} & (
  | { type: "submission" }
  | { type: "rejection" | "acceptance"; submissionId: number }
)

/** 可由详情入口返回的记录。 */
export type TeamIssue = TaskIssue | NotificationIssue | ResultIssue

/** 按请求顺序返回的详情项，未授权和缺失使用相同错误。 */
export type ReadIssueResult =
  | { id: number; issue: TeamIssue }
  | { id: number; error: "Issue 不可读取" }

/** 列表与未读共有的显示信息。 */
export interface IssuePreview {
  /** Workspace 内的 Issue 编号。 */
  id: number
  /** 发布标题。 */
  title: string
  /** 最多 50 个正文 Unicode 码点，截断时附省略号。 */
  preview: string
}

/** 普通列表可返回的两种摘要。 */
export type ListedIssue = IssuePreview & {
  /** 发布时间。 */
  createdAt: number
  /** 发布者的持久会话 ID。 */
  authorId: string
  /** 发布者的显示名。 */
  author: string
} & (
  | { type: "task"; status: TaskStatus; priority: TaskPriority; assigneeId: string | null; assignee: string | null }
  | { type: "notification"; mentions: string[] }
)

/** 经过可读性及筛选条件计算的一页 Issue。 */
export interface IssuePage {
  /** 最多 20 条符合条件的摘要。 */
  issues: ListedIssue[]
  /** 当前显示页，空结果时为 0。 */
  page: number
  /** 过滤后的总页数，空结果时为 0。 */
  totalPages: number
}

/** 宿主可以安全注入接收者会话的可读摘要。 */
export type UnreadIssue = IssuePreview & {
  /** Unique identity of this delivery, replaced on reassignment. */
  deliveryId: string
  /** 本次投递是否明确指定了接收者。 */
  mentioned: boolean
} & (
  | { type: "task"; priority: TaskPriority; assigneeId: string | null; status: TaskStatus }
  | { type: Exclude<TeamIssueType, "task"> }
)

/** Issue 发布、结果创建或管理命令的已提交结果。 */
export interface IssueWriteResult {
  /** 新建的 Issue 或被管理的任务编号。 */
  id: number
  /** 允许宿主尝试定向唤醒的持久会话 ID。广播不返回 ID。 */
  directedRecipientIds: string[]
}

/** 工具宿主可以区分的业务错误。 */
export type TeamStoreErrorCode = "invalid_argument" | "forbidden" | "not_found" | "conflict"
/**
 * 检查去除首尾空白后的成员名能否用于成员目录。
 * @param value 待校验的成员名称。
 * @returns 名称是非空文本，且避开保留名、路径字符和 Windows 尾点限制时为 true。
 */
export function isTeamMemberName(value: unknown): value is string {
  if (typeof value !== "string") return false
  const name = value.trim()
  return name.length > 0 && name.toLowerCase() !== "router" &&
    !name.endsWith(".") && !/[\\/:*?"<>|\u0000-\u001f\u007f]/u.test(name)
}

/** 取得运行资格的调度来源。 */
export type TeamSessionStartTrigger= "user" | "directed_wakeup" | "polling"

/** 控制台时间线的筛选类别。 */
export type TeamEventCategory = "all" | "collaboration" | "dispatch"

/** 与事件类型对应的轻量持久元数据。 */
export type TeamEventPayload =
  | { type: "member_created"; name: string; description: string; backfilledUnreadCount: number }
  | { type: "member_closed"; name: string; previousStatus: "idle" | "interrupted" }
  | { type: "task_created"; title: string; priority: TaskPriority; assigneeId: string | null; directedRecipientIds: string[] }
  | { type: "notification_created"; title: string; mentionIds: string[]; broadcast: boolean; deliveredCount: number }
  | { type: "submission_created"; taskId: number; title: string; recipientId: string }
  | { type: "review_accepted"; taskId: number; submissionId: number; title: string; recipientId: string }
  | { type: "review_rejected"; taskId: number; submissionId: number; title: string; recipientId: string; rejectionCount: 1 | 2 }
  | { type: "task_status_changed"; fromStatus: TaskStatus; toStatus: TaskStatus; assigneeId: string | null }
  | { type: "task_reassigned"; fromAssigneeId: string | null; toAssigneeId: string | null }
  | { type: "session_started"; role: "router" | "member"; trigger: TeamSessionStartTrigger }
  | { type: "session_idle"; role: "router" | "member" }
  | { type: "session_interrupted"; role: "router" | "member"; reason: string; turn?: number; source: "runtime" | "startup_settlement" }
  | { type: "session_recovered"; role: "router" | "member" }

/** 包含显示名称的 Workspace 历史事件。 */
export interface TeamEventRecord {
  workspaceId: string
  seq: number
  createdAt: number
  type: TeamEventPayload["type"]
  actorId: string | null
  actorName: string | null
  targetId: string | null
  targetName: string | null
  issueId: number | null
  payload: TeamEventPayload
}

/** 按 Workspace 查询一页事件的条件。 */
export interface TeamConsoleEventsQuery {
  /** 从 1 开始的页码，默认 1（按 seq 降序，第 1 页为最新事件）。 */
  page?: number
  /** 每页条数，整数 1..50，默认 20。 */
  pageSize?: number
  /** 事件分组筛选：all（默认）/ collaboration（7 类 Issue 事件）/ dispatch（成员与调度 6 类事件）。 */
  category?: TeamEventCategory
  /** 按参与者筛选（匹配 actor_id 或 target_id，支持 Router 或成员 sessionId）。 */
  participantId?: string
  /** 按单个 Issue 编号筛选（用于 Issue 详情抽屉）。 */
  issueId?: number
}

/** 按序号倒序查询得到的一页事件。 */
export interface TeamConsoleEventPage {
  events: TeamEventRecord[]
  page: number
  pageSize: number
  totalCount: number
  totalPages: number
  latestEventSeq: number
}

/** 控制台成员状态及未读任务摘要。 */
export interface TeamConsoleMember{
  sessionId: string
  name: string
  description: string
  identityPrompt: string
  status: TeamStatus
  sandboxMode: SandboxMode
  initialModel: ModelRef
  unreadCount: number
  inProgressTaskIds: number[]
  interruption?: TeamInterruption
}

/** 控制台可读取的完整 Issue 和关联字段。 */
export interface TeamConsoleIssue {
  id: number
  type: TeamIssueType
  title: string
  content: string
  authorId: string
  authorName: string
  createdAt: number
  // type === "task"
  status?: TaskStatus
  priority?: TaskPriority
  assigneeId?: string | null
  assigneeName?: string | null
  updatedAt?: number
  rejectionCount?: 0 | 1 | 2
  latestSubmissionId?: number | null
  activeSubmissionId?: number | null
  // type === "notification"
  mentionIds?: string[]
  mentionNames?: string[]
  // type === "submission" | "rejection" | "acceptance"
  taskId?: number
  recipientId?: string
  recipientName?: string
  submissionId?: number
}

/** Workspace 当前状态和最多五条最近事件。 */
export interface TeamConsoleSnapshot {
  workspaceId: string
  projectId: string
  routerId: string
  routerStatus: Exclude<TeamStatus, "closed">
  routerSandboxMode: SandboxMode
  routerUnreadCount: number
  routerInterruption?: TeamInterruption
  pollingInterval: number
  members: TeamConsoleMember[]
  issues: TeamConsoleIssue[]
  totalEventCount: number
  latestEventSeq: number
  /** 仅用于「总览」视图的固定最近 5 条事件，严禁承载全量历史。 */
  overviewEvents: TeamEventRecord[]
}

/** 通知订阅方重新读取 Workspace 的轻量消息。 */
export interface TeamConsoleUpdate {
  projectId: string
  routerId: string
  workspaceId: string
  latestEventSeq: number
}

/**
 * @param value Untrusted optional console query.
 * @returns Validated pagination and filters.
 * @throws TypeError On unknown keys or out-of-range parameters.
 */
export function requireTeamConsoleEventsQuery(value: unknown): TeamConsoleEventsQuery {
  if (value === undefined) return {}
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some((key) => !["page", "pageSize", "category", "participantId", "issueId"].includes(key))) {
    throw new TypeError("控制台事件查询无效")
  }
  const query = value as TeamConsoleEventsQuery
  if ((query.page !== undefined && (!Number.isSafeInteger(query.page) || query.page < 1)) ||
      (query.pageSize !== undefined && (!Number.isSafeInteger(query.pageSize) || query.pageSize < 1 || query.pageSize > 50)) ||
      (query.category !== undefined && !["all", "collaboration", "dispatch"].includes(query.category)) ||
      (query.participantId !== undefined && (typeof query.participantId !== "string" || !query.participantId.trim())) ||
      (query.issueId !== undefined && (!Number.isSafeInteger(query.issueId) || query.issueId < 0))) {
    throw new TypeError("控制台事件分页或筛选参数无效")
  }
  return query
}
