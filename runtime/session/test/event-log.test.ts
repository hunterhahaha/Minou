import assert from "node:assert/strict"
import { appendFile, lstat, mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createFileSessionEventLog } from "../src/event-log.ts"
import type { FileSessionEventLogOptions } from "../src/event-log.ts"
import type { ContextUpdateEventInput, McpToolChangeInput, SessionEvent, TurnStartEventInput, UserMessageEventInput } from "../src/events.ts"

const CREATED_AT = "2026-09-19T00:00:00.000Z"
const FIRST_PROJECT_ID = "00000000-0000-4000-8000-000000000001"
const SECOND_PROJECT_ID = "00000000-0000-4000-8000-000000000002"
const MODEL = { providerId: "provider-1", protocol: "responses" as const, modelId: "model-1", name: "Model 1", reasoningLevel: "medium" }

/**
 * 为每个测试 Session 建立目录并指向同一个测试数据库。
 * @param root 当前测试使用的隔离临时目录。
 * @param sessionId 要创建或访问的 Session 身份。
 * @param group 事件所属的 Project 分组，默认使用首个测试 Project。
 * @param overrides 覆盖默认时间、事件 ID 等日志构造参数。
 * @returns 已创建目录对应的日志构造参数，指向当前测试的共享数据库。
 * @throws Error 断言或临时存储操作失败时传播，由测试入口报告失败。
 */
async function fixture(root: string, sessionId: string, group = FIRST_PROJECT_ID, overrides = {}): Promise<FileSessionEventLogOptions> {
  const sessionDirectory = join(root, group, sessionId)
  await mkdir(sessionDirectory, { recursive: true })
  return {
    sessionId, projectGroupId: group, sessionDirectory,
    now: () => new Date(CREATED_AT), ...overrides,
  }
}

/**
 * 新 Turn 的两个待持久化事件。
 * @param turn 待提交的新 Turn 编号。
 * @param messageId 用户消息的稳定身份，默认按 Turn 编号生成。
 * @returns 按 turn/start、user/message 顺序排列的首批事件。
 */
function turnBatch(
  turn: number, messageId = `message-${turn}`,
): [TurnStartEventInput, UserMessageEventInput] {
  return [
    { type: "turn/start" as const, turn, model: MODEL },
    {
      type: "user/message" as const, turn,
      message: { id: messageId, role: "user" as const, content: [{ type: "text" as const, text: "你好" }] },
    },
  ]
}

/**
 * 验证首次事务提交、顺序读取和单条追加。
 * @param root 当前测试使用的隔离临时目录。
 * @returns 当前场景的断言及异步操作完成后解析。
 * @throws Error 断言或临时存储操作失败时传播，由测试入口报告失败。
 */
async function testCreateReadAppend(root: string): Promise<void> {
  let nextId = 1
  const options = await fixture(root, "normal", FIRST_PROJECT_ID, { createEventId: () => `event-${nextId++}` })
  const log = createFileSessionEventLog(options)
  await assert.rejects(log.readEvents(), /Missing or empty/)
  const first = await log.appendTurnStartAndUserMessage(turnBatch(1))
  assert.deepEqual(first.map((event) => event.seq), [1, 2])
  assert.equal(first[1].origin, undefined)
  assert.deepEqual(await log.readEvents(), first)
  const end = await log.appendEvent({ type: "turn/end", turn: 1, reason: "completed" })
  assert.equal(end.seq, 3)
  assert.equal(end.eventId, "event-3")
  assert.deepEqual(await log.readEvents(), [...first, end])
  assert.equal((await lstat(join(options.sessionDirectory, "events.jsonl"))).isFile(), true)
}

/**
 * 验证 CLI、桌面和 Team 成员的日志拒绝内存片段，完整块仍取得下一个序号。
 * @param root 当前测试使用的隔离临时目录。
 * @returns 三种日志的写入边界断言完成。
 */
