/** 通过独立会话、项目权限表和真实的本机 MCP SDK 验证审批闭环。 */
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"
import { initializeConfigFiles } from "../../../src/main/config-files.ts"
import { SessionRuntimeGlobal } from "../../../src/main/session-runtime-global.ts"
import { createReloadableServer } from "../../mcp/test/reloadable-server.ts"
import { eventually, testTool } from "../../mcp/test/helpers.ts"
import type { ModelRef } from "../../model/src/types.ts"
import type { ApprovalDecision, ApprovalRequestEvent, SessionEvent } from "../../session/src/events.ts"
import type { SandboxMode } from "../../session/src/session-state.ts"
import { RenderRegistry, ToolRegistry } from "../../tools/src/index.ts"
import { emptyCommandPermissions, type ProjectCommandPermissionsDocument } from "../../tools/src/shell/command-permissions.ts"
import { SessionRuntime } from "../src/session-runtime.ts"

type Decision = Exclude<ApprovalDecision, "cancelled">
const model: ModelRef = { providerId: "offline", modelId: "offline", name: "Offline", protocol: "responses", reasoningLevel: "medium" }
const message = { content: [{ type: "text" as const, text: "MCP policy checks" }] }

/** @returns 项目权限、审批日志、并发会话和真实调用验证完成。 */
async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "minou-mcp-permissions-"))
  const paths = await initializeConfigFiles(root)
  const file = join(paths.rootDir, "sessions", "default", "permissions.json")
  const fixture = await createReloadableServer([
    testTool("sample", "v1"), testTool("sibling"), testTool("blocked"), testTool("once"),
  ])
  const global = new SessionRuntimeGlobal(paths, new ToolRegistry(), new RenderRegistry(), null)
  const sessions = new Set<SessionRuntime>()
  const initialized = new Set<string>()
  const readDocument = async () => JSON.parse(await readFile(file, "utf8")) as ProjectCommandPermissionsDocument
  let releaseB: (() => void) | undefined
  try {
    await global.mcpManager.initialize([{ name: "remote", enabled: true, transport: "streamable-http", url: fixture.url }])
    const names = Object.fromEntries(global.mcpManager.listTools().map(({ name }) => [global.mcpManager.getTool(name)!.originalToolName, name]))

    /**
     * 启动一轮脚本调用并消费审批事件，结束时返回此调用的结果。
     * @param sessionId 同一项目中的会话身份。
     * @param tool 动态工具名，省略时执行首次载入。
     * @param options 预期的审批决定、临时权限模式或模型等待门。
     * @returns 已持久化的审批、工具结果及 MCP 增量。
     */
    async function begin(sessionId: string, tool?: string, options: {
      decision?: Decision
      mode?: SandboxMode
      gate?: Promise<void>
      beforeCall?: () => void
      beforeDecision?: (runtime: SessionRuntime, request: ApprovalRequestEvent) => void | Promise<void>
    } = {}) {
      const runtimeOptions = { sessionId, projectGroupId: "default", global, systemPrompt: "offline",
        sessionDirectory: join(paths.rootDir, "sessions", "default", sessionId),
        databasePath: join(paths.rootDir, "events.sqlite"), metaDatabasePath: paths.metaDatabasePath }
      const runtime = new SessionRuntime(runtimeOptions)
      sessions.add(runtime)
      global.createTurnModelAdapter = async () => {
        let first = true
        return { contextWindow: 128000, maxOutputTokens: 4096, stream: async function* () {
          if (!first) { yield { type: "stream_end", completion: "finished" }; return }
          first = false
          options.beforeCall?.()
          await options.gate
          yield { type: "block_start", index: 0, blockType: "tool_call" }
          yield { type: "block_end", index: 0, block: { type: "tool_call", toolCallId: "policy",
            name: tool ?? "mcp_load_tools", arguments: tool ? { value: "arguments" } : { names: Object.values(names) } } }
          yield { type: "stream_end", completion: "tool_calls" }
        } }
      }
      const requests: ApprovalRequestEvent[] = []
      const respond = (async () => {
        for await (const event of runtime.events) {
          if (event.type !== "approval/request") continue
          requests.push(event)
          await options.beforeDecision?.(runtime, event)
          assert.equal(runtime.decideApproval(event.approvalId, options.decision ?? "denied"), true)
        }
      })().catch(error => { runtime.stop(); throw error })
      let completion: Promise<unknown>
      if (initialized.has(sessionId)) {
        if (options.mode) await runtime.updateSettings({ sandboxMode: options.mode })
        completion = (await runtime.continueSession(message)).completion.finally(() => runtime.close())
      } else {
        const started = await runtime.startNewSession({ ...message, model, sandboxMode: options.mode ?? "sandbox-read-only" })
        completion = runtime.processMessageQueue(started).completion
        initialized.add(sessionId)
      }
      return { done: (async () => {
        await Promise.all([completion, respond])
        const reader = new SessionRuntime(runtimeOptions)
        let events: SessionEvent[]
        try { events = await reader.readEvents() as SessionEvent[] }
        finally { reader.close(); sessions.delete(runtime) }
        const turn = events.filter(event => event.type === "turn/start").at(-1)!.turn
        const current = events.filter(event => "turn" in event && event.turn === turn)
        const result = current.find(event => event.type === "tool/result")?.result
        assert.ok(result, "工具结果必须持久化")
        assert.equal(requests.length, options.decision === undefined ? 0 : 1)
        if (options.decision) assert.equal(current.find(event => event.type === "approval/result")?.decision, options.decision)
        return { requests, current, code: result.status === "error" ? result.error.code : result.status }
      })() }
    }
    const run = async (...args: Parameters<typeof begin>) => (await begin(...args)).done

    assert.equal((await run("A")).code, "success")
    assert.equal((await run("B")).code, "success")
    assert.equal((await run("A", names.once, { decision: "approved" })).code, "success")
    assert.deepEqual((await readDocument()).mcp.approved, {})
    assert.equal((await run("A", names.once, { decision: "denied" })).code, "APPROVAL_DENIED")
    assert.equal(fixture.state.calls, 1)

    const persist = await run("A", names.sample, { decision: "approved_and_persist" })
    const v1 = global.mcpManager.getTool(names.sample)!.definitionHash
    assert.equal(persist.code, "success")
    assert.equal(persist.requests[0].mcpApproval?.definitionHash, v1)
    assert.deepEqual((await readDocument()).mcp.approved, { remote: { sample: v1 } })
    assert.equal((await run("A", names.sample)).code, "success")
    assert.equal((await run("B", names.once, { mode: "full-access" })).code, "success")

    const handWritten = await readDocument()
    handWritten.mcp.deny = { remote: ["blocked"] }
    handWritten.mcp.allow = { remote: ["sibling", "blocked"] }
    handWritten.mcp.approved.remote.sibling = "0".repeat(64)
    await writeFile(file, JSON.stringify(handWritten))
    assert.equal((await run("B", names.blocked)).code, "APPROVAL_DENIED", "拒绝高于全访问和手写允许")
    assert.equal((await run("B", names.sibling, { mode: "sandbox-read-only" })).code, "success")

    fixture.state.tools = [testTool("sample", "v2"), testTool("sibling", "changed sibling"), testTool("blocked"), testTool("once")]
    await fixture.notify()
    await eventually(() => global.mcpManager.getTool(names.sample)?.definition.description === "v2")
    assert.equal((await run("A", names.sibling)).code, "MCP_TOOL_DEFINITION_CHANGED")
    assert.equal((await run("A", names.sibling)).code, "success", "手写允许高于失效的旧哈希")
    assert.equal((await readDocument()).mcp.approved.remote.sibling, "0".repeat(64))

    let bWaiting = false
    const gate = new Promise<void>(resolve => { releaseB = resolve })
    const b = await begin("B", names.sample, { gate, beforeCall: () => { bWaiting = true } })
    await eventually(() => bWaiting)
    assert.equal((await run("A", names.sample)).code, "MCP_TOOL_DEFINITION_CHANGED")
    const server = await run("A", names.sample, { decision: "approved_and_persist_server" })
    assert.equal(server.code, "success")
    const snapshot = global.mcpManager.getServerToolSnapshots("remote")
    assert.deepEqual(server.requests[0].mcpApproval?.serverTools, snapshot)
    const approved = Object.fromEntries(snapshot.map(tool => [tool.originalToolName, tool.definitionHash]))
    assert.notEqual(approved.sample, v1)
    assert.deepEqual((await readDocument()).mcp, { ...handWritten.mcp, approved: { remote: approved } })
    releaseB!()
    assert.equal((await b.done).code, "MCP_TOOL_DEFINITION_CHANGED")
    assert.deepEqual((await readDocument()).mcp.approved, { remote: approved })
    assert.equal((await run("B", names.sample)).code, "success", "B 重载之后直接复用 A 已保存的定义")
    assert.equal((await run("B", names.blocked)).code, "APPROVAL_DENIED")

    await writeFile(file, JSON.stringify(emptyCommandPermissions()))
    assert.equal((await run("A", names.once, { decision: "approved_and_persist",
      beforeDecision: async (_runtime, request) => {
        assert.equal(request.mcpApproval?.canPersist, true)
        await writeFile(file, "{broken during approval")
      } })).code, "success")
    assert.equal(await readFile(file, "utf8"), "{broken during approval")
    const degraded = await run("A", names.once, { decision: "approved", beforeDecision: (runtime, request) => {
      assert.equal(request.mcpApproval?.canPersist, false)
      assert.throws(() => runtime.decideApproval(request.approvalId, "approved_and_persist"), /持久化/)
      assert.throws(() => runtime.decideApproval(request.approvalId, "approved_and_persist_server"), /持久化/)
    } })
    assert.equal(degraded.code, "success")
    assert.equal(await readFile(file, "utf8"), "{broken during approval")
    console.log("mcp-permissions.test.ts: 四种审批、项目策略优先级、定义更新、双会话和损坏降级通过")
  } finally {
    for (const runtime of sessions) { runtime.stop(); runtime.close() }
    releaseB?.()
    await global.disposeProcessTools()
    await fixture.close()
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep))
    await rm(root, { recursive: true, force: true })
  }
}

void main().catch(error => { console.error(error); process.exitCode = 1 })
