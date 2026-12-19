import assert from "node:assert/strict"
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

import { createFileSessionEventLog, initializeSessionEventDatabase } from "../src/event-log.ts"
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
    sessionId, projectGroupId: group, sessionDirectory, databasePath: join(root, "events.sqlite"),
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
  await assert.rejects(log.readEvents(), /数据库不存在/)
  const first = await log.appendTurnStartAndUserMessage(turnBatch(1))
  assert.deepEqual(first.map((event) => event.seq), [1, 2])
  assert.equal(first[1].origin, undefined)
  assert.deepEqual(await log.readEvents(), first)
  const end = await log.appendEvent({ type: "turn/end", turn: 1, reason: "completed" })
  assert.equal(end.seq, 3)
  assert.equal(end.eventId, "event-3")
  assert.deepEqual(await log.readEvents(), [...first, end])
  assert.equal((await lstat(options.databasePath)).isFile(), true)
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
  await assert.rejects(log.appendTurnStartAndUserMessage(turnBatch(2)), /首个 Turn 必须为 1/)
  await assert.rejects(log.readEvents(), /不存在或无法访问/)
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
  await assert.rejects(log.appendTurnStartAndUserMessage(turnBatch(2), undefined, undefined, [{ ...update, turn: 3 }]), /不匹配/)
  await assert.rejects(log.appendTurnStartAndUserMessage(turnBatch(2), undefined, () => { throw new Error("abort batch") }, [update]), /abort batch/)
  assert.deepEqual(await log.readEvents(), before)
  const second = await log.appendTurnStartAndUserMessage(turnBatch(2), undefined, undefined, [update])
  assert.deepEqual(second.map(({ seq, type }) => [seq, type]), [[4, "context_update"], [5, "turn/start"], [6, "user/message"]])

  const duplicate = createFileSessionEventLog(await fixture(root, "duplicate-id", FIRST_PROJECT_ID, {
    createEventId: () => "same-id",
  }))
  await assert.rejects(duplicate.appendTurnStartAndUserMessage(turnBatch(1)), /无法追加/)
  await assert.rejects(duplicate.readEvents(), /不存在或无法访问/)
}

/**
 * 验证 Router 与 member 的通知消费、回滚、开轮配对和重开后的历史。
 * @param root 当前测试使用的隔离临时目录。
 * @returns 两种事件表的通知事务断言完成。
 * @throws Error 断言或临时存储操作失败时传播。
 */
