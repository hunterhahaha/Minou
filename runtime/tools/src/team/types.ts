import type { AppError } from "../../../error/src/types.ts"

/** Team 调用者的可信会话角色。 */
export type TeamToolRole = "router" | "member"

/** 模型可查询的任务进度。更改状态的工具只接受各自允许的子集。 */
export type TeamTaskStatus = "todo" | "in_progress" | "pending_review" | "closed"

/** 发布任务和查看任务时使用的优先级。 */
export type TeamTaskPriority = "low" | "normal" | "high"

/** 成员会话的状态，与成员负责的任务进度独立。 */
export type TeamMemberStatus = "idle" | "running" | "closed" | "interrupted"

/** 发布或创建 Issue 记录时使用的非空白文本。 */
interface IssueText {
  /** 粗估至多 128 token 的标题。 */
  title: string
  /** 粗估至多 8192 token 的正文。 */
  content: string
}

/** 模型查询公开任务和通知的条件。 */
export interface TeamIssueListFilter {
  /** 省略时同时查询任务和通知。 */
  type?: "task" | "notification"
  /** 发布者显示名，允许保留字 Router。 */
  publisher?: string
  /** 匹配发布者、任务负责人或通知 mentions 的显示名，允许 Router。 */
  related?: string
  /** 只筛选任务。省略时排除已关闭任务。 */
  status?: TeamTaskStatus
  /** 发布时间及同时间编号的排序方向。 */
  direction: "asc" | "desc"
  /** 从 0 开始的页偏移，每页 20 条。 */
  offset: number
}

/** 已通过模型参数校验的业务请求。宿主从绑定的会话取得作者及 Workspace。 */
export type TeamToolInput =
  | ({ tool: "issue_list" } & TeamIssueListFilter)
  | { tool: "issue_read"; ids: readonly number[] }
  | ({ tool: "issue_create" } & IssueText & (
      | { type: "task"; assignee: string | null; priority: TeamTaskPriority }
      | { type: "notification"; mentions: readonly string[] }
      | { type: "submission"; taskId: number }
      | { type: "rejection" | "acceptance"; taskId: number; submissionId: number }
    ))
  | { tool: "issue_update_task"; taskId: number; status: "todo" | "in_progress" }
  | ({ tool: "issue_manage_task"; taskId: number } & (
      | { action: "reassign"; assignee: string | null }
      | { action: "set_status"; status: "todo" | "closed" }
    ))
  | { tool: "team_member_manage"; action: "create"; name: string; description: string; identityPrompt: string }
  | { tool: "team_member_list" }
  | { tool: "team_member_manage"; action: "close"; name: string }

/** 工具注册及角色检查使用的模型工具名。 */
export type TeamToolName = TeamToolInput["tool"]

/** Issue 显示部分使用名称标识发布者，Router 使用保留字 Router。 */
interface IssueDisplay {
  /** Workspace 内的非负安全整数编号。 */
  id: number
  /** 发布标题。 */
  title: string
  /** 发布者的显示名。 */
  author: string
  /** 发布时的毫秒时间戳。 */
  createdAt: number
}

/** 可公开看到的任务与通知各自的展示字段。 */
type PublicIssueFields =
  | { type: "task"; assignee: string | null; status: TeamTaskStatus; priority: TeamTaskPriority }
  | { type: "notification"; mentions: readonly string[] }

/** 单页列表的 Issue 摘要。 */
export type TeamIssueListItem = IssueDisplay & PublicIssueFields & {
  /** 正文开头，最多 50 个码点，截断时附省略号。 */
  preview: string
}

/** 宿主按查询规则过滤并排序后返回的一页。末页外的请求返回 AppError。 */
export interface TeamIssuePage {
  /** 已排序的公开摘要，最多 20 条。 */
  issues: readonly TeamIssueListItem[]
  /** 展示用页号，从 1 开始。无匹配记录时为 0。 */
  page: number
  /** 按过滤后的总数计算。无匹配记录时为 0。 */
  totalPages: number
}

/** 通过宿主权限检查的完整详情，协作参与者均使用显示名。 */
export type TeamIssueDetail = IssueDisplay & IssueText & (
  | (Extract<PublicIssueFields, { type: "task" }> & {
      updatedAt: number
      rejectionCount: 0 | 1 | 2
      latestSubmissionId: number | null
      activeSubmissionId: number | null
    })
  | Extract<PublicIssueFields, { type: "notification" }>
  | { type: "submission"; taskId: number; recipient: string }
  | { type: "rejection" | "acceptance"; taskId: number; submissionId: number; recipient: string }
)

/** 一条详情结果。宿主按请求顺序返回，缺失和不可见项使用相同错误。 */
export type TeamIssueReadItem =
  | { id: number; issue: TeamIssueDetail }
  | { id: number; error: "Issue 不可读取" }

/** 模型可见的成员列表字段，包含已关闭成员。 */
export interface TeamMemberListItem {
  /** 成员在 Workspace 内的唯一显示名。 */
  name: string
  /** 创建时保存的职责描述。 */
  description: string
  /** 当前持久会话状态。 */
  status: TeamMemberStatus
}

/** 宿主返回已授权的查询数据、已提交的操作结果，或可向模型说明的 AppError。 */
export type TeamToolOutput =
  | { data:
      | TeamIssuePage
      | { details: readonly TeamIssueReadItem[] }
      | { members: readonly TeamMemberListItem[] }
      | { id: number; status?: TeamTaskStatus }
      | { name: string; status: TeamMemberStatus }
    }
  | { error: AppError }

/**
 * Commits a synchronous Team write and its rendered result in one event-log transaction.
 * @param write Business operation executed against the event-log connection.
 * @returns Business output after the transaction commits.
 * @throws Error If the operation or the result write fails and the transaction rolls back.
 */
export type CommitTeamToolResult = (write: (db: import("node:sqlite").DatabaseSync) => TeamToolOutput) => Promise<TeamToolOutput>

/** 宿主为当前会话绑定的 Team 能力。工具层只依赖此端口。 */
export interface TeamToolRuntime {
  /** 用于模型暴露和执行鉴权的可信角色。 */
  role: TeamToolRole
  /**
   * 使用宿主的本地估算器计算文本预算。
   * @param text 即将写入的原始文本。
   * @returns 粗估的 token 数。
   */
  estimateTokens: (text: string) => number
  /**
   * 以当前会话身份发起操作。名称解析、记录可见性及状态转换由宿主检查。
   * @param input 通过角色、结构和文本预算检查的业务请求。
   * @param signal 当前工具调用的取消信号。
   * @param commit 调用方会话的业务写入和结果事务入口。
   * @returns 模型可见的操作结果或业务错误。
   * @throws Error 宿主执行失败时由统一工具入口归一化。
   */
  execute: (input: TeamToolInput, signal: AbortSignal, commit?: CommitTeamToolResult) => Promise<TeamToolOutput>
}
