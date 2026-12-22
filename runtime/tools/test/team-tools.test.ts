import assert from "node:assert/strict"
import { estimateLocalTokens } from "../../../src/main/token-estimator.ts"
import { registerTeamTools, teamAllowsTool } from "../src/team/index.ts"
import type { TeamIssueDetail, TeamToolInput, TeamToolName, TeamToolOutput } from "../src/team/types.ts"
import { createExecuteToolCall } from "../src/tool-executor.ts"
import { RenderRegistry, ToolRegistry } from "../src/tool-registry.ts"
import type { ToolCallContext, ToolResult } from "../src/types.ts"

const issueText = { title: "检查结果", content: "正文" }
const member = { action: "create", name: "执行成员", description: "检查结果", identityPrompt: "优先验证边界。" }
const preview = "🙂".repeat(50) + "…"
const publicIssue: TeamIssueDetail = {
  id: 0, type: "notification", ...issueText, author: "Router", createdAt: 3, mentions: [],
}
const task: TeamIssueDetail = {
  id: 1, type: "task", ...issueText, author: "Router", createdAt: 3, status: "todo", priority: "high",
  assignee: null, updatedAt: 3, rejectionCount: 0, latestSubmissionId: null, activeSubmissionId: null,
}

/**
 * 模拟已绑定的宿主。只提供工具所需的结果和错误。
 * @param input 已校验的工具请求。
 * @returns 查询数据、写入结果或可公开错误。
 */
function fakeResult(input: TeamToolInput): TeamToolOutput {
  switch (input.tool) {
    case "issue_list":
      if (input.offset > 0) return { error: { source: "tool", code: "TEAM_PAGE_OUT_OF_RANGE", message: "超出末页" } }
      if (input.publisher === "无人") return { data: { issues: [], page: 0, totalPages: 0 } }
      return { data: {
        issues: [
          { id: 1, type: "task", title: "验证进度", author: "Router", createdAt: 3, status: "todo", priority: "high", assignee: null, preview },
          { id: 0, type: "notification", title: "联调安排", author: "Router", createdAt: 3, mentions: [], preview: "明天联调" },
        ],
        page: 1,
        totalPages: 1,
      } }
    case "issue_read":
      return { data: { details: input.ids.map((id) => {
        if (id === 0) return { id, issue: publicIssue }
        if (id === 1) return { id, issue: task }
        return { id, error: "Issue 不可读取" }
      }) } }
    case "issue_create":
      return { data: { id: 0 } }
    case "issue_update_task":
      return { data: { id: input.taskId, status: input.status } }
    case "issue_manage_task":
      return { data: { id: input.taskId, status: input.action === "reassign" ? "todo" : input.status } }
    case "team_member_list": {
      const storedMembers = [{ ...member, sessionId: "session-secret", status: "closed" as const }]
      return { data: { members: storedMembers } }
    }
    case "team_member_manage":
      if (input.action === "create") return { data: { name: input.name, status: "idle" } }
      if (input.name === "忙中成员") return {
        error: { source: "storage", code: "TEAM_MEMBER_BUSY", message: "成员忙中", details: { sessionId: "session-secret" } },
      }
      return { data: { name: input.name, status: "closed" } }
  }
}

/**
 * 提取真执行入口返回的首个模型文本块。
 * @param result 工具调用结果。
 * @returns 模型可见文本。
 * @throws AssertionError 工具没有返回文本。
 */
function modelText(result: ToolResult): string {
  const content = result.content[0]
  assert.ok(content?.type === "text")
  return content.text
}

