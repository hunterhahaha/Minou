/** 无框架断言覆盖工作区缓存与流式投影；不需要 React 或浏览器。 */
import assert from "node:assert/strict"
import { serializeComposerMessage } from "../../src/renderer/composer-message.ts"
import {
  WorkspaceSessionState,
  activeTurnStartedAt,
  buildMessageJumpItems,
  formatTurnDuration,
  formatUserMessagePreview,
  mergeSessionEvents,
  plainMarkdownPreview,
  projectSessionEvents,
  sessionKey,
  throughSeq,
  turnDurationMs,
} from "../../src/renderer/session-state.ts"
import { TeamSessionState } from "../../src/renderer/team-session-state.ts"
import type { SessionControl, SessionData } from "../../src/preload/session-api.ts"
import type { AssistantBlockStreamEvent } from "../../runtime/session/src/events.ts"
import type { SessionEvent, SessionEventInput } from "../../runtime/session/src/events.ts"
import type { ModelRef } from "../../runtime/model/src/types.ts"
const model: ModelRef = { providerId: "p", protocol: "responses", modelId: "m", name: "test", reasoningLevel: "medium" }
/**
 * @param seq 事件序号。
 * @param input 内容。
 * @param sessionId 对话。
 * @returns 测试事件。
 */
function event(seq: number, input: SessionEventInput, sessionId = "s"): SessionEvent {
  return { ...input, seq, eventId: sessionId + seq, sessionId, createdAt: "2026-09-30T00:00:00.000Z" } as SessionEvent
}
const first = event(1, { type: "turn/start", turn: 1, model })
const second = event(2, { type: "user/message", turn: 1, message: { id: "u", role: "user", content: [{ type: "text", text: "hello" }] } })
const draftStart: AssistantBlockStreamEvent = {
  type: "assistant/block_start", eventId: "draft-start", sessionId: "s", createdAt: first.createdAt,
  afterSeq: 2, streamSeq: 1, turn: 1, step: 1, blockId: "block", blockType: "text", index: 0,
}
const reset: AssistantBlockStreamEvent = {
  type: "assistant/stream_reset", eventId: "reset", sessionId: "s", createdAt: first.createdAt,
  afterSeq: 2, streamSeq: 3, turn: 1, step: 1,
}
const oldDelta: AssistantBlockStreamEvent = {
  ...draftStart, type: "assistant/block_delta", eventId: "old-delta", streamSeq: 2, delta: { type: "text", text: "discarded" },
}
const newStart = { ...draftStart, eventId: "new-start", streamSeq: 4 }
const newDelta = { ...oldDelta, eventId: "new-delta", streamSeq: 5, delta: { type: "text" as const, text: "retried" } }
const retried = mergeSessionEvents([first, second, reset, newStart, newDelta], [draftStart, oldDelta])
assert.deepEqual(retried, [first, second, reset, newStart, newDelta])
assert.match(JSON.stringify(projectSessionEvents(retried)), /retried/)
assert.doesNotMatch(JSON.stringify(projectSessionEvents(retried)), /discarded/)

const third = event(3, { type: "turn/end", turn: 1, reason: "completed" })
/**
 * @param revision 版本。
 * @param throughSeq 已取得水位。
 * @returns 控制测试值。
 */
function control(revision = 1, throughSeq = 3): SessionControl {
  return { revision, throughSeq, currentModel: model, sandboxMode: "sandbox-full-access", phase: "idle", pendingMessages: [], discardedMessages: [] }
}
/**
 * @param events 查询历史。
 * @param revision 控制版本。
 * @param sessionId 对话。
 * @returns 完整查询测试值。
 */
function data(events = [first, second, third], revision = 1, sessionId = "s"): SessionData {
  return { projectId: "default", sessionId, kind: "ordinary", events, streamEvents: [], latestSeq: events.at(-1)?.seq ?? 0,
    summary: { sessionId, name: "test", updatedAt: first.createdAt }, control: control(revision, events.at(-1)?.seq ?? 0) }
}
/**
 * @returns 缓存命中、首载合并、路由竞态、缺口和重试断言完成。
 */
