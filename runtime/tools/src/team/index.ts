import type { AppError } from "../../../error/src/types.ts"
import { isTeamMemberName } from "../../../session/src/team-issue-types.ts"
import { INVALID_TOOL_ARGUMENTS, renderCommonError } from "../tool-executor.ts"
import { isPlainRecord, registerTool } from "../tool-registry.ts"
import type { RenderRegistry, ToolArgumentValidation, ToolRegistry } from "../tool-registry.ts"
import type { ToolCallContext, ToolResult } from "../types.ts"
import type { TeamIssuePage, TeamToolInput, TeamToolName, TeamToolOutput, TeamToolRole } from "./types.ts"

const ISSUE_TYPES = ["task", "notification"] as const
const TASK_STATUSES = ["todo", "in_progress", "pending_review", "closed"] as const
const TASK_PRIORITIES = ["low", "normal", "high"] as const
const MEMBER_TARGETS = ["todo", "in_progress"] as const
const ROUTER_TARGETS = ["todo", "closed"] as const
const REVIEW_TYPES = ["rejection", "acceptance"] as const
const DIRECTIONS = ["asc", "desc"] as const
const TITLE_TOKENS = 128
const CONTENT_TOKENS = 8192
const IDENTITY_TOKENS = 2048
const DESCRIPTION_CODE_POINTS = 50
const DETAIL_LIMIT = 5

const NONBLANK = { type: "string", pattern: "\\S" }
const MEMBER_NAME = { ...NONBLANK, not: { pattern: "^\\s*[Rr][Oo][Uu][Tt][Ee][Rr]\\s*$" } }
const ASSIGNEE = { oneOf: [MEMBER_NAME, { type: "null" }] }
const MENTIONS = { type: "array", items: NONBLANK }
const ISSUE_ID = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER }
const ISSUE_TEXT = {
  title: { ...NONBLANK, description: "最多 " + TITLE_TOKENS + " token。" },
  content: { ...NONBLANK, description: "最多 " + CONTENT_TOKENS + " token。开头说明关键事项。" },
}
const TASK_PUBLICATION = {
  ...ISSUE_TEXT, type: { const: "task" }, assignee: ASSIGNEE, priority: { enum: TASK_PRIORITIES, default: "normal" },
}
const NOTIFICATION_PUBLICATION = { ...ISSUE_TEXT, type: { const: "notification" }, mentions: MENTIONS }
const SUBMISSION = { ...ISSUE_TEXT, type: { const: "submission" }, taskId: ISSUE_ID }
const REVIEW = { ...ISSUE_TEXT, type: { enum: REVIEW_TYPES }, taskId: ISSUE_ID, submissionId: ISSUE_ID }
const MEMBER_CREATE = {
  action: { const: "create" }, name: MEMBER_NAME,
  description: { ...NONBLANK, maxLength: DESCRIPTION_CODE_POINTS },
  identityPrompt: { type: "string", description: "追加到成员系统提示词，最多 " + IDENTITY_TOKENS + " token。" },
}
const MEMBER_CLOSE = { action: { const: "close" }, name: MEMBER_NAME }
const REASSIGN = { action: { const: "reassign" }, taskId: ISSUE_ID, assignee: ASSIGNEE }
const SET_STATUS = { action: { const: "set_status" }, taskId: ISSUE_ID, status: { enum: ROUTER_TARGETS } }

