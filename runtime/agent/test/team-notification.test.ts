/** 使用真实 TeamStore、事件库和运行队列验证通知投递边界。 */
import assert from "node:assert/strict"
import { lstat, mkdir, mkdtemp, rmdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { SessionRuntimeGlobal } from "../../../src/main/session-runtime-global.ts"
import { createAbortError } from "../../error/src/abort.ts"
import type { ModelAdapter, ModelRef, ModelStreamEvent, UnifiedModelRequest } from "../../model/src/types.ts"
import { requestMessages } from "../../model/test/helpers.ts"
import { createFileSessionEventLog, initializeSessionRuntimeDatabase } from "../../session/src/event-log.ts"
import type { SessionEvent } from "../../session/src/events.ts"
import { initializeSessionMetaDatabase } from "../../session/src/meta-store.ts"
import type { CurrentSessionBaseline } from "../../session/src/session-state.ts"
import { insertTeamWorkspace, TeamStore, teamSessionDirectory, type TeamIdentity } from "../../session/src/team-store.ts"
import { SessionRuntime, type TeamRuntimeOptions } from "../src/session-runtime.ts"

const MODEL: ModelRef = { providerId: "test", modelId: "test", name: "Offline", protocol: "responses", reasoningLevel: "medium" }
const USER = { content: [{ type: "text" as const, text: "用户明确发送" }] }
const FINISHED: ModelStreamEvent = { type: "stream_end", completion: "finished" }

/**
 * 建立共享事件库和隔离的 Router、member 会话。
 * @param root 临时目录。
 * @returns 持久化身份、事件库与可绑定脚本模型的 Runtime 工厂。
 * @throws Error 数据库或会话初始化失败。
 */
async function fixture(root: string) {
  const databasePath = join(root, "session-runtime.sqlite")
  const metaDatabasePath = join(root, "meta.sqlite")
  await initializeSessionRuntimeDatabase(databasePath)
  initializeSessionMetaDatabase(metaDatabasePath)
  const router: TeamIdentity = {
    projectId: "default", sessionId: "router", routerId: "router", workspaceId: "workspace",
    role: "router", sandboxMode: "sandbox-read-only",
  }
  const db = new DatabaseSync(databasePath)
  try {
    db.exec("BEGIN IMMEDIATE")
    insertTeamWorkspace(db, router, "idle")
    db.exec("COMMIT")
  } finally { db.close() }
  const store = new TeamStore(databasePath, () => 1)
  const directory = (identity: TeamIdentity) => teamSessionDirectory(join(root, "sessions"), identity)
  await mkdir(join(root, "sessions", "default"), { recursive: true })
  const memberId = store.createMember(router, { name: "成员", description: "测试成员", identityPrompt: "" },
    { currentModel: MODEL, sandboxMode: router.sandboxMode })
  const member = store.identity("default", memberId)
  assert.ok(member)

  /**
   * 创建可重开的真实 Runtime 实例。
   * @param identity 当前 Router 或成员。
   * @param stream 脚本模型流；默认立即完成。
   * @param options 用户恢复回调、工具暂停点或模型容量。
   * @returns 新 Runtime 实例。
   */
  function create(identity: TeamIdentity, stream: ModelAdapter["stream"] = async function* () { yield FINISHED }, options?: {
    beforeUserTurn?: TeamRuntimeOptions["beforeUserTurn"]
    beforeTool?: () => Promise<void>
    contextWindow?: number
    maxOutputTokens?: number
    skipAck?: boolean
  }): SessionRuntime {
    const global = {
      resolveProjectContext: () => ({ workspaceInfo: "", resolveCurrentBaseline: async (): Promise<CurrentSessionBaseline> => ({
        agentsmd: { path: join(root, "AGENTS.md"), hash: "empty", content: "" },
        memorymd: { path: join(root, "MEMORY.md"), hash: "empty", content: "" },
        skills: { content: "", entries: [], descriptions: {} }, mcp: [],
      }) }),
      createTurnModelAdapter: async (): Promise<ModelAdapter> => ({
        contextWindow: options?.contextWindow ?? 128000, maxOutputTokens: options?.maxOutputTokens ?? 4096, stream,
      }),
      listToolDefinitions: () => ["issue_list", "issue_update_task", "tool_search"].map((name) => ({ name, inputSchema: {} })),
      executeTool: async () => {
        await options?.beforeTool?.()
        return { status: "success", content: [{ type: "text", text: "工具完成" }] }
      },
      estimateSkillTokens: () => 0,
      interruptTerminals: () => [],
    } as unknown as SessionRuntimeGlobal
    return new SessionRuntime({
      sessionId: identity.sessionId, sessionDirectory: directory(identity), projectGroupId: "default",
      databasePath, metaDatabasePath: identity.role === "member" ? databasePath : metaDatabasePath, systemPrompt: "offline", global,
      team: {
        identity,
        tools: () => ({ role: identity.role, estimateTokens: () => 0, execute: async () => assert.fail("不应执行真实 Team 工具") }),
        peekUnread: (limit) => store.peekUnread(identity, limit),
        ackUnread: (items) => { if (!options?.skipAck) store.ackUnread(identity, items) },
        formatNotifications: (items) => items.map(({ title }) => title).join("\n") || undefined,
        beforeUserTurn: options?.beforeUserTurn,
      },
    })
  }

  return { directory, router, member, store, create }
}

/**
 * 创建可独立发出到达或继续信号的测试同步点。
 * @returns 信号 Promise 及发出信号的函数。
 */
function gate() {
  let release!: () => void
  const entered = new Promise<void>((resolve) => { release = resolve })
  return { entered, release }
}

/**
 * 从正常模型请求读取宿主标记后的通知原文，并验证每条的来源标识。
 * @param request 脚本模型收到的正常历史请求。
 * @returns 按消息拆分的各批协作原文。
 */
function collaborationMessages(request: UnifiedModelRequest): string[] {
  assert.ok(request.context.history)
  return request.context.history.events.flatMap((event) =>
    event.type === "user/message" && event.content[0]?.text === "【宿主协作消息】"
      ? [event.content.slice(1).map(({ text }) => text).join("\n")] : [])
}

/**
 * 创建一次已完成的工具调用，令 Loop 进入下一 Step。
 * @param id 本轮唯一调用 ID。
 * @param inputTokens 当前模型请求输入计数。
 * @returns 完整的统一流事件。
 */
function toolCall(id: string, inputTokens = 1): ModelStreamEvent[] {
  return [
    { type: "block_start", index: 0, blockType: "tool_call" },
    { type: "block_end", index: 0, block: { type: "tool_call", toolCallId: id, name: "issue_list", arguments: {} } },
    { type: "stream_end", completion: "tool_calls", usage: { inputTokens, outputTokens: 1 } },
  ]
}

/**
 * 验证忙中定向和非定向通知限额、独立请求隔离，以及重试保持同一历史。
 * @param root 临时目录。
 * @throws Error 测试断言、存储或运行失败。
 */
async function testBusyNotifications(root: string): Promise<void> {
  const { router, member, store, create } = await fixture(root)
  const enteredTool = gate(), releaseTool = gate()
  const titles = Array.from({ length: 11 }, (_, index) => `忙中通知 ${index + 1}`)
  let calls = 0, summaries = 0, titleRequests = 0, userHooks = 0
  let retriedRequest: UnifiedModelRequest | undefined
  const session = create(member, async function* (request) {
    if (request.context.purpose === "summary") {
      summaries++
      assert.doesNotMatch(JSON.stringify(request.context), /忙中通知/)
      assert.equal(store.hasUnread(member), true)
      yield { type: "block_start", index: 0, blockType: "text" }
      yield { type: "block_end", index: 0, block: { type: "text", text: "先前上下文摘要" } }
      yield FINISHED
      return
    }
    if (request.context.history === undefined) {
      titleRequests++
      assert.match(JSON.stringify(request.context), /用户明确发送/)
      assert.doesNotMatch(JSON.stringify(request.context), /忙中通知|宿主协作消息/)
      yield FINISHED
      return
    }
    calls++
    assert.ok(request.tools?.some(({ name }) => name === "issue_update_task"))
    if (calls === 1) {
      assert.deepEqual(collaborationMessages(request), [])
      yield* toolCall("first", 103000)
    } else if (calls === 2) {
      assert.deepEqual(collaborationMessages(request), [titles.slice(0, 10).join("\n")])
      retriedRequest = structuredClone(request)
      store.publishIssue(router, { type: "notification", title: "重试期间到达", content: "内容", mentions: ["成员"] })
      throw { source: "model", code: "RETRY", message: "retry", details: { retryable: true } }
    } else if (calls === 3) {
      assert.deepEqual(request, retriedRequest)
      assert.equal(store.hasUnread(member), true)
      yield* toolCall("second")
    } else {
      assert.deepEqual(collaborationMessages(request), [titles.slice(0, 10).join("\n"), `${titles[10]}\n重试期间到达`])
      yield FINISHED
    }
  }, {
    beforeTool: async () => { enteredTool.release(); await releaseTool.entered },
    beforeUserTurn: async (signal) => {
      assert.equal(signal.aborted, false)
      userHooks++
      return undefined
    },
  })
  const started = await session.startNewSession({ model: MODEL, ...USER }, async () => {})
  const run = session.processMessageQueue(started)
  await Promise.race([enteredTool.entered, run.completion.then(() => assert.fail("应先进入工具 Step"))])
  for (const [index, title] of titles.entries()) {
    store.publishIssue(router, { type: "notification", title, content: "内容", mentions: index % 2 ? [] : ["成员"] })
  }
  releaseTool.release()
  await run.completion
  const { events } = await session.readSnapshot()
  assert.deepEqual(events.filter(({ type }) => type === "turn/start").map(({ turn }) => turn), [1])
  assert.deepEqual(events.filter((event) => event.type === "user/message").map(({ origin }) => origin), [undefined, "team_issue", "team_issue"])
  assert.equal(events.filter(({ type }) => type === "step/start").length, 3)
  assert.equal(calls, 4)
  assert.equal(summaries, 1)
  assert.equal(titleRequests, 1)
  assert.equal(userHooks, 1)
  assert.equal(store.hasUnread(member), false)
}

/**
 * 用小窗口验证两个 Team 首 Step 都压缩旧历史且原样保留当轮输入。
 * @param root 临时目录。
 * @throws Error 测试断言、存储或运行失败。
 */
async function testIdleWakeAndQueuedUser(root: string): Promise<void> {
  const { router, member, store, create } = await fixture(root)
  const capacity = { contextWindow: 16000, maxOutputTokens: 1000 }
  const previousUser = "前轮用户原文" + "前".repeat(14494)
  const previousReply = "前轮助手原文" + "旧".repeat(894)
  const initialized = create(router, async function* () {
    yield { type: "stream_end", completion: "finished", usage: { inputTokens: 14500, outputTokens: 1 } }
  }, capacity)
  await (await initialized.startNewSession({ model: MODEL, content: [{ type: "text", text: previousUser }] })).completion
  initialized.close()
  const titles = Array.from({ length: 11 }, (_, index) => `空闲通知 ${index + 1} ` + "通".repeat(100))
  for (const title of titles) store.publishIssue(member, { type: "notification", title, content: "内容", mentions: ["Router"] })
  const firstRequest = gate(), releaseRequest = gate(), hook = gate(), releaseHook = gate()
  let calls = 0, hooks = 0, summaries = 0
  const recovery = "恢复失败：测试成员" + "恢".repeat(13800)
  const session = create(router, async function* (request) {
    const projected = requestMessages(request).flatMap(({ content }) => typeof content === "string"
      ? [content] : content.flatMap((block) => "text" in block && typeof block.text === "string" ? [block.text] : []))
    if (request.context.purpose === "summary") {
      summaries++
      assert.equal(projected.includes(USER.content[0].text), false)
      assert.equal(projected.includes(recovery), false)
      if (summaries === 1) {
        assert.ok(projected.includes(previousUser))
        assert.ok(projected.every((text) => !text.includes("空闲通知")))
      } else {
        assert.ok(projected.includes(previousReply))
        assert.ok(projected.includes(titles.slice(0, 10).join("\n")))
        assert.ok(projected.includes(titles[10]))
      }
      yield { type: "block_start", index: 0, blockType: "text" }
      yield { type: "block_end", index: 0, block: { type: "text", text: `历史摘要 ${summaries}` } }
      yield FINISHED
      return
    }
    const size = projected.reduce((total, text) => total + text.length, 0)
    assert.ok(size <= capacity.contextWindow - capacity.maxOutputTokens, `正常请求超过容量：${size}`)
    assert.ok(request.tools?.some(({ name }) => name === "issue_list"))
    assert.ok(!request.tools?.some(({ name }) => name === "issue_update_task" || name === "tool_search"))
    calls++
    if (calls === 1) {
      assert.equal(summaries, 1)
      assert.deepEqual(request.context.history?.events.map(({ type }) => type), ["summary/end", "user/message"])
      assert.deepEqual(collaborationMessages(request), [titles.slice(0, 10).join("\n")])
      assert.equal(store.hasUnread(router), true)
      firstRequest.release()
      await releaseRequest.entered
      yield* toolCall("wake")
    } else if (calls === 2) {
      assert.deepEqual(collaborationMessages(request), [titles.slice(0, 10).join("\n"), titles[10]])
      yield { type: "block_start", index: 0, blockType: "text" }
      yield { type: "block_end", index: 0, block: { type: "text", text: previousReply } }
      yield { type: "stream_end", completion: "finished", usage: { inputTokens: 14500, outputTokens: 900 } }
    } else {
      assert.equal(summaries, 2)
      assert.deepEqual(request.context.history?.events.map(({ type }) => type), ["summary/end", "user/message", "user/message"])
      assert.deepEqual(projected.slice(-3), [USER.content[0].text, "【宿主协作消息】", recovery])
      assert.deepEqual(collaborationMessages(request), [recovery])
      yield { type: "stream_end", completion: "finished", usage: { inputTokens: 1000, outputTokens: 1 } }
    }
  }, { ...capacity, beforeUserTurn: async (signal) => {
    assert.equal(signal.aborted, false)
    hooks++
    hook.release()
    await releaseHook.entered
    return recovery
  } })
  const active = session.processTeamNotifications()
  const published: SessionEvent[] = []
  const observing = (async () => {
    for await (const event of session.events) if (!("streamSeq" in event)) published.push(event)
  })()
  assert.throws(() => session.processTeamNotifications(), /无法启动/)
  await Promise.race([firstRequest.entered, active.completion.then(() => assert.fail("应先运行通知 Turn"))])
  const { messageId } = session.enqueueSessionMessage(USER)
  assert.equal(hooks, 0)
  releaseRequest.release()
  await Promise.race([hook.entered, active.completion.then(() => assert.fail("应等待真实用户恢复"))])
  assert.equal(calls, 2)
  const beforeRecovery = (await session.readSnapshot()).events.filter((event) => "turn" in event && event.turn === 3)
  assert.deepEqual(beforeRecovery.map(({ type }) => type), ["turn/start", "user/message"])
  releaseHook.release()
  await active.completion
  await observing
  const { events } = await session.readSnapshot()
  assert.deepEqual(published, events.filter((event) => "turn" in event && typeof event.turn === "number" && event.turn >= 2))
  for (const summary of events.filter((event) => event.type === "summary/end")) {
    const start = events.find((event) => event.type === "turn/start" && event.turn === summary.turn)
    const step = events.find((event) => event.type === "step/start" && event.turn === summary.turn)
    assert.ok(start && step && summary.throughEventSeq < start.seq && summary.seq < step.seq)
  }
  const notifications = events.filter((event) => event.type === "user/message").filter((event) => event.turn === 2)
  assert.deepEqual(notifications.map(({ origin, message }) => [origin, message.content[0].text]), [
    ["team_issue", titles.slice(0, 10).join("\n")], ["team_issue", titles[10]],
  ])
  const messages = events.filter((event) => event.type === "user/message").filter((event) => event.turn === 3)
  assert.deepEqual(messages.map(({ origin, message }) => [origin, message.content[0].text]), [
    [undefined, USER.content[0].text], ["team_issue", recovery],
  ])
  assert.equal(messages[0].message.id, messageId)
  assert.equal(hooks, 1)
  assert.equal(calls, 3)

  const reopened = create(router, async function* (request) {
    assert.deepEqual(collaborationMessages(request), [recovery])
    const history = request.context.history?.events
    assert.deepEqual(history?.map(({ type }) => type), ["summary/end", "user/message", "user/message", "assistant/message", "user/message"])
    assert.deepEqual(history?.map(({ seq }) => seq), history?.map(({ seq }) => seq).sort((a, b) => a - b))
    assert.deepEqual(history?.[1], { seq: messages[0].seq, type: "user/message", content: USER.content })
    yield FINISHED
  }, capacity)
  const next = await reopened.continueSession(USER)
  await next.completion
  assert.equal(store.hasUnread(router), false)
}

/**
 * 在真实 SQLite 写入边界验证回滚、重开去重及首轮前后取消。
 * @param root 临时目录。
 * @throws Error 测试断言、存储或运行失败。
 */
async function testAtomicityAndStop(root: string): Promise<void> {
  const { directory, router, member, store, create } = await fixture(root)
  await assert.rejects(lstat(directory(member)), { code: "ENOENT" })
  const { id } = store.publishIssue(router, { type: "task", title: "将被改派", content: "内容", assignee: "成员" })
  const emptied = create(member, async function* () { assert.fail("未读已清空时不应调用模型") })
  const emptiedRun = emptied.processTeamNotifications()
  store.createMember(router, { name: "另一成员", description: "改派目标", identityPrompt: "" },
    { currentModel: MODEL, sandboxMode: router.sandboxMode })
  store.manageTask(router, id, { action: "reassign", assignee: "另一成员" })
  await emptiedRun.completion
  assert.deepEqual((await emptied.readSnapshot()).events, [])
  assert.equal(emptied.stopped, false)

  store.publishIssue(router, { type: "notification", title: "原子通知", content: "内容", mentions: ["成员"] })
  const cancelled = create(member, async function* () { assert.fail("提交前停止不应调用模型") })
  const cancelledRun = cancelled.processTeamNotifications()
  cancelled.stop(false)
  await cancelledRun.completion
  assert.equal(cancelled.stopped, true)
  assert.equal(store.hasUnread(member), true)
  assert.deepEqual((await cancelled.readSnapshot()).events, [])

  const blocker = join(directory(member), "events.jsonl")
  await mkdir(blocker)
  const failed = create(member)
  await assert.rejects(failed.processTeamNotifications().completion, /not a regular file/)
  assert.equal(store.hasUnread(member), true)
  await rmdir(blocker)
  assert.deepEqual((await failed.readSnapshot()).events, [])

  const committed = create(member, async function* (request) {
    assert.deepEqual(collaborationMessages(request), ["原子通知"])
    committed.stop(false)
    throw createAbortError()
  }, { skipAck: true })
  await committed.processTeamNotifications().completion
  assert.equal(committed.stopped, true)
  assert.equal(store.hasUnread(member), true)
  const events = (await committed.readSnapshot()).events
  const ending = events.at(-1)
  assert.ok(ending?.type === "turn/end" && ending.reason === "stopped")
  assert.equal(events.filter((event) => event.type === "user/message" && event.origin === "team_issue").length, 1)

  const reopened = create(member, async function* () { assert.fail("已提交的批次不应重新运行") })
  await reopened.processTeamNotifications().completion
  assert.equal(store.hasUnread(member), false)
  for (const file of ["events.jsonl", "contextstate.json", "agents_md.snapshot", "memory_md.snapshot", "tool_output"]) {
    await lstat(join(directory(member), file))
  }
  const notification = events.find((event) => event.type === "user/message" && event.origin === "team_issue")
  assert.ok(notification?.type === "user/message")
  assert.equal(notification.issueIds?.length, 1)
  assert.equal(notification.deliveryIds?.length, 1)
  const log = createFileSessionEventLog({
    projectGroupId: "default", sessionId: member.sessionId, sessionDirectory: directory(member),
  })
  assert.deepEqual(await log.readEvents(), events)

  store.publishIssue(router, { type: "notification", title: "退出前已提交", content: "内容", mentions: ["成员"] })
  const interrupted = create(member, async function* (request) {
    assert.deepEqual(collaborationMessages(request).at(-1), "退出前已提交")
    interrupted.close()
    throw new Error("模拟进程突然退出")
  })
  await assert.rejects(interrupted.processTeamNotifications().completion)
  assert.equal(store.hasUnread(member), false)
  const recovered = create(member, async function* () { assert.fail("恢复时不得重复投递") })
  await recovered.processTeamNotifications().completion
  const repaired = (await recovered.readSnapshot()).events
  const repairedEnd = repaired.at(-1)
  assert.ok(repairedEnd?.type === "turn/end" && repairedEnd.turn === 2 && repairedEnd.reason === "error")
  assert.equal(repaired.filter((event) => event.type === "user/message" && event.origin === "team_issue").length, 2)
}

/**
 * 在独立临时库中执行各通知场景并清理测试数据。
 * @throws Error 任一场景断言、运行或清理失败。
 */
async function main(): Promise<void> {
  for (const scenario of [testBusyNotifications, testIdleWakeAndQueuedUser, testAtomicityAndStop]) {
    const root = await mkdtemp(join(tmpdir(), "minou-team-runtime-"))
    try { await scenario(root) } finally { await rm(root, { recursive: true, force: true }) }
  }
  console.log("team-notification.test.ts: Team 通知限额、事务、取消与用户恢复入口通过")
}

main().catch((error: unknown) => { console.error(error); process.exitCode = 1 })