async function testCache(): Promise<void> {
  let calls = 0, changed = 0
  let resolveLoad!: (data: SessionData) => void
  const state = new WorkspaceSessionState({ getSessionData: async () => {
    calls++; return new Promise<SessionData>((resolve) => { resolveLoad = resolve })
  } }, () => changed++)
  const key = sessionKey("default", "s")
  state.receive({ kind: "event", projectId: "default", sessionId: "s", event: third })
  assert.equal(state.has(key), false, "历史增量不能提前建立正式缓存")
  const loading = state.load("default", "s")
  assert.equal(state.load("default", "s"), loading, "首载请求应复用同一 Promise")
  assert.equal(state.has(key), false, "加载期间没有空条目")
  await Promise.resolve()
  state.receive({ kind: "event", projectId: "default", sessionId: "s", event: second })
  const generatedSummary = { ...data().summary, name: "生成的对话标题" }
  state.receive({ kind: "state", projectId: "default", sessionId: "s", control: control(3), summary: generatedSummary })
  resolveLoad(data([first, second], 2))
  await loading
  assert.deepEqual(state.sessionEventsByKey[key], [first, second, third])
  assert.equal(state.pendingEventsRef.has(key), false)
  assert.equal(state.view(key).control?.revision, 3, "旧查询不能覆盖较新推送")
  assert.deepEqual(state.view(key).summary, generatedSummary, "旧查询不能覆盖已推送的标题")
  await state.load("default", "s"); await state.load("default", "s")
  assert.equal(calls, 1, "切换回缓存对话不查询历史")
  const draft = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "未发送" }] }] }
  state.setDraft(key, draft)
  state.setDraft(sessionKey("project", "$new-chat"), { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "新任务" }] }] })
  assert.equal(state.draftsByKey[key], draft)
  assert.equal(serializeComposerMessage(state.draftsByKey[key]).content[0].text, "未发送")
  assert.equal(state.view(key).loading, false)
  assert.ok(changed > 0)
  const newer = new WorkspaceSessionState({ getSessionData: async () => { throw new Error("unexpected query") } }, () => {})
  newer.receive({ kind: "event", projectId: "default", sessionId: "s", sessionKind: "router", event: first })
  assert.equal(newer.view(key).kind, "router")
  await newer.load("default", "s")
  assert.equal(newer.has(key), true, "新对话从首条事件直接建缓存")

  let attempts = 0
  const retry = new WorkspaceSessionState({ getSessionData: async () => {
    if (++attempts === 1) throw new Error("offline")
    return data()
  } }, () => {})
  await assert.rejects(retry.load("default", "s"), /offline/)
  assert.equal(retry.has(key), false, "加载失败不建立条目")
  assert.equal(retry.sessionLoadsRef.size, 0)
  await retry.load("default", "s")
  assert.equal(retry.has(key), true)

  let repairCalls = 0
  const gaps = new WorkspaceSessionState({ getSessionData: async () => { repairCalls++; return data() } }, () => {})
  gaps.receive({ kind: "event", projectId: "default", sessionId: "s", event: first })
  gaps.receive({ kind: "state", projectId: "default", sessionId: "s", control: control(7) })
  assert.equal(gaps.view(key).control, undefined, "throughSeq 未补齐时不能应用控制")
  await gaps.load("default", "s", true)
  assert.equal(repairCalls, 1)
  assert.equal(gaps.view(key).control?.revision, 7)
  assert.equal(throughSeq(gaps.sessionEventsByKey[key]), 3)
  const cross = new WorkspaceSessionState({ getSessionData: async (_project, id) => data(id === "a" ? [] : [first], 1, id) }, () => {})
  await Promise.all([cross.load("default", "a"), cross.load("default", "b")])
  assert.deepEqual(cross.sessionEventsByKey[sessionKey("default", "a")], [])
  assert.equal(cross.sessionEventsByKey[sessionKey("default", "b")].length, 1)
  cross.receive({ kind: "error", projectId: "default", sessionId: "a", stage: "index", error: { source: "runtime", code: "INDEX", message: "索引失败" } })
  assert.equal(cross.view(sessionKey("default", "a")).operationError, "索引失败")
}
/** 订阅与快照交错、后台更新、快速关闭重开及失败重试。 */
async function testMemberCache(): Promise<void> {
  const flush = () => new Promise<void>((done) => setImmediate(done))
  const target = { projectId: "default", routerId: "router", sessionId: "s", name: "审阅" }
  const key = sessionKey(target.projectId, target.sessionId)
  const calls: string[] = []
  let rejectSubscription = true
  let resolveHistory!: (snapshot: SessionData) => void
  const state = new TeamSessionState({
    subscribeTeamSession: async () => {
      calls.push("subscribe")
      if (rejectSubscription) throw new Error("offline")
    },
    unsubscribeTeamSession: async () => { calls.push("unsubscribe") },
    getSessionData: async () => {
      calls.push("history")
      return new Promise((resolve) => { resolveHistory = resolve })
    },
  })
  let renders = 0
  let otherRenders = 0
  const detach = state.observe(key, () => renders++)
  state.observe(sessionKey("default", "other"), () => otherRenders++)
  state.open(target)
  await flush()
  assert.deepEqual(calls, ["subscribe"])
  assert.match(state.history.view(key).loadError ?? "", /offline/)
  rejectSubscription = false
  state.retry(target)
  await flush()
  assert.deepEqual(calls, ["subscribe", "subscribe", "history"])

  state.receive({ kind: "event", projectId: target.projectId, sessionId: target.sessionId, event: second })
  resolveHistory(data([first], 1))
  await flush()
  assert.deepEqual(state.history.sessionEventsByKey[key], [first, second])
  assert.ok(renders > 0)
  assert.equal(otherRenders, 0)
  detach()

  const before = renders
  state.receive({ kind: "event", projectId: target.projectId, sessionId: target.sessionId, event: third })
  assert.equal(renders, before)
  assert.equal(state.history.sessionEventsByKey[key].at(-1), third)
  const later = event(4, { type: "turn/start", turn: 2, model })
  state.close(target)
  state.open(target)
  state.receive({ kind: "event", projectId: target.projectId, sessionId: target.sessionId, event: later })
  assert.equal(state.history.sessionEventsByKey[key].at(-1), third, "忽略上一订阅周期迟到的更新")
  await flush()
  assert.deepEqual(calls.slice(-3), ["unsubscribe", "subscribe", "history"])
  resolveHistory(data([first, second, third, later], 2))
  await flush()
  assert.equal(state.history.sessionEventsByKey[key].at(-1), later)
  assert.equal(renders, before)
  assert.equal(otherRenders, 0)
}

