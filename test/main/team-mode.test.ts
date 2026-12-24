import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { EventEmitter, once } from "node:events"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { createAbortError } from "../../runtime/error/src/abort.ts"
import { SessionRuntime } from "../../runtime/agent/src/session-runtime.ts"
import { createFileSessionEventLog } from "../../runtime/session/src/event-log.ts"
import { requestMessages } from "../../runtime/model/test/helpers.ts"
import type { ModelAdapter, ModelRef } from "../../runtime/model/src/types.ts"
import { sessionTransaction, SessionMessageQueue, withSessionDatabase } from "../../runtime/session/src/message-queue.ts"
import { teamSessionDirectory, insertTeamWorkspace, TeamStore, type TeamIdentity } from "../../runtime/session/src/team-store.ts"
import { RenderRegistry, ToolRegistry, registerTool } from "../../runtime/tools/src/tool-registry.ts"
import { initializeConfigFilesSnapshot, readConfigFile } from "../../src/main/config-files.ts"
import { loadFileAccessState } from "../../src/main/file-access.ts"
import { startElectronApp, type ElectronAppLifecycleEvent } from "../../src/main/index.ts"
import type { SessionCompletionFailure } from "../../src/main/session-ipc.ts"
import { SessionRuntimeGlobal } from "../../src/main/session-runtime-global.ts"
import { MEMBER_PROMPT, ROUTER_PROMPT } from "../../src/main/team-mode.ts"
import { insertProjectWorkspace, readDefaultWorkspace, readProjectWorkspace } from "../../src/main/workspace-store.ts"
import { SESSION_IPC_CHANNELS, START_TEAM_SESSION_CHANNEL, TEAM_SESSION_CHANNELS, TEAM_WAKEUP_CHANNELS, TEAM_CONSOLE_CHANNELS, type SessionData, type SessionUpdate } from "../../src/preload/session-api.ts"

const MODEL: ModelRef = { providerId: "offline", protocol: "responses", modelId: "script", name: "Fake model", reasoningLevel: "medium" }
const ORDINARY_PROMPT = "Offline"
const MEMBER_NAME = "任务审阅"
const IDENTITY = "核验包含证据的成员身份提示词"
const SETTINGS = { currentModel: MODEL, sandboxMode: "sandbox-read-only" } as const

/** @param text 向 IPC 提交的纯文本。 @returns 可验证的用户消息正文。 */
const message = (text: string) => ({ content: [{ type: "text" as const, text }] })

/**
 * 等待真实运行、IPC 发送或测试闸门达到预期状态。
 * @param label 超时诊断。
 * @param condition 返回已观察到的值。
 * @returns 首个真值。
 * @throws Error 超过等待时限。
 */
async function until<T>(label: string, condition: () => T | undefined | false): Promise<T> {
  const end = Date.now() + 8000
  while (Date.now() < end) {
    const value = condition()
    if (value) return value
    await sleep(10)
  }
  throw new Error("等待超时：" + label)
}

