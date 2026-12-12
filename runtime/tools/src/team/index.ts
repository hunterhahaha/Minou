import type { AppError } from "../../../error/src/types.ts"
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
const MEMBER_NAME = { ...NONBLANK, not: { pattern: "^\\s*Router\\s*$" } }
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
  issue_publish: {
    roles: ["router", "member"],
    description: "发布任务或通知。任务负责人使用 member 名称或 null。通知 mentions 使用成员名称或 Router，空数组群发。",
    inputSchema: {
      ...objectSchema({ ...TASK_PUBLICATION, type: { enum: ISSUE_TYPES }, mentions: MENTIONS }, ["type", "title", "content"]),
      oneOf: [
        objectSchema(TASK_PUBLICATION, ["type", "title", "content"]),
        objectSchema(NOTIFICATION_PUBLICATION, ["type", "title", "content", "mentions"]),
      ],
    },
    validate: validatePublish,
  },
  issue_update_task: {
    roles: ["member"],
    description: "开始或暂缓任务。开始无负责人的待办任务时尝试认领。只有操作成功才能开始处理。",
    inputSchema: objectSchema({ taskId: ISSUE_ID, status: { enum: MEMBER_TARGETS } }, ["taskId", "status"]),
    validate: validateUpdate,
  },
  issue_record: {
    roles: ["router", "member"],
    description: "提交交付，或验收当前提交。只有负责人可提交，只有任务发布者可验收。验收通过或打回时提供 submissionId。",
    inputSchema: {
      ...objectSchema({ ...REVIEW, type: { enum: ["submission", ...REVIEW_TYPES] } }, ["type", "taskId", "title", "content"]),
      oneOf: [
        objectSchema(SUBMISSION, ["type", "taskId", "title", "content"]),
        objectSchema(REVIEW, ["type", "taskId", "title", "content", "submissionId"]),
      ],
    },
    validate: validateRecord,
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
  team_member_create: {
    roles: ["router"],
    description: "创建当前 Workspace 的成员并初始化未读。name 使用唯一成员名称。description 描述职责，identityPrompt 追加到成员系统提示词。",
    inputSchema: objectSchema({
      name: MEMBER_NAME,
      description: { ...NONBLANK, maxLength: DESCRIPTION_CODE_POINTS },
      identityPrompt: { type: "string", description: "最多 " + IDENTITY_TOKENS + " token。" },
    }, ["name", "description", "identityPrompt"]),
    validate: validateMemberCreate,
  },
  team_member_list: {
    roles: ["router", "member"],
    description: "列出当前 Workspace 所有成员的名称、描述和状态，包含已关闭成员。",
    inputSchema: objectSchema({}),
    validate: (input) => hasOnly(input, [])
      ? { success: true, data: { tool: "team_member_list" } }
      : invalid("team_member_list 不接受业务参数"),
  },
  team_member_close: {
    roles: ["router"],
    description: "按名称关闭当前 Workspace 中空闲或异常中断的成员。",
    inputSchema: objectSchema({ name: MEMBER_NAME }, ["name"]),
    validate: (input) => hasOnly(input, ["name"]) && memberName(input.name)
      ? { success: true, data: { tool: "team_member_close", name: input.name.trim() } }
      : invalid("team_member_close 需要有效的成员 name"),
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
  if (role === "router") return name !== "tool_search" && !name.startsWith("terminal_") && !name.startsWith("mcp_")
  return role !== "member" || !name.startsWith("memory_")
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
      render,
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
    return invalid("issue_list 筛选或分页参数无效，仅查 notification 时不能指定 status")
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
  const error = "ids 需要一个非负安全整数或含 1 至 5 个非负安全整数的数组"
  if (!hasOnly(input, ["ids"])) return invalid(error)
  if (safeId(input.ids)) return { success: true, data: { tool: "issue_read", ids: [input.ids] } }
  if (!Array.isArray(input.ids) || input.ids.length < 1 || input.ids.length > DETAIL_LIMIT) return invalid(error)
  const ids: unknown[] = Array.from(input.ids)
  if (!ids.every(safeId)) return invalid(error)
  return { success: true, data: { tool: "issue_read", ids } }
}

/**
 * 校验任务或通知各自的发布字段，规范负责人和通知名称。
 * @param input 模型提供的发布参数。
 * @returns 已检查的发布请求或参数错误。
 */
function validatePublish(input: unknown): ToolArgumentValidation<TeamToolInput> {
  if (!isPlainRecord(input) || !nonblank(input.title) || !nonblank(input.content)) {
    return invalid("issue_publish 需要非空白的 title 和 content")
  }
  const text = { title: input.title, content: input.content }
  if (input.type === "task" && hasOnly(input, Object.keys(TASK_PUBLICATION)) &&
      (input.assignee === undefined || input.assignee === null || memberName(input.assignee)) &&
      (input.priority === undefined || isChoice(input.priority, TASK_PRIORITIES))) {
    return { success: true, data: {
      tool: "issue_publish", type: "task", ...text, assignee: input.assignee?.trim() ?? null, priority: input.priority ?? "normal",
    } }
  }
  if (input.type === "notification" && hasOnly(input, Object.keys(NOTIFICATION_PUBLICATION)) && Array.isArray(input.mentions)) {
    const mentions: unknown[] = Array.from(input.mentions)
    if (mentions.every(nonblank)) return { success: true, data: {
      tool: "issue_publish", type: "notification", ...text, mentions: [...new Set(mentions.map((name) => name.trim()))],
    } }
  }
  return invalid("issue_publish 需使用 task 的 assignee/priority 或 notification 的 mentions")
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
  return invalid("issue_update_task 需要有效的 taskId 和 todo 或 in_progress")
}

/**
 * 检查交付与验收各自的字段；验收必须指定关联的提交。
 * @param input 模型提供的交付或验收参数。
 * @returns 已检查的请求或参数错误。
 */
function validateRecord(input: unknown): ToolArgumentValidation<TeamToolInput> {
  if (!isPlainRecord(input) || !safeId(input.taskId) || !nonblank(input.title) || !nonblank(input.content)) {
    return invalid("issue_record 需要有效的 taskId 和非空白的 title、content")
  }
  const record = { tool: "issue_record" as const, taskId: input.taskId, title: input.title, content: input.content }
  if (input.type === "submission" && hasOnly(input, Object.keys(SUBMISSION))) {
    return { success: true, data: { ...record, type: input.type } }
  }
  if (isChoice(input.type, REVIEW_TYPES) && hasOnly(input, Object.keys(REVIEW)) && safeId(input.submissionId)) {
    return { success: true, data: { ...record, type: input.type, submissionId: input.submissionId } }
  }
  return invalid("issue_record 类型须为 submission、rejection 或 acceptance。仅验收需要 submissionId")
}

/**
 * 检查 Router 的改派或直接状态变更，两种操作互斥。
 * @param input 模型提供的管理参数。
 * @returns 已检查的请求或参数错误。
 */
function validateManage(input: unknown): ToolArgumentValidation<TeamToolInput> {
  if (isPlainRecord(input) && safeId(input.taskId)) {
    if (input.action === "reassign" && hasOnly(input, Object.keys(REASSIGN)) &&
        (input.assignee === null || memberName(input.assignee))) {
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
  return invalid("issue_manage_task 需要有效的 taskId，改派须指定 assignee，set_status 仅支持 todo 或 closed")
}

/**
 * 检查成员名称、职责描述和身份提示词类型。
 * @param input 模型提供的成员信息。
 * @returns 已检查的创建请求或参数错误。
 */
function validateMemberCreate(input: unknown): ToolArgumentValidation<TeamToolInput> {
  if (!hasOnly(input, ["name", "description", "identityPrompt"]) || !memberName(input.name) ||
      !nonblank(input.description) || typeof input.identityPrompt !== "string") {
    return invalid("team_member_create 需要有效的成员 name、非空白 description 和字符串 identityPrompt")
  }
  if (Array.from(input.description).length > DESCRIPTION_CODE_POINTS) {
    return invalid("description 不能超过 " + DESCRIPTION_CODE_POINTS + " 个 Unicode 码点")
  }
  return { success: true, data: {
    tool: "team_member_create", name: input.name.trim(), description: input.description, identityPrompt: input.identityPrompt,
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
  if (input.tool === "issue_publish" || input.tool === "issue_record") {
    budgets.push(["title", input.title, TITLE_TOKENS], ["content", input.content, CONTENT_TOKENS])
  }
  if (input.tool === "team_member_create") budgets.push(["identityPrompt", input.identityPrompt, IDENTITY_TOKENS])
  for (const [field, text, limit] of budgets) {
    if (port.estimateTokens(text) > limit) return invalid(field + " 不能超过 " + limit + " token").error
  }
  return port.execute(input, context.signal)
}

/**
 * 转换宿主数据或 AppError 为统一工具结果。
 * @param output 端口输出、参数错误或执行异常。
 * @returns 带模型可读文本的结果。
 */
function render(output: TeamToolOutput | AppError): ToolResult {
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
 * 检查目标名称能否命名一个成员。Router 是保留名。
 * @param input 待验证的名称。
 * @returns 是否为非空白的非保留名称。
 */
function memberName(input: unknown): input is string {
  return nonblank(input) && input.trim() !== "Router"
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