async function testTeamNotificationTransactions(root: string): Promise<void> {
  for (const team of [false, true]) {
    const options = await fixture(root, team ? "notification-member" : "notification-router", FIRST_PROJECT_ID, { team, desktop: true })
    await initializeSessionEventDatabase(options.databasePath, true)
    const log = createFileSessionEventLog(options)
    const table = team ? "team_session_events" : "session_events"
    const db = new DatabaseSync(options.databasePath)
    try {
      db.exec("CREATE TABLE IF NOT EXISTS test_unread_notification (id TEXT PRIMARY KEY) STRICT")
      const insertUnread = db.prepare("INSERT INTO test_unread_notification VALUES (?)")
      const unreadIds = db.prepare("SELECT id FROM test_unread_notification ORDER BY id")
      const [start] = turnBatch(1)
      const [nextStart] = turnBatch(2)

      /**
       * 用日志传入的连接删除伪队首并生成一条通知消息。
       * @param connection 日志当前事务的连接。
       * @param turn 通知进入的 Turn 编号。
       * @returns 通知输入，队列为空时返回 undefined。
       * @throws Error 当伪队列读写失败时抛出。
       */
      const consume = (connection: DatabaseSync, turn: number): UserMessageEventInput | undefined => {
        const row = connection.prepare("SELECT id FROM test_unread_notification ORDER BY id LIMIT 1").get()
        if (typeof row?.id !== "string") return undefined
        connection.prepare("DELETE FROM test_unread_notification WHERE id = ?").run(row.id)
        return turnBatch(turn, row.id)[1]
      }

      assert.equal(await log.appendTeamNotificationTurn(start, (connection) => consume(connection, 1)), undefined)
      assert.deepEqual(await log.readEvents(true), [])
      insertUnread.run("first-notification")
      assert.equal(await log.appendTeamNotificationTurn(start, (connection) => {
        assert.ok(consume(connection, 1))
        return undefined
      }), undefined)
      assert.deepEqual(unreadIds.all().map((row) => row.id), ["first-notification"])
      await assert.rejects(log.appendTeamNotificationTurn(start, (connection) => consume(connection, 2)), /批次编号无效/)
      await assert.rejects(log.appendTeamNotificationTurn(nextStart, (connection) => consume(connection, 2)), /首个 Turn 必须为 1/)

      const insertFailure = `CREATE TRIGGER test_notification_insert_failure BEFORE INSERT ON ${table}
        WHEN NEW.type = 'user/message' AND json_extract(NEW.event_json, '$.origin') = 'team_issue'
        BEGIN SELECT RAISE(ABORT, 'simulated notification insert failure'); END`
      db.exec(insertFailure)
      await assert.rejects(log.appendTeamNotificationTurn(start, (connection) => consume(connection, 1)), /无法追加 Session Event/)
      assert.deepEqual(await log.readEvents(true), [])
      assert.deepEqual(unreadIds.all().map((row) => row.id), ["first-notification"])
      db.exec("DROP TRIGGER test_notification_insert_failure")

      const opened = await log.appendTeamNotificationTurn(start, (connection) => consume(connection, 1))
      assert.ok(opened)
      assert.deepEqual(opened.map(({ seq, type, turn }) => [seq, type, turn]), [[1, "turn/start", 1], [2, "user/message", 1]])
      assert.equal(opened[1].origin, "team_issue")
      assert.equal(opened[1].message.id, "first-notification")
      assert.deepEqual(unreadIds.all(), [])

      insertUnread.run("active-notification")
      await assert.rejects(log.appendTeamNotificationTurn(nextStart, (connection) => consume(connection, 2)), /尚未完整结束/)
      await assert.rejects(log.appendTeamNotification(2, (connection) => consume(connection, 2)), /需要活动的 Turn 2/)
      await assert.rejects(log.appendTeamNotification(1, (connection) => consume(connection, 2)), /目标 Turn 不匹配/)
      db.exec(insertFailure)
      await assert.rejects(log.appendTeamNotification(1, (connection) => consume(connection, 1)), /无法追加 Session Event/)
      assert.deepEqual(await log.readEvents(), opened)
      assert.deepEqual(unreadIds.all().map((row) => row.id), ["active-notification"])
      db.exec("DROP TRIGGER test_notification_insert_failure")

      const reopened = createFileSessionEventLog(options)
      const [active, empty, ended] = await Promise.all([
        log.appendTeamNotification(1, (connection) => consume(connection, 1)),
        reopened.appendTeamNotification(1, (connection) => consume(connection, 1)),
        log.appendEvent({ type: "turn/end", turn: 1, reason: "completed" }),
      ])
      assert.ok(active)
      assert.equal(active.seq, 3)
      assert.equal(active.origin, "team_issue")
      assert.equal(active.message.id, "active-notification")
      assert.equal(empty, undefined)
      assert.equal(ended.seq, 4)
      assert.deepEqual(unreadIds.all(), [])
      assert.equal(await reopened.appendTeamNotificationTurn(nextStart, (connection) => consume(connection, 2)), undefined)
      assert.deepEqual(await reopened.readEvents(), [...opened, active, ended])

      db.prepare(`UPDATE ${table} SET event_json = json_set(event_json, '$.origin', 'unknown')
        WHERE project_group_id = ? AND session_id = ? AND seq = 2`).run(options.projectGroupId, options.sessionId)
      await assert.rejects(reopened.readEvents(), /第 2 条用户消息来源无效/)
    } finally {
      db.close()
    }
  }
}

/**
 * 验证数据库缺失、损坏和事件内容损坏会明确报错。
 * @param root 当前测试使用的隔离临时目录。
 * @returns 当前场景的断言及异步操作完成后解析。
 * @throws Error 断言或临时存储操作失败时传播，由测试入口报告失败。
 */
async function testReadFailures(root: string): Promise<void> {
  const missingDirectory = createFileSessionEventLog({
    sessionId: "missing", projectGroupId: FIRST_PROJECT_ID,
    sessionDirectory: join(root, "missing"), databasePath: join(root, "events.sqlite"),
  })
  await assert.rejects(missingDirectory.readEvents(), /Session 目录不存在/)
  const otherDatabase = await fixture(root, "corrupt", FIRST_PROJECT_ID, { databasePath: join(root, "corrupt.sqlite") })
  await writeFile(otherDatabase.databasePath, "not-a-sqlite-database")
  await initializeSessionEventDatabase(otherDatabase.databasePath)
  await assert.rejects(createFileSessionEventLog(otherDatabase).readEvents(), /无法读取 Session Event Log/)

  const db = new DatabaseSync(join(root, "events.sqlite"))
  try {
    db.prepare("UPDATE session_events SET event_json = ? WHERE project_group_id = ? AND session_id = ? AND seq = ?")
      .run("not-json", FIRST_PROJECT_ID, "normal", 1)
  } finally {
    db.close()
  }
  const normal = createFileSessionEventLog(await fixture(root, "normal"))
  await assert.rejects(normal.readEvents(), /不是有效 JSON/)
}