/** 流式索引排序、权威替换与身份冲突。 */
function testProjection(): void {
  const stream = [
    first, second,
    event(3, { type: "assistant/block_start", turn: 1, step: 1, blockId: "b1", index: 1, blockType: "text" }),
    event(4, { type: "assistant/block_start", turn: 1, step: 1, blockId: "b0", index: 0, blockType: "thinking" }),
    event(5, { type: "assistant/block_delta", turn: 1, step: 1, blockId: "b1", delta: { type: "text", text: "正文" } }),
    event(6, { type: "assistant/block_delta", turn: 1, step: 1, blockId: "b0", delta: { type: "thinking", text: "思考" } }),
  ]
  const projected = projectSessionEvents(stream).find((item) => item.kind === "assistant")
  assert.deepEqual(projected?.kind === "assistant" ? projected.blocks : [], [{ type: "thinking", text: "思考" }, { type: "text", text: "正文" }])
  const committed = event(7, { type: "assistant/block_end", turn: 1, step: 1, blockId: "b1", index: 1, block: { type: "text", text: "完整正文" } })
  const authoritative = event(8, { type: "assistant/message", turn: 1, step: 1, model, message: { id: "a", role: "assistant" } })
  const completed = projectSessionEvents([...stream, committed, authoritative, event(9, { type: "assistant/block_delta", turn: 1, step: 1, blockId: "b1", delta: { type: "text", text: "迟到" } })])
  assert.deepEqual(completed.filter((item) => item.kind === "assistant").map((item) => item.blocks), [[{ type: "text", text: "完整正文" }]])
  assert.deepEqual(mergeSessionEvents([third, first], [second, third]), [first, second, third])
  assert.throws(() => mergeSessionEvents([first], [{ ...first, eventId: "other" }]), /身份冲突/)
}
/** 验证空思考在实时投影和持久化历史中都不产生展示项。 */
function testEmptyThinking(): void {
  const step = event(3, { type: "step/start", turn: 1, step: 1 })
  const base = { sessionId: "s", createdAt: step.createdAt, turn: 1, step: 1, afterSeq: 3 }
  const stream = [
    { ...base, type: "assistant/block_start", blockType: "thinking", blockId: "b0", index: 0, eventId: "stream-1", streamSeq: 1 },
    { ...base, type: "assistant/block_delta", blockId: "b0", delta: { type: "thinking", text: "" }, eventId: "stream-2", streamSeq: 2 },
    { ...base, type: "assistant/block_start", blockType: "text", blockId: "b1", index: 1, eventId: "stream-3", streamSeq: 3 },
    { ...base, type: "assistant/block_delta", blockId: "b0", delta: { type: "thinking", text: "思考" }, eventId: "stream-4", streamSeq: 4 },
    { ...base, type: "assistant/block_delta", blockId: "b0", delta: { type: "thinking", text: "" }, eventId: "stream-5", streamSeq: 5 },
  ] satisfies AssistantBlockStreamEvent[]
  const start = [first, second, step]
  for (const length of [1, 2]) {
    assert.deepEqual(projectSessionEvents([...start, ...stream.slice(0, length)]), projectSessionEvents(start), "开始和空增量都不产生助手行")
  }
  const pending = projectSessionEvents([...start, ...stream.slice(0, 3)]).find((item) => item.kind === "assistant")
  assert.deepEqual(pending?.blocks, [{ type: "text", text: "" }], "空正文仍可占位")
  assert.deepEqual(pending?.blockPositions, [1])
  const live = projectSessionEvents([...start, ...stream]).find((item) => item.kind === "assistant")
  assert.deepEqual(live?.blocks, [{ type: "thinking", text: "思考" }, { type: "text", text: "" }])
  assert.deepEqual(live?.blockPositions, [0, 1], "思考出现时继续使用原正文位置")

  const empty = { type: "thinking", text: "" } as const
  const blockEnd = event(4, { type: "assistant/block_end", turn: 1, step: 1, blockId: "b0", index: 0, block: empty })
  assert.deepEqual(projectSessionEvents([...start, blockEnd]), projectSessionEvents(start), "历史仅有空 block_end 时也不生成助手行")
  assert.deepEqual(projectSessionEvents([...start, stream[0], { ...stream[3], streamSeq: 2 }, blockEnd]), projectSessionEvents(start), "空 block_end 覆盖同块的实时临时文本")
  const emptyMessage = event(5, { type: "assistant/message", turn: 1, step: 1, model,
    message: { id: "empty", role: "assistant" } })
  const answer = { type: "text", text: "最终正文" } as const
  const whitespace = { type: "thinking", text: " \n" } as const
  const blocks = [empty, whitespace, answer].map((block, index) => event(6 + index, {
    type: "assistant/block_end", turn: 1, step: 2, blockId: `b${index}`, index, block,
  }))
  const message = event(9, { type: "assistant/message", turn: 1, step: 2, model,
    message: { id: "answer", role: "assistant" } })
  const end = event(10, { type: "turn/end", turn: 1, reason: "completed" })
  const history = [...start, blockEnd, emptyMessage, ...blocks, message, end]
  const snapshot = structuredClone(history)
  const turn = projectSessionEvents(history).find((item) => item.kind === "completed-turn")
  assert.deepEqual(turn?.finalAnswer, [answer])
  const process = turn?.process.filter((item) => item.kind === "assistant")
  assert.deepEqual(process?.map((item) => [item.step, item.blocks, item.blockPositions]), [[2, [whitespace], [1]]], "仅空字符串被过滤，全空 Step 不计入过程")
  assert.deepEqual(history, snapshot, "投影保留原始历史内容")
}
/** 验证完成态分组、权威最终正文、终态边界以及历史与增量投影一致性。 */
function testCompletedTurns(): void {
  const history = [
    first,
    event(2, { type: "context_update", turn: 1, source: { type: "agents_md", path: "AGENTS.md", hash: "test", fullContent: "规则" }, content: "上下文" }),
    { ...second, seq: 3, eventId: "s3" },
    event(4, { type: "assistant/block_end", turn: 1, step: 1, index: 0, blockId: "b0", block: { type: "text", text: "早期正文" } }),
    event(5, { type: "assistant/block_end", turn: 1, step: 1, index: 1, blockId: "b1", block: { type: "tool_call", toolCallId: "t1", name: "read", arguments: { path: "a.ts" } } }),
    event(6, { type: "assistant/message", turn: 1, step: 1, model, message: { id: "a1", role: "assistant" } }),
    event(7, { type: "tool/result", turn: 1, step: 1, toolCallId: "t1", toolCallEventId: "s5", blockId: "b1",
      result: { status: "success", content: [{ type: "text", text: "工具结果" }] } }),
    ...([
      { type: "thinking", text: "最终思考" }, { type: "text", text: "最终第一段" },
      { type: "tool_call", toolCallId: "t2", name: "read", arguments: {} }, { type: "text", text: "最终第二段" },
    ] as const).map((block, index) => event(8 + index, {
      type: "assistant/block_end", turn: 1, step: 2, blockId: `b${index}`, index, block,
    })),
    event(12, { type: "assistant/message", turn: 1, step: 2, model, message: { id: "a2", role: "assistant" } }),
    event(13, { type: "turn/file_changes", turn: 1, files: [] }),
    event(14, { type: "turn/end", turn: 1, reason: "completed" }),
  ]
  const snapshot = structuredClone(history)
  assert.equal(projectSessionEvents(history.slice(0, -1)).some((item) => item.kind === "completed-turn"), false)
  const projected = projectSessionEvents(history)
  assert.equal(projected.length, 2)
  assert.equal(projected[0]?.kind === "event" && projected[0].event.type, "user/message", "上下文事件早于用户消息也应收入用户消息之后的过程区域")
  const turn = projected.find((item) => item.kind === "completed-turn")
  assert.ok(turn?.kind === "completed-turn")
  assert.equal(turn.reason, "completed")
  assert.deepEqual(turn.finalAnswer, [{ type: "text", text: "最终第一段" }, { type: "text", text: "最终第二段" }])
  assert.deepEqual(turn.process.map((item) => item.kind === "event" ? item.event.type : [item.step, item.blocks.map((block) => block.type)]),
    ["context_update", [1, ["text", "tool_call"]], "tool/result", [2, ["thinking", "tool_call"]], "turn/file_changes", "turn/end"])
  assert.deepEqual(history, snapshot, "完成态投影不能改写原始事件")

  for (const reason of ["stopped", "error"] as const) {
    const ended = projectSessionEvents([...history.slice(0, -1), event(14, { type: "turn/end", turn: 1, reason })]).find((item) => item.kind === "completed-turn")
    assert.ok(ended?.kind === "completed-turn")
    assert.equal(ended.reason, reason)
    assert.deepEqual(ended.finalAnswer, [])
    assert.deepEqual(ended.process.filter((item) => item.kind === "assistant").map((item) => item.blocks),
      projectSessionEvents(history.slice(0, -1)).filter((item) => item.kind === "assistant").map((item) => item.blocks))
  }
  for (const content of [[{ type: "thinking" as const, text: "没有最终正文" }], [{ type: "thinking" as const, text: "" }], []]) {
    const blocks = content.map((block, index) => event(13 + index,
      { type: "assistant/block_end", turn: 1, step: 3, blockId: `b${index}`, index, block }))
    const ended = projectSessionEvents([...history.slice(0, -2), ...blocks, event(13 + blocks.length, {
      type: "assistant/message", turn: 1, step: 3, model, message: { id: "a3", role: "assistant" },
    }), event(14 + blocks.length, { type: "turn/end", turn: 1, reason: "completed" })]).find((item) => item.kind === "completed-turn")
    assert.ok(ended?.kind === "completed-turn")
    assert.deepEqual(ended.finalAnswer, [], "最后消息无正文时不能向前寻找回答")
    assert.ok(ended.process.some((item) => item.kind === "assistant" && item.step === 2 && item.blocks.some((block) => block.type === "text")))
  }
  for (const inputs of [[first, second, third], [first, second,
    event(3, { type: "assistant/block_end", turn: 1, step: 1, blockId: "b", index: 0, block: { type: "text", text: "只有流式" } }),
    event(4, { type: "turn/end", turn: 1, reason: "completed" })]]) {
    const ended = projectSessionEvents(inputs).find((item) => item.kind === "completed-turn")
    assert.ok(ended?.kind === "completed-turn")
    assert.deepEqual(ended.finalAnswer, [], "没有权威消息不能认定最终回答")
    if (inputs.length === 4) assert.ok(ended.process.some((item) => item.kind === "assistant"))
  }

  const mixed = [...history,
    event(15, { type: "app/error", error: { source: "runtime", code: "TEST", message: "独立错误" } }),
    event(16, { type: "turn/start", turn: 2, model }),
    event(17, { type: "user/message", turn: 2, message: { id: "u2", role: "user", content: [{ type: "text", text: "第二轮" }] } }),
    event(18, { type: "assistant/block_end", turn: 2, step: 1, blockId: "b3", index: 0, block: { type: "text", text: "进行中" } }),
  ]
  const mixedView = projectSessionEvents(mixed)
  assert.deepEqual(mixedView.map((item) => item.kind), ["event", "completed-turn", "event", "event", "assistant"])
  const twoEnded = projectSessionEvents([...mixed, event(19, { type: "turn/end", turn: 2, reason: "completed" })])
  assert.deepEqual(twoEnded.filter((item) => item.kind === "completed-turn").map((item) => item.turn), [1, 2])
  assert.deepEqual(twoEnded[1], projected[1], "结束其它 Turn 不改变既有 Turn 的内容或身份")

  const incremental = new WorkspaceSessionState({ getSessionData: async () => { throw new Error("unexpected query") } }, () => {})
  const loaded = new WorkspaceSessionState({ getSessionData: async () => { throw new Error("unexpected query") } }, () => {})
  loaded.applyData(data(history))
  for (const entry of history) incremental.receive({ kind: "event", projectId: "default", sessionId: "s", event: entry })
  incremental.receive({ kind: "event", projectId: "default", sessionId: "s", event: history.at(-1)! })
  const key = sessionKey("default", "s")
  assert.deepEqual(projectSessionEvents(incremental.sessionEventsByKey[key]), projectSessionEvents(loaded.sessionEventsByKey[key]), "历史、逐条推送及重复结束事件得到相同投影")
}
/**
 * 验证活动片段缺口补查、并发更新去重、持久化水位和终态清理。
 * @returns 前缀补查和 Step 结束断言完成。
 */
