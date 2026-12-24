import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import { isSessionArchived, listArchivedSessionIds, updateSessionStatus } from "../src/session-status.ts"
import { Worker } from "node:worker_threads"
import { createFileSessionEventLog, initializeSessionRuntimeDatabase } from "../src/event-log.ts"
import type { ToolResultEventInput, UserMessageContent, UserMessageEventInput } from "../src/events.ts"
import type { DatabaseSync } from "node:sqlite"
import { listRunnableQueues, SessionMessageQueue, sessionTransaction, withSessionDatabase } from "../src/message-queue.ts"
import {
  insertTeamWorkspace, TeamStore, TeamStoreError,
  type ReadIssueResult, type TaskIssue, type TeamIdentity, type TeamIssue, type UnreadIssue,
} from "../src/team-store.ts"

const MODEL = { providerId: "p", protocol: "responses", modelId: "m", name: "Offline", reasoningLevel: "medium" } as const
const SETTINGS = { currentModel: MODEL, sandboxMode: "sandbox-read-only" } as const
const TEXT = { title: "Issue 标题", content: "Issue 正文" } as const
const MESSAGE: UserMessageContent = { content: [{ type: "text", text: "queued" }] }

/** 用两条独立线程和两个 SQLite 连接同时发起真实调用。 */
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads")
const { pathToFileURL } = require("node:url")
const { join } = require("node:path")

