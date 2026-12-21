import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { initializeConfigFiles } from "../../../src/main/config-files.ts"
import { loadFileAccessState } from "../../../src/main/file-access.ts"
import { SessionRuntimeGlobal } from "../../../src/main/session-runtime-global.ts"
import { requestMessages } from "../../model/test/helpers.ts"
import type { ModelRef } from "../../model/src/types.ts"
import type { SessionEvent, SessionEventInput } from "../../session/src/events.ts"
import { createFileSessionEventLog } from "../../session/src/event-log.ts"
import { insertTeamWorkspace, TeamStore, type TeamIdentity } from "../../session/src/team-store.ts"
import { RenderRegistry, ToolRegistry } from "../../tools/src/index.ts"
import { registerFileTools } from "../../tools/src/file/index.ts"
import { bundledRipgrepPath, canonicalPath } from "../../tools/src/filesystem/index.ts"
import { emptyCommandPermissions } from "../../tools/src/shell/command-permissions.ts"
import { SessionRuntime } from "../src/session-runtime.ts"

const MODEL: ModelRef = { providerId: "p", protocol: "responses", modelId: "m", name: "Model", reasoningLevel: "high" }

/**
 * 使用真实成员 Session 验证项目规则先于模型审核生效。
 * @param rootDir 已初始化且载入项目权限表的配置根目录。
 * @param global 当前测试共用的桌面工具与策略缓存。
 * @returns 成员审核和事件断言完成。
 */
async function checkTeamCommandPermissions(rootDir: string, global: SessionRuntimeGlobal): Promise<void> {
  const databasePath = join(rootDir, "session-runtime.sqlite")
  const router: TeamIdentity = { projectId: "default", sessionId: "router", routerId: "router",
    workspaceId: "workspace", role: "router", sandboxMode: "sandbox-full-access" }
  const connection = new DatabaseSync(databasePath)
  try {
    connection.exec("BEGIN IMMEDIATE")
    insertTeamWorkspace(connection, router, "idle")
    connection.exec("COMMIT")
  } finally { connection.close() }
  const store = new TeamStore(databasePath)
  const sessionId = store.createMember(router, { name: "成员", description: "测试项目命令权限", identityPrompt: "" },
    { currentModel: MODEL, sandboxMode: router.sandboxMode })
  const member = store.identity("default", sessionId)!
  store.publishIssue(router, { type: "notification", title: "验证命令", content: "审核一次未授权操作", mentions: ["成员"] })
  const commands = ["rm tmp", "git push origin main", "curl https://example.com"]
  const reviewed: string[] = []
  global.createTurnModelAdapter = async () => {
    let opened = false
    return { contextWindow: 128_000, maxOutputTokens: 4096, stream: async function* (request, _signal, options) {
      if (options?.retry === false) {
        const { candidate } = JSON.parse(String(requestMessages(request).at(-1)?.content))
        reviewed.push(candidate.arguments.command)
        yield { type: "block_start", index: 0, blockType: "text" }
        yield { type: "block_end", index: 0, block: { type: "text", text: '{"riskLevel":"low","approved":true}' } }
        yield { type: "stream_end", completion: "finished" }
      } else if (request.context.history !== undefined && !opened) {
        opened = true
        for (const [index, command] of commands.entries()) {
          yield { type: "block_start", index, blockType: "tool_call" }
          yield { type: "block_end", index, block: { type: "tool_call", name: "shell", toolCallId: "member-" + index, arguments: { command } } }
        }
        yield { type: "stream_end", completion: "tool_calls" }
      } else yield { type: "stream_end", completion: "finished" }
    } }
  }
  const sessionDirectory = join(rootDir, "sessions", "default", sessionId)
  const runtime = new SessionRuntime({
    sessionId, projectGroupId: "default", databasePath, metaDatabasePath: databasePath, global, systemPrompt: "offline",
    sessionDirectory,
    team: {
      identity: member,
      tools: () => ({ role: "member", estimateTokens: () => 0, execute: async () => assert.fail("Shell 不调用成员工具") }),
      peekUnread: (limit) => store.peekUnread(member, limit),
      ackUnread: (items) => store.ackUnread(member, items),
      formatNotifications: (items) => items.map(({ title }) => title).join("\n") || undefined,
    },
  })
  await runtime.processTeamNotifications().completion
  const log = createFileSessionEventLog({ projectGroupId: "default", sessionId, sessionDirectory })
  const events = await log.readEvents() as SessionEvent[]
  assert.deepEqual(reviewed, [commands[2]])
  assert.equal(events.some(event => event.type.startsWith("approval/")), false)
  assert.deepEqual(events.filter(event => event.type === "tool/result").map(event =>
    event.result.status === "success" ? "success" : event.result.error.code), ["APPROVAL_DENIED", "success", "success"])
}