async function testTransientStream(): Promise<void> {
  const step = event(3, { type: "step/start", turn: 1, step: 1 })
  const end = event(4, { type: "assistant/block_end", turn: 1, step: 1, blockId: "b", index: 0,
    block: { type: "text", text: "完整正文" } })
  const stepEnd = event(5, { type: "step/end", turn: 1, step: 1, reason: "completed" })
  const base = { sessionId: "s", createdAt: step.createdAt, turn: 1, step: 1, blockId: "b", afterSeq: 3 }
  const start: AssistantBlockStreamEvent = { ...base, type: "assistant/block_start",
    blockType: "text", index: 0, eventId: "stream-1", streamSeq: 1 }
  const delta: AssistantBlockStreamEvent = { ...base, type: "assistant/block_delta",
    delta: { type: "text", text: "流式正文" }, eventId: "stream-2", streamSeq: 2 }
  const activeData = { ...data([first, second, step]), streamEvents: [start, delta] }
  let calls = 0, notifications = 0
  const state = new WorkspaceSessionState({ getSessionData: async () => { calls++; return activeData } }, () => { notifications++ })
  const key = sessionKey("default", "s")
  state.applyData(data([first, second, step]))
  state.receive({ kind: "stream", projectId: "default", sessionId: "s", streamEvents: [delta] })
  await state.sessionLoadsRef.get(key)
  assert.equal(calls, 1, "缺少流式前缀时补查一次")
  assert.deepEqual(state.sessionEventsByKey[key], [first, second, step, start, delta])
  assert.equal(throughSeq(state.sessionEventsByKey[key]), 3)
  const live = projectSessionEvents(state.sessionEventsByKey[key]).find((item) => item.kind === "assistant")
  assert.deepEqual(live?.blocks, [{ type: "text", text: "流式正文" }])

  notifications = 0
  state.receive({ kind: "state", projectId: "default", sessionId: "s", control: control(3), streamEvents: [start, delta] })
  assert.equal(notifications, 1, "流片段和状态同包只通知一次")
  assert.equal(state.view(key).control?.revision, 3)
  assert.deepEqual(state.sessionEventsByKey[key], [first, second, step, start, delta])
  state.receive({ kind: "event", projectId: "default", sessionId: "s", event: end })
  notifications = 0
  state.receive({ kind: "event", projectId: "default", sessionId: "s", event: stepEnd, streamEvents: [delta] })
  assert.equal(notifications, 1, "持久化事件和流片段同包只通知一次")
  state.applyData(activeData)
  state.receive({ kind: "stream", projectId: "default", sessionId: "s", streamEvents: [delta] })
  assert.deepEqual(state.sessionEventsByKey[key], [first, second, step, end, stepEnd], "迟到快照和片段不能恢复已结束 Step 的内存")
  assert.equal(throughSeq(state.sessionEventsByKey[key]), 5)
  assert.equal(calls, 1)

  const opening = new WorkspaceSessionState({ getSessionData: async () => activeData }, () => {})
  const loading = opening.load("default", "s")
  opening.receive({ kind: "stream", projectId: "default", sessionId: "s", streamEvents: [start, delta] })
  assert.equal(opening.has(key), false)
  await loading
  assert.deepEqual(opening.sessionEventsByKey[key], [first, second, step, start, delta], "首载快照与待合并批次重叠时去重")
}

