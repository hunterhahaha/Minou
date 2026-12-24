import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { mock } from "node:test"
import { Worker } from "node:worker_threads"
import { initializeSessionRuntimeDatabase } from "../../runtime/session/src/event-log.ts"
import { sessionTransaction, withSessionDatabase } from "../../runtime/session/src/message-queue.ts"
import { insertTeamWorkspace, type TeamIdentity } from "../../runtime/session/src/team-store.ts"
import { DEFAULT_TEAM_WAKEUP_CONFIG } from "../../runtime/session/src/team-wakeup-config.ts"
import type { ModelRef } from "../../runtime/model/src/types.ts"
import type { CommitTeamToolResult, TeamToolInput } from "../../runtime/tools/src/team/types.ts"
import type { SessionCompletionFailure } from "../../src/main/session-ipc.ts"
import { TeamMode } from "../../src/main/team-mode.ts"
import { estimateLocalTokens } from "../../src/main/token-estimator.ts"

const model: ModelRef = { providerId: "offline", protocol: "responses", modelId: "test", name: "测试", reasoningLevel: "medium" }
const settings = { name: "测试", currentModel: model, sandboxMode: "sandbox-read-only" } as const
const active = new AbortController().signal
const issueText = { title: "验收", content: "🙂".repeat(51) }