/**
 * 验证非法身份、序号边界和单事件写入失败不改变日志。
 * @param root 当前测试使用的隔离临时目录。
 * @returns 当前场景的断言及异步操作完成后解析。
 * @throws Error 断言或临时存储操作失败时传播，由测试入口报告失败。
 */
async function testAppendFailures(root: string): Promise<void> {
  assert.throws(() => createFileSessionEventLog({
    sessionId: "session", projectGroupId: "0", sessionDirectory: root,
    databasePath: join(root, "events.sqlite"),
  }), /projectId 无效/)
  for (const sessionId of ["", ".", "..", "nested/session", "nested\\session"]) {
    assert.throws(() => createFileSessionEventLog({
      sessionId, projectGroupId: FIRST_PROJECT_ID, sessionDirectory: root, databasePath: join(root, "events.sqlite"),
    }), /Session ID 必须/)
  }
  assert.throws(() => createFileSessionEventLog({
    sessionId: "relative", projectGroupId: FIRST_PROJECT_ID,
    sessionDirectory: "relative/path", databasePath: join(root, "events.sqlite"),
  }), /Session 目录必须是绝对路径/)
  const options = await fixture(root, "empty-id", FIRST_PROJECT_ID, { createEventId: () => "" })
  const log = createFileSessionEventLog(options)
  await assert.rejects(log.appendTurnStartAndUserMessage(turnBatch(1)), /事件 ID 不能为空/)
  await assert.rejects(log.readEvents(), /不存在或无法访问/)

  const good = createFileSessionEventLog(await fixture(root, "empty-id"))
  await good.appendTurnStartAndUserMessage(turnBatch(1))
  const before = await good.readEvents()
  await assert.rejects(log.appendEvent({ type: "turn/end", turn: 1, reason: "error" }), /事件 ID 不能为空/)
  assert.deepEqual(await good.readEvents(), before)
}

/**
 * 验证末尾 seq 无效或耗尽时不能继续追加。
 * @param root 当前测试使用的隔离临时目录。
 * @returns 当前场景的断言及异步操作完成后解析。
 * @throws Error 断言或临时存储操作失败时传播，由测试入口报告失败。
 */
async function testSequenceFailures(root: string): Promise<void> {
  for (const [sessionId, seq, expected] of [
    ["invalid-seq", 0, /末尾事件缺少有效 seq/],
    ["exhausted-seq", Number.MAX_SAFE_INTEGER, /seq 已达到安全整数上限/],
  ] as const) {
    const log = createFileSessionEventLog(await fixture(root, sessionId))
    await log.appendTurnStartAndUserMessage(turnBatch(1))
    const db = new DatabaseSync(join(root, "events.sqlite"))
    try {
      const event = (await log.readEvents() as SessionEvent[])[1]
      if (seq === 0) {
        db.prepare("DELETE FROM session_events WHERE project_group_id = ? AND session_id = ? AND seq = 1")
          .run(FIRST_PROJECT_ID, sessionId)
      }
      db.prepare(`UPDATE session_events SET seq = ?, event_json = ?
        WHERE project_group_id = ? AND session_id = ? AND seq = 2`)
        .run(seq, JSON.stringify({ ...event, seq }), FIRST_PROJECT_ID, sessionId)
    } finally {
      db.close()
    }
    await assert.rejects(log.appendEvent({ type: "turn/end", turn: 1, reason: "error" }), expected)
  }
}

/**
 * 验证单条追加只检查尾部，批量与全量读取仍报告旧记录损坏。
 * @param root 当前测试使用的隔离临时目录。
 * @returns 各写入和读取路径的校验边界断言完成。
 * @throws Error 断言或临时存储操作失败时传播。
 */
async function testAppendValidationScope(root: string): Promise<void> {
  const options = await fixture(root, "append-validation-scope")
  const log = createFileSessionEventLog(options)
  await log.appendTurnStartAndUserMessage(turnBatch(1))
  const db = new DatabaseSync(options.databasePath)
  try {
    const corrupt = db.prepare(`UPDATE session_events SET event_json = 'not-json'
      WHERE project_group_id = ? AND session_id = ? AND seq = ?`)
    corrupt.run(options.projectGroupId, options.sessionId, 1)
    const end = await log.appendEvent({ type: "turn/end", turn: 1, reason: "completed" })
    assert.equal(end.seq, 3)

    const remove: McpToolChangeInput = {
      type: "mcp/tools_removed", turn: 1, step: 1, toolCallEventId: "call-1", toolNames: ["old-tool"],
    }
    await assert.rejects(log.appendMcpToolChanges([remove]), /第 1 条不是有效 JSON/)
    await assert.rejects(log.appendTurnStartAndUserMessage(turnBatch(2)), /第 1 条不是有效 JSON/)
    await assert.rejects(log.readEvents(), /第 1 条不是有效 JSON/)

    corrupt.run(options.projectGroupId, options.sessionId, end.seq)
    await assert.rejects(log.appendEvent({ type: "turn/end", turn: 1, reason: "error" }), /末尾事件不是有效 JSON/)
  } finally {
    db.close()
  }
}