/**
 * 验证 Turn 耗时计算（completed/stopped 计算、error 忽略）以及按对话隔离的实时计时器启停与清理。
 * @returns 耗时格式化、投影计算与多对话计时器生命周期断言完成。
 */
async function testTurnDurationsAndTimers(): Promise<void> {
  assert.equal(turnDurationMs("2026-10-08T00:00:00.000Z", "2026-10-08T00:00:12.400Z"), 12400)
  assert.equal(turnDurationMs("2026-10-08T00:00:12.000Z", "2026-10-08T00:00:05.000Z"), 0, "系统时间回拨时耗时夹紧为 0")
  assert.equal(turnDurationMs("invalid", "2026-10-08T00:00:05.000Z"), undefined)
  assert.equal(formatTurnDuration(400, false), "< 1s")
  assert.equal(formatTurnDuration(400, true), "0s")
  assert.equal(formatTurnDuration(59000, true), "59s")
  assert.equal(formatTurnDuration(65000, true), "1m 05s")
  assert.equal(formatTurnDuration(3725000, false), "1h 02m 05s")

  const timedStart = { ...first, createdAt: "2026-10-08T00:00:00.000Z" }
  const timedMsg = { ...second, createdAt: "2026-10-08T00:00:00.100Z" }
  const completedEnd = { ...event(3, { type: "turn/end", turn: 1, reason: "completed" }), createdAt: "2026-10-08T00:00:12.500Z" }
  const stoppedEnd = { ...event(3, { type: "turn/end", turn: 1, reason: "stopped" }), createdAt: "2026-10-08T00:00:08.000Z" }
  const errorEnd = { ...event(3, { type: "turn/end", turn: 1, reason: "error" }), createdAt: "2026-10-08T03:00:00.000Z" }
  const completedTurn = projectSessionEvents([timedStart, timedMsg, completedEnd]).find((item) => item.kind === "completed-turn")
  const stoppedTurn = projectSessionEvents([timedStart, timedMsg, stoppedEnd]).find((item) => item.kind === "completed-turn")
  const errorTurn = projectSessionEvents([timedStart, timedMsg, errorEnd]).find((item) => item.kind === "completed-turn")
  assert.equal(completedTurn?.durationMs, 12500, "completed 依据 turn/start 与 turn/end 计算运行耗时")
  assert.equal(stoppedTurn?.durationMs, 8000, "stopped 依据 turn/start 与 turn/end 计算运行耗时")
  assert.equal(errorTurn?.durationMs, undefined, "error 终态不计算运行时间")
  assert.equal(activeTurnStartedAt([timedStart, timedMsg], 1), Date.parse(timedStart.createdAt))
  assert.equal(activeTurnStartedAt([timedStart, timedMsg, completedEnd], 1), undefined, "已收到 turn/end 不再视为活动 Turn")

  let nowMs = Date.parse("2026-10-08T00:00:02.000Z")
  const notified: string[] = []
  const state = new WorkspaceSessionState(
    { getSessionData: async () => { throw new Error("unexpected query") } },
    (key) => { notified.push(key) },
    () => nowMs,
  )
  const keyA = sessionKey("default", "session-a")
  const keyB = sessionKey("default", "session-b")
  let pageNotifications = 0
  const ticks: string[] = []
  const unobserve = state.observe(keyA, () => { pageNotifications++ })
  state.observe(keyA, () => { ticks.push(keyA) }, true)
  state.observe(keyB, () => { ticks.push(keyB) }, true)
  const startA = { ...event(1, { type: "turn/start", turn: 1, model }, "session-a"), createdAt: "2026-10-08T00:00:00.000Z" }
  const msgA = { ...event(2, { type: "user/message", turn: 1, message: { id: "ua", role: "user", content: [{ type: "text", text: "A" }] } }, "session-a"), createdAt: "2026-10-08T00:00:00.000Z" }
  const startB = { ...event(1, { type: "turn/start", turn: 1, model }, "session-b"), createdAt: "2026-10-08T00:00:01.000Z" }
  const msgB = { ...event(2, { type: "user/message", turn: 1, message: { id: "ub", role: "user", content: [{ type: "text", text: "B" }] } }, "session-b"), createdAt: "2026-10-08T00:00:01.000Z" }
  state.applyData({ ...data([startA, msgA], 1, "session-a"), control: { ...control(1, 2), phase: "running", currentTurn: 1 } })
  state.applyData({ ...data([startB, msgB], 1, "session-b"), control: { ...control(1, 2), phase: "running", currentTurn: 1 } })
  assert.equal(pageNotifications, 1, "后台会话快照不通知前台")
  assert.equal(state.runningCount, 2)
  const version = state.version(keyA)
  assert.equal(state.view(keyA).activeTurnElapsedMs, 2000, "对话 A 按 turn/start 初始化实时耗时")
  assert.equal(state.view(keyB).activeTurnElapsedMs, 1000, "对话 B 独立按各自 turn/start 初始化实时耗时")

  ticks.length = 0
  nowMs = Date.parse("2026-10-08T00:00:05.000Z")
  await new Promise((resolve) => setTimeout(resolve, 1150))
  assert.equal(state.view(keyA).activeTurnElapsedMs, 5000, "对话 A 计时器自动刷新")
  assert.equal(state.view(keyB).activeTurnElapsedMs, 4000, "对话 B 计时器独立刷新")
  assert.equal(state.version(keyA), version, "计时更新不使会话页面失效")
  assert.ok(ticks.includes(keyA) && ticks.includes(keyB), "两个计时器分别通知自己的指示器")

  const endA = { ...event(3, { type: "turn/end", turn: 1, reason: "completed" }, "session-a"), createdAt: "2026-10-08T00:00:05.200Z" }
  state.receive({ kind: "event", projectId: "default", sessionId: "session-a", event: endA })
  assert.equal(state.view(keyA).activeTurnElapsedMs, undefined, "收到 turn/end 后立即清理对话 A 的实时计时器与耗时")
  assert.equal(projectSessionEvents(state.sessionEventsByKey[keyA]).find((item) => item.kind === "completed-turn")?.durationMs, 5200)
  assert.equal(state.view(keyB).activeTurnElapsedMs, 4000, "清理对话 A 不影响仍在运行的对话 B")

  notified.length = 0
  ticks.length = 0
  nowMs = Date.parse("2026-10-08T00:00:07.000Z")
  await new Promise((resolve) => setTimeout(resolve, 1150))
  assert.equal(notified.includes(keyA), false, "对话 A 计时器已停止，不再触发重绘")
  assert.equal(ticks.includes(keyA), false)
  assert.equal(ticks.includes(keyB), true)
  assert.equal(state.view(keyB).activeTurnElapsedMs, 6000, "对话 B 计时器继续推进")

  const endB = { ...event(3, { type: "turn/end", turn: 1, reason: "error" }, "session-b"), createdAt: "2026-10-08T00:00:07.500Z" }
  state.receive({ kind: "event", projectId: "default", sessionId: "session-b", event: endB })
  assert.equal(state.view(keyB).activeTurnElapsedMs, undefined, "error 终态同样清理计时器")
  assert.equal(projectSessionEvents(state.sessionEventsByKey[keyB]).find((item) => item.kind === "completed-turn")?.durationMs, undefined)
  unobserve()
  const before = pageNotifications
  state.setDraft(keyA, { type: "doc" })
  assert.equal(pageNotifications, before, "已卸载订阅不接收草稿更新")
  state.forget(keyA)
  assert.equal(state.runningCount, 1, "归档不再计入工作区运行数")
  state.dispose()
}