/** 经真实注册表和执行入口验证 Team 的模型契约与端口调用边界。 */
async function main(): Promise<void> {
  const tools = new ToolRegistry()
  const renders = new RenderRegistry()
  registerTeamTools(tools, renders)
  const run = createExecuteToolCall(tools, renders)
  const signal = new AbortController().signal
  const calls: TeamToolInput[] = []
  const estimates: string[] = []
  const router: ToolCallContext = {
    signal, turn: 1, step: 1, blockId: "block", toolCallId: "call",
    teamRuntime: {
      role: "router",
      estimateTokens: (text) => {
        estimates.push(text)
        return estimateLocalTokens(text)
      },
      execute: async (input, receivedSignal) => {
        assert.equal(receivedSignal, signal)
        calls.push(input)
        return fakeResult(input)
      },
    },
  }
  const worker: ToolCallContext = { ...router, teamRuntime: { ...router.teamRuntime!, role: "member" } }
  const ordinary: ToolCallContext = { ...router, teamRuntime: undefined }

  const common = ["issue_list", "issue_read", "issue_create", "team_member_list"]
  const routerOnly = ["issue_manage_task", "team_member_manage"]
  const workerOnly = ["issue_update_task"]
  const publicTools = [...common, ...routerOnly, ...workerOnly]
  assert.deepEqual(tools.listDefinitions().map(({ name }) => name).sort(), [...publicTools].sort())
  for (const name of publicTools) {
    const schema = tools.get(name)?.definition.inputSchema
    assert.equal(schema?.type, "object")
    assert.equal(schema?.additionalProperties, false)
    assert.ok(renders.get(name))
    assert.equal(teamAllowsTool(name), false)
    assert.equal(teamAllowsTool(name, "router"), [...common, ...routerOnly].includes(name))
    assert.equal(teamAllowsTool(name, "member"), [...common, ...workerOnly].includes(name))
  }
  const readSchema = tools.get("issue_read")?.definition.inputSchema
  const idSchema = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER }
  assert.deepEqual(readSchema?.properties, {
    ids: { oneOf: [idSchema, { type: "array", items: idSchema, minItems: 1, maxItems: 5 }] },
  })
  for (const name of ["issue_create", "team_member_manage", "issue_manage_task"]) {
    const variants = tools.get(name)?.definition.inputSchema.oneOf
    assert.ok(Array.isArray(variants) && variants.length === (name === "issue_create" ? 4 : 2))
    assert.ok(variants.every((variant) => variant.additionalProperties === false))
  }
  for (const name of ["blackboard", "communication", "issue_publish", "issue_record", "team_member_create", "team_member_close"]) assert.equal(tools.get(name), undefined)
  for (const name of ["tool_search"]) {
    assert.equal(teamAllowsTool(name, "router"), false)
    assert.equal(teamAllowsTool(name, "member"), true)
  }
  assert.equal(teamAllowsTool("read", "member"), true)
  assert.equal(teamAllowsTool("write", "member"), true)
  assert.equal(teamAllowsTool("shell_input", "router"), true)
  assert.equal(teamAllowsTool("shell", "router"), true)

  const listResult = await run("issue_list", {}, router)
  assert.deepEqual(calls.at(-1), {
    tool: "issue_list", direction: "desc", offset: 0, publisher: undefined, related: undefined, status: undefined, type: undefined,
  })
  assert.equal(modelText(listResult), [
    "#1 [任务] [待办] [高] 验证进度\n发布者：Router · 负责人：未指定\n预览：" + preview,
    "#0 [通知] 联调安排\n发布者：Router · 接收范围：全体成员\n预览：明天联调",
    "1/1",
  ].join("\n\n"))
  await run("issue_list", { publisher: " Router ", related: " 执行成员 ", status: "pending_review", direction: "asc" }, worker)
  assert.deepEqual(calls.at(-1), {
    tool: "issue_list", direction: "asc", offset: 0, publisher: "Router", related: "执行成员", status: "pending_review", type: undefined,
  })
  assert.equal(modelText(await run("issue_list", { publisher: "无人" }, worker)), "0/0")
  const badPage = await run("issue_list", { offset: 1 }, router)
  assert.equal(badPage.status, "error")
  assert.equal(modelText(badPage), "TEAM_PAGE_OUT_OF_RANGE: 超出末页")
  assert.deepEqual(JSON.parse(modelText(await run("issue_read", { ids: 0 }, router))), { details: [{ id: 0, issue: publicIssue }] })
  const batch = [9, 1, Number.MAX_SAFE_INTEGER, 0, 1]
  assert.deepEqual(JSON.parse(modelText(await run("issue_read", { ids: batch }, worker))), { details: [
    { id: 9, error: "Issue 不可读取" }, { id: 1, issue: task },
    { id: Number.MAX_SAFE_INTEGER, error: "Issue 不可读取" }, { id: 0, issue: publicIssue }, { id: 1, issue: task },
  ] })
  assert.deepEqual(calls.at(-1), { tool: "issue_read", ids: batch })

  assert.equal(modelText(await run("issue_create", { type: "task", ...issueText }, router)), '{"id":0}')
  assert.deepEqual(calls.at(-1), { tool: "issue_create", type: "task", assignee: null, priority: "normal", ...issueText })
  await run("issue_create", { type: "task", assignee: " 执行成员 ", priority: "low", ...issueText }, worker)
  assert.deepEqual(calls.at(-1), { tool: "issue_create", type: "task", assignee: "执行成员", priority: "low", ...issueText })
  await run("issue_create", { type: "notification", mentions: ["Router", " 执行成员 ", " Router "], ...issueText }, worker)
  assert.deepEqual(calls.at(-1), { tool: "issue_create", type: "notification", mentions: ["Router", "执行成员"], ...issueText })
  await run("issue_create", { type: "notification", mentions: [], ...issueText }, router)
  assert.deepEqual(calls.at(-1), { tool: "issue_create", type: "notification", mentions: [], ...issueText })
  assert.equal(modelText(await run("issue_update_task", { taskId: 0, status: "in_progress" }, worker)), '{"id":0,"status":"in_progress"}')
  assert.equal(modelText(await run("issue_update_task", { taskId: 0, status: "todo" }, worker)), '{"id":0,"status":"todo"}')
  for (const input of [
    { type: "submission", taskId: 0, ...issueText },
    { type: "rejection", taskId: 0, submissionId: 1, ...issueText },
    { type: "acceptance", taskId: 0, submissionId: 2, ...issueText },
  ]) {
    assert.equal(modelText(await run("issue_create", input, input.type === "submission" ? worker : router)), '{"id":0}')
    assert.deepEqual(calls.at(-1), { tool: "issue_create", ...input })
  }
  assert.equal(modelText(await run("issue_manage_task", { action: "reassign", taskId: 0, assignee: null }, router)), '{"id":0,"status":"todo"}')
  assert.equal(modelText(await run("issue_manage_task", { action: "set_status", taskId: 0, status: "closed" }, router)), '{"id":0,"status":"closed"}')
  assert.equal(modelText(await run("team_member_manage", member, router)), '{"name":"执行成员","status":"idle"}')
  assert.equal(modelText(await run("team_member_manage", { action: "close", name: " 执行成员 " }, router)), '{"name":"执行成员","status":"closed"}')
  assert.equal(modelText(await run("team_member_list", {}, worker)), '{"members":[{"name":"执行成员","description":"检查结果","status":"closed"}]}')
  const busy = await run("team_member_manage", { action: "close", name: "忙中成员" }, router)
  assert.equal(busy.status, "error")
  assert.equal(modelText(busy), "TEAM_MEMBER_BUSY: 成员忙中")

  const validArgs: [TeamToolName, object][] = [
    ["issue_list", {}], ["issue_read", { ids: 0 }],
    ["issue_create", { type: "task", ...issueText }],
    ["issue_create", { type: "notification", mentions: [], ...issueText }],
    ["issue_create", { type: "submission", taskId: 0, ...issueText }],
    ["issue_create", { type: "acceptance", taskId: 0, submissionId: 1, ...issueText }],
    ["issue_create", { type: "rejection", taskId: 0, submissionId: 1, ...issueText }],
    ["issue_update_task", { taskId: 0, status: "in_progress" }],
    ["issue_manage_task", { action: "reassign", taskId: 0, assignee: null }],
    ["team_member_manage", member], ["team_member_manage", { action: "close", name: "执行成员" }],
    ["team_member_list", {}],
  ]
  const beforeRejections = calls.length
  const beforeEstimates = estimates.length
  assert.match(modelText(await run("issue_create", { ...issueText, type: "submission" }, router)),
    /required property 'taskId'/)
  assert.match(modelText(await run("issue_create", { ...issueText, type: "submission", taskId: 0, mentions: [] }, router)),
    /Unknown argument .*mentions/)
  for (const [name, args] of validArgs) {
    for (const context of [ordinary, router, worker]) {
      if (teamAllowsTool(name, context.teamRuntime?.role)) continue
      const result = await run(name, args, context)
      assert.equal(result.status, "error", name)
      assert.match(modelText(result), /^TEAM_TOOL_FORBIDDEN:/)
    }
    for (const field of ["author", "authorId", "workspaceId", "recipient", "recipientId", "role"]) {
      const context = name === "issue_update_task" ? worker : router
      assert.match(modelText(await run(name, { ...args, [field]: "伪造身份" }, context)), /^INVALID_TOOL_ARGUMENTS:/, name)
    }
  }
  const malformed: [TeamToolName, unknown][] = [
    ["issue_create", { ...issueText, type: "task", taskId: 0 }],
    ["issue_create", { ...issueText, type: "notification", mentions: [], submissionId: 1 }],
    ["issue_create", { ...issueText, type: "submission", taskId: 0, mentions: [] }],
    ["issue_create", { ...issueText, type: "acceptance", taskId: 0, submissionId: 1, assignee: null }],
    ["issue_create", { ...issueText, type: "submission" }],
    ["issue_create", { ...issueText, type: "unknown" }],
    ["team_member_manage", { name: member.name }],
    ["team_member_manage", { ...member, action: "close" }],
    ["team_member_manage", { ...member, action: "unknown" }],
    ["team_member_manage", { action: "create", name: member.name }],
    ["issue_list", { type: "notification", status: "todo" }], ["issue_list", { type: "submission" }],
    ["issue_list", { offset: -1 }], ["issue_list", { direction: "sideways" }], ["issue_list", { related: " " }],
    ["issue_read", { ids: [] }], ["issue_read", { ids: [0, 1, 2, 3, 4, 5] }], ["issue_read", { ids: [0, , 2] }],
    ["issue_read", { ids: "#0" }], ["issue_read", { ids: Number.MAX_SAFE_INTEGER + 1 }], ["issue_read", { ids: -1 }],
    ["issue_read", { ids: 0.5 }],
    ["issue_create", { type: "task", priority: null, ...issueText }],
    ["issue_create", { type: "task", assignee: "Router", ...issueText }],
    ["issue_create", { type: "task", mentions: [], ...issueText }],
    ["issue_create", { type: "notification", ...issueText }],
    ["issue_create", { type: "notification", mentions: ["Router", 1], ...issueText }],
    ["issue_create", { type: "notification", mentions: [], assignee: null, ...issueText }],
    ["issue_create", { type: "task", ...issueText, content: " " }],
    ["issue_update_task", { taskId: 0, status: "pending_review" }],
    ["issue_create", { type: "acceptance", taskId: 0, ...issueText }],
    ["issue_create", { type: "submission", taskId: 0, submissionId: 1, ...issueText }],
    ["issue_create", { type: "rejection", taskId: 0, submissionId: -1, ...issueText }],
    ["issue_manage_task", { action: "reassign", taskId: 0 }],
    ["issue_manage_task", { action: "reassign", taskId: 0, assignee: "Router" }],
    ["issue_manage_task", { action: "set_status", taskId: 0, status: "in_progress" }],
    ["issue_manage_task", { action: "set_status", taskId: 0, status: "todo", assignee: null }],
    ["team_member_manage", { ...member, name: " Router " }],
    ...["router", "ROUTER", "a/b", "a\\b", "a:b", "a*b", "a?b", 'a"b', "a<b",
      "a>b", "a|b", ".", "..", "dev. ", "a\u0000b", "a\u007fb"].map<[TeamToolName, unknown]>((name) =>
      ["team_member_manage", { ...member, name }]),
    ["team_member_manage", { ...member, description: "\t " }],
    ["team_member_manage", { ...member, description: "🙂".repeat(51) }],
    ["team_member_manage", { ...member, identityPrompt: null }],
    ["team_member_list", null], ["team_member_manage", { action: "close", name: "Router" }],
  ]
  for (const [name, args] of malformed) {
    assert.match(modelText(await run(name, args, name === "issue_update_task" ? worker : router)), /^INVALID_TOOL_ARGUMENTS:/, name)
  }
  assert.equal(calls.length, beforeRejections)
  assert.equal(estimates.length, beforeEstimates)
  const cancelled = AbortSignal.abort()
  assert.match(modelText(await run("issue_create", { type: "task", ...issueText }, { ...router, signal: cancelled })), /^CANCELLED:/)
  assert.equal(calls.length, beforeRejections)
  assert.equal(estimates.length, beforeEstimates)

  const issueWrites = [
    ["issue_create", { type: "task" }],
    ["issue_create", { type: "notification", mentions: [] }],
    ["issue_create", { type: "submission", taskId: 0 }],
    ["issue_create", { type: "rejection", taskId: 0, submissionId: 1 }],
    ["issue_create", { type: "acceptance", taskId: 0, submissionId: 1 }],
  ] as const
  for (const [name, fields] of issueWrites) {
    const context = fields.type === "submission" ? worker : router
    const exact = { ...fields, title: "🙂".repeat(256), content: "🙂".repeat(16384) }
    assert.equal(estimateLocalTokens(exact.title), 128)
    assert.equal(estimateLocalTokens(exact.content), 8192)
    assert.equal((await run(name, exact, context)).status, "success")
    assert.deepEqual(estimates.slice(-2), [exact.title, exact.content])
    assert.equal((await run(name, { ...exact, title: exact.title.slice(4), content: exact.content.slice(4) }, context)).status, "success")
    const beforeOverflow = calls.length
    assert.match(modelText(await run(name, { ...exact, title: exact.title + "🙂" }, context)), /title.*128 token/)
    assert.match(modelText(await run(name, { ...exact, content: exact.content + "🙂" }, context)), /content.*8192 token/)
    assert.equal(calls.length, beforeOverflow)
  }
  const maxMember = { ...member, description: "🙂".repeat(50), identityPrompt: "🙂".repeat(4096) }
  assert.equal(estimateLocalTokens(maxMember.identityPrompt), 2048)
  assert.equal((await run("team_member_manage", maxMember, router)).status, "success")
  assert.equal(estimates.at(-1), maxMember.identityPrompt)
  assert.equal((await run("team_member_manage", { ...maxMember, identityPrompt: maxMember.identityPrompt.slice(4) }, router)).status, "success")
  const beforeMemberOverflow = calls.length
  assert.match(modelText(await run("team_member_manage", { ...maxMember, identityPrompt: maxMember.identityPrompt + "🙂" }, router)), /identityPrompt.*2048 token/)
  assert.match(modelText(await run("team_member_manage", { ...maxMember, description: maxMember.description + "🙂" }, router)), /description.*50/)
  assert.equal(calls.length, beforeMemberOverflow)
  console.log("team-tools.test.ts: 7 个工具、角色、参数与文本预算边界通过")
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