async function testStreamWriteGuard(root: string): Promise<void> {
  for (const [sessionId, settings] of [
    ["stream-cli", {}],
    ["stream-desktop", { desktop: true }],
    ["stream-member", { desktop: true, team: true }],
  ] as const) {
    const options = await fixture(root, sessionId, FIRST_PROJECT_ID, settings)
    const log = createFileSessionEventLog(options)
    await log.appendTurnStartAndUserMessage(turnBatch(1))
    await log.appendEvent({ type: "step/start", turn: 1, step: 1 })
    await assert.rejects(log.appendEvent({ type: "assistant/block_start", turn: 1, step: 1,
      blockId: "b", index: 0, blockType: "text" }), /只能在内存中发布/)
    await assert.rejects(log.appendEvent({ type: "assistant/block_delta", turn: 1, step: 1,
      blockId: "b", delta: { type: "text", text: "片段" } }), /只能在内存中发布/)
    const end = await log.appendEvent({ type: "assistant/block_end", turn: 1, step: 1,
      blockId: "b", index: 0, block: { type: "text", text: "完整块" } })
    assert.equal(end.seq, 4)
    const events = await log.readEvents() as SessionEvent[]
    assert.deepEqual(events.map((event) => event.type), ["turn/start", "user/message", "step/start", "assistant/block_end"])
    assert.deepEqual(events.at(-1), end)
  }
}

/**
 * 验证同一 Session 跨访问器并发写入仍按调用顺序分配 seq。
 * @param root 当前测试使用的隔离临时目录。
 * @returns 当前场景的断言及异步操作完成后解析。
 * @throws Error 断言或临时存储操作失败时传播，由测试入口报告失败。
 */
async function testConcurrentAppend(root: string): Promise<void> {
  const options = await fixture(root, "concurrent")
  const log = createFileSessionEventLog(options)
  await log.appendTurnStartAndUserMessage(turnBatch(1))
  const other = createFileSessionEventLog(options)
  const [step, end] = await Promise.all([
    log.appendEvent({ type: "step/end", turn: 1, step: 1, reason: "error" }),
    other.appendEvent({ type: "turn/end", turn: 1, reason: "error" }),
  ])
  assert.deepEqual([step.seq, end.seq], [3, 4])
  assert.deepEqual((await log.readEvents() as SessionEvent[]).map((event) => event.seq), [1, 2, 3, 4])
}

/**
 * 验证一个数据库内同名 Session 在不同分组中隔离。
 * @param root 当前测试使用的隔离临时目录。
 * @returns 当前场景的断言及异步操作完成后解析。
 * @throws Error 断言或临时存储操作失败时传播，由测试入口报告失败。
 */
async function testIsolation(root: string): Promise<void> {
  const left = createFileSessionEventLog(await fixture(root, "same-id", FIRST_PROJECT_ID))
  const right = createFileSessionEventLog(await fixture(root, "same-id", SECOND_PROJECT_ID))
  const sibling = createFileSessionEventLog(await fixture(root, "another-id", FIRST_PROJECT_ID))
  await left.appendTurnStartAndUserMessage(turnBatch(1, "left"))
  await right.appendTurnStartAndUserMessage(turnBatch(1, "right"))
  await sibling.appendTurnStartAndUserMessage(turnBatch(1, "sibling"))
  assert.equal((await left.readEvents() as SessionEvent[])[1].type, "user/message")
  assert.equal((await right.readEvents() as SessionEvent[])[1].type, "user/message")
  assert.notDeepEqual(await left.readEvents(), await right.readEvents())
  assert.notDeepEqual(await left.readEvents(), await sibling.readEvents())
}

/**
 * 验证下一 Turn 编号和首批事件的事务原子性。
 * @param root 当前测试使用的隔离临时目录。
 * @returns 当前场景的断言及异步操作完成后解析。
 * @throws Error 断言或临时存储操作失败时传播，由测试入口报告失败。
 */