/** 用历史读取次数与投影身份验证正常追加、冲突以及旧轮次回填。 */
function testIncrementalHistory(): void {
  let historicalReads = 0
  const trackedUser = new Proxy(second, {
    get(target, property, receiver) {
      historicalReads++
      return Reflect.get(target, property, receiver)
    },
  })
  let repairs = 0
  const state = new WorkspaceSessionState({ getSessionData: async () => { repairs++; return data() } }, () => {})
  const key = sessionKey("default", "s")
  const step = event(5, { type: "step/start", turn: 2, step: 1 })
  state.applyData(data([first, trackedUser, third, event(4, { type: "turn/start", turn: 2, model }), step]))
  const previous = state.project(key)
  const committed = state.committedEvents(key)
  historicalReads = 0
  const opening = { ...draftStart, turn: 2, afterSeq: 5 }
  const sendStream = (streamEvent: AssistantBlockStreamEvent) => state.receive({
    kind: "stream", projectId: "default", sessionId: "s", streamEvents: [streamEvent],
  })
  sendStream(opening)
  for (let streamSeq = 2; streamSeq <= 100; streamSeq++) {
    sendStream({ ...oldDelta, turn: 2, afterSeq: 5, streamSeq, eventId: "delta-" + streamSeq })
    assert.equal(state.project(key)[1], previous[1], "完成轮次复用原投影对象")
  }
  assert.equal(state.committedEvents(key), committed, "流式片段保留持久化事件快照")
  assert.equal(historicalReads, 0, "增量校验和投影不读取已完成轮次的历史事件")
  assert.equal(state.sessionLoadsRef.has(key), false, "连续片段不发起补查")
  assert.equal(repairs, 0)
  assert.deepEqual(state.project(key), projectSessionEvents(state.sessionEventsByKey[key]))

  const beforeConflict = state.sessionEventsByKey[key]
  assert.throws(() => sendStream({ ...opening, eventId: "conflict" }), /对话事件身份冲突/)
  assert.equal(state.sessionEventsByKey[key], beforeConflict)
  sendStream(opening)
  assert.deepEqual(state.sessionEventsByKey[key], beforeConflict, "同一身份和位置重复推送后只保留一条")
  assert.equal(state.project(key)[1], previous[1], "历史未变的重叠快照可保留完成投影")

  const late = event(6, { type: "user/message", turn: 1, message: { id: "late", role: "user", content: [{ type: "text", text: "late" }] } })
  state.receive({ kind: "event", projectId: "default", sessionId: "s", event: late })
  const repaired = state.project(key)
  assert.notEqual(repaired.find((item) => item.kind === "completed-turn"), previous[1])
  assert.deepEqual(repaired, projectSessionEvents(state.sessionEventsByKey[key]), "迟到的旧轮次事件重新参与分组")
  state.dispose()

  const restored = new WorkspaceSessionState({ getSessionData: async () => data() }, () => {})
  restored.applyData(data([first, third]))
  const incomplete = restored.project(key)[0]
  restored.applyData(data())
  assert.notEqual(restored.project(key)[1], incomplete, "快照补回旧轮次缺口时重建原完成投影")
  assert.deepEqual(restored.project(key), projectSessionEvents([first, second, third]))

  const scrambled = new WorkspaceSessionState({ getSessionData: async () => data() }, () => {})
  scrambled.applyData({ ...data(), streamEvents: [{ ...opening, afterSeq: 1, streamSeq: 5 },
    { ...oldDelta, turn: 2, afterSeq: 2, streamSeq: 3 }] })
  assert.throws(() => scrambled.receive({ kind: "stream", projectId: "default", sessionId: "s", streamEvents: [
    { ...opening, afterSeq: 3, streamSeq: 5, eventId: "conflicting-position-after-gap" },
  ] }), /对话事件身份冲突/, "乱序快照不能掩盖先前占用的流式位置")
}