/** 以真实存储和可控时钟验收 TeamMode 宿主生命周期。 */
async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "minou-team-scheduler-"))
  const database = join(root, "session-runtime.sqlite"), config = join(root, "config.json")
  const failures: SessionCompletionFailure[] = []
  const mode = new TeamMode(database, config, DEFAULT_TEAM_WAKEUP_CONFIG, (failure) => { failures.push(failure) })
  const wakes: string[] = []
  const repairs = new Map<string, { signal: AbortSignal; resolve: () => void; reject: (error: Error) => void }>()
  let repairCount = 0
  mode.connect({
    kick() {}, async restore() {}, async shutdown() {},
    wake(identity, trigger) {
      if (mode.acquire(identity, true, trigger)) wakes.push(identity.sessionId)
    },
    repairTeamSession(identity, signal) {
      repairCount++
      return new Promise<void>((resolve, reject) => { repairs.set(identity.sessionId, { signal, resolve, reject }) })
    },
  })
  mock.timers.enable({ apis: ["setTimeout"] })
  try {
    await initializeSessionRuntimeDatabase(database)
    await writeFile(config, JSON.stringify({ version: 2, mcpServers: [], runtime: { userMessageMode: "queue" } }))
    const router = mode.router("default", "router-test", settings.sandboxMode)
    const crash = mode.router("default", "crashed-router", settings.sandboxMode)
    const startedWithoutLog = mode.router("default", "started-without-log", settings.sandboxMode)
    withSessionDatabase(database, (db) => sessionTransaction(db, () => {
      insertTeamWorkspace(db, router, "idle")
      insertTeamWorkspace(db, crash, "idle")
      insertTeamWorkspace(db, startedWithoutLog)
    }))
    let failWrite = false
    const commit: CommitTeamToolResult = async () => {
      if (failWrite) throw new Error("Tool result write failed")
    }
    const tools = (actor: TeamIdentity) => {
      const team = mode.runtime(actor).tools(async () => settings)
      return { ...team, execute: (input: TeamToolInput, signal: AbortSignal) => team.execute(input, signal, commit) }
    }
    const create = async (name: string) => {
      assert.deepEqual(await tools(router).execute({ tool: "team_member_manage", action: "create", name, description: "验证任务", identityPrompt: "支持测试。" }, active),
        { data: { name, status: "idle" } })
      const member = mode.store.listMembers(router).find((item) => item.name === name)
      assert.ok(member)
      const identity = mode.store.identity(router.projectId, member.sessionId)
      assert.ok(identity)
      return identity
    }
    const alice = await create("小甲")
    const bob = await create("小乙")
    assert.equal(mode.acquire(bob), true)
    await mode.restore()
    assert.equal(mode.store.identity(crash.projectId, crash.sessionId), undefined)
    assert.equal(mode.store.status(startedWithoutLog), "interrupted")
    assert.deepEqual(mode.store.listConsoleEvents(startedWithoutLog).events.map(({ type }) => type),
      ["session_interrupted", "session_started"])
    assert.equal(mode.isInterrupted(bob), true)
    assert.deepEqual(mode.readConfig(), { pollingInterval: 60 })
    assert.equal(tools(router).estimateTokens, estimateLocalTokens)

    const read = (actor: TeamIdentity) => {
      const runtime = mode.runtime(actor)
      const items = runtime.peekUnread(10)
      const content = runtime.formatNotifications(items)
      runtime.ackUnread(items)
      return content
    }
    const notify = (actor: TeamIdentity, mentions: string[]) => tools(actor).execute({
      tool: "issue_create", type: "notification", mentions, ...issueText,
    }, active)

    assert.deepEqual(await notify(router, ["不存在"]), { error: {
      source: "storage", code: "TEAM_NOT_FOUND", message: "当前 Workspace 中不存在名为「不存在」的成员",
    } })
    assert.equal(wakes.length, 0)
    failWrite = true
    const missingResult = await notify(router, ["小甲"])
    assert.ok("error" in missingResult && missingResult.error.code === "EXECUTION_STATE_UNKNOWN")
    assert.deepEqual(mode.store.peekUnread(alice, 10).map(({ id }) => id), [0])
    assert.deepEqual(wakes.splice(0), [alice.sessionId])
    assert.ok(read(alice))
    mode.settled(alice)
    failWrite = false
    assert.deepEqual(await notify(router, ["小甲"]), { data: { id: 1 } })
    assert.deepEqual(wakes, [alice.sessionId])
    assert.equal(mode.acquire(alice, true), false)
    const pending = mode.runtime(alice).peekUnread(10)
    assert.match(mode.runtime(alice).formatNotifications(pending)!, /工作区 Issue 通知 · 1 条新消息/)
    assert.deepEqual(mode.runtime(alice).peekUnread(10), pending)
    assert.equal(read(alice), "工作区 Issue 通知 · 1 条新消息\n\n#1 [通知] [提及你] 验收\n预览：" + "🙂".repeat(50) + "…\n\n可按编号查看详情。")
    assert.equal(read(alice), undefined)
    await notify(router, ["小甲"])
    assert.equal(wakes.length, 1)
    mode.settled(alice)
    assert.deepEqual(wakes, [alice.sessionId, alice.sessionId])
    assert.ok(read(alice))
    mode.settled(alice)
    await notify(alice, ["Router"])
    assert.equal(wakes.at(-1), router.sessionId)
    assert.ok(read(router))
    mode.settled(router)

    const details = await tools(router).execute({ tool: "issue_read", ids: [3, 0, 999] }, active)
    const projected = JSON.stringify(details)
    assert.match(projected, /"author":"小甲".*"mentions":\["Router"\]/)
    assert.match(projected, /"mentions":\["小甲"\].*"error":"Issue 不可读取"/)
    assert.equal(projected.includes(alice.sessionId) || projected.includes(router.sessionId), false)
    const list = await tools(router).execute({ tool: "issue_list", publisher: "小甲", direction: "desc", offset: 0 }, active)
    assert.match(JSON.stringify(list), /"author":"小甲".*"mentions":\["Router"\]/)
    assert.equal(JSON.stringify(await tools(router).execute({ tool: "team_member_list" }, active)).includes(bob.sessionId), false)

    const baseline = wakes.length
    await notify(router, [])
    assert.equal(wakes.length, baseline)
    mock.timers.tick(15_000)
    await assert.rejects(mode.updateConfig({ pollingInterval: 29 }), /唤醒配置无效/)
    const blocker = new DatabaseSync(database)
    try {
      blocker.exec("BEGIN EXCLUSIVE")
      assert.throws(() => mode.store.identities(), /database is locked/)
      assert.deepEqual(await mode.updateConfig({ pollingInterval: 30 }), { pollingInterval: 30 })
    } finally { blocker.close() }
    mode.store.publishIssue(alice, { type: "notification", mentions: ["Router"], ...issueText })
    mock.timers.tick(29_999)
    assert.equal(wakes.length, baseline)
    mock.timers.tick(1)
    assert.deepEqual(wakes.slice(baseline).sort(), [alice.sessionId, router.sessionId].sort())
    for (const awake of [alice, router]) {
      const { payload } = mode.store.listConsoleEvents(router, { participantId: awake.sessionId, pageSize: 1 }).events[0]!
      assert.deepEqual(payload, { type: "session_started", role: awake.role, trigger: "polling" })
    }
    assert.equal(mode.store.hasUnread(bob), true)
    assert.ok(read(router))
    mode.settled(router)
    assert.ok(read(alice))
    mode.settled(alice)
    const fresh = await create("后加入")
    assert.equal(wakes.at(-1), fresh.sessionId)
    assert.ok(read(fresh))
    mode.settled(fresh)

    mode.settled(alice, { reason: "手工停止", turn: 2 })
    await notify(router, ["小甲"])
    const beforeRecover = wakes.length
    const button = mode.recover(alice)
    const batch = mode.runtime(router).beforeUserTurn!(active)
    await Promise.resolve()
    assert.equal(repairCount, 2)
    repairs.get(alice.sessionId)!.resolve()
    await button
    assert.equal(mode.store.status(alice), "running")
    assert.deepEqual(wakes.slice(beforeRecover), [alice.sessionId])
    mock.timers.tick(5_000)
    assert.match((await batch)!, /小乙.*超时（5 秒）/)
    await assert.rejects(mode.recover(bob), /超时/)
    assert.equal(repairCount, 2)
    const late = repairs.get(bob.sessionId)!
    assert.equal(late.signal.aborted, true)
    late.resolve()
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(mode.store.status(bob), "interrupted")
    assert.equal(wakes.includes(bob.sessionId), false)

    const closing = mode.recover(bob)
    const closedAttempt = assert.rejects(closing, /成员已关闭/)
    await Promise.resolve()
    assert.deepEqual(await tools(router).execute({ tool: "team_member_manage", action: "close", name: "小乙" }, active), { data: { name: "小乙", status: "closed" } })
    await closedAttempt
    repairs.get(bob.sessionId)!.resolve()
    await Promise.resolve()
    assert.equal(mode.store.status(bob), "closed")
    assert.equal(mode.store.hasUnread(bob), true)

    const exec = (sql: string) => withSessionDatabase(database, (db) => db.exec(sql))
    exec("CREATE TRIGGER refuse_interrupt BEFORE UPDATE OF status ON team_members WHEN NEW.status = 'interrupted' BEGIN SELECT RAISE(ABORT, '测试持久化错误'); END")
    mode.settled(alice, { reason: "写入失败后重试", turn: 3 })
    assert.equal(mode.store.status(alice), "running")
    assert.equal(mode.isInterrupted(alice), true)
    assert.equal(mode.acquire(alice), false)
    assert.equal(failures.at(-1)?.turn, 3)
    exec("DROP TRIGGER refuse_interrupt")
    mock.timers.tick(30_000)
    assert.equal(mode.store.status(alice), "interrupted")
    assert.equal(mode.store.interruption(alice)?.reason, "写入失败后重试")

    exec("CREATE TRIGGER wait_for_recovery BEFORE UPDATE OF status ON team_members WHEN NEW.status = 'interrupted' BEGIN SELECT RAISE(ABORT, '恢复时补写中断'); END")
    mode.settled(fresh, { reason: "恢复准备期间补写" })
    assert.equal(mode.store.status(fresh), "idle")
    assert.equal(mode.isInterrupted(fresh), true)
    exec("DROP TRIGGER wait_for_recovery")
    let recoveryNow = 0
    const recoveryClock = mock.method(performance, "now", () => recoveryNow)
    const transition = mode.store.transitionStatus.bind(mode.store)
    const persistDelay = mock.method(mode.store, "transitionStatus", (...args: Parameters<typeof transition>) => {
      const completed = transition(...args)
      if (args[0].sessionId === fresh.sessionId && args[2].status === "interrupted") recoveryNow += 2_000
      return completed
    })
    try {
      const recovering = mode.recover(fresh)
      const timedOut = assert.rejects(recovering, /超时（5 秒）/)
      await Promise.resolve()
      const repair = repairs.get(fresh.sessionId)!
      mock.timers.tick(2_999)
      assert.equal(repair.signal.aborted, false)
      mock.timers.tick(1)
      assert.equal(repair.signal.aborted, true)
      await timedOut
      repair.resolve()
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(mode.store.status(fresh), "interrupted")
    } finally {
      persistDelay.mock.restore()
      recoveryClock.mock.restore()
    }

    await checkRecoveryLock(mode, alice, database, repairs)
    assert.equal(mode.store.status(alice), "interrupted")

    const pendingRouter = mode.router("default", "pending-router", settings.sandboxMode)
    withSessionDatabase(database, (db) => sessionTransaction(db, () => insertTeamWorkspace(db, pendingRouter, "idle")))
    const senderId = mode.store.createMember(pendingRouter, { name: "发送者", description: "验证退出", identityPrompt: "" }, settings)
    const sender = mode.store.identity(pendingRouter.projectId, senderId)!
    mode.store.publishIssue(sender, { type: "notification", mentions: ["Router"], ...issueText })
    exec("CREATE TRIGGER refuse_router_state BEFORE UPDATE OF status ON team_workspaces WHEN OLD.router_id = 'pending-router' BEGIN SELECT RAISE(ABORT, '暂时无法写入'); END")
    assert.equal(mode.acquire(pendingRouter, true), false)
    assert.equal(mode.isInterrupted(pendingRouter), true)
    assert.equal(mode.store.status(pendingRouter), "idle")
    exec("DROP TRIGGER refuse_router_state")

    const stopping = mode.recover(alice)
    const cancelled = assert.rejects(stopping, /应用退出/)
    await Promise.resolve()
    assert.equal(mode.acquire(router), true)
    mode.shutdown()
    assert.equal(mode.store.status(pendingRouter), "interrupted")
    assert.equal(mode.store.hasUnread(pendingRouter), true)
    await cancelled
    repairs.get(alice.sessionId)!.resolve()
    mode.settled(router)
    assert.equal(mode.store.status(router), "interrupted")
    await Promise.resolve()
    assert.equal(mode.store.status(alice), "interrupted")
    assert.equal(mode.acquire(fresh), false)
    const restarted = new TeamMode(database, config, mode.readConfig(), (failure) => { failures.push(failure) })
    const restartedWakes: string[] = []
    restarted.connect({
      kick() {}, async restore() {}, async shutdown() {}, async repairTeamSession() {},
      wake(identity) { restartedWakes.push(identity.sessionId) },
    })
    try {
      restarted.restore()
      assert.equal(restartedWakes.includes(pendingRouter.sessionId), false)
    } finally { restarted.shutdown() }
    console.log("team-scheduler: 工具投影、未读回滚、可控计时、运行资格、恢复与中断重试通过")
  } finally {
    mode.shutdown()
    mock.timers.reset()
    await rm(root, { recursive: true, force: true })
  }
}