/** 使用真实文件、进程权限、事件日志和会话设置验证自动审核。 */
async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "minou-auto-approval-"))
  const paths = await initializeConfigFiles(root)
  const workspace = join(paths.rootDir, "sessions", "default", "workspace")
  const inside = join(workspace, "inside.txt"), outside = join(root, "outside.txt"), pending = join(root, "pending.txt")
  const calls = [
    { name: "read", arguments: { path: inside } },
    { name: "read", arguments: { path: outside } },
    { name: "read", arguments: { path: pending } },
    { name: "write", arguments: { path: join(workspace, "write.txt"), content: "direct write" } },
    { name: "shell", arguments: { command: "minou-unrecognized-command" } },
    { name: "shell", arguments: { tty: true, command: "minou-unrecognized-command" } },
    { name: "shell", arguments: { command: "rm tmp" } },
    { name: "shell", arguments: { command: "git push origin main" } },
  ]
  const tools = new ToolRegistry(), renders = new RenderRegistry()
  registerFileTools(tools, renders, { rgPath: bundledRipgrepPath(process.cwd()),
    loadAccess: (projectId, sessionId) => loadFileAccessState(paths, projectId, sessionId) })
  const global = new SessionRuntimeGlobal(paths, tools, renders, "processcontainer")
  global.shellRouter.resolveShell = () => ({ kind: "bash", path: join(root, "bash") })
  const executed: string[] = []
  global.shellRouter.execute = async input => {
    executed.push(input.command)
    return { sessionId: 1000, output: "" }
  }
  const commandFile = join(paths.rootDir, "sessions", "default", "permissions.json")
  let turns = 0
  const reviews: { history: unknown[]; workspacePath: string; candidate: { toolName: string; arguments: unknown; reason: string } }[] = []
  global.createTurnModelAdapter = async () => {
    const turn = ++turns
    let steps = 0
    return { contextWindow: 128_000, maxOutputTokens: 4096, reasoningLevels: ["none", "high"], stream: async function* (request, _signal, options) {
      if (options?.retry === false) {
        const messages = requestMessages(request)
        const input = JSON.parse(String(messages.at(-1)?.content))
        reviews.push({ ...input, history: messages.slice(1, -1).map(({ content }) => JSON.parse(String(content))) })
        const approved = reviews.length === 1
        const text = JSON.stringify({ riskLevel: approved ? "low" : "medium", approved })
        yield { type: "block_start", index: 0, blockType: "text" }
        yield { type: "block_end", index: 0, block: { type: "text", text } }
        yield { type: "stream_end", completion: "finished" }
      } else if (turn === 2 && ++steps === 1) {
        yield { type: "block_start", index: 0, blockType: "thinking" }
        yield { type: "block_end", index: 0, block: { type: "thinking", text: "excluded-thinking" } }
        yield { type: "block_start", index: 1, blockType: "text" }
        yield { type: "block_end", index: 1, block: { type: "text", text: "本轮助手正文" } }
        for (const [index, call] of calls.entries()) {
          yield { type: "block_start", index: index + 2, blockType: "tool_call" }
          yield { type: "block_end", index: index + 2, block: { type: "tool_call", toolCallId: "call-" + index, ...call } }
        }
        yield { type: "stream_end", completion: "tool_calls" }
      } else {
        yield { type: "stream_end", completion: "finished" }
      }
    } }
  }

  let insideCommitted!: () => void, outsideCommitted!: () => void
  const insideResult = new Promise<void>((resolve) => { insideCommitted = resolve })
  const outsideResult = new Promise<void>((resolve) => { outsideCommitted = resolve })
  const execute = global.executeTool.bind(global)
  global.executeTool = async (name, args, context) => {
    if (context.toolCallId === "call-1") await insideResult
    if (context.toolCallId === "call-2") await outsideResult
    return execute(name, args, context)
  }
  const sessionId = "auto-approval-session"
  const createRuntime = () => new SessionRuntime({
    sessionId, projectGroupId: "default", sessionDirectory: join(paths.rootDir, "sessions", "default", sessionId),
    databasePath: join(paths.rootDir, "session-runtime.sqlite"), metaDatabasePath: paths.metaDatabasePath,
    systemPrompt: "excluded-system", global,
  })
  const initial = createRuntime()
  let resumed: SessionRuntime | undefined
  try {
    await writeFile(inside, "inside-result")
    await writeFile(outside, "outside-result")
    await writeFile(pending, "pending-result")
    const permissions = emptyCommandPermissions()
    permissions.allow.sandbox.prefix.push("Bash(git push)")
    permissions.deny.any.prefix.push("Bash(rm)")
    await writeFile(commandFile, JSON.stringify(permissions))
    const old = await initial.startNewSession({ content: [{ type: "text", text: "上一轮用户请求" }], model: MODEL })
    await old.completion
    await initial.updateSettings({ sandboxMode: "auto" })
    initial.close()

    resumed = createRuntime()
    const append = resumed.appendEvent.bind(resumed)
    resumed.appendEvent = async (input: SessionEventInput) => {
      const event = await append(input)
      if (event.type === "tool/result" && event.toolCallId === "call-0") insideCommitted()
      if (event.type === "tool/result" && event.toolCallId === "call-1") outsideCommitted()
      return event
    }
    const current = await resumed.continueSession({ content: [{ type: "text", text: "本轮用户授权" }] })
    await current.completion
    assert.deepEqual(reviews.map(({ candidate }) => candidate.toolName), ["read", "read", "shell", "shell"])
    assert.equal((reviews[0].candidate.arguments as { path: string }).path, outside)
    assert.equal(reviews[0].candidate.reason, `文件路径需要授权：${await canonicalPath(outside)}`)
    for (const review of reviews) {
      assert.equal(review.workspacePath, workspace)
      assert.deepEqual(review.history, [
        { type: "historical_user_message", content: [{ type: "text", text: "上一轮用户请求" }] },
        { type: "current_user_message", content: [{ type: "text", text: "本轮用户授权" }] },
      ])
    }
    const events = await resumed.readEvents() as SessionEvent[]
    assert.equal(events.some((event) => event.type.startsWith("approval/")), false)
    const results = events.filter((event) => event.type === "tool/result")
    assert.deepEqual(results.map(({ toolCallId, result }) => [toolCallId, result.status === "error" ? result.error.code : "success"]), [
      ["call-0", "success"], ["call-1", "success"], ["call-2", "APPROVAL_DENIED"], ["call-3", "success"],
      ["call-4", "APPROVAL_DENIED"], ["call-5", "APPROVAL_DENIED"],
      ["call-6", "APPROVAL_DENIED"], ["call-7", "success"],
    ])
    assert.deepEqual(executed, ["git push origin main"])
    assert.equal(await readFile(commandFile, "utf8"), JSON.stringify(permissions))
    await checkTeamCommandPermissions(paths.rootDir, global)
    assert.deepEqual(executed, ["git push origin main", "git push origin main", "curl https://example.com"])
    assert.equal(await readFile(commandFile, "utf8"), JSON.stringify(permissions))
    console.log("auto-approval-turn.test.ts: 本轮上下文、文件权限、进程拒绝、设置恢复和事件通过")
  } finally {
    initial.close()
    resumed?.close()
    await global.disposeProcessTools()
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep))
    await rm(root, { recursive: true, force: true })
  }
}

void main().catch((error: unknown) => { console.error(error); process.exitCode = 1 })