/** 通过真实主进程、事件存储及离线 Adapter 验证协作闭环与恢复。 */
async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "minou-team-ipc-"))
  const listeners = new Map<ElectronAppLifecycleEvent, (event?: { preventDefault(): void }) => void>()
  let quit = false
  try {
    const { paths, config } = await initializeConfigFilesSnapshot(root)
    const databasePath = join(paths.rootDir, "session-runtime.sqlite")
    const store = new TeamStore(databasePath)
    const updates: SessionUpdate[] = []
    const deliveries: number[][] = []
    const failures: SessionCompletionFailure[] = []
    const handlers = new Map<string, (_event: unknown, ...args: unknown[]) => unknown>()
    const modelInputs: string[] = []
    const approvalRisks: string[] = []
    let memberId = ""
    let callNumber = 0

    /**
     * 写入隔离测试日志，模拟退出前最后一次会话写入。
     * @param identity 已测试的持久会话身份。
     * @param text 首条消息的测试标记。
     * @param closed 测试是否写入正常结束事件。
     * @returns 可跨实例复核的会话日志。
     */
    async function seedTurn(identity: TeamIdentity | Pick<TeamIdentity, "projectId" | "sessionId">, text: string, closed = false, messageId = identity.sessionId + "-initial") {
      const { projectId, sessionId } = identity
      const rootSessions = join(paths.rootDir, "sessions")
      const sessionDirectory = "role" in identity ? teamSessionDirectory(rootSessions, identity) : join(rootSessions, projectId, sessionId)
      await mkdir(sessionDirectory, { recursive: true })
      const log = createFileSessionEventLog({ projectGroupId: projectId, sessionId, sessionDirectory })
      await log.appendTurnStartAndUserMessage([
        { type: "turn/start", turn: 1, model: MODEL },
        { type: "user/message", turn: 1, message: { role: "user", id: messageId, ...message(text) } },
      ])
      if (closed) await log.appendEvent({ type: "turn/end", turn: 1, reason: "completed" })
      return log
    }

    const ordinary = { projectId: "default", sessionId: "ordinary-crash" } as const
    const ordinaryQueue = new SessionMessageQueue(databasePath, "default", ordinary.sessionId)
    const residual = ordinaryQueue.enqueue(message("must not rerun"))
    const ordinaryLog = await seedTurn(ordinary, "must not rerun", true, residual)
    const resumedMessage = ordinaryQueue.enqueue(message("after restart"))
    const [tornStart] = await ordinaryLog.appendTurnStartAndUserMessage([
      { type: "turn/start", turn: 2, model: MODEL },
      { type: "user/message", turn: 2, message: { id: resumedMessage, role: "user", ...message("after restart") } },
    ])
    const ordinaryPath = join(paths.rootDir, "sessions", "default", ordinary.sessionId, "events.jsonl")
    const complete = (await readFile(ordinaryPath, "utf8")).trimEnd().split("\n")
    await writeFile(ordinaryPath, [...complete.slice(0, -2), JSON.stringify(tornStart), ""].join("\n"))

    const otherProject = "00000000-0000-4000-8000-000000000018"
    insertProjectWorkspace(paths.workspaceDatabasePath, {
      version: 1, id: otherProject, name: "成员索引夹具", updatedAt: new Date().toISOString(), directories: [], sessions: [],
    })
    await seedTurn({ projectId: otherProject, sessionId: "unindexed" }, "unindexed ordinary", true)
    const otherRouter: TeamIdentity = {
      role: "router", projectId: otherProject, workspaceId: "fixture-workspace", sessionId: "fixture-router", routerId: "fixture-router",
      sandboxMode: SETTINGS.sandboxMode,
    }
    withSessionDatabase(databasePath, (db) => sessionTransaction(db, () => insertTeamWorkspace(db, otherRouter, "idle")))
    const busyId = store.createMember(otherRouter, { name: "busy fixture", description: "测试启动结算", identityPrompt: "" }, SETTINGS)
    const busy = store.identity(otherProject, busyId)!
    await seedTurn(busy, "finished but busy persisted", true)
    assert.equal(store.transitionStatus(busy, "idle", { status: "running" }), true)
    const busyQueue = new SessionMessageQueue(databasePath, otherProject, busyId)
    busyQueue.enqueue(message("stale member queue"))
    store.publishIssue(otherRouter, { type: "notification", mentions: ["busy fixture"], title: "已等待", content: "must stay unread after restart" })
    const killedRouter: TeamIdentity = { ...otherRouter, workspaceId: "killed-workspace",
      sessionId: "killed-router", routerId: "killed-router" }
    withSessionDatabase(databasePath, (db) => sessionTransaction(db, () => insertTeamWorkspace(db, killedRouter, "idle")))
    const killedId = store.createMember(killedRouter, { name: "killed fixture", description: "模拟进程强杀", identityPrompt: "" }, SETTINGS)
    const killed = store.identity(otherProject, killedId)!
    const killedLog = createFileSessionEventLog({ projectGroupId: killed.projectId, sessionId: killed.sessionId,
      sessionDirectory: teamSessionDirectory(join(paths.rootDir, "sessions"), killed) })
    const child = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--input-type=module", "-e", `
      import { mkdir } from 'node:fs/promises';
      import { TeamStore, teamSessionDirectory } from './runtime/session/src/team-store.ts';
      import { createFileSessionEventLog } from './runtime/session/src/event-log.ts';
      const [path, root, model, ...identities] = process.argv.slice(1);
      const store = new TeamStore(path);
      for (const json of identities) {
        const identity = JSON.parse(json);
        if (!store.transitionStatus(identity, 'idle', { status: 'running' })) process.exit(1);
        const sessionDirectory = teamSessionDirectory(root, identity);
        await mkdir(sessionDirectory, { recursive: true });
        await createFileSessionEventLog({ sessionDirectory, projectGroupId: identity.projectId, sessionId: identity.sessionId })
          .appendTurnStartAndUserMessage([
            { type: 'turn/start', turn: 1, model: JSON.parse(model) },
            { type: 'user/message', turn: 1, message: { id: 'initial', role: 'user', content: [{ type: 'text', text: 'interrupted without end' }] } },
          ]);
      }
      process.stdout.write('busy committed');
      setInterval(() => {}, 1000);
    `, databasePath, join(paths.rootDir, "sessions"), JSON.stringify(MODEL), JSON.stringify(killedRouter), JSON.stringify(killed)], { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] })
    let childOutput = ""
    let childFailure: unknown
    child.stdout.on("data", (chunk) => { childOutput += chunk.toString() })
    const exited = once(child, "exit").catch((error: unknown) => { childFailure = error; return [] })
    try {
      await until("子进程已提交忙中状态", () => {
        if (childFailure) throw childFailure
        if (child.exitCode !== null) throw new Error("忙中子进程提前退出：" + child.exitCode)
        return childOutput === "busy committed"
      })
      assert.equal(store.status(killed), "running")
      assert.equal(store.status(killedRouter), "running")
    } finally {
      child.kill("SIGKILL")
      const [, signal] = await exited
      if (childFailure === undefined) assert.equal(signal, "SIGKILL")
    }
    const idleId = store.createMember(otherRouter, { name: "idle fixture", description: "保持空闲", identityPrompt: "" }, SETTINGS)
    const closedId = store.createMember(otherRouter, { name: "closed fixture", description: "保持关闭", identityPrompt: "" }, SETTINGS)
    store.closeMember(otherRouter, "closed fixture")

    const tools = new ToolRegistry()
    const renders = new RenderRegistry()
    registerTool(tools, renders, {
      kind: "builtin",
      definition: { name: "write", inputSchema: { type: "object" } },
      validateArguments: () => ({ success: true, data: {} }),
      execute: async (_input, context) => {
        assert.equal(loadFileAccessState(paths, "default", context.fileRuntime!.sessionId).sandboxMode, SETTINGS.sandboxMode)
        return { decision: await context.fileRuntime!.requestApproval("write", "test.txt", context) }
      },
      render: (result) => ({ status: "success", content: [{ type: "text", text: JSON.stringify(result) }] }),
    })
    const global = new SessionRuntimeGlobal(paths, tools, renders)
    global.shellRouter.execute = async ({ command }, { cwd }) => {
      assert.equal(command, "git status --short")
      assert.equal(cwd, join(paths.rootDir, "sessions", "default", "workspace"))
      return { sessionId: 1234, output: "exit 0" }
    }
    let router: TeamIdentity | undefined
    let releaseFirstMember!: () => void
    const startMember = new Promise<void>((done) => { releaseFirstMember = done })
    let releaseFailure!: () => void
    const failModel = new Promise<void>((done) => { releaseFailure = done })
    let sawFirstMember = false
    let firstTaskId = -1
    const adapter: ModelAdapter = {
      contextWindow: 128_000, maxOutputTokens: 4096,
      async *stream(request, signal) {
        const history = request.context.history
        if (!history) {
          const reviewMessages = requestMessages(request)
          if (String(reviewMessages[0]?.content).includes("tool-call reviewer for a Member in Minou Team mode")) {
            const historyItems = reviewMessages.slice(1, -1).map(({ content }) => JSON.parse(String(content)) as { type: string })
            assert.ok(historyItems.some(({ type }) => type === "team_context"))
            assert.ok(historyItems.every(({ type }) => type !== "current_user_message" && type !== "historical_user_message"))
            const riskLevel = JSON.stringify(historyItems).includes("decision granted") ? "low" : "medium"
            approvalRisks.push(riskLevel)
            yield { type: "block_start", index: 0, blockType: "text" }
            yield { type: "block_end", index: 0, block: { type: "text", text: JSON.stringify({ riskLevel, approved: true }) } }
          }
          yield { type: "stream_end", completion: "finished" }
          return
        }
        const messages = history.events.filter((event) => event.type === "user/message")
        const user = messages.at(-1)
        assert.ok(user)
        const text = user.content.map((block) => block.text).join("\n")
        const userCommand = text.includes("工作区 Team 成员恢复失败")
          ? messages.filter(({ content }) => content[0]?.text !== "【宿主协作消息】").at(-1)?.content[0]?.text
          : text
        const results = history.events.filter((event) => event.type === "tool/result").filter(({ seq }) => seq > user.seq)
        if (results.length === 0) modelInputs.push(text)
        const names = request.tools.map(({ name }) => name)
        const usesTeam = history.system.startsWith(ROUTER_PROMPT) || history.system.startsWith(MEMBER_PROMPT)
        assert.equal(names.includes("update_plan"), !usesTeam)
        assert.equal(history.system.includes("Use update_plan before starting"), !usesTeam)
        assert.equal(names.includes("ask_user"), !usesTeam)
        assert.equal(history.system.includes("Use ask_user when essential information is missing"), !usesTeam)
        if (history.system.startsWith(ROUTER_PROMPT)) {
          assert.ok(names.includes("issue_create") && names.includes("team_member_manage"))
          assert.match(history.system, /team_member_manage with action "create"/)
          assert.match(history.system, /issue_create with type "acceptance" or "rejection"/)
          assert.ok(names.includes("issue_manage_task") && names.includes("shell"))
          assert.ok(!names.some((name) => /^(communication|blackboard|issue_update_task|terminal_|mcp_|tool_search)/.test(name)))
        } else if (history.system.startsWith(MEMBER_PROMPT)) {
          assert.ok(names.includes("issue_create"))
          assert.match(history.system, /issue_create with type "submission"/)
          assert.ok(names.includes("issue_update_task") && !names.includes("team_member_manage"))
          if (text.includes("first assignment")) assert.ok(history.system.includes(IDENTITY))
        } else {
          assert.ok(history.system.startsWith(ORDINARY_PROMPT))
          assert.ok(!names.some((name) => /^(issue_|team_member_|communication|blackboard)/.test(name)))
        }
        if (userCommand === "hold until stopped") {
          if (!modelInputs.includes(userCommand)) modelInputs.push(userCommand)
          if (!signal.aborted) await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }))
          throw createAbortError()
        }
        if (text === "fail after queue") {
          await failModel
          throw new Error("expected offline model failure")
        }
        let call: { name: string; arguments: object } | undefined
        const create = { name: "team_member_manage", arguments: { action: "create", name: MEMBER_NAME, description: "审查提交", identityPrompt: IDENTITY } }
        if (text === "after restart") {
          if (results.length === 0) call = { name: "update_plan", arguments: { plan: [{ step: "Continue queued work", status: "in_progress" }] } }
          if (results.length === 1) assert.equal(results[0].isError, false)
        } else if (text === "start a team") {
          if (results.length === 0) call = { name: create.name, arguments: {} }
          if (results.length === 1) { assert.ok(results[0].isError); call = create }
          if (results.length === 2) { assert.equal(results[1].isError, false); call = create }
          if (results.length === 3) {
            assert.ok(results[2].isError)
            call = { name: "issue_create", arguments: { type: "task", title: "审阅任务", content: "first assignment", assignee: MEMBER_NAME } }
          }
        } else if (text.includes("first assignment")) {
          if (results.length === 0) {
            sawFirstMember = true
            await startMember
            firstTaskId = Number(/^#(\d+) \[任务\]/m.exec(text)?.[1])
            assert.equal(firstTaskId, 0)
            call = { name: "issue_update_task", arguments: { taskId: firstTaskId, status: "in_progress" } }
          } else if (results.length === 1) {
            assert.equal(results[0].isError, false)
            call = { name: "write", arguments: {} }
          } else if (results.length === 2) {
            assert.match(results[1].content[0].text, /denied/)
            call = { name: "update_plan", arguments: { plan: [] } }
          } else if (results.length === 3) {
            assert.ok(results[2].isError)
            assert.match(results[2].content[0].text, /当前会话角色不能执行此工具/)
            call = { name: "issue_create", arguments: { type: "notification", title: "授权请求", content: "request decision", mentions: ["Router"] } }
          }
        } else if (text.includes("request decision") && results.length === 0) {
          await until("成员等待 Router 答复时已空闲", () => Boolean(memberId && store.status(store.identity("default", memberId)!) === "idle"))
          call = { name: "issue_create", arguments: { type: "notification", title: "授权答复", content: "decision granted", mentions: [MEMBER_NAME] } }
        } else if (text.includes("decision granted")) {
          if (results.length === 0) call = { name: "write", arguments: {} }
          if (results.length === 1) {
            assert.match(results[0].content[0].text, /approved/)
            call = { name: "issue_create", arguments: { type: "submission", taskId: firstTaskId, title: "交付", content: "ready for review" } }
          }
        } else if (text.includes("ready for review") && results.length < 2) {
          const submissionId = Number(/^#(\d+) \[(?:提交|交付)\]/m.exec(text)?.[1])
          assert.ok(Number.isSafeInteger(submissionId))
          if (results.length === 0) {
            call = { name: "issue_create", arguments: {
              type: "acceptance", taskId: firstTaskId, submissionId: firstTaskId, title: "无效验收", content: "wrong submission",
            } }
          } else {
            assert.ok(results[0].isError)
            assert.match(results[0].content[0].text, /指定提交已失效/)
            call = { name: "issue_create", arguments: {
              type: "acceptance", taskId: firstTaskId, submissionId, title: "验收", content: "accepted result",
            } }
          }
        } else if (text === "role boundary") {
          if (results.length === 0) call = { name: "issue_update_task", arguments: { taskId: firstTaskId, status: "in_progress" } }
          if (results.length === 1) { assert.ok(results[0].isError); call = { name: "shell", arguments: { command: "git status --short" } } }
          if (results.length === 2) {
            assert.equal(results[1].isError, false)
            call = { name: "update_plan", arguments: { plan: [] } }
          }
          if (results.length === 3) {
            assert.ok(results[2].isError)
            assert.match(results[2].content[0].text, /当前会话角色不能执行此工具/)
          }
        } else if (userCommand === "prepare issue-only router wake" && results.length === 0) {
          call = { name: "issue_create", arguments: { type: "notification", title: "调度验证", content: "notify router after idle", mentions: [MEMBER_NAME] } }
        } else if (text.includes("notify router after idle") && results.length === 0) {
          await until("Router 先完成真实发送", () => store.status(router!) === "idle")
          call = { name: "issue_create", arguments: { type: "notification", title: "唤醒验证", content: "issue-only router wake", mentions: ["Router"] } }
        } else if (text.includes("notice while interrupted")) {
          assert.ok(router)
          assert.ok(store.listMembers(router).some(({ name, status }) => name === "恢复失败成员" && status === "interrupted"))
        }
        if (call) {
          yield { type: "block_start", index: 0, blockType: "tool_call" }
          yield { type: "block_end", index: 0, block: { type: "tool_call", toolCallId: "call-" + ++callNumber, ...call } }
        }
        yield { type: "stream_end", completion: call ? "tool_calls" : "finished" }
      },
    }
    global.createTurnModelAdapter = async () => adapter

    /** @param channel 注册的桌面 IPC。 @param args 业务参数。 @returns 响应。 */
    async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
      const handler = handlers.get(channel)
      assert.ok(handler, channel)
      const event = router && args[1] === router.sessionId ? {
        senderFrame: { url: "file:///renderer/index.html#/sessions/" + router.projectId + "/" + router.sessionId },
      } : {}
      return await handler(event, ...args) as T
    }

    await startElectronApp({
      app: { whenReady: async () => {}, on: (event, listener) => { listeners.set(event, listener) }, quit: () => { quit = true } },
      ipcMain: { handle: (channel, handler) => { handlers.set(channel, handler) } },
      windows: { createMainWindow: () => {}, hasOpenWindows: () => true },
      dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
      configPaths: paths, teamWakeup: config.teamWakeup, sessionRuntime: { systemPrompt: ORDINARY_PROMPT, global },
      onSessionCompletionFailure: (failure) => { failures.push(failure) },
      sessionEventForwarding: { sendSessionUpdateToRenderer: (update, recipients) => {
        updates.push(update)
        if (update.sessionId === memberId && recipients) deliveries.push([...recipients])
      } },
    })

    const ended = (id: string, turn: number) => updates.some((update) => update.sessionId === id &&
      update.kind === "event" && update.event.type === "turn/end" && update.event.turn === turn)
    const idle = (id: string) => updates.filter((update) => update.kind === "state")
      .filter((update) => update.sessionId === id).at(-1)?.control.phase === "idle"

    assert.equal(store.status(busy), "interrupted")
    assert.equal(store.interruption(busy)?.turn, 1)
    assert.equal(store.status(killed), "interrupted")
    assert.equal(store.interruption(killed)?.turn, 1)
    assert.equal(store.status(killedRouter), "interrupted")
    assert.equal(store.interruption(killedRouter)?.turn, 1)
    assert.equal(store.identity(otherRouter.projectId, otherRouter.sessionId)?.role, "router")
    assert.equal(store.status(store.identity(otherProject, idleId)!), "idle")
    assert.equal(store.status(store.identity(otherProject, closedId)!), "closed")
    assert.equal(store.hasUnread(busy), true)
    await until("普通队列恢复执行", () => ended(ordinary.sessionId, 2) && idle(ordinary.sessionId))
    assert.equal(busyQueue.read().length, 1)
    assert.equal((await killedLog.readEvents()).length, 2, "启动结算只改变 Team 调度状态")
    assert.ok(!modelInputs.includes("stale member queue"))
    assert.ok(!modelInputs.includes("must not rerun"))
    assert.ok(!ordinaryQueue.read().some((item) => item.messageId === residual))
    assert.equal(modelInputs.filter((text) => text === "after restart").length, 1)
    const { events: resumedEvents } = await invoke<SessionData>(SESSION_IPC_CHANNELS.getSessionData, "default", ordinary.sessionId)
    assert.equal(resumedEvents.filter((event) => event.type === "turn/start" && event.turn === 2).length, 1)
    assert.equal(resumedEvents.filter((event) => event.type === "user/message" && event.message.id === resumedMessage).length, 1)
    assert.ok(resumedEvents.some((event) => JSON.stringify(event).includes(resumedMessage)))
    const planCall = resumedEvents.find((event) => event.type === "assistant/block_end" &&
      event.block.type === "tool_call" && event.block.name === "update_plan")
    assert.ok(planCall)
    assert.ok(resumedEvents.some((event) => event.type === "tool/result" &&
      event.toolCallEventId === planCall.eventId && event.result.status === "success"))
    assert.deepEqual(readProjectWorkspace(paths.workspaceDatabasePath, otherProject).sessions, [])

    const team = await invoke<{ sessionId: string; workspaceId: string; turn: number }>(
      START_TEAM_SESSION_CHANNEL, "default", { ...message("start a team"), model: MODEL, sandboxMode: SETTINGS.sandboxMode },
    )
    router = store.identity("default", team.sessionId)!
    assert.equal(team.turn, 1)
    assert.equal(router.workspaceId, team.workspaceId)
    const member = await until("成员已创建", () => store.listMembers(router!)[0])
    memberId = member.sessionId
    const identity = store.identity("default", memberId)!
    await until("Router 派发且成员接收首批通知", () => sawFirstMember && store.status(router!) === "idle")
    releaseFirstMember()
    await until("交付验收及定向结果通知完成", () => {
      const found = store.readIssues(router!, 0)[0]
      return "issue" in found && found.issue.type === "task" && found.issue.status === "closed" &&
        store.status(identity) === "idle" && store.status(router!) === "idle" && modelInputs.some((text) => text.includes("accepted result"))
    })
    assert.deepEqual(approvalRisks, ["medium", "low"])
    assert.equal(updates.some((update) => update.sessionId === memberId), false)
    assert.ok(readDefaultWorkspace(paths.workspaceDatabasePath).sessions.some(({ id }) => id === team.sessionId))
    assert.ok(!readDefaultWorkspace(paths.workspaceDatabasePath).sessions.some(({ id }) => id === memberId))
    const memberData = await invoke<SessionData>(SESSION_IPC_CHANNELS.getSessionData, "default", memberId)
    assert.equal(memberData.kind, "member")
    assert.equal(memberData.events.filter(({ type }) => type === "turn/end").length, 3)
    assert.ok(memberData.events.filter((event) => event.type === "user/message").every(({ origin }) => origin === "team_issue"))
    assert.ok(!memberData.events.some(({ type }) => type.startsWith("approval/")))
    assert.deepEqual(await invoke(TEAM_SESSION_CHANNELS.list, "default", team.sessionId), [
      { sessionId: memberId, name: MEMBER_NAME, description: "审查提交", status: "idle" },
    ])
    await assert.rejects(invoke(SESSION_IPC_CHANNELS.continueSession, "default", memberId, message("invalid")), /Router/)
    await assert.rejects(invoke(TEAM_SESSION_CHANNELS.list, "default", memberId), /Router/)

    // TC-07: reject ordinary/cross-project identities and route updates only to subscribers.
    await assert.rejects(invoke(TEAM_CONSOLE_CHANNELS.snapshot, "default", ordinary.sessionId), /Router/)
    await assert.rejects(invoke(TEAM_CONSOLE_CHANNELS.events, otherProject, team.sessionId), /Router/)
    await assert.rejects(invoke(TEAM_CONSOLE_CHANNELS.events, "default", team.sessionId, { pageSize: 51 }), /分页/)
    const pushed: unknown[][] = []
    const consoleSender = Object.assign(new EventEmitter(), {
      id: 2, isDestroyed: () => false, send: (...args: unknown[]) => pushed.push(args),
    })
    const otherUpdates: unknown[][] = []
    const otherSender = Object.assign(new EventEmitter(), {
      id: 3, isDestroyed: () => false, send: (...args: unknown[]) => otherUpdates.push(args),
    })
    const subscribeConsole = handlers.get(TEAM_CONSOLE_CHANNELS.subscribe)!
    subscribeConsole({ sender: consoleSender }, "default", team.sessionId)
    subscribeConsole({ sender: otherSender }, otherProject, otherRouter.sessionId)
    const starts = store.listConsoleEvents(router!, { category: "dispatch", pageSize: 50 }).events
    assert.ok(starts.some(({ payload }) => payload.type === "session_started" && payload.role === "router" && payload.trigger === "user"))
    assert.ok(starts.some(({ payload }) => payload.type === "session_started" && payload.role === "member" && payload.trigger === "directed_wakeup"))
    const sender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false })
    const subscribe = handlers.get(TEAM_SESSION_CHANNELS.subscribe)!
    assert.throws(() => subscribe({ sender }, "default", team.sessionId, ordinary.sessionId), /不属于/)
    subscribe({ sender }, "default", team.sessionId, memberId)
    const publishMemberState = () => invoke(SESSION_IPC_CHANNELS.updateSessionSettings, "default", memberId, { sandboxMode: SETTINGS.sandboxMode })
    await publishMemberState()
    assert.deepEqual(deliveries.at(-1), [1])
    sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false })
    const previousDeliveries = deliveries.length
    await publishMemberState()
    assert.equal(deliveries.length, previousDeliveries)

    await invoke(SESSION_IPC_CHANNELS.continueSession, "default", team.sessionId, message("role boundary"))
    const shellApproval = await until("Router shell 保留人工审批", () => updates.find((update) => update.sessionId === team.sessionId &&
      update.kind === "event" && update.event.type === "approval/request" && update.event.toolName === "shell"))
    assert.ok(shellApproval.kind === "event" && shellApproval.event.type === "approval/request")
    assert.deepEqual(await invoke(SESSION_IPC_CHANNELS.decideSessionApproval,
      "default", team.sessionId, shellApproval.event.approvalId, "approved"), { accepted: true })
    await until("Router 权限回归收尾", () => store.status(router!) === "idle")
    assert.ok(pushed.length >= 2, "Router 启动和空闲均已推送")
    assert.deepEqual(otherUpdates, [], "A 的状态变化不会推送给只订阅 B 的窗口")
    otherSender.emit("destroyed")

    const goodId = store.createMember(router, { name: "恢复成功成员", description: "有开放运行", identityPrompt: "" }, SETTINGS)
    const badId = store.createMember(router, { name: "恢复失败成员", description: "日志损坏", identityPrompt: "" }, SETTINGS)
    const good = store.identity("default", goodId)!
    const bad = store.identity("default", badId)!
    const goodLog = await seedTurn(good, "open good member")
    await seedTurn(bad, "corrupt member")
    const badPath = join(teamSessionDirectory(join(paths.rootDir, "sessions"), bad), "events.jsonl")
    const badLines = (await readFile(badPath, "utf8")).split("\n")
    badLines[1] = "{}"
    await writeFile(badPath, badLines.join("\n"))
    for (const target of [good, bad]) assert.equal(store.transitionStatus(target, "idle", { status: "interrupted", reason: "fixture failure" }), true)

    const recover = handlers.get(TEAM_SESSION_CHANNELS.recover)!
    const continueSession = handlers.get(SESSION_IPC_CHANNELS.continueSession)!
    const enqueueSessionMessage = handlers.get(SESSION_IPC_CHANNELS.enqueueSessionMessage)!
    const page = { senderFrame: { url: "file:///renderer/index.html#/sessions/default/" + team.sessionId } }
    const ordinaryPage = { senderFrame: { url: "file:///renderer/index.html#/sessions/default/" + ordinary.sessionId } }
    await assert.rejects(async () => recover(ordinaryPage, "default", team.sessionId, goodId), /所属 Router 页面/)
    await assert.rejects(async () => recover(page, "default", team.sessionId, busyId), /不属于/)
    await assert.rejects(async () => continueSession(ordinaryPage, "default", team.sessionId, message("wrong idle page")), /所属 Router 页面/)
    assert.equal(store.status(good), "interrupted")
    assert.equal((await goodLog.readEvents()).length, 2)
    await invoke(SESSION_IPC_CHANNELS.getSessionData, "default", goodId)
    assert.equal((await goodLog.readEvents()).length, 2, "读取中断会话不会修复历史")

    let goodAttempts = 0
    let releaseRecovery!: () => void
    const recoveryGate = new Promise<void>((done) => { releaseRecovery = done })
    const repair = SessionRuntime.prototype.repairSession
    SessionRuntime.prototype.repairSession = async function () {
      if (this.sessionId === goodId) { goodAttempts++; await recoveryGate }
      return repair.call(this)
    }
    try {
      const clicked = recover(page, "default", team.sessionId, goodId)
      await until("单成员恢复开始", () => goodAttempts === 1)
      const sent = invoke<{ turn: number }>(SESSION_IPC_CHANNELS.continueSession, "default", team.sessionId, message("user batch recovery"))
      await sleep(60)
      assert.equal(goodAttempts, 1)
      assert.equal(store.status(good), "interrupted")
      assert.ok(!modelInputs.some((input) => input.includes("user batch recovery")))
      releaseRecovery()
      await clicked
      const { turn } = await sent
      await until("Router 在部分恢复失败后仍完成发送", () => ended(team.sessionId, turn) && store.status(router!) === "idle")
    } finally {
      releaseRecovery()
      SessionRuntime.prototype.repairSession = repair
    }
    assert.equal(goodAttempts, 1)
    assert.equal(store.status(good), "idle")
    assert.equal(store.status(bad), "interrupted")
    assert.equal((await goodLog.readEvents()).length, 3)
    assert.ok(modelInputs.some((text) => text.includes("恢复失败成员")))
    assert.equal(store.status(busy), "interrupted")
    await assert.rejects(async () => recover(page, "default", team.sessionId, badId), /Invalid session event.*events\.jsonl:2/)

    let badRecoveryReads = 0
    const readEvents = SessionRuntime.prototype.readEvents
    SessionRuntime.prototype.readEvents = async function () {
      if (this.sessionId === badId) badRecoveryReads++
      return readEvents.call(this)
    }
    try {
      await invoke(SESSION_IPC_CHANNELS.continueSession, "default", team.sessionId, message("prepare issue-only router wake"))
      await until("定向 Issue 唤醒 Router 且没有批量恢复", () => store.status(router!) === "idle" &&
        modelInputs.some((input) => input.includes("预览：issue-only router wake")))
      assert.equal(badRecoveryReads, 1, "只有真实发送触发失败成员恢复")
      assert.equal(store.status(bad), "interrupted")
    } finally {
      SessionRuntime.prototype.readEvents = readEvents
    }

    const stopped = await invoke<{ turn: number }>(SESSION_IPC_CHANNELS.continueSession, "default", team.sessionId, message("hold until stopped"))
    await until("Router 已进入待停止模型调用", () => modelInputs.includes("hold until stopped"))
    await assert.rejects(async () => enqueueSessionMessage(ordinaryPage, "default", team.sessionId, message("wrong running page")), /所属 Router 页面/)
    assert.deepEqual(new SessionMessageQueue(databasePath, "default", team.sessionId).read(), [])
    withSessionDatabase(databasePath, (db) => db.exec(`CREATE TRIGGER stop_pause_fault BEFORE INSERT ON session_queue_pauses
      BEGIN SELECT RAISE(ABORT, 'test queue pause unavailable'); END`))
    try {
      await invoke(SESSION_IPC_CHANNELS.stopSession, "default", team.sessionId)
      await until("暂停持久化失败仍取消 Router", () => ended(team.sessionId, stopped.turn) && store.status(router!) === "interrupted")
      assert.equal(store.interruption(router)?.reason, "用户停止了 Team 会话")
    } finally {
      withSessionDatabase(databasePath, (db) => db.exec("DROP TRIGGER stop_pause_fault"))
    }
    store.publishIssue(identity, { type: "notification", mentions: ["Router"], title: "恢复后查看", content: "notice while interrupted" })
    assert.equal(store.hasUnread(router), true)
    await assert.rejects(async () => continueSession(ordinaryPage, "default", team.sessionId, message("wrong page")), /所属 Router 页面/)
    assert.equal(store.status(router), "interrupted")
    const routerPath = join(teamSessionDirectory(join(paths.rootDir, "sessions"), router), "events.jsonl")
    const originalRouterLog = await readFile(routerPath, "utf8")
    await writeFile(routerPath, "{\n" + originalRouterLog.slice(originalRouterLog.indexOf("\n") + 1))
    try {
      await assert.rejects(async () => continueSession(page, "default", team.sessionId, message("broken router")), /Invalid session event/)
      assert.equal(store.status(router), "interrupted")
      assert.equal(store.hasUnread(router), true)
    } finally {
      await writeFile(routerPath, originalRouterLog)
    }
    const real = await continueSession(page, "default", team.sessionId, message("real user restart")) as { turn: number }
    await until("真实发送恢复 Router 并消费积压", () => ended(team.sessionId, real.turn) && store.status(router!) === "idle")
    assert.equal(store.hasUnread(router), false)

    const fail = await invoke<{ sessionId: string }>(
      SESSION_IPC_CHANNELS.startNewSession, "default", { ...message("fail after queue"), model: MODEL },
    )
    await until("普通模型进入错误夹具", () => modelInputs.includes("fail after queue"))
    const preserved = await invoke<{ messageId: string }>(SESSION_IPC_CHANNELS.enqueueSessionMessage, "default", fail.sessionId, message("queued before failure"))
    releaseFailure()
    await until("普通会话失败收尾", () => ended(fail.sessionId, 1) && idle(fail.sessionId))
    const failedQueue = new SessionMessageQueue(databasePath, "default", fail.sessionId)
    assert.deepEqual(failedQueue.read(true), [])
    assert.equal(failedQueue.read()[0].messageId, preserved.messageId)
    assert.deepEqual(failures.map(({ error }) => String(error)), ["Error: test queue pause unavailable", "Error: expected offline model failure"])

    assert.deepEqual(await invoke(TEAM_WAKEUP_CHANNELS.read), { pollingInterval: 60 })
    await assert.rejects(invoke(TEAM_WAKEUP_CHANNELS.update, { pollingInterval: 29 }), /配置/)
    await invoke(TEAM_WAKEUP_CHANNELS.update, { pollingInterval: 30 })
    assert.deepEqual((await readConfigFile(paths.configPath)).teamWakeup, { pollingInterval: 30 })

    assert.ok(pushed.some(([channel, update]) => channel === TEAM_CONSOLE_CHANNELS.update &&
      typeof update === "object" && update !== null && "routerId" in update && update.routerId === team.sessionId))
    assert.deepEqual(otherUpdates, [])
    consoleSender.emit("destroyed")
    withSessionDatabase(databasePath, (db) => db.exec("ALTER TABLE team_members DROP COLUMN name"))
    const ordinaryHistory = await invoke<SessionData>(SESSION_IPC_CHANNELS.getSessionData, "default", ordinary.sessionId)
    assert.equal(ordinaryHistory.kind, "ordinary")
    assert.equal(store.identity("default", team.sessionId)?.role, "router")
    const fallback = await invoke<{ turn: number }>(SESSION_IPC_CHANNELS.continueSession, "default", ordinary.sessionId, message("without member display column"))
    await until("成员展示列故障不影响普通会话", () => ended(ordinary.sessionId, fallback.turn) && idle(ordinary.sessionId))
    assert.ok(modelInputs.includes("without member display column"))
  } finally {
    const shutdown = listeners.get("before-quit")
    if (shutdown && !quit) {
      shutdown({ preventDefault: () => {} })
      await until("应用退出", () => quit)
    }
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep))
    await rm(root, { recursive: true, force: true })
  }
  console.log("team-mode.test.ts: Issue 闭环、启动结算、恢复、审批、订阅和普通队列通过")
}

void main().catch((error: unknown) => { console.error(error); process.exitCode = 1 })
