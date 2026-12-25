import assert from "node:assert/strict"
import { mock } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import Anthropic from "@anthropic-ai/sdk"
import OpenAI from "openai"
import { createModelAdapter } from "../../model/src/gateway/adapter.ts"
import type { ModelAdapter, ModelRef, ModelStreamEvent } from "../../model/src/types.ts"
import type { AssistantBlockEndEvent, StepStartEvent, ToolResultEvent, UserMessageEvent } from "../../session/src/events.ts"
import { requestMessages } from "../../model/test/helpers.ts"
import { reviewToolCall } from "../src/tool-approval.ts"

const MODEL: ModelRef = { providerId: "p", protocol: "responses", modelId: "m", name: "Model", reasoningLevel: "high" }
const CONTEXT = { turn: 2, step: 2, signal: new AbortController().signal }
const CANDIDATE = { toolName: "read", arguments: { path: "note.txt" }, reason: "文件路径需要授权" }
const WORKSPACE = process.cwd()
const STEP: StepStartEvent = {
  type: "step/start", turn: 2, step: 2, seq: 20, eventId: "step-start",
  sessionId: "router", createdAt: "2026-12-11T00:00:00.000Z",
}
const APPROVE = '{"riskLevel":"medium","approved":true,"reason":"明确授权"}'
const DENY = '{"riskLevel":"high","approved":false}'

/** @param text 模型输出。 @returns 带思考块及完整文本的事件序列。 */
function* response(text: string): Generator<ModelStreamEvent> {
  yield { type: "block_start", index: 0, blockType: "thinking" }
  yield { type: "block_end", index: 0, block: { type: "thinking", text: "ignored" } }
  yield { type: "block_start", index: 1, blockType: "text" }
  yield { type: "block_end", index: 1, block: { type: "text", text } }
  yield { type: "stream_end", completion: "finished" }
}