async function testTurnBatch(root: string): Promise<void> {
  const options = await fixture(root, "batch")
  const log = createFileSessionEventLog(options)
  await assert.rejects(log.appendTurnStartAndUserMessage(turnBatch(2)), /First session Turn must be 1/)
  await assert.rejects(log.readEvents(), /Missing or empty/)
  await log.appendTurnStartAndUserMessage(turnBatch(1))
  await assert.rejects(log.appendTurnStartAndUserMessage(turnBatch(2)), /尚未完整结束/)
  await log.appendEvent({ type: "turn/end", turn: 1, reason: "completed" })
  await assert.rejects(log.appendTurnStartAndUserMessage(turnBatch(3)), /编号不连续/)
  const before = await log.readEvents()
  const update: ContextUpdateEventInput = {
    type: "context_update", turn: 2,
    source: { type: "agents_md", path: join(root, "AGENTS.md"), hash: "hash", fullContent: "current rules" },
    content: "workspace rules changed",
  }
  await assert.rejects(log.appendTurnStartAndUserMessage(turnBatch(2), [{ ...update, turn: 3 }]), /does not match/)
  assert.deepEqual(await log.readEvents(), before)
  const second = await log.appendTurnStartAndUserMessage(turnBatch(2), [update])
  assert.deepEqual(second.map(({ seq, type }) => [seq, type]), [[4, "context_update"], [5, "turn/start"], [6, "user/message"]])

  const duplicate = createFileSessionEventLog(await fixture(root, "duplicate-id", FIRST_PROJECT_ID, {
    createEventId: () => "same-id",
  }))
  await assert.rejects(duplicate.appendTurnStartAndUserMessage(turnBatch(1)), /Duplicate event ID/)
  await assert.rejects(duplicate.readEvents(), /Missing or empty/)
}

async function testMcpBatch(root: string): Promise<void> {
  const options = await fixture(root, "mcp-batch")
  const ids = ["turn", "user", "remove-rolled-back", "user", "remove", "add"]
  const log = createFileSessionEventLog({ ...options, createEventId: () => ids.shift()! })
  const first = await log.appendTurnStartAndUserMessage(turnBatch(1))
  const source = { turn: 1, step: 1, toolCallEventId: "call-1" }
  const changes: McpToolChangeInput[] = [
    { ...source, type: "mcp/tools_removed", toolNames: ["old-tool"] },
    { ...source, type: "mcp/tools_added", tools: [{
      entry: { name: "new-tool", serverId: "server", originalToolName: "tool", definitionHash: "a".repeat(64), estimatedTokens: 1, lastCalledAt: 0 },
      definition: { name: "new-tool", inputSchema: { type: "object" } },
    }] },
  ]
  await assert.rejects(log.appendMcpToolChanges(changes), /Duplicate event ID/)
  assert.deepEqual(await log.readEvents(), first)

  const committed = await log.appendMcpToolChanges(changes)
  assert.deepEqual(committed.map((event) => [event.seq, event.type]), [[3, "mcp/tools_removed"], [4, "mcp/tools_added"]])
  assert.deepEqual(await log.readEvents(), [...first, ...committed])

  ids.push("atomic-removed-rollback", "atomic-added-rollback", "user", "atomic-removed", "atomic-added", "atomic-result")
  const result = () => ({
    ...source, type: "tool/result" as const, toolCallId: "model-call-1", blockId: "1:1:0",
    result: { status: "success" as const, content: [{ type: "text" as const, text: "Loaded 1 tools." }] },
  })
  await assert.rejects(log.appendToolResult(result(), changes), /Duplicate event ID/)
  assert.deepEqual(await log.readEvents(), [...first, ...committed])
  const atomic = await log.appendToolResult(result(), changes)
  assert.deepEqual(atomic.map(({ seq, type }) => [seq, type]), [
    [5, "mcp/tools_removed"], [6, "mcp/tools_added"], [7, "tool/result"],
  ])
  assert.deepEqual(await log.readEvents(), [...first, ...committed, ...atomic])
}

/**
 * 依次执行当前文件的持久化与恢复场景，并按现有清理流程释放临时资源。
 * @returns 当前场景的断言及异步操作完成后解析。
 * @throws Error 断言或临时存储操作失败时传播，由测试入口报告失败。
 */