/** 模型定义、角色与对应的运行时参数检查器。 */
const TEAM_TOOLS = {
  issue_list: {
    roles: ["router", "member"],
    description: "查询任务和通知摘要。每页 20 条，offset 从 0 开始。默认降序并排除已关闭任务。status 仅筛选任务。publisher 和 related 使用成员名称或 Router。",
    inputSchema: {
      ...objectSchema({
        type: { enum: ISSUE_TYPES },
        publisher: NONBLANK,
        related: NONBLANK,
        status: { enum: TASK_STATUSES },
        direction: { enum: DIRECTIONS, default: "desc" },
        offset: { ...ISSUE_ID, default: 0 },
      }),
      not: { properties: { type: { const: "notification" } }, required: ["type", "status"] },
    },
    validate: validateList,
  },
  issue_read: {
    roles: ["router", "member"],
    description: "按编号读取有权限的 Issue 完整详情。每次传一个编号或 1 至 5 个编号，结果逐项按请求顺序返回。",
    inputSchema: objectSchema({
      ids: { oneOf: [ISSUE_ID, { type: "array", items: ISSUE_ID, minItems: 1, maxItems: DETAIL_LIMIT }] },
    }, ["ids"]),
    validate: validateRead,
  },
  issue_create: {
    roles: ["router", "member"],
    description: "创建 Issue。task 可指定成员 assignee 或 null；notification 的 mentions 使用成员名或 Router，空数组群发给发布者以外的成员。仅处理中任务的负责人可用 taskId 提交 submission。仅任务发布者可用 taskId 和当前有效 submissionId 验收通过 acceptance 或打回 rejection。",
    inputSchema: {
      ...objectSchema({
        ...ISSUE_TEXT, type: { enum: [...ISSUE_TYPES, "submission", ...REVIEW_TYPES] },
        assignee: ASSIGNEE, priority: TASK_PUBLICATION.priority, mentions: MENTIONS, taskId: ISSUE_ID, submissionId: ISSUE_ID,
      }, ["type", "title", "content"]),
      oneOf: [
        objectSchema(TASK_PUBLICATION, ["type", "title", "content"]),
        objectSchema(NOTIFICATION_PUBLICATION, ["type", "title", "content", "mentions"]),
        objectSchema(SUBMISSION, ["type", "taskId", "title", "content"]),
        objectSchema(REVIEW, ["type", "taskId", "title", "content", "submissionId"]),
      ],
    },
    validate: validateIssueCreate,
  },
  issue_update_task: {
    roles: ["member"],
    description: "开始或暂缓任务。开始无负责人的待办任务时尝试认领。只有操作成功才能开始处理。",
    inputSchema: objectSchema({ taskId: ISSUE_ID, status: { enum: MEMBER_TARGETS } }, ["taskId", "status"]),
    validate: validateUpdate,
  },
  issue_manage_task: {
    roles: ["router"],
    description: "改派任务或直接设为待办、关闭。改派使用 member 名称或 null，成功后任务回到待办。",
    inputSchema: {
      ...objectSchema({ ...REASSIGN, ...SET_STATUS, action: { enum: ["reassign", "set_status"] } }, ["action", "taskId"]),
      oneOf: [
        objectSchema(REASSIGN, ["action", "taskId", "assignee"]),
        objectSchema(SET_STATUS, ["action", "taskId", "status"]),
      ],
    },
    validate: validateManage,
  },
  team_member_manage: {
    roles: ["router"],
    description: "create 按唯一名称创建成员并初始化未读，需职责 description 和身份提示词 identityPrompt。close 仅按名称关闭空闲或异常中断的成员。",
    inputSchema: {
      ...objectSchema({ ...MEMBER_CREATE, action: { enum: ["create", "close"] } }, ["action", "name"]),
      oneOf: [
        objectSchema(MEMBER_CREATE, ["action", "name", "description", "identityPrompt"]),
        objectSchema(MEMBER_CLOSE, ["action", "name"]),
      ],
    },
    validate: validateMemberManage,
  },
  team_member_list: {
    roles: ["router", "member"],
    description: "列出当前 Workspace 所有成员的名称、描述和状态，包含已关闭成员。",
    inputSchema: objectSchema({}),
    validate: (input) => hasOnly(input, [])
      ? { success: true, data: { tool: "team_member_list" } }
      : invalid("This tool accepts no arguments."),
  },
} satisfies Record<TeamToolName, {
  roles: readonly TeamToolRole[]
  description: string
  inputSchema: Record<string, unknown>
  validate: (input: unknown) => ToolArgumentValidation<TeamToolInput>
}>

/**
 * 确定模型定义与运行时执行是否向当前角色开放。
 * @param name 模型工具名。
 * @param role 当前可信角色，省略表示普通会话。
 * @returns 角色是否可以使用工具。
 */
export function teamAllowsTool(name: string, role?: TeamToolRole): boolean {
  if (Object.hasOwn(TEAM_TOOLS, name)) {
    const roles: readonly TeamToolRole[] = TEAM_TOOLS[name as TeamToolName].roles
    return role !== undefined && roles.includes(role)
  }
  if (role === "router") return name !== "tool_search" && !name.startsWith("mcp_")
  return true
}