/** 验证审核输入、严格校验、重试次数及快照复用。 */
async function testDecisions(): Promise<void> {
  const requests: Parameters<ModelAdapter["stream"]>[] = []
  const outputs: string[] = []
  let snapshots = 0
  const adapter: ModelAdapter = {
    reasoningLevels: ["low", "OFF", "minimal"],
    stream: async function* (...args) {
      requests.push(args)
      const output = outputs.shift()
      assert.ok(output !== undefined)
      if (output === "transport-error") throw new Error("transport failed")
      if (output === "unexpected-tool") yield { type: "block_start", index: 0, blockType: "tool_call" }
      else if (output === "unfinished") yield { type: "stream_end", completion: "incomplete" }
      else yield* response(output)
    },
  }
  const review = () => reviewToolCall(adapter, MODEL, CONTEXT, CANDIDATE, WORKSPACE, async () => { snapshots++; return [STEP] })
  outputs.push("unexpected-tool", "unfinished", APPROVE)
  assert.equal(await review(), "approved")
  assert.equal(snapshots, 1)
  assert.equal(requests.length, 3)
  const [request, signal, options] = requests[0]
  assert.deepEqual(request.model, { ...MODEL, reasoningLevel: "OFF" })
  assert.equal(MODEL.reasoningLevel, "high")
  assert.notEqual(signal, CONTEXT.signal)
  assert.deepEqual(request.tools, [])
  assert.equal(request.toolChoice, "none")
  assert.equal(options?.retry, false)
  assert.ok(options.timeoutMs! > 0 && options.timeoutMs! <= 30_000)
  assert.ok(requests.every(([current, currentSignal]) => current === request && currentSignal === signal))
  const [system, user] = requestMessages(request)
  assert.match(String(system.content), /current user message and any earlier user instructions that still apply/)
  assert.match(String(system.content), /explicit user authorization that covers their material effects/)
  assert.match(String(system.content), /Insufficient information alone does not make the call high risk/)
  assert.match(String(system.content), /The reason field must explain the basis for the decision/)
  assert.deepEqual(JSON.parse(String(user.content)), { workspacePath: WORKSPACE, candidate: CANDIDATE })

  const userEvent: UserMessageEvent = {
    type: "user/message", turn: 2, seq: 1, eventId: "event-user", sessionId: "router",
    createdAt: "2026-12-11T00:00:00.000Z",
    message: { id: "message-user", role: "user", content: [{ type: "text", text: "真实用户请求" }] },
  }
  const notification: UserMessageEvent = {
    ...userEvent, seq: 2, eventId: "event-issue", origin: "team_issue",
    message: { id: "message-issue", role: "user", content: [{ type: "text", text: "协作通知" }] },
  }
  requests.length = 0
  outputs.push(DENY)
  assert.equal(await reviewToolCall(adapter, MODEL, CONTEXT, CANDIDATE, WORKSPACE, async () => [userEvent, notification, STEP]), "denied")
  const [routerSystem, ...routerMessages] = requestMessages(requests[0][0])
  assert.equal(routerSystem.content, system.content)
  assert.deepEqual(routerMessages.slice(0, -1).map(({ content }) => JSON.parse(String(content))), [
    { type: "current_user_message", content: userEvent.message.content },
    { type: "team_context", content: notification.message.content },
  ])
  requests.length = 0
  assert.equal(await reviewToolCall(adapter, MODEL, CONTEXT, CANDIDATE, WORKSPACE, async () => [
    { ...userEvent, turn: 1 }, notification, STEP,
  ]), "denied")
  assert.equal(requests.length, 0, "过往用户消息不能成为本轮纯通知的新增授权")
  assert.equal(await reviewToolCall(adapter, MODEL, CONTEXT, CANDIDATE, WORKSPACE, async () => [
    { ...userEvent, turn: 1 }, { ...notification, origin: "tool_result" }, STEP,
  ]), "denied")
  assert.equal(requests.length, 0, "后台工具退出不能代替用户授权")
  outputs.push('{"riskLevel":"low","approved":true}')
  assert.equal(await reviewToolCall(adapter, MODEL, CONTEXT, CANDIDATE, WORKSPACE, async () => [notification, STEP], true), "approved")
  assert.equal(requests.length, 1, "成员仍可按协作任务范围审核低风险调用")
  const [memberSystem] = requestMessages(requests[0][0])
  assert.match(String(memberSystem.content), /Issue notifications labeled team_context/)
  assert.match(String(memberSystem.content), /^- medium: .*Never approve these operations automatically\.$/m)
  assert.match(String(memberSystem.content), /The reason field must explain the basis for the decision/)

  requests.length = 0
  const historicalUsers = [1, 2, 3].map((index): UserMessageEvent => ({
    ...userEvent, turn: 1, seq: index, eventId: "user-" + index,
    message: { id: "message-" + index, role: "user", content: [{ type: "text", text: "user-" + index }] },
  }))
  const calls = Array.from({ length: 7 }, (_, index): AssistantBlockEndEvent => ({
    ...STEP, type: "assistant/block_end", step: index < 6 ? 1 : 2, seq: index < 6 ? index + 4 : 21,
    eventId: "call-" + index, blockId: "block-" + index, index,
    block: { type: "tool_call", toolCallId: "call-" + index, name: "read", arguments: { path: index + ".txt" } },
  }))
  const currentUser = { ...userEvent, seq: 9 }
  const question: AssistantBlockEndEvent = {
    ...calls[5], seq: 10,
    block: { type: "tool_call", toolCallId: "call-5", name: "ask_user", arguments: { question: "选哪项？" } },
  }
  const unanswered: AssistantBlockEndEvent = {
    ...calls[4],
    block: { type: "tool_call", toolCallId: "call-4", name: "ask_user", arguments: { question: "还需要什么？" } },
  }
  const answer: ToolResultEvent = {
    ...STEP, type: "tool/result", step: 1, seq: 12, eventId: "answer",
    toolCallEventId: question.eventId, toolCallId: "call-5", blockId: question.blockId,
    result: { status: "success", content: [{ type: "text", text: '{"status":"answered","selected":["A"]}' }] },
  }
  const ordinaryResult: ToolResultEvent = {
    ...answer, seq: 11, eventId: "read-result",
    toolCallEventId: calls[3].eventId, toolCallId: "call-3", blockId: calls[3].blockId,
  }
  const lateAnswer: ToolResultEvent = {
    ...answer, seq: 22, eventId: "late-answer",
    toolCallEventId: unanswered.eventId, toolCallId: "call-4", blockId: unanswered.blockId,
  }
  const permission = { scope: "persistent" as const, details: { path: "note.txt" } }
  outputs.push(DENY)
  assert.equal(await reviewToolCall(adapter, MODEL, CONTEXT, { ...CANDIDATE, permission }, WORKSPACE, async () => [
    ...historicalUsers, ...calls.slice(0, 4), unanswered, currentUser, question, ordinaryResult, answer, STEP, calls[6], lateAnswer,
  ]), "denied")
  const historyRequest = requestMessages(requests[0][0])
  assert.ok(historyRequest.slice(1).every(({ role }) => role === "user"))
  assert.deepEqual(historyRequest.slice(1).map(({ content }) => JSON.parse(String(content))), [
    ...historicalUsers.slice(1).map(({ message }) => ({ type: "historical_user_message", content: message.content })),
    ...calls.slice(1, 4).map(({ block }) => ({ type: "historical_tool_call", call: block })),
    { type: "historical_tool_call", call: unanswered.block },
    { type: "current_user_message", content: currentUser.message.content },
    { type: "historical_tool_call", call: question.block, result: answer.result },
    { workspacePath: WORKSPACE, candidate: { ...CANDIDATE, permission } },
  ])
  requests.length = 0
  assert.equal(await reviewToolCall(adapter, MODEL, CONTEXT, CANDIDATE, WORKSPACE, async () => []), "denied")
  assert.equal(requests.length, 0)

  requests.length = 0
  outputs.push(DENY)
  assert.equal(await review(), "denied")
  assert.equal(requests.length, 1)
  const reviewMember = () => reviewToolCall(adapter, MODEL, CONTEXT, CANDIDATE, WORKSPACE, async () => [STEP], true)
  for (const riskLevel of ["low", "medium", "high"]) {
    requests.length = 0
    outputs.push(JSON.stringify({ riskLevel, approved: true }))
    assert.equal(await reviewMember(), riskLevel === "low" ? "approved" : "denied")
    assert.equal(requests.length, 1)
  }
  requests.length = 0
  outputs.push("invalid", "invalid", "invalid")
  assert.equal(await reviewMember(), "denied")
  assert.equal(requests.length, 3)
  for (const invalid of [
    "invalid json", `\`\`\`json\n${APPROVE}\n\`\`\``, APPROVE + "extra",
    '{"riskLevel":"high","approved":true}', '{"riskLevel":"low","approved":"true"}',
    '{"riskLevel":"unknown","approved":true}', '{"approved":true}', '{"riskLevel":"low"}',
    '{"riskLevel":"low","approved":true,"reason":" "}', '{"riskLevel":"low","approved":true,"reason":null}',
    '{"riskLevel":"low","approved":true,"extra":"x"}', "[]", "null",
  ]) {
    requests.length = 0
    outputs.push(invalid, invalid, invalid)
    assert.equal(await review(), "denied", invalid)
    assert.equal(requests.length, 3, invalid)
  }
  requests.length = 0
  outputs.push("transport-error")
  assert.equal(await review(), "denied")
  assert.equal(requests.length, 1)
}