/** Forces a collision on the message insert after inserting its block. */
async function testResponseBatch(root: string): Promise<void> {
  const options = await fixture(root, "response-batch")
  const ids = ["turn", "user", "step", "rolled-back", "user", "block", "message"]
  const log = createFileSessionEventLog({ ...options, createEventId: () => ids.shift()! })
  const [turn, user] = await log.appendTurnStartAndUserMessage(turnBatch(1))
  const step = await log.appendEvent({ type: "step/start", turn: 1, step: 1 })
  const block = { type: "text", text: "complete" } as const
  const blocks = [{ type: "assistant/block_end" as const, turn: 1, step: 1, index: 0, blockId: "block", block }]
  const message = {
    type: "assistant/message" as const, turn: 1, step: 1, model: turn.model,
    message: { id: "response", role: "assistant" as const },
  }
  await assert.rejects(log.appendAssistantResponse(blocks, message))
  assert.deepEqual(await log.readEvents(), [turn, user, step])
  const written = await log.appendAssistantResponse(blocks, message)
  assert.deepEqual(written.map((entry) => [entry.seq, entry.type]), [[4, "assistant/block_end"], [5, "assistant/message"]])
  const rows = (await log.readEvents()).slice(3)
  assert.deepEqual(rows, written)
  assert.equal(rows[1].type, "assistant/message")
  assert.ok(rows[1].type === "assistant/message" && !("content" in rows[1].message))
  assert.ok(rows[0].type === "assistant/block_end")
  assert.deepEqual(rows[0].block, block)
}

/** Verifies UTF-8 JSONL, torn writes, full vs. tail validation and delivery constraints. */
async function testJsonlRecovery(root: string): Promise<void> {
  const options = await fixture(root, "recovery")
  const file = join(options.sessionDirectory, "events.jsonl")
  const log = createFileSessionEventLog(options)
  assert.deepEqual(await log.readEvents(true), [])
  await assert.rejects(lstat(file), { code: "ENOENT" })
  await writeFile(file, '{"eventId":"cut"')
  assert.deepEqual(await log.readEvents(true), [])
  assert.equal((await lstat(file)).size, 0)
  await assert.rejects(log.readEvents(false), /Missing or empty/)
  const first = await log.appendTurnStartAndUserMessage(turnBatch(1))
  const complete = first.map((event) => JSON.stringify(event)).join("\n") + "\n"
  assert.equal(await readFile(file, "utf8"), complete)
  await appendFile(file, '{"eventId":"cut"')
  assert.deepEqual(await log.readEvents(), first)
  assert.equal(await readFile(file, "utf8"), complete)
  const committed = await Promise.all(Array.from({ length: 10 }, async (_, index) => {
    const event = await log.appendEvent({ type: "step/start", turn: 1, step: index + 1 })
    const snapshot = await log.readEvents()
    assert.ok(snapshot.some((entry) => entry.eventId === event.eventId))
    return event
  }))
  assert.deepEqual(committed.map(({ seq }) => seq), Array.from({ length: 10 }, (_, index) => index + 3))
  const longBlock = await log.appendEvent({
    type: "assistant/block_end", turn: 1, step: 10, index: 0, blockId: "long", block: { type: "text", text: "汉".repeat(10_000) },
  })
  const healthy = await readFile(file, "utf8")
  const boundary = await log.readBounds()
  assert.deepEqual(boundary, [first[0], longBlock])
  for (const line of ["", "bad JSON", JSON.stringify({ ...first[0], seq: 9 }),
    JSON.stringify({ ...first[0], sessionId: "wrong" }), JSON.stringify({ ...first[1], seq: 1, issueIds: [1], deliveryIds: ["a"] }),
    JSON.stringify({ ...first[1], seq: 1, origin: "team_issue", issueIds: [1] }),
    JSON.stringify({ ...first[1], seq: 1, origin: "team_issue", issueIds: [1, 2], deliveryIds: ["a"] }),
    JSON.stringify({ ...first[1], seq: 1, origin: "team_issue", issueIds: [1, 1], deliveryIds: ["a", "b"] })]) {
    const corrupt = line + "\n" + healthy.slice(healthy.indexOf("\n") + 1)
    await writeFile(file, corrupt)
    await assert.rejects(log.readEvents(), /events\.jsonl:1/)
    assert.equal(await readFile(file, "utf8"), corrupt)
  }
  await writeFile(file, "bad JSON\n" + healthy.slice(healthy.indexOf("\n") + 1))
  const end = await log.appendEvent({ type: "turn/end", turn: 1, reason: "error" })
  assert.equal(end.seq, longBlock.seq + 1)
  await assert.rejects(log.readEvents(), /events\.jsonl:1/)
}