async function run() {
  const { path, entry, gate, method, args } = workerData
  const { TeamStore } = await import(pathToFileURL(join(entry, "team-store.ts")).href)

  const store = new TeamStore(path)
  const ready = new Int32Array(gate)
  Atomics.add(ready, 0, 1)
  Atomics.notify(ready, 0)
  while (Atomics.load(ready, 0) < 2) {
    if (Atomics.wait(ready, 0, 1, 5000) === "timed-out") throw new Error("另一线程未达到竞态起点")
  }
  return store[method](...args)
}
run().then(
  (value) => parentPort.postMessage({ ok: true, value }),
  (error) => parentPort.postMessage({ ok: false, code: error.code, message: error.message }),
)
`

/** 并发声明中的方法和可复制参数。 */
interface RaceCall {
  method: "createMember" | "publishIssue" | "updateTaskStatus" | "createIssueResult" | "manageTask"
  args: unknown[]
}

/** 保留业务成功值或失败类别，以验证竞争中落败的命令。 */
type RaceResult = { ok: true; value: unknown } | { ok: false; code?: string; message: string }

/**
 * 并发执行两个针对同一数据库的调用。
 * @param path 临时事件数据库。
 * @param calls 需要在同一屏障后执行的命令。
 * @returns 各线程观察到的提交结果。
 */
function race(path: string, calls: [RaceCall, RaceCall]): Promise<RaceResult[]> {
  const gate = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  const entry = resolve(dirname(process.argv[1]), "../src")
  return Promise.all(calls.map((call) => new Promise<RaceResult>((done, reject) => {
    const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { path, entry, gate, ...call } })
    worker.once("message", done)
    worker.once("error", reject)
    worker.once("exit", (code) => {
      if (code !== 0) reject(new Error(`SQLite 测试线程退出：${code}`))
    })
  })))
}

/**
 * 提取详情中的成功记录。
 * @param results 存储返回的详情数组。
 * @returns 首条已读记录。
 */
function issue(results: ReadIssueResult[]): TeamIssue {
  const result = results[0]
  assert.ok(result && "issue" in result)
  return result.issue
}

/**
 * 提取通过详情入口读取的父任务。
 * @param store Team 存储。
 * @param actor 当前已认证的会话。
 * @param id 任务编号。
 * @returns 当前持久任务。
 */
function task(store: TeamStore, actor: TeamIdentity, id: number): TaskIssue {
  const result = issue(store.readIssues(actor, id))
  assert.equal(result.type, "task")
  return result
}

/**
 * 验证真实 SQLite 的 Issue、成员、竞态和事件事务。
 */
async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "minou-team-store-"))
  try {
    const path = join(root, "session-runtime.sqlite")
    await initializeSessionRuntimeDatabase(path)
    let now = 100
    const store = new TeamStore(path, () => now)

    /** 创建独立 Workspace，便于检查每个流程的精确未读收件人。 */
    function router(label: string, status: "idle" | "running" = "idle"): TeamIdentity {
      const sessionId = `router-${label}`
      const identity: TeamIdentity = { role: "router", projectId: "default", workspaceId: `workspace-${label}`,
        routerId: sessionId, sessionId, sandboxMode: SETTINGS.sandboxMode }
      withSessionDatabase(path, (db) => sessionTransaction(db, () => insertTeamWorkspace(db, identity, status)))
      return identity
    }

    /** 创建成员并通过持久身份入口读回。 */
    function member(parent: TeamIdentity, name: string, description = "核对协作结果"): TeamIdentity {
      const id = store.createMember(parent, { name, description, identityPrompt: `你负责 ${name}` }, SETTINGS)
      return store.identity(parent.projectId, id)!
    }

    {
      const path = join(root, "console-runtime.sqlite")
      await initializeSessionRuntimeDatabase(path)
      const store = new TeamStore(path, () => now)
      const router = (label: string): TeamIdentity => {
        const identity = { role: "router", projectId: "default", workspaceId: label, routerId: label,
          sessionId: label, sandboxMode: SETTINGS.sandboxMode } satisfies TeamIdentity
        withSessionDatabase(path, (db) => sessionTransaction(db, () => insertTeamWorkspace(db, identity, "idle")))
        return identity
      }
      const member = (identity: TeamIdentity, name: string): TeamIdentity => {
        const id = store.createMember(identity, { name, description: "控制台成员", identityPrompt: "" }, SETTINGS)
        return store.identity(identity.projectId, id)!
      }
      // TC-01 through TC-04: event ordering, metadata, restart, and rollback.
      const consoleRouter = router("console")
      const consoleMember = member(consoleRouter, "控制台成员")
      const assignment = store.publishIssue(consoleRouter, { type: "task", title: "验收", content: "私有正文" }).id
      store.updateTaskStatus(consoleMember, assignment, "in_progress")
      const submit = () => store.createIssueResult(consoleMember, {
        type: "submission", taskId: assignment, title: "交付", content: "私有正文",
      }).id
      const review = (type: "acceptance" | "rejection", submissionId: number) =>
        store.createIssueResult(consoleRouter, { type, taskId: assignment, submissionId, title: "评审", content: "私有正文" })
      review("rejection", submit())
      review("acceptance", submit())
      store.closeMember(consoleRouter, "控制台成员")
      const events = store.listConsoleEvents(consoleRouter).events.reverse()
      assert.deepEqual(events.map(({ seq, type }) => [seq, type]), [
        [1, "member_created"], [2, "task_created"], [3, "task_status_changed"], [4, "submission_created"],
        [5, "review_rejected"], [6, "submission_created"], [7, "review_accepted"], [8, "member_closed"],
      ])
      assert.deepEqual(events[2]?.payload, { type: "task_status_changed", fromStatus: "todo", toStatus: "in_progress",
        assigneeId: consoleMember.sessionId })
      assert.equal(events[2]?.actorId, consoleMember.sessionId)
      assert.equal(events[2]?.targetId, consoleMember.sessionId)
      assert.equal(events[2]?.issueId, assignment)
      assert.ok(!JSON.stringify(events).includes("私有正文"))
      assert.deepEqual(new TeamStore(path).listConsoleEvents(consoleRouter).events, [...events].reverse())
      assert.deepEqual(store.listConsoleEvents(consoleRouter, { issueId: assignment }).events.map(({ type }) => type), [
        "review_accepted", "submission_created", "review_rejected", "submission_created", "task_status_changed", "task_created",
      ])
      assert.deepEqual(store.listConsoleEvents(consoleRouter, { issueId: events[3]!.issueId! }).events.map(({ type }) => type),
        ["submission_created"])

      const acceptedRouter = router("console-accepted")
      const acceptedMember = member(acceptedRouter, "验收成员")
      const acceptedTaskId = store.publishIssue(acceptedRouter, { type: "task", title: "首次通过", content: "任务正文" }).id
      store.updateTaskStatus(acceptedMember, acceptedTaskId, "in_progress")
      const acceptedSubmissionId = store.createIssueResult(acceptedMember, {
        type: "submission", taskId: acceptedTaskId, title: "交付", content: "交付正文",
      }).id
      store.createIssueResult(acceptedRouter, {
        type: "acceptance", taskId: acceptedTaskId, submissionId: acceptedSubmissionId, title: "通过", content: "验收正文",
      })
      const acceptedEvents = store.listConsoleEvents(acceptedRouter, { issueId: acceptedTaskId })
      assert.equal(acceptedEvents.totalCount, 4)
      assert.deepEqual(acceptedEvents.events.map(({ type }) => type),
        ["review_accepted", "submission_created", "task_status_changed", "task_created"])
      const firstAcceptedPage = store.listConsoleEvents(acceptedRouter, { issueId: acceptedTaskId, pageSize: 2 })
      const secondAcceptedPage = store.listConsoleEvents(acceptedRouter, { issueId: acceptedTaskId, page: 2, pageSize: 2 })
      assert.equal(firstAcceptedPage.totalPages, 2)
      assert.deepEqual([...firstAcceptedPage.events, ...secondAcceptedPage.events], acceptedEvents.events)
      assert.throws(() => member(consoleRouter, "控制台成员"), /已存在/)
      withSessionDatabase(path, (db) => db.exec(`CREATE TRIGGER console_event_test_failure
        BEFORE INSERT ON team_events WHEN NEW.type = 'notification_created'
        BEGIN SELECT RAISE(ABORT, 'simulated event failure'); END`))
      assert.throws(() => store.publishIssue(consoleRouter, { type: "notification", title: "失败", content: "失败", mentions: [] }),
        /simulated event failure/)
      assert.equal(store.getConsoleSnapshot(consoleRouter).issues.length, 5)
      assert.equal(store.latestConsoleEventSeq(consoleRouter), 8)
      withSessionDatabase(path, (db) => db.exec("DROP TRIGGER console_event_test_failure"))
      for (const trigger of ["user", "directed_wakeup", "polling"] as const) {
        assert.ok(store.transitionStatus(consoleRouter, "idle", { status: "running" }, undefined, trigger))
        assert.ok(store.transitionStatus(consoleRouter, "running", { status: "idle" }))
        assert.deepEqual(store.listConsoleEvents(consoleRouter, { pageSize: 2 }).events.map(({ payload }) => payload), [
          { type: "session_idle", role: "router" }, { type: "session_started", role: "router", trigger },
        ])
      }
      store.transitionStatus(consoleRouter, "idle", { status: "interrupted", reason: "运行异常", turn: 2 })
      store.transitionStatus(consoleRouter, "interrupted", { status: "idle" })
      store.transitionStatus(consoleRouter, "idle", { status: "running" })
      assert.equal(await store.settleOnStartup(async () => 3), 1)
      assert.deepEqual(store.listConsoleEvents(consoleRouter, { pageSize: 4 }).events.map(({ payload }) => payload), [
        { type: "session_interrupted", role: "router", reason: "应用在 Team 会话运行期间退出", turn: 3, source: "startup_settlement" },
        { type: "session_started", role: "router", trigger: "user" }, { type: "session_recovered", role: "router" },
        { type: "session_interrupted", role: "router", reason: "运行异常", turn: 2, source: "runtime" },
      ])

      // TC-05: SQL filtering, bounded snapshots and strict offset paging.
      const paging = router("paging")
      const recipient = member(paging, "分页成员")
      for (let index = 0; index < 54; index++) {
        store.publishIssue(paging, { type: "notification", title: "分页", content: "正文", mentions: [] })
      }
      const consoleSnapshot = store.getConsoleSnapshot(paging)
      assert.equal(consoleSnapshot.totalEventCount, 55)
      assert.deepEqual(consoleSnapshot.overviewEvents.map(({ seq }) => seq), [55, 54, 53, 52, 51])
      assert.equal(consoleSnapshot.members[0]?.unreadCount, 54)
      for (const page of [1, 2, 3]) {
        const result = store.listConsoleEvents(paging, { page })
        assert.equal(result.totalPages, 3)
        assert.deepEqual(result.events.map(({ seq }) => seq),
          Array.from({ length: page === 3 ? 15 : 20 }, (_, index) => 55 - (page - 1) * 20 - index))
      }
      assert.equal(store.listConsoleEvents(paging, { category: "collaboration" }).totalCount, 54)
      assert.equal(store.listConsoleEvents(paging, { participantId: recipient.sessionId, category: "dispatch" }).totalCount, 1)
      assert.equal(store.listConsoleEvents(paging, { issueId: 0, participantId: paging.routerId }).events[0]?.seq, 2)
      for (const pageSize of [0, 51]) assert.throws(() => store.listConsoleEvents(paging, { pageSize }), TypeError)
    }

    const archiveRouter = router("archive")
    const archiveMember = member(archiveRouter, "归档成员")
    const secondMember = member(archiveRouter, "第二成员")
    const { projectId, sessionId } = archiveRouter
    assert.equal(withSessionDatabase(path, (db) => db.prepare(
      "SELECT count(*) AS count FROM session_status WHERE status = 'normal'",
    ).get()?.count), 3)
    assert.throws(() => updateSessionStatus(path, projectId, archiveMember.sessionId, "archived"), /所属 Router/)
    assert.equal(store.transitionStatus(archiveMember, "idle", { status: "running" }), true)
    assert.throws(() => updateSessionStatus(path, projectId, sessionId, "archived"), /正在运行/)
    store.transitionStatus(archiveMember, "running", { status: "idle" })

    withSessionDatabase(path, (db) => db.exec(`CREATE TRIGGER archive_test_failure
      BEFORE UPDATE ON session_status WHEN NEW.session_id = '${secondMember.sessionId}'
      BEGIN SELECT RAISE(ABORT, 'simulated archive failure'); END`))
    assert.throws(() => updateSessionStatus(path, projectId, sessionId, "archived"), /simulated archive failure/)
    for (const identity of [archiveRouter, archiveMember, secondMember]) {
      assert.equal(isSessionArchived(path, projectId, identity.sessionId), false)
    }
    withSessionDatabase(path, (db) => db.exec("DROP TRIGGER archive_test_failure"))

    updateSessionStatus(path, projectId, sessionId, "archived")
    assert.deepEqual([...listArchivedSessionIds(path).get(projectId)!], [sessionId])
    for (const identity of [archiveRouter, archiveMember, secondMember]) {
      assert.equal(isSessionArchived(path, projectId, identity.sessionId), true)
      assert.equal(store.transitionStatus(identity, "idle", { status: "running" }), false)
    }
    updateSessionStatus(path, projectId, sessionId, "normal")
    assert.equal(listArchivedSessionIds(path).size, 0)
    for (const identity of [archiveRouter, archiveMember, secondMember]) {
      assert.equal(isSessionArchived(path, projectId, identity.sessionId), false)
    }

    /** 读取指定会话的行身份，不提前消费未读。 */
    function unread(identity: TeamIdentity): number[] {
      return withSessionDatabase(path, (db) => db.prepare(`SELECT issue_id FROM team_issue_unread
        WHERE workspace_id = ? AND recipient_id = ? ORDER BY issue_id`)
        .all(identity.workspaceId, identity.sessionId).map((row) => Number(row.issue_id)))
    }

    /** 记录本 Workspace 的状态与行，断言失败命令没有副作用。 */
    function snapshot(identity: TeamIdentity) {
      return withSessionDatabase(path, (db) => ({
        issues: db.prepare("SELECT * FROM team_issues WHERE workspace_id = ? ORDER BY issue_id").all(identity.workspaceId),
        unread: db.prepare(`SELECT * FROM team_issue_unread WHERE workspace_id = ? ORDER BY recipient_id, issue_id`).all(identity.workspaceId),
        members: db.prepare("SELECT * FROM team_members WHERE workspace_id = ? ORDER BY session_id").all(identity.workspaceId),
        names: db.prepare("SELECT * FROM team_member_names WHERE workspace_id = ? ORDER BY name").all(identity.workspaceId),
      }))
    }

    const namesRouter = router("member-names")
    const invalidNames = ["router", "ROUTER", "a/b", "a\\b", "a:b", "a*b", "a?b", 'a"b',
      "a<b", "a>b", "a|b", ".", "..", "dev. ", "a\u0000b", "a\u007fb"]
    for (const name of invalidNames) {
      assert.throws(() => member(namesRouter, name), { code: "invalid_argument" })
    }
    assert.deepEqual(store.listMembers(namesRouter), [])
    assert.equal(member(namesRouter, " Alice ").name, "Alice")
    assert.equal(member(namesRouter, "Équipe").name, "Équipe")
    for (const name of ["alice", "ALICE", "équipe"]) {
      assert.throws(() => member(namesRouter, name), { code: "conflict" })
    }
    assert.throws(() => store.closeMember(namesRouter, "alice"), /alice/)
    assert.equal(member(router("separate-member-names"), "alice").name, "alice")

    const atomicRouter = router("atomic-results")
    const atomicMember = member(atomicRouter, "Atomic owner")
    const atomicDirectory = join(root, atomicRouter.sessionId)
    await mkdir(atomicDirectory)
    let failResult = false
    let eventId = 0
    const atomicLog = createFileSessionEventLog({
      projectGroupId: "default", sessionId: atomicRouter.sessionId, sessionDirectory: atomicDirectory,
      createEventId: () => failResult ? "atomic-event-1" : `atomic-event-${++eventId}`,
    })
    await atomicLog.appendTurnStartAndUserMessage([
      { type: "turn/start", turn: 1, model: MODEL },
      { type: "user/message", turn: 1, message: { role: "user", id: "atomic-user", ...MESSAGE } },
    ])

    /**
     * Inject a result write failure and verify that the committed business state survives.
     * @param name Unique call label in this event log.
     * @param write Team business operation using the supplied event transaction.
     * @returns Business commit and result persistence assertions.
     */
    async function verifyCommittedWrite(name: string, write: (db: DatabaseSync) => unknown): Promise<void> {
      const before = snapshot(atomicRouter)
      const events = await atomicLog.readEvents()
      const result = withSessionDatabase(path, (db) => sessionTransaction(db, () => write(db)))
      const input: ToolResultEventInput = {
        type: "tool/result", turn: 1, step: 1, toolCallEventId: name, toolCallId: name, blockId: name,
        result: { status: "success", content: [{ type: "text", text: JSON.stringify(result) }] },
      }
      failResult = true
      await assert.rejects(atomicLog.appendToolResult(input), /Duplicate event ID/)
      assert.notDeepEqual(snapshot(atomicRouter), before)
      assert.deepEqual(await atomicLog.readEvents(), events)
      failResult = false
      const committed = await atomicLog.appendToolResult(input)
      assert.deepEqual(await atomicLog.readEvents(), [...events, ...committed])
    }

    await verifyCommittedWrite("member-create", (db) => store.createMember(atomicRouter, {
      name: "Atomic reviewer", description: "Review", identityPrompt: "Review tasks",
    }, SETTINGS, db))
    await verifyCommittedWrite("issue-create", (db) => store.publishIssue(atomicRouter, {
      ...TEXT, type: "task", assignee: "Atomic owner",
    }, db))
    await verifyCommittedWrite("issue-update", (db) => store.updateTaskStatus(atomicMember, 0, "in_progress", db))
    await verifyCommittedWrite("issue-submit", (db) => store.createIssueResult(atomicMember, { ...TEXT, type: "submission", taskId: 0 }, db))
    await verifyCommittedWrite("issue-manage", (db) => store.manageTask(atomicRouter, 0, { action: "reassign", assignee: "Atomic reviewer" }, db))
    await verifyCommittedWrite("member-close", (db) => store.closeMember(atomicRouter, "Atomic owner", db))

    // T01 发布、收件人、同名成员及身份隔离。
    const r1 = router("delivery")
    const other = router("other")
    const a1 = member(r1, " A ")
    const b1 = member(r1, "B")
    const sameName = member(other, "B")
    const outsider = member(other, "Outsider")
    assert.equal(a1.name, "A")
    assert.notEqual(b1.sessionId, sameName.sessionId)
    assert.throws(() => member(r1, " B "), (e) => e instanceof TeamStoreError && e.code === "conflict")
    assert.throws(() => member(r1, " Router "), /保留名/)
    assert.throws(() => member(r1, "router"), /保留名/)
    assert.equal(store.identity("default", "ordinary"), undefined)
    const directed = store.publishIssue(r1, { ...TEXT, type: "task", assignee: "B", priority: "high" })
    assert.deepEqual(directed, { id: 0, directedRecipientIds: [b1.sessionId] })
    assert.deepEqual(task(store, r1, 0), {
      ...TEXT, workspaceId: r1.workspaceId, id: 0, type: "task", authorId: r1.sessionId, createdAt: now,
      assigneeId: b1.sessionId, status: "todo", priority: "high", updatedAt: now,
      rejectionCount: 0, latestSubmissionId: null, activeSubmissionId: null,
    })
    assert.deepEqual(store.publishIssue(a1, { ...TEXT, type: "task" }), { id: 1, directedRecipientIds: [] })
    const mention = store.publishIssue(a1, { ...TEXT, type: "notification", mentions: [" B ", "Router", "B"] })
    assert.deepEqual(mention, { id: 2, directedRecipientIds: [b1.sessionId, r1.sessionId] })
    const notif = issue(store.readIssues(a1, mention.id))
    assert.equal(notif.type, "notification")
    assert.deepEqual(notif.mentions, [b1.sessionId, r1.sessionId])
    assert.deepEqual(store.publishIssue(b1, { ...TEXT, type: "notification", mentions: [] }), { id: 3, directedRecipientIds: [] })
    assert.deepEqual(unread(a1), [3])
    assert.deepEqual(unread(b1), [0, 1, 2])
    assert.deepEqual(unread(r1), [2])
    assert.deepEqual(unread(sameName), [])
    assert.equal(store.publishIssue(other, { ...TEXT, type: "notification", mentions: [] }).id, 0)
    assert.deepEqual(unread(outsider), [0])
    const invalid = snapshot(r1)
    assert.throws(() => store.publishIssue(a1, { ...TEXT, type: "notification", mentions: ["B", "Outsider"] }), /Workspace/)
    assert.throws(() => store.publishIssue(a1, { ...TEXT, type: "task", assignee: "Router" }), /Workspace/)
    assert.throws(() => store.publishIssue(a1, { ...TEXT, type: "task", assignee: "missing" }), /Workspace/)
    assert.throws(() => store.publishIssue({ ...a1, role: "router" }, { ...TEXT, type: "task" }), /身份/)
    assert.throws(() => store.readIssues({ ...r1, workspaceId: other.workspaceId }, 0), /身份/)
    assert.throws(() => store.listMembers({ ...a1, routerId: other.routerId }), /身份/)
    assert.throws(() => store.createMember(a1, { name: "forged", description: "描述", identityPrompt: "" }, SETTINGS), /角色/)
    assert.throws(() => store.closeMember({ ...a1, role: "router" }, "B"), /角色/)
    assert.throws(() => store.publishIssue(a1, { ...TEXT, title: " ", type: "task" }), /标题/)
    assert.throws(() => store.publishIssue(a1, { ...TEXT, content: "\t", type: "task" }), /正文/)
    assert.deepEqual(snapshot(r1), invalid)
    assert.deepEqual(store.readIssues(other, mention.id), [{ id: 2, error: "Issue 不可读取" }])

    // T02 历史初始化、关闭任务和同时创建、发布。
    const r2 = router("history")
    const a2 = member(r2, "A")
    store.publishIssue(r2, { ...TEXT, type: "notification", mentions: [] })
    store.publishIssue(r2, { ...TEXT, type: "notification", mentions: ["A"] })
    store.publishIssue(r2, { ...TEXT, type: "task" })
    store.publishIssue(r2, { ...TEXT, type: "task", assignee: "A" })
    store.publishIssue(r2, { ...TEXT, type: "task" })
    store.manageTask(r2, 4, { action: "set_status", status: "closed" })
    const created = await race(path, [
      { method: "createMember", args: [r2, { name: "B", description: "历史初始化", identityPrompt: "系统提示原文" }, SETTINGS] },
      { method: "publishIssue", args: [r2, { ...TEXT, type: "notification", mentions: [] }] },
    ])
    assert.ok(created.every((item) => item.ok), JSON.stringify(created))
    const b2 = store.identity(r2.projectId, (created[0] as { value: string }).value)!
    assert.equal(store.status(b2), "idle")
    assert.equal(b2.identityPrompt, "系统提示原文")
    assert.deepEqual(unread(b2), [0, 2, 4, 5])
    assert.equal(store.listMembers(a2)[1].description, "历史初始化")
    const beforeCreateFailure = snapshot(r2)
    withSessionDatabase(path, (db) => db.exec(`CREATE TRIGGER fail_backfill BEFORE INSERT ON team_issue_unread
      BEGIN SELECT RAISE(ABORT, 'initial unread write failed'); END`))
    assert.throws(() => member(r2, "retry"), /initial unread write failed/)
    assert.deepEqual(snapshot(r2), beforeCreateFailure)
    withSessionDatabase(path, (db) => db.exec("DROP TRIGGER fail_backfill"))
    assert.equal(member(r2, "retry").name, "retry")

    // T03 两条独立连接争抢同一个待办。T04 校验指定负责人和暂缓。
    const r3 = router("claim")
    const a3 = member(r3, "A")
    const b3 = member(r3, "B")
    const claimId = store.publishIssue(r3, { ...TEXT, type: "task" }).id
    const claims = await race(path, [a3, b3].map((actor) => ({
      method: "updateTaskStatus" as const, args: [actor, claimId, "in_progress"],
    })) as [RaceCall, RaceCall])
    assert.equal(claims.filter((item) => item.ok).length, 1, JSON.stringify(claims))
    assert.ok(claims.some((item) => !item.ok && item.code === "conflict"))
    assert.equal(task(store, r3, claimId).assigneeId, claims[0].ok ? a3.sessionId : b3.sessionId)
    assert.equal(task(store, r3, claimId).status, "in_progress")
    assert.deepEqual(unread(a3), [claimId])
    assert.deepEqual(unread(b3), [claimId])
    const owned = store.publishIssue(r3, { ...TEXT, type: "task", assignee: "A" }).id
    const ordinary = store.publishIssue(r3, { ...TEXT, type: "notification", mentions: [] }).id
    const beforeWrongActor = snapshot(r3)
    assert.throws(() => store.updateTaskStatus(b3, owned, "in_progress"), /其他成员/)
    assert.throws(() => store.updateTaskStatus(r3, owned, "in_progress"), /角色/)
    assert.throws(() => store.updateTaskStatus(a3, ordinary, "in_progress"), /不是任务/)
    assert.deepEqual(snapshot(r3), beforeWrongActor)
    now++
    assert.equal(store.updateTaskStatus(a3, owned, "in_progress").updatedAt, now)
    assert.equal(store.updateTaskStatus(a3, owned, "todo").assigneeId, a3.sessionId)
    const beforeStaleClaim = snapshot(r3)
    assert.throws(() => store.updateTaskStatus(b3, owned, "in_progress"), /其他成员/)
    assert.deepEqual(snapshot(r3), beforeStaleClaim)

    // T05 交付、验收及历史关联。T10 有效、越权、缺失和非法批次。
    const r5 = router("review")
    const a5 = member(r5, "A")
    const b5 = member(r5, "B")
    const c5 = member(r5, "C")
    const delivery = store.publishIssue(r5, { ...TEXT, type: "task", assignee: "A" }).id
    const unrelated = store.publishIssue(r5, { ...TEXT, type: "task", assignee: "B" }).id
    store.updateTaskStatus(a5, delivery, "in_progress")
    const submission = store.createIssueResult(a5, { ...TEXT, type: "submission", taskId: delivery, content: "私有交付" })
    assert.deepEqual(submission, { id: 2, directedRecipientIds: [r5.sessionId] })
    assert.equal(task(store, r5, delivery).activeSubmissionId, submission.id)
    assert.deepEqual(unread(r5), [submission.id])
    assert.deepEqual(issue(store.readIssues(r5, submission.id)), {
      ...TEXT, type: "submission", id: submission.id, workspaceId: r5.workspaceId, authorId: a5.sessionId,
      createdAt: now, content: "私有交付", taskId: delivery, recipientId: r5.sessionId,
    })
    const beforeMismatches = snapshot(r5)
    assert.throws(() => store.createIssueResult(r5, { ...TEXT, type: "acceptance", taskId: unrelated, submissionId: submission.id }), /失效/)
    assert.throws(() => store.createIssueResult(r5, { ...TEXT, type: "acceptance", taskId: delivery, submissionId: unrelated }), /失效/)
    assert.throws(() => store.createIssueResult(b5, { ...TEXT, type: "acceptance", taskId: delivery, submissionId: submission.id }), /发布者/)
    assert.throws(() => store.createIssueResult(a5, { ...TEXT, type: "submission", taskId: 500 }), /不存在/)
    assert.deepEqual(snapshot(r5), beforeMismatches)
    const acceptance = store.createIssueResult(r5, { ...TEXT, type: "acceptance", taskId: delivery, submissionId: submission.id })
    assert.deepEqual(acceptance, { id: 3, directedRecipientIds: [a5.sessionId] })
    const passed = issue(store.readIssues(a5, acceptance.id))
    assert.equal(passed.type, "acceptance")
    assert.equal(passed.submissionId, submission.id)
    assert.equal(passed.recipientId, a5.sessionId)
    assert.equal(task(store, r5, delivery).status, "closed")
    assert.equal(task(store, a5, delivery).activeSubmissionId, null)
    assert.equal(task(store, b5, delivery).latestSubmissionId, submission.id)
    assert.deepEqual(unread(a5), [delivery, acceptance.id])
    assert.deepEqual(unread(b5), [unrelated])
    assert.deepEqual(unread(c5), [])
    const accepted = snapshot(r5)
    assert.throws(() => store.createIssueResult(r5, { ...TEXT, type: "acceptance", taskId: delivery, submissionId: submission.id }), /失效/)
    assert.deepEqual(snapshot(r5), accepted)
    assert.deepEqual(store.readIssues(b5, [submission.id, unrelated, 999, acceptance.id, delivery]), [
      { id: submission.id, error: "Issue 不可读取" }, { id: unrelated, issue: task(store, r5, unrelated) },
      { id: 999, error: "Issue 不可读取" }, { id: acceptance.id, error: "Issue 不可读取" },
      { id: delivery, issue: task(store, r5, delivery) },
    ])
    assert.throws(() => store.readIssues(a5, [0, 1, 2, 3, 4, 5]), /1 至 5/)
    assert.throws(() => store.readIssues(a5, []), /1 至 5/)
    assert.throws(() => store.readIssues(a5, [0, -1]), /非负安全整数/)
    assert.throws(() => store.readIssues(a5, Number.MAX_SAFE_INTEGER + 1), /非负安全整数/)
    withSessionDatabase(path, (db) => sessionTransaction(db, () => {
      db.prepare(`INSERT INTO team_issue_unread (workspace_id, recipient_id, issue_id, mentioned, enqueued_at, delivery_id)
        VALUES (?, ?, ?, 1, ?, 'unauthorized')`).run(r5.workspaceId, c5.sessionId, submission.id, now)
    }))
    assert.deepEqual(store.peekUnread(c5, 1), [])
    assert.equal(store.hasUnread(c5), false)

    // T06 第三次打回失败。T07 Router 限制、重新指派、直接修改和有效提交。
    const r7 = router("management")
    const a7 = member(r7, "A")
    const b7 = member(r7, "B")
    const m7 = member(r7, "评审")
    const managed = store.publishIssue(m7, { ...TEXT, type: "task", assignee: "A" }).id
    store.updateTaskStatus(a7, managed, "in_progress")
    assert.equal(store.transitionStatus(a7, "idle", { status: "running" }), true)
    const beforeBusy = snapshot(r7)
    assert.throws(() => store.manageTask(r7, managed, { action: "reassign", assignee: "B" }), /原负责人/)
    assert.throws(() => store.manageTask(r7, managed, { action: "set_status", status: "closed" }), /原负责人/)
    assert.throws(() => store.manageTask(r7, managed, { action: "set_status", status: "todo" }), /原负责人/)
    assert.throws(() => store.manageTask(b7, managed, { action: "reassign", assignee: "B" }), /角色/)
    assert.deepEqual(snapshot(r7), beforeBusy)
    assert.equal(store.transitionStatus(a7, "running", { status: "interrupted", reason: "运行中断", turn: 4 }), true)
    assert.deepEqual(store.interruption(a7), { reason: "运行中断", at: now, turn: 4 })
    assert.deepEqual(store.manageTask(r7, managed, { action: "reassign", assignee: "B" }).directedRecipientIds, [b7.sessionId])
    assert.deepEqual(unread(a7), [])
    assert.deepEqual(unread(b7), [managed])
    assert.equal(task(store, r7, managed).rejectionCount, 0)
    store.updateTaskStatus(b7, managed, "in_progress")
    let firstSubmission = -1
    let firstRejection = -1
    for (let count = 1; count <= 2; count++) {
      const sub = store.createIssueResult(b7, { ...TEXT, type: "submission", taskId: managed })
      assert.deepEqual(sub.directedRecipientIds, [m7.sessionId])
      const rejected = store.createIssueResult(m7, { ...TEXT, type: "rejection", taskId: managed, submissionId: sub.id })
      assert.deepEqual(rejected.directedRecipientIds, [b7.sessionId])
      if (count === 1) {
        firstSubmission = sub.id
        firstRejection = rejected.id
      }
      const state = task(store, b7, managed)
      assert.equal(state.rejectionCount, count)
      assert.equal(state.assigneeId, b7.sessionId)
      assert.equal(state.status, "in_progress")
    }
    const latest = store.createIssueResult(b7, { ...TEXT, type: "submission", taskId: managed }).id
    const atLimit = snapshot(r7)
    const beforeThirdRejection = store.latestConsoleEventSeq(r7)
    assert.throws(() => store.createIssueResult(m7, { ...TEXT, type: "rejection", taskId: managed, submissionId: latest }),
      /^TeamStoreError: 打回次数达到上限，请向router反馈异常$/)
    assert.throws(() => store.createIssueResult(m7, { ...TEXT, type: "acceptance", taskId: managed, submissionId: firstSubmission }), /失效/)
    assert.deepEqual(snapshot(r7), atLimit)
    assert.equal(store.latestConsoleEventSeq(r7), beforeThirdRejection)
    assert.equal(task(store, m7, managed).rejectionCount, 2)
    assert.equal(task(store, m7, managed).activeSubmissionId, latest)
    assert.throws(() => store.manageTask(r7, managed, { action: "reassign", assignee: "A" }), /新负责人/)
    assert.equal(store.transitionStatus(a7, "interrupted", { status: "idle" }), true)
    assert.equal(store.interruption(a7), undefined)
    store.manageTask(r7, managed, { action: "reassign", assignee: "A" })
    assert.deepEqual(store.readIssues(a7, [firstSubmission, firstRejection, latest]), [firstSubmission, firstRejection, latest]
      .map((id) => ({ id, error: "Issue 不可读取" })))
    assert.equal(issue(store.readIssues(b7, firstRejection)).type, "rejection")
    assert.equal(issue(store.readIssues(m7, firstSubmission)).type, "submission")
    assert.deepEqual(store.readIssues(r7, [firstSubmission, firstRejection]), [firstSubmission, firstRejection]
      .map((id) => ({ id, error: "Issue 不可读取" })))
    store.manageTask(r7, managed, { action: "reassign", assignee: "B" })
    assert.equal(task(store, r7, managed).activeSubmissionId, null)
    assert.equal(task(store, r7, managed).rejectionCount, 0)
    assert.throws(() => store.createIssueResult(m7, { ...TEXT, type: "acceptance", taskId: managed, submissionId: latest }), /失效/)
    store.updateTaskStatus(b7, managed, "in_progress")
    const next = store.createIssueResult(b7, { ...TEXT, type: "submission", taskId: managed }).id
    assert.throws(() => store.createIssueResult(m7, { ...TEXT, type: "acceptance", taskId: managed, submissionId: latest }), /失效/)
    store.createIssueResult(m7, { ...TEXT, type: "rejection", taskId: managed, submissionId: next })
    const toReset = store.createIssueResult(b7, { ...TEXT, type: "submission", taskId: managed }).id
    const beforeReset = snapshot(r7)
    assert.deepEqual(store.manageTask(r7, managed, { action: "set_status", status: "todo" }).directedRecipientIds, [])
    assert.deepEqual(snapshot(r7).unread, beforeReset.unread)
    assert.equal(task(store, r7, managed).assigneeId, b7.sessionId)
    assert.equal(task(store, r7, managed).rejectionCount, 0)
    assert.equal(task(store, r7, managed).activeSubmissionId, null)
    assert.throws(() => store.createIssueResult(m7, { ...TEXT, type: "acceptance", taskId: managed, submissionId: toReset }), /失效/)
    store.updateTaskStatus(b7, managed, "in_progress")
    const toReject = store.createIssueResult(b7, { ...TEXT, type: "submission", taskId: managed }).id
    store.createIssueResult(m7, { ...TEXT, type: "rejection", taskId: managed, submissionId: toReject })
    store.createIssueResult(b7, { ...TEXT, type: "submission", taskId: managed })
    const beforeClose = snapshot(r7)
    assert.deepEqual(store.manageTask(r7, managed, { action: "set_status", status: "closed" }).directedRecipientIds, [])
    assert.deepEqual(snapshot(r7).unread, beforeClose.unread)
    assert.equal(snapshot(r7).issues.length, beforeClose.issues.length)
    assert.equal(task(store, r7, managed).status, "closed")
    assert.equal(task(store, r7, managed).rejectionCount, 1)
    assert.equal(task(store, r7, managed).activeSubmissionId, null)
    assert.throws(() => store.manageTask(r7, managed, { action: "reassign", assignee: "B" }), /已关闭/)
    assert.throws(() => store.manageTask(r7, managed, { action: "set_status", status: "todo" }), /已关闭/)

    // T08 同人改派覆盖及消费与再次投递的竞态。
    const r8 = router("redeliver")
    const a8 = member(r8, "A")
    const logDirectory = join(root, a8.sessionId)
    await mkdir(logDirectory)
    const redelivered = store.publishIssue(r8, { ...TEXT, type: "task", assignee: "A" }).id
    store.updateTaskStatus(a8, redelivered, "in_progress")
    const r8Sub = store.createIssueResult(a8, { ...TEXT, type: "submission", taskId: redelivered }).id
    store.createIssueResult(r8, { ...TEXT, type: "rejection", taskId: redelivered, submissionId: r8Sub })
    store.createIssueResult(a8, { ...TEXT, type: "submission", taskId: redelivered })
    store.manageTask(r8, redelivered, { action: "reassign", assignee: "A" })
    assert.equal(unread(a8).filter((id) => id === redelivered).length, 1)
    assert.equal(task(store, r8, redelivered).rejectionCount, 0)
    const r8log = createFileSessionEventLog({ projectGroupId: a8.projectId,
      sessionId: a8.sessionId, sessionDirectory: logDirectory })
    const initial = store.peekUnread(a8, 10)
    await r8log.appendTurnStartAndUserMessage([
      { type: "turn/start", turn: 1, model: MODEL }, notificationEvent(1, "first-review", initial),
    ])
    store.ackUnread(a8, initial)
    store.manageTask(r8, redelivered, { action: "reassign", assignee: "A" })
    const oldDelivery = store.peekUnread(a8, 10)
    assert.deepEqual(oldDelivery.map(({ id }) => id), [redelivered])
    await r8log.appendTeamNotification(notificationEvent(1, "before-reassign", oldDelivery))
    store.manageTask(r8, redelivered, { action: "reassign", assignee: "A" })
    store.ackUnread(a8, oldDelivery)
    const newDelivery = store.peekUnread(a8, 10)
    assert.deepEqual(newDelivery.map(({ id }) => id), [redelivered])
    assert.notEqual(oldDelivery[0].deliveryId, newDelivery[0].deliveryId)
    await r8log.appendTeamNotification(notificationEvent(1, "after-reassign", newDelivery))
    store.ackUnread(a8, newDelivery)
    assert.equal(store.hasUnread(a8), false)
    assert.equal((await r8log.readEvents()).length, 4)
    // T09 默认范围、状态、稳定顺序、筛选、分页和 Unicode 预览。
    const r9 = router("listing")
    const a9 = member(r9, "A")
    const b9 = member(r9, "B")
    const exactly = "🧪".repeat(50)
    const closed = store.publishIssue(r9, { ...TEXT, type: "task" }).id
    store.manageTask(r9, closed, { action: "set_status", status: "closed" })
    const pending = store.publishIssue(r9, { ...TEXT, type: "task", assignee: "B", content: exactly }).id
    const active = store.publishIssue(r9, { ...TEXT, type: "task", assignee: "A", content: exactly + "末" }).id
    store.updateTaskStatus(a9, active, "in_progress")
    const announce = store.publishIssue(a9, { ...TEXT, type: "notification", mentions: ["B"] }).id
    const direct = store.publishIssue(r9, { ...TEXT, type: "notification", mentions: ["A"] }).id
    for (let i = 0; i < 20; i++) store.publishIssue(r9, { ...TEXT, type: "notification", mentions: [] })
    const firstPage = store.listIssues(b9)
    assert.equal(firstPage.totalPages, 2)
    assert.equal(firstPage.page, 1)
    assert.deepEqual(firstPage.issues.map(({ id }) => id), Array.from({ length: 20 }, (_, i) => 24 - i))
    const lastPage = store.listIssues(r9, { offset: 1 })
    assert.equal(lastPage.page, 2)
    assert.deepEqual(lastPage.issues.map(({ id }) => id), [direct, announce, active, pending])
    assert.equal(lastPage.issues[2].preview, exactly + "…")
    assert.equal(lastPage.issues[3].preview, exactly)
    assert.equal(lastPage.issues[3].author, "Router")
    assert.deepEqual(store.listIssues(r9, { status: "in_progress", related: "A", direction: "asc" }).issues.map(({ id }) => id),
      [active, announce, direct])
    assert.deepEqual(store.listIssues(r9, { type: "task", status: "closed", publisher: "Router" }).issues.map(({ id }) => id), [closed])
    assert.deepEqual(store.listIssues(r9, { type: "task", status: "in_progress", publisher: "Router" }).issues.map(({ id }) => id), [active])
    assert.deepEqual(store.listIssues(b9, { type: "notification", publisher: "A", related: " B " }).issues.map(({ id }) => id), [announce])
    assert.throws(() => store.listIssues(r9, { type: "notification", status: "todo" }), /筛选|任务状态/)
    assert.throws(() => store.listIssues(r9, { offset: 2 }), /超过末页/)
    assert.throws(() => store.listIssues(r9, { offset: -1 }), /页偏移/)
    assert.deepEqual(store.listIssues(r9, { type: "task", publisher: "A" }), { page: 0, totalPages: 0, issues: [] })
    assert.throws(() => store.listIssues(r9, { type: "task", publisher: "A", offset: 1 }), /超过末页/)

    // T17 描述边界、关闭条件和关闭后保留投递及中断状态。
    const r17 = router("members")
    const a17 = member(r17, "A", exactly)
    const b17 = member(r17, "B")
    const c17 = member(r17, "C")
    const beforeDescription = snapshot(r17)
    assert.throws(() => member(r17, "Too long", exactly + "末"), /50 个 Unicode 码点/)
    assert.throws(() => member(r17, "Empty description", " \t"), /描述不能为空/)
    assert.deepEqual(snapshot(r17), beforeDescription)
    assert.equal(store.transitionStatus(b17, "idle", { status: "interrupted", reason: "唤醒失败" }), true)
    const interruptedDelivery = store.publishIssue(r17, { ...TEXT, type: "notification", mentions: ["B"] })
    assert.equal(store.hasUnread(b17), true)
    assert.deepEqual(store.peekUnread(b17, 1), [])
    assert.equal(store.transitionStatus(c17, "idle", { status: "running" }), true)
    assert.equal(store.transitionStatus(c17, "idle", { status: "running" }), false)
    assert.throws(() => store.closeMember(r17, "C"), /只有空闲或异常中断/)
    assert.equal(store.closeMember(r17, "A").status, "closed")
    assert.equal(store.closeMember(r17, "B").status, "closed")
    assert.equal(store.transitionStatus(b17, "interrupted", { status: "idle" }), false)
    assert.deepEqual(store.listMembers(c17).map(({ name, description, status, sessionId }) => ({ name, description, status, sessionId })), [
      { sessionId: a17.sessionId, name: "A", description: exactly, status: "closed" },
      { sessionId: b17.sessionId, name: "B", description: "核对协作结果", status: "closed" },
      { sessionId: c17.sessionId, name: "C", description: "核对协作结果", status: "running" },
    ])
    const closedDelivery = store.publishIssue(r17, { ...TEXT, type: "notification", mentions: ["A", "B"] })
    assert.equal(store.hasUnread(a17), true)
    assert.deepEqual(unread(b17), [interruptedDelivery.id, closedDelivery.id])
    assert.throws(() => store.publishIssue(a17, { ...TEXT, type: "task" }), /已关闭/)
    assert.throws(() => member(r17, "A"), /已存在/)

    // T18 独立连接同时验收，另以触发器模拟在入队之前存储失败。
    const r18 = router("race-review")
    const a18 = member(r18, "A")
    const reviewId = store.publishIssue(r18, { ...TEXT, type: "task", assignee: "A" }).id
    store.updateTaskStatus(a18, reviewId, "in_progress")
    const reviewed = store.createIssueResult(a18, { ...TEXT, type: "submission", taskId: reviewId }).id
    const reviews = await race(path, (["acceptance", "rejection"] as const).map((type) => ({
      method: "createIssueResult" as const, args: [r18, { ...TEXT, type, taskId: reviewId, submissionId: reviewed }],
    })) as [RaceCall, RaceCall])
    assert.equal(reviews.filter((item) => item.ok).length, 1, JSON.stringify(reviews))
    assert.ok(reviews.some((item) => !item.ok && item.code === "conflict"))
    assert.equal(task(store, r18, reviewId).status, reviews[0].ok ? "closed" : "in_progress")
    assert.equal(task(store, r18, reviewId).rejectionCount, reviews[0].ok ? 0 : 1)
    assert.equal(issue(store.readIssues(a18, 2)).type, reviews[0].ok ? "acceptance" : "rejection")
    assert.deepEqual(unread(a18), [reviewId, 2])
    const rollbackTask = store.publishIssue(r18, { ...TEXT, type: "task", assignee: "A" }).id
    store.updateTaskStatus(a18, rollbackTask, "in_progress")
    const beforeWriteFailure = snapshot(r18)
    withSessionDatabase(path, (db) => db.exec(`CREATE TRIGGER fail_delivery BEFORE INSERT ON team_issue_unread
      BEGIN SELECT RAISE(ABORT, 'unread persistence failed'); END`))
    assert.throws(() => store.createIssueResult(a18, { ...TEXT, type: "submission", taskId: rollbackTask }), /unread persistence failed/)
    assert.deepEqual(snapshot(r18), beforeWriteFailure)
    withSessionDatabase(path, (db) => db.exec("DROP TRIGGER fail_delivery"))
    withSessionDatabase(path, (db) => db.exec(`CREATE TRIGGER fail_delivery BEFORE INSERT ON team_issue_unread
      BEGIN SELECT RAISE(ROLLBACK, 'SQLite already rolled back delivery'); END`))
    assert.throws(() => store.createIssueResult(a18, { ...TEXT, type: "submission", taskId: rollbackTask }), /SQLite already rolled back delivery/)
    assert.deepEqual(snapshot(r18), beforeWriteFailure)
    withSessionDatabase(path, (db) => db.exec("DROP TRIGGER fail_delivery"))
    assert.equal(store.createIssueResult(a18, { ...TEXT, type: "submission", taskId: rollbackTask }).id, rollbackTask + 1)

    // T21 改派只移除原负责人范围内的同任务未读，已提交摘要继续留在历史。
    const r21 = router("cleanup")
    const a21 = member(r21, "A")
    const b21 = member(r21, "B")
    const c21 = member(r21, "C")
    const cleanup = store.publishIssue(r21, { ...TEXT, type: "task" }).id
    const unrelatedNotification = store.publishIssue(r21, { ...TEXT, type: "notification", mentions: [] }).id
    assert.deepEqual(unread(a21), [cleanup, unrelatedNotification])
    const a21dir = join(root, a21.sessionId)
    await mkdir(a21dir)
    const a21log = createFileSessionEventLog({ projectGroupId: a21.projectId,
      sessionDirectory: a21dir, sessionId: a21.sessionId })
    const oldUnread = store.peekUnread(a21, 1)
    assert.equal(oldUnread[0].id, cleanup)
    assert.equal(oldUnread[0].mentioned, false)
    await a21log.appendTurnStartAndUserMessage([
      { type: "turn/start", turn: 1, model: MODEL }, notificationEvent(1, "old-cleanup", oldUnread),
    ])
    store.ackUnread(a21, oldUnread)
    store.manageTask(r21, cleanup, { action: "reassign", assignee: "A" })
    assert.deepEqual(unread(a21), [cleanup, unrelatedNotification])
    assert.deepEqual(unread(b21), [unrelatedNotification])
    assert.deepEqual(unread(c21), [unrelatedNotification])
    store.manageTask(r21, cleanup, { action: "reassign", assignee: "B" })
    assert.deepEqual(unread(a21), [unrelatedNotification])
    assert.deepEqual(unread(b21), [cleanup, unrelatedNotification])
    assert.deepEqual(unread(c21), [unrelatedNotification])
    assert.equal((await a21log.readEvents()).length, 2)
    assert.throws(() => store.updateTaskStatus(a21, cleanup, "in_progress"), /其他成员/)
    assert.deepEqual(store.manageTask(r21, cleanup, { action: "reassign", assignee: null }).directedRecipientIds, [])
    assert.deepEqual(unread(a21), [cleanup, unrelatedNotification])
    assert.deepEqual(unread(b21), [unrelatedNotification])
    assert.deepEqual(unread(c21), [cleanup, unrelatedNotification])

    const rLog = router("startup-log", "running")
    for (let i = 0; i < 12; i++) store.publishIssue(rLog, { ...TEXT, type: "task", content: exactly + "末" })
    const aLog = member(rLog, "A")
    const aLogDir = join(root, aLog.sessionId)
    await mkdir(aLogDir)
    const log = createFileSessionEventLog({ projectGroupId: aLog.projectId,
      sessionId: aLog.sessionId, sessionDirectory: aLogDir })
    assert.throws(() => store.peekUnread(aLog, 11), /0 至 10/)
    const first = store.peekUnread(aLog, 10)
    assert.equal(first.length, 10)
    assert.ok(first.every(({ preview, mentioned }) => preview === exactly + "…" && !mentioned))
    await log.appendTurnStartAndUserMessage([
      { type: "turn/start", turn: 1, model: MODEL }, notificationEvent(1, "first-ten", first),
    ])
    assert.equal(unread(aLog).length, 12)
    store.ackUnread(aLog, first)
    const rest = store.peekUnread(aLog, 10)
    assert.equal(rest.length, 2)
    assert.equal(new Set([...first, ...rest].map(({ deliveryId }) => deliveryId)).size, 12)
    await log.appendTeamNotification(notificationEvent(1, "last-two", rest))
    store.ackUnread(aLog, rest)
    assert.equal(store.hasUnread(aLog), false)
    await log.appendEvent({ type: "turn/end", turn: 1, reason: "completed" })
    // 启动只结算仍持久化为运行中的会话，保留已记录的 Turn 和已关闭状态。
    assert.equal(store.transitionStatus(aLog, "idle", { status: "running" }), true)
    const pendingBeforeStartup = snapshot(r17).unread
    const runningBeforeStartup = store.identities().filter((identity) => store.status(identity) === "running").length
    assert.equal(await store.settleOnStartup(async (identity) => identity.sessionId === aLog.sessionId ?
      (await log.readEvents()).filter((event) => event.type === "turn/start").at(-1)?.turn ?? null : null, "启动结算"), runningBeforeStartup)
    assert.equal(await store.settleOnStartup(async () => null, "重复结算"), 0)
    assert.deepEqual(store.interruption(rLog), { reason: "启动结算", at: now })
    assert.deepEqual(store.interruption(aLog), { reason: "启动结算", at: now, turn: 1 })
    assert.equal(store.status(a17), "closed")
    assert.equal(store.status(a21), "idle")
    assert.equal(store.status(c17), "interrupted")
    assert.deepEqual(snapshot(r17).unread, pendingBeforeStartup)

    await verifyOrdinaryQueue(root, path)
  } finally {
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep))
    await rm(root, { recursive: true, force: true })
  }
}

/**
 * 将存储返回的可读摘要映射成测试使用的协作用户消息。
 * @param turn 活动 Turn。
 * @param id 测试消息标识。
 * @param items 本次事务消费的摘要。
 * @returns 有摘要才生成写入事件。
 */
function notificationEvent(turn: number, id: string, items: UnreadIssue[]): UserMessageEventInput {
  return { type: "user/message", turn, origin: "team_issue", issueIds: items.map(({ id }) => id),
    deliveryIds: items.map(({ deliveryId }) => deliveryId), message: {
    id, role: "user", content: [{ type: "text", text: items.map((item) => item.preview).join("\n") }],
  } }
}

/**
 * 验证原有普通会话的持久消息队列和首轮事件原子出队。
 * @param root 本次测试的临时目录。
 * @param path 已初始化的共享事件数据库。
 */
async function verifyOrdinaryQueue(root: string, path: string): Promise<void> {
  const ordinaryDirectory = join(root, "ordinary")
  await mkdir(ordinaryDirectory)
  const queue = new SessionMessageQueue(path, "default", "ordinary")
  const filename = join(root, "reference.txt")
  const referenced: UserMessageContent = {
    content: [{ type: "text", text: filename }],
    fileReferences: [{ projectId: "default", directoryPath: root, relativePath: "reference.txt",
      absolutePath: filename, name: "reference.txt", offset: 0 }],
  }
  const firstId = queue.enqueue(referenced)
  queue.pause()
  const secondId = queue.enqueue(MESSAGE, true)
  const reopened = new SessionMessageQueue(path, "default", "ordinary")
  assert.deepEqual(reopened.read().map((message) => message.messageId), [firstId, secondId])
  assert.deepEqual(reopened.read()[0].fileReferences, referenced.fileReferences)
  assert.ok(listRunnableQueues(path).some(({ sessionId }) => sessionId === "ordinary"))
  const ordinaryLog = createFileSessionEventLog({
    projectGroupId: "default", sessionDirectory: ordinaryDirectory, sessionId: "ordinary",
  })
  const batch = [
    { type: "turn/start", turn: 1, model: MODEL },
    { type: "user/message", turn: 1, message: { id: firstId, role: "user", ...referenced } },
  ] as const
  await ordinaryLog.appendTurnStartAndUserMessage(batch)
  assert.deepEqual(reopened.read().map((message) => message.messageId), [firstId, secondId])
  reopened.removeCommitted([firstId])
  assert.deepEqual(reopened.read().map((message) => message.messageId), [secondId])
  assert.equal((await ordinaryLog.readEvents()).length, 2)
}

void main().catch((error: unknown) => { console.error(error); process.exitCode = 1 })