/** 验证共享期限、无视取消的流、迟到结果及停止的优先级。 */
async function testCancellation(): Promise<void> {
  const timeout = AbortSignal.timeout
  const shortened = mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, 30_000)
    return timeout(20)
  })
  const signals: AbortSignal[] = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const stop = new AbortController()
  const adapter: ModelAdapter = {
    stream: async function* (_request, signal) {
      signals.push(signal)
      if (signals.length === 1) { yield* response("invalid"); return }
      await gate
      yield* response(APPROVE)
    },
  }
  const keepAlive = delay(30)
  try {
    assert.equal(await reviewToolCall(adapter, MODEL, CONTEXT, CANDIDATE, WORKSPACE, async () => [STEP]), "denied")
    assert.equal(signals.length, 2)
    assert.equal(signals[0], signals[1])
    assert.equal(signals[1].aborted, true)
    const pending = reviewToolCall(adapter, MODEL, { ...CONTEXT, signal: stop.signal }, CANDIDATE, WORKSPACE, async () => [STEP])
    await Promise.resolve()
    stop.abort()
    assert.equal(await pending, "cancelled")
    assert.equal(signals.at(-1)?.aborted, true)
    assert.equal(shortened.mock.callCount(), 2)
    release()
    await keepAlive
    assert.equal(signals.length, 3, "迟到结果不能触发后续尝试")
  } finally {
    release()
    shortened.mock.restore()
  }
}

/** 验证真实 Adapter 向三种 SDK 禁用工具，并在可重试错误时只发一次请求。 */
async function testProtocols(): Promise<void> {
  for (const [protocol, resource] of [
    ["chat_completions", OpenAI.Chat.Completions.prototype],
    ["responses", OpenAI.Responses.prototype],
    ["anthropic_messages", Anthropic.Messages.prototype],
  ] as const) {
    const sdk = mock.method(resource as { create(body: unknown, options: unknown): unknown }, "create", () => {
      throw Object.assign(new Error("unavailable"), { status: 503 })
    })
    try {
      const model = { ...MODEL, protocol }
      const adapter = createModelAdapter({
        ...model, contextWindow: 100_000, maxOutputTokens: 2048, supportsReasoning: false,
        reasoningLevels: [], reasoningField: { path: ["reasoning"] },
      }, { apiKey: "test-key" })
      assert.equal(await reviewToolCall(adapter, model, CONTEXT, CANDIDATE, WORKSPACE, async () => [STEP]), "denied")
      assert.equal(sdk.mock.callCount(), 1, protocol)
      const body = sdk.mock.calls[0].arguments[0] as { tools?: unknown[]; tool_choice?: unknown }
      assert.equal(body.tools?.length ?? 0, 0)
      assert.deepEqual(body.tool_choice, protocol === "anthropic_messages" ? { type: "none" } : "none")
    } finally {
      sdk.mock.restore()
    }
  }
}

/** 依次运行独立审核请求的离线断言。 */
async function main(): Promise<void> {
  await testDecisions()
  await testCancellation()
  await testProtocols()
  console.log("tool-approval.test.ts: 审核协议、校验重试、超时和停止通过")
}

void main().catch((error: unknown) => { console.error(error); process.exitCode = 1 })