/**
 * 让真实 SQLite 写锁跨过恢复期限，独立于被阻塞主线程上的超时定时器。
 * @param mode 待验收的 TeamMode。
 * @param member 保留未读的中断成员。
 * @param database 临时共享事件库。
 * @param repairs 模拟修复信号和完成入口。
 */
async function checkRecoveryLock(mode: TeamMode, member: TeamIdentity, database: string,
  repairs: ReadonlyMap<string, { signal: AbortSignal; resolve: () => void }>): Promise<void> {
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads")
    const { DatabaseSync } = require("node:sqlite")
    const db = new DatabaseSync(workerData.database)
    db.exec("BEGIN IMMEDIATE")
    parentPort.postMessage("locked")
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_200)
    db.close()
  `, { eval: true, workerData: { database } })
  const realNow = performance.now.bind(performance)
  let offset = 0
  const clock = mock.method(performance, "now", () => realNow() + offset)
  try {
    const started = realNow()
    const recovering = mode.recover(member)
    const timedOut = assert.rejects(recovering, /超时（5 秒）/)
    await once(worker, "message")
    offset = started + 4_850 - realNow()
    const repair = repairs.get(member.sessionId)!
    repair.resolve()
    await timedOut
    assert.equal(repair.signal.aborted, true)
    assert.throws(() => withSessionDatabase(database, (db) => db.exec("BEGIN IMMEDIATE")), /database is locked/)
    assert.equal(mode.store.status(member), "interrupted")
  } finally {
    clock.mock.restore()
    await worker.terminate()
  }
}

main().catch((error: unknown) => { console.error(error); process.exitCode = 1 })