/** 验证侧边快速跳转索引派生、Markdown 摘要清洗与文件引用短名替换。 */
function testMessageJumpItems(): void {
  const filePath = "G:\\repo\\src\\main.ts"
  const rawEvents: SessionEvent[] = [
    event(1, { type: "turn/start", turn: 1, model }),
    event(2, {
      type: "user/message",
      turn: 1,
      message: {
        id: "u1",
        role: "user",
        content: [{ type: "text", text: `检查 ${filePath}\n\n并给出总结` }],
        fileReferences: [{ projectId: "default", directoryPath: "G:\\repo", relativePath: "src/main.ts", absolutePath: filePath, name: "main.ts", offset: 3 }],
      },
    }),
    event(3, { type: "assistant/block_end", turn: 1, step: 1, blockId: "t1", index: 0, block: { type: "text", text: "## 结论\n\n**Minou** 支持 [文档](https://example.com) 与 `foo_bar`。" } }),
    event(4, { type: "assistant/message", turn: 1, step: 1, model, message: { id: "a1", role: "assistant" } }),
    event(5, { type: "turn/end", turn: 1, reason: "completed" }),
    event(6, { type: "turn/start", turn: 2, model }),
    event(7, { type: "user/message", turn: 2, message: { id: "u2", role: "user", content: [{ type: "text", text: "中断的提问" }] } }),
    event(8, { type: "assistant/block_end", turn: 2, step: 1, blockId: "t2", index: 0, block: { type: "text", text: "未完成的中间输出" } }),
    event(9, { type: "assistant/message", turn: 2, step: 1, model, message: { id: "a2", role: "assistant" } }),
    event(10, { type: "turn/end", turn: 2, reason: "stopped" }),
    event(11, { type: "turn/start", turn: 3, model }),
    event(12, { type: "user/message", turn: 3, origin: "team_issue", message: { id: "u3", role: "user", content: [{ type: "text", text: "协作任务通知" }] } }),
    event(13, { type: "assistant/block_end", turn: 3, step: 1, blockId: "t3", index: 0, block: { type: "text", text: "收到，已完成处理。" } }),
    event(14, { type: "assistant/message", turn: 3, step: 1, model, message: { id: "a3", role: "assistant" } }),
    event(15, { type: "turn/end", turn: 3, reason: "completed" }),
    event(16, { type: "turn/start", turn: 4, model }),
    event(17, { type: "user/message", turn: 4, message: { id: "u4", role: "user", content: [{ type: "text", text: "正在运行的问题" }] } }),
    event(18, { type: "assistant/block_end", turn: 4, step: 1, blockId: "t4", index: 0, block: { type: "text", text: "仍在生成中" } }),
  ]
  const items = buildMessageJumpItems(projectSessionEvents(rawEvents), "default")
  assert.deepEqual(items, [
    { eventId: "s2", turn: 1, userText: "检查 main.ts 并给出总结", finalAnswerText: "结论 Minou 支持 文档 与 foo_bar。" },
    { eventId: "s7", turn: 2, userText: "中断的提问" },
    { eventId: "s12", turn: 3, userText: "协作任务通知", finalAnswerText: "收到，已完成处理。" },
    { eventId: "s17", turn: 4, userText: "正在运行的问题" },
  ])
  assert.equal(formatUserMessagePreview({
    content: [{ type: "text", text: `查看 ${filePath}` }],
    fileReferences: [{ projectId: "other-project", directoryPath: "G:\\repo", relativePath: "src/main.ts", absolutePath: filePath, name: "main.ts", offset: 3 }],
  }, "default"), `查看 ${filePath}`, "跨项目文件引用不会被错误替换")
  assert.equal(plainMarkdownPreview("~~~ts\nconst a = 1\n~~~\n\n> 引用 **强调** ![图](https://a/b.png)\n- [x] 列表项"), "const a = 1 引用 强调 图 列表项")
  const emoji = "😀".repeat(6)
  assert.equal(plainMarkdownPreview(emoji, 5), "😀😀…", "截断不得拆分 Unicode 代理对")
}