/**
 * 验证 MCP 增量保留提交顺序，后一条写入失败时整批回滚。
 * @param root 当前测试使用的隔离临时目录。
 * @returns MCP 批次的顺序、原子性和回滚后续写断言完成。
 * @throws Error 断言或临时存储操作失败时传播。
 */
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
  await assert.rejects(log.appendMcpToolChanges(changes), /无法追加/)
  assert.deepEqual(await log.readEvents(), first)

  const committed = await log.appendMcpToolChanges(changes)
  assert.deepEqual(committed.map((event) => [event.seq, event.type]), [[3, "mcp/tools_removed"], [4, "mcp/tools_added"]])
  assert.deepEqual(await log.readEvents(), [...first, ...committed])

  ids.push("atomic-removed-rollback", "atomic-added-rollback", "user", "atomic-removed", "atomic-added", "atomic-result")
  const result = () => ({
    ...source, type: "tool/result" as const, toolCallId: "model-call-1", blockId: "1:1:0",
    result: { status: "success" as const, content: [{ type: "text" as const, text: "Loaded 1 tools." }] },
  })
  await assert.rejects(log.appendToolResult(result, changes), /无法追加/)
  assert.deepEqual(await log.readEvents(), [...first, ...committed])
  const atomic = await log.appendToolResult(result, changes)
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
  const db = new DatabaseSync(options.databasePath, { readOnly: true })
  try {
    const rows = db.prepare("SELECT event_json FROM session_events WHERE session_id = ? AND seq >= 4 ORDER BY seq").all(options.sessionId)
    assert.deepEqual(rows.map(({ event_json }) => JSON.parse(String(event_json))), written)
    assert.equal("content" in JSON.parse(String(rows[1].event_json)).message, false)
    assert.deepEqual(JSON.parse(String(rows[0].event_json)).block, block)
  } finally { db.close() }
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "minou-session-event-log-"))
  try {
    await testCreateReadAppend(root)
    await testStreamWriteGuard(root)
    await testConcurrentAppend(root)
    await testIsolation(root)
    await testTurnBatch(root)
    await testTeamNotificationTransactions(root)
    await testReadFailures(root)
    await testAppendFailures(root)
    await testSequenceFailures(root)
    await testAppendValidationScope(root)
    await testMcpBatch(root)
    await testResponseBatch(root)
    await testAppendDoesNotReparseHistory(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
  console.log("event-log.test.ts: Session Event Log SQLite 读写断言通过")
}

/**
 * 验证单条追加读取量不随历史事件总量增长，且完整读取仍保留全部事件。
 * @param root 当前测试使用的隔离临时目录。
 * @returns 追加成本与完整历史读取断言通过。
 * @throws Error 断言或临时存储操作失败时传播。
 */
async function testAppendDoesNotReparseHistory(root: string): Promise<void> {
  const options = await fixture(root, "long-history")
  const log = createFileSessionEventLog(options)
  await log.appendTurnStartAndUserMessage(turnBatch(1))
  const db = new DatabaseSync(options.databasePath)
  try {
    const insert = db.prepare("INSERT INTO session_events VALUES (?, ?, ?, ?, ?, ?, ?)")
    db.exec("BEGIN")
    for (let seq = 3; seq <= 1002; seq++) {
      const value = { sessionId: options.sessionId, seq, eventId: `block-${seq}`, type: "assistant/block_end", createdAt: CREATED_AT,
        turn: 1, step: seq - 2, blockId: `b-${seq}`, index: 0, block: { type: "text", text: "x".repeat(200) } }
      insert.run(options.projectGroupId, options.sessionId, seq, value.eventId, value.type, CREATED_AT, JSON.stringify(value))
    }
    db.exec("COMMIT")
  } finally { db.close() }
  let parsedBytes = 0
  const parse = JSON.parse
  JSON.parse = (text, reviver) => { parsedBytes += Buffer.byteLength(text); return parse(text, reviver) }
  try {
    for (let index = 0; index < 10; index++) {
      const event = await log.appendEvent({ type: "step/start", turn: 1, step: 1001 + index })
      assert.equal(event.seq, 1003 + index)
    }
  } finally { JSON.parse = parse }
  assert.ok(parsedBytes < 10000, `十次追加不应重新解析整个历史，实际解析 ${parsedBytes} 字节`)
  assert.equal((await log.readEvents()).length, 1012)
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