/**
 * 将 Team 工具和结果整理器登记到当前进程注册表。
 * @param tools 全局执行注册表。
 * @param renders 全局结果注册表。
 * @throws Error 注册名冲突或定义无效时抛出。
 */
export function registerTeamTools(tools: ToolRegistry, renders: RenderRegistry): void {
  for (const name of Object.keys(TEAM_TOOLS) as TeamToolName[]) {
    const { description, inputSchema, validate } = TEAM_TOOLS[name]
    registerTool<TeamToolInput, TeamToolOutput>(tools, renders, {
      kind: "builtin",
      definition: { name, description, inputSchema },
      validateArguments: validate,
      execute,
      render: renderTeamResult,
    })
  }
}

/**
 * 组装禁止额外字段的对象 Schema。
 * @param properties 允许的业务字段。
 * @param required 必填字段。
 * @returns 模型可见的 JSON Schema。
 */
function objectSchema(properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> {
  return { type: "object", properties, required, additionalProperties: false }
}

/**
 * 检查列表筛选组合并补齐排序和分页默认值。
 * @param input 模型提供的查询参数。
 * @returns 已检查的列表请求或参数错误。
 */
function validateList(input: unknown): ToolArgumentValidation<TeamToolInput> {
  if (!hasOnly(input, ["type", "publisher", "related", "status", "direction", "offset"]) ||
      (input.type !== undefined && !isChoice(input.type, ISSUE_TYPES)) ||
      (input.publisher !== undefined && !nonblank(input.publisher)) ||
      (input.related !== undefined && !nonblank(input.related)) ||
      (input.status !== undefined && (!isChoice(input.status, TASK_STATUSES) || input.type === "notification")) ||
      (input.direction !== undefined && !isChoice(input.direction, DIRECTIONS)) ||
      (input.offset !== undefined && !safeId(input.offset))) {
    return invalid("status cannot be supplied when type is notification.")
  }
  return { success: true, data: {
    tool: "issue_list", type: input.type, publisher: input.publisher?.trim(), related: input.related?.trim(),
    status: input.status, direction: input.direction ?? "desc", offset: input.offset ?? 0,
  } }
}

/**
 * 校验详情请求并将单号规范为一项数组，保留编号顺序和重复项。
 * @param input 模型提供的详情参数。
 * @returns 已检查的请求或整批参数错误。
 */
function validateRead(input: unknown): ToolArgumentValidation<TeamToolInput> {
  const error = "ids must be a nonnegative safe integer or an array of 1 to 5 nonnegative safe integers."
  if (!hasOnly(input, ["ids"])) return invalid(error)
  if (safeId(input.ids)) return { success: true, data: { tool: "issue_read", ids: [input.ids] } }
  if (!Array.isArray(input.ids) || input.ids.length < 1 || input.ids.length > DETAIL_LIMIT) return invalid(error)
  const ids: number[] = []
  for (const [index, id] of input.ids.entries()) {
    if (!safeId(id)) return invalid(`ids[${index}] must be a nonnegative safe integer.`)
    ids.push(id)
  }
  return { success: true, data: { tool: "issue_read", ids } }
}

/**
 * 按 Issue 类型校验互斥字段，规范负责人和通知名称。
 * @param input 模型提供的发布参数。
 * @returns 已检查的发布请求或参数错误。
 */
function validateIssueCreate(input: unknown): ToolArgumentValidation<TeamToolInput> {
  if (!isPlainRecord(input) || !nonblank(input.title) || !nonblank(input.content)) {
    return invalid("title and content must be nonblank strings.")
  }
  const text = { title: input.title, content: input.content }
  if (input.type === "task" && hasOnly(input, Object.keys(TASK_PUBLICATION)) &&
      (input.assignee === undefined || input.assignee === null || isTeamMemberName(input.assignee)) &&
      (input.priority === undefined || isChoice(input.priority, TASK_PRIORITIES))) {
    return { success: true, data: {
      tool: "issue_create", type: "task", ...text, assignee: input.assignee?.trim() ?? null, priority: input.priority ?? "normal",
    } }
  }
  if (input.type === "notification" && hasOnly(input, Object.keys(NOTIFICATION_PUBLICATION)) && Array.isArray(input.mentions)) {
    const mentions: unknown[] = Array.from(input.mentions)
    if (mentions.every(nonblank)) return { success: true, data: {
      tool: "issue_create", type: "notification", ...text, mentions: [...new Set(mentions.map((name) => name.trim()))],
    } }
  }
  if (input.type === "submission" && hasOnly(input, Object.keys(SUBMISSION)) && safeId(input.taskId)) {
    return { success: true, data: { tool: "issue_create", type: input.type, ...text, taskId: input.taskId } }
  }
  if (isChoice(input.type, REVIEW_TYPES) && hasOnly(input, Object.keys(REVIEW)) &&
      safeId(input.taskId) && safeId(input.submissionId)) {
    return { success: true, data: {
      tool: "issue_create", type: input.type, ...text, taskId: input.taskId, submissionId: input.submissionId,
    } }
  }
  return invalid("Arguments do not match type. task accepts assignee and priority, notification requires mentions, submission requires taskId, and rejection or acceptance requires taskId and submissionId.")
}

/**
 * 检查 member 请求的目标任务状态。
 * @param input 模型提供的变更参数。
 * @returns 已检查的请求或参数错误。
 */
function validateUpdate(input: unknown): ToolArgumentValidation<TeamToolInput> {
  if (hasOnly(input, ["taskId", "status"]) && safeId(input.taskId) && isChoice(input.status, MEMBER_TARGETS)) {
    return { success: true, data: { tool: "issue_update_task", taskId: input.taskId, status: input.status } }
  }
  return invalid("taskId must be a nonnegative safe integer and status must be todo or in_progress.")
}

/**
 * 检查 Router 的改派或直接状态变更，两种操作互斥。
 * @param input 模型提供的管理参数。
 * @returns 已检查的请求或参数错误。
 */
function validateManage(input: unknown): ToolArgumentValidation<TeamToolInput> {
  if (isPlainRecord(input) && safeId(input.taskId)) {
    if (input.action === "reassign" && hasOnly(input, Object.keys(REASSIGN)) &&
        (input.assignee === null || isTeamMemberName(input.assignee))) {
      return { success: true, data: {
        tool: "issue_manage_task", action: input.action, taskId: input.taskId, assignee: input.assignee?.trim() ?? null,
      } }
    }
    if (input.action === "set_status" && hasOnly(input, Object.keys(SET_STATUS)) && isChoice(input.status, ROUTER_TARGETS)) {
      return { success: true, data: {
        tool: "issue_manage_task", action: input.action, taskId: input.taskId, status: input.status,
      } }
    }
  }
  return invalid("taskId must be a nonnegative safe integer. action reassign requires assignee. action set_status requires status todo or closed.")
}

/**
 * 按操作检查成员字段，关闭只接受成员名。
 * @param input 模型提供的成员管理参数。
 * @returns 已检查的管理请求或参数错误。
 */
function validateMemberManage(input: unknown): ToolArgumentValidation<TeamToolInput> {
  if (!isPlainRecord(input) || !isTeamMemberName(input.name)) {
    return invalid("name must be a valid team member name.")
  }
  if (input.action === "close" && hasOnly(input, Object.keys(MEMBER_CLOSE))) {
    return { success: true, data: { tool: "team_member_manage", action: "close", name: input.name.trim() } }
  }
  if (input.action !== "create" || !hasOnly(input, Object.keys(MEMBER_CREATE)) ||
      !nonblank(input.description) || typeof input.identityPrompt !== "string") {
    return invalid("action close accepts name. action create also requires a nonblank description and a string identityPrompt.")
  }
  if (Array.from(input.description).length > DESCRIPTION_CODE_POINTS) {
    return invalid("description must not exceed " + DESCRIPTION_CODE_POINTS + " Unicode code points.")
  }
  return { success: true, data: {
    tool: "team_member_manage", action: "create", name: input.name.trim(), description: input.description, identityPrompt: input.identityPrompt,
  } }
}

/**
 * 在调用绑定的 Team 端口前检查角色及原始写入文本的预算。
 * @param input 已通过结构校验的操作。
 * @param context 可信 Team 端口和当前取消信号。
 * @returns 端口结果或边界错误，拒绝时不执行端口。
 * @throws Error 估算器或端口抛出时，由统一工具入口转换。
 */
async function execute(input: TeamToolInput, context: ToolCallContext): Promise<TeamToolOutput | AppError> {
  const port = context.teamRuntime
  if (!port || !teamAllowsTool(input.tool, port.role)) {
    return { source: "tool", code: "TEAM_TOOL_FORBIDDEN", message: "当前会话角色不能执行此 Team 操作" }
  }
  const budgets: [field: string, text: string, limit: number][] = []
  if (input.tool === "issue_create") {
    budgets.push(["title", input.title, TITLE_TOKENS], ["content", input.content, CONTENT_TOKENS])
  }
  if (input.tool === "team_member_manage" && input.action === "create") {
    budgets.push(["identityPrompt", input.identityPrompt, IDENTITY_TOKENS])
  }
  for (const [field, text, limit] of budgets) {
    if (port.estimateTokens(text) > limit) return invalid(field + " must not exceed " + limit + " tokens.").error
  }
  return port.execute(input, context.signal)
}

/**
 * 转换宿主数据或 AppError 为统一工具结果。
 * @param output 端口输出、参数错误或执行异常。
 * @returns 带模型可读文本的结果。
 */
export function renderTeamResult(output: TeamToolOutput | AppError): ToolResult {
  if ("code" in output) return renderCommonError(output)
  if ("error" in output) return renderCommonError(output.error)
  const { data } = output
  let text: string
  if ("issues" in data) text = renderList(data)
  else if ("members" in data) {
    text = JSON.stringify({ members: data.members.map(({ name, description, status }) => ({ name, description, status })) })
  } else text = JSON.stringify(data)
  return { status: "success", content: [{ type: "text", text }] }
}

/**
 * 渲染公开摘要及页脚，保留宿主排序及正文预览的截断标记。
 * @param page 已过滤的单页列表。
 * @returns 模型可读的摘要，空页只显示 0/0。
 */
function renderList(page: TeamIssuePage): string {
  const statuses = { todo: "待办", in_progress: "处理中", pending_review: "待验证", closed: "已关闭" }
  const priorities = { low: "低", normal: "普通", high: "高" }
  const summaries = page.issues.map((issue) => {
    const author = "发布者：" + issue.author
    const preview = "预览：" + issue.preview
    if (issue.type === "task") return [
      "#" + issue.id + " [任务] [" + statuses[issue.status] + "] [" + priorities[issue.priority] + "] " + issue.title,
      author + " · 负责人：" + (issue.assignee ?? "未指定"),
      preview,
    ].join("\n")
    return [
      "#" + issue.id + " [通知] " + issue.title,
      author + " · 接收范围：" + (issue.mentions.length === 0 ? "全体成员" : issue.mentions.join("、")),
      preview,
    ].join("\n")
  })
  return [...summaries, page.page + "/" + page.totalPages].join("\n\n")
}

/**
 * 检查输入是普通对象且每个字段均被当前操作允许。
 * @param input 待验证模型参数。
 * @param allowed 允许的字段名。
 * @returns 字段集合是否符合当前操作。
 */
function hasOnly(input: unknown, allowed: string[]): input is Record<string, unknown> {
  return isPlainRecord(input) && Reflect.ownKeys(input).every((name) => typeof name === "string" && allowed.includes(name))
}

/**
 * 检查文本至少包含一个非空白字符。
 * @param input 待验证的值。
 * @returns 是否为非空白字符串。
 */
function nonblank(input: unknown): input is string {
  return typeof input === "string" && input.trim() !== ""
}

/**
 * 检查 Workspace Issue 编号或页偏移。
 * @param input 待验证的编号。
 * @returns 是否为可安全表示的非负整数。
 */
function safeId(input: unknown): input is number {
  return typeof input === "number" && Number.isSafeInteger(input) && input >= 0
}

/**
 * 检查模型提供的字符串是否为当前字段允许的字面值。
 * @param input 待验证的值。
 * @param choices 允许的字面值。
 * @returns 是否匹配其中一个允许值。
 */
function isChoice<T extends string>(input: unknown, choices: readonly T[]): input is T {
  return choices.some((choice) => choice === input)
}

/**
 * 构造统一入口可整理的参数错误。
 * @param message 可向模型说明的问题。
 * @returns 不调用宿主端口的失败结果。
 */
function invalid(message: string): { success: false; error: AppError } {
  return { success: false, error: { source: "tool", code: INVALID_TOOL_ARGUMENTS, message } }
}