/**
 * @returns 当前缓存模块验证结束。
 */
async function main(): Promise<void> {
  await testCache()
  await testMemberCache()
  await testTransientStream()
  await testTurnDurationsAndTimers()
  testProjection()
  testEmptyThinking()
  testCompletedTurns()
  testIncrementalHistory()
  testMessageJumpItems()
  const summary = event(4, { type: "summary/end", summaryId: "summary-1", turn: 1, fromEventSeq: 2, throughEventSeq: 2, summary: "compressed",
    baseline: { mcp: [], agentsmd: { path: "G:/AGENTS.md", hash: "h", content: "rules" }, memorymd: { path: "G:/MEMORY.md", hash: "m", content: "" }, skills: { content: "", entries: [], descriptions: {} } } })
  const started = event(3, { type: "summary/start", summaryId: "summary-1", turn: 1, fromEventSeq: 2, throughEventSeq: 2 })
  const view = projectSessionEvents([first, second, started, summary])
  assert.ok(view.some((item) => item.kind === "event" && item.event.eventId === second.eventId), "模型遮蔽不删除 UI 原始用户历史")
  assert.ok(view.some((item) => item.kind === "event" && item.event.type === "summary/end"), "Summary 完成事件进入历史投影")
  assert.ok(projectSessionEvents([first, second, started]).some((item) => item.kind === "event" && item.event.type === "summary/start"), "未完成的压缩开始事件仍可投影")
  console.log("session-state.test.ts: Renderer 缓存、流式与 Turn 完成态投影断言通过")
}
void main().catch((error: unknown) => { console.error(error); process.exitCode = 1 })