/** Replays a torn opening batch from disk without consuming the user's message or context. */
async function testIncompleteTurnStart(root: string): Promise<void> {
  const options = await fixture(root, "torn-turn-start")
  const path = join(options.sessionDirectory, "events.jsonl")
  const log = createFileSessionEventLog(options)
  const first = await log.appendTurnStartAndUserMessage(turnBatch(1))
  const opening = JSON.stringify(first[0]) + "\n"
  await writeFile(path, opening)
  assert.equal(await log.hasCommittedLines(), false)
  assert.deepEqual(await log.readEvents(true), [])
  assert.equal(await readFile(path, "utf8"), "")

  await log.appendTurnStartAndUserMessage(turnBatch(1))
  await log.appendEvent({ type: "turn/end", turn: 1, reason: "completed" })
  const before = await readFile(path, "utf8")
  const context: ContextUpdateEventInput = {
    type: "context_update", turn: 2, content: "new rules",
    source: { type: "agents_md", path: join(root, "AGENTS.md"), hash: "hash", fullContent: "new rules" },
  }
  const batch = await log.appendTurnStartAndUserMessage(turnBatch(2), [context])
  const prefix = before + batch.slice(0, 2).map((event) => JSON.stringify(event) + "\n").join("")
  await writeFile(path, prefix + '{"type":"user/message"')
  const reopened = createFileSessionEventLog(options)
  assert.deepEqual((await reopened.readEvents()).map(({ seq }) => seq), [1, 2, 3])
  assert.equal(await readFile(path, "utf8"), before)
  const retried = await reopened.appendTurnStartAndUserMessage(turnBatch(2), [context])
  assert.deepEqual(retried.map(({ seq }) => seq), [4, 5, 6])

  const damaged = prefix + "{}\n"
  await writeFile(path, damaged)
  await assert.rejects(reopened.readEvents(), /events\.jsonl:6/)
  assert.equal(await readFile(path, "utf8"), damaged)
}

/** Counts durable batch flushes on the actual FileHandle prototype. */
async function testSync(root: string): Promise<void> {
  const options = await fixture(root, "sync")
  const probe = await open(join(root, "probe"), "w")
  const prototype = Object.getPrototypeOf(probe) as typeof probe
  const original = prototype.sync
  let calls = 0
  prototype.sync = function () {
    calls++
    return original.call(this)
  }
  try {
    const log = createFileSessionEventLog(options)
    await log.appendTurnStartAndUserMessage(turnBatch(1))
    await log.appendEvent({ type: "step/start", turn: 1, step: 1 })
    assert.equal(calls, 1)
    await log.appendEvent({ type: "turn/end", turn: 1, reason: "completed" })
    assert.equal(calls, 2)
  } finally {
    prototype.sync = original
    await probe.close()
  }
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "minou-event-log-"))
  try {
    for (const test of [testCreateReadAppend, testStreamWriteGuard, testConcurrentAppend, testIsolation,
      testTurnBatch, testMcpBatch, testResponseBatch, testJsonlRecovery, testIncompleteTurnStart, testSync]) await test(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

main().catch((error: unknown) => { console.error(error); process.exitCode = 1 })
