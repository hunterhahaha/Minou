import { splitSystemMessage } from "../../model/src/shared.ts"
import { requestMessages } from "../../model/test/helpers.ts"
/**
 * 通过本地 MCP 测试服务、脚本模型和真实 Session 存储验证动态工具载入。
 *
 * 覆盖发现与载入、逐 Step 暴露、审批执行、Queue、Continue、派生状态修复，
 * 并检查 Session 已载入工具不会泄露到全局基础工具列表。
 */
import assert from "node:assert/strict"
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"
import type { ModelAdapter, ModelRef, UnifiedToolDefinition } from "../../model/src/types.ts"
import type { SessionEvent } from "../../session/src/events.ts"
import type { SessionMeta } from "../../session/src/session-state.ts"
import { readSessionMeta } from "../../session/src/meta-store.ts"
import { RenderRegistry, ToolRegistry } from "../../tools/src/index.ts"
import { SessionRuntime } from "../src/session-runtime.ts"
import { initializeConfigFiles } from "../../../src/main/config-files.ts"
import { SessionRuntimeGlobal } from "../../../src/main/session-runtime-global.ts"
import { createMCPTestServer, testTool } from "../../mcp/test/helpers.ts"

const MODEL: ModelRef = { providerId: "offline", protocol: "responses", modelId: "offline", name: "Offline", reasoningLevel: "medium" }
const MESSAGE = [{ type: "text" as const, text: "测试 MCP" }]

/**
 * 从真正 Session、模型请求、审批事件到真实本地 MCP SDK 调用的完整链路。
 * @returns 新建、Queue、Continue、跨 Session 隔离和派生状态恢复验证完成。
 * @throws AssertionError 数据流、状态或调用事件偏离契约。
 */
async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "minou-mcp-turn-"))
  const fixture = await createMCPTestServer([testTool("send_event", "calendar schedule event")])
  const paths = await initializeConfigFiles(root)
  const tools = new ToolRegistry(), renders = new RenderRegistry()
  const global = new SessionRuntimeGlobal(paths, tools, renders)
  await global.mcpManager.initialize([{ name: "calendar", enabled: true, transport: "streamable-http", url: fixture.url }])
  const name = global.mcpManager.listTools()[0].name
  const dir = join(paths.rootDir, "sessions", "default", "mcp-session")
  let adapterCount = 0
  let firstRequest!: () => void, release!: () => void
  const requested = new Promise<void>((done) => { firstRequest = done })
  const gate = new Promise<void>((done) => { release = done })
  const visible: string[][] = []
  const reviews: string[] = []
  global.createTurnModelAdapter = async (): Promise<ModelAdapter> => {
    const turn = ++adapterCount
    let step = 0
    return { contextWindow: 128000, maxOutputTokens: 4096, stream: async function* (request, _signal, options) {
      if (options?.retry === false) {
        reviews.push(String(requestMessages(request).at(-1)?.content))
        yield { type: "block_start", index: 0, blockType: "text" }
        yield { type: "block_end", index: 0, block: { type: "text", text: '{"riskLevel":"medium","approved":true}' } }
        yield { type: "stream_end", completion: "finished" }
        return
      }
      step++
      const names = splitSystemMessage(request).tools.map((tool) => tool.name)
      visible.push(names)
      if (turn === 1 && step === 1) {
        assert.equal(names.includes(name), false, "启动时不能暴露完整 Catalog")
        firstRequest(); await gate
      }
      let call: { name: string; arguments: Record<string, unknown> } | undefined
      if (turn === 1 && step === 1) call = { name: "tool_search", arguments: { query: "unmatchedword" } }
      else if (turn === 1 && step === 2) {
        assert.equal(names.includes(name), false)
        assert.match(JSON.stringify(requestMessages(request).at(-1)), /Loaded 0 tools/)
        call = { name: "tool_search", arguments: { query: "calendar schedule event" } }
      } else if (turn === 1 && step === 3) {
        assert.ok(names.includes(name))
        assert.match(JSON.stringify(requestMessages(request).at(-1)), /Loaded 1 tools/)
        call = { name: "mcp_list_tools", arguments: {} }
      } else if (turn === 1 && step === 4) {
        assert.match(JSON.stringify(requestMessages(request).at(-1)), /Server ID: calendar/)
        call = { name: "mcp_load_tools", arguments: { names: [name] } }
      } else if ((turn === 1 && step === 5) || (turn > 1 && step === 1)) {
        assert.equal(names.includes(name), true, "下一 Step、Queue 和 Continue 均应看到已载入工具")
        assert.ok(splitSystemMessage(request).tools.find((tool) => tool.name === name)?.inputSchema.properties)
        call = { name, arguments: { value: `turn-${turn}` } }
      }
      if (call) {
        yield { type: "block_start", index: 0, blockType: "tool_call" }
        yield { type: "block_end", index: 0, block: { type: "tool_call", toolCallId: `turn-${turn}-step-${step}`, ...call } }
        yield { type: "stream_end", completion: "tool_calls" }
      } else {
        assert.equal(requestMessages(request).at(-1)?.role, "tool")
        assert.equal(JSON.stringify(requestMessages(request).at(-1)).includes(`turn-${turn}`), true)
        yield { type: "stream_end", completion: "finished" }
      }
    } }
  }
  /**
   * 为同一持久化 Session 创建新的活动实例，模型脚本与全局能力由当前场景共用。
   * @returns 绑定测试 Session 目录和数据库的新 Runtime。
   * @throws Error Runtime 构造失败时抛出，调用方负责释放场景资源。
   */
  const createRuntime = () => new SessionRuntime({ projectGroupId: "default", sessionId: "mcp-session", sessionDirectory: dir,
    databasePath: join(paths.rootDir, "events.sqlite"), metaDatabasePath: paths.metaDatabasePath, systemPrompt: "offline", global })
  const initial = createRuntime()
  let resumed: SessionRuntime | undefined
  try {
    const started = await initial.startNewSession({ content: MESSAGE, model: MODEL, sandboxMode: "sandbox-read-only" })
    const processing = initial.processMessageQueue(started)
    await requested
    initial.enqueueSessionMessage({ content: MESSAGE })
    release()
    /**
     * 消费 Session 事件流，对每个审批请求提交通过决定。
     * @param runtime 当前事件流所属的 SessionRuntime。
     * @returns 事件流关闭且已收到的审批均处理后完成。
     * @throws AssertionError 审批请求不再处于等待状态时抛出。
     */
    const approve = async (runtime: SessionRuntime) => {
      for await (const event of runtime.events) {
        if (event.type === "approval/request") assert.equal(await runtime.decideApproval(event.approvalId, "approved"), true)
      }
    }
    const approvals = approve(initial)
    await processing.completion
    initial.close(); await approvals
    assert.equal(adapterCount, 2)
    assert.equal(fixture.state.calls.length, 2)
    const meta = readSessionMeta(paths.metaDatabasePath, "default", "mcp-session") as SessionMeta
    assert.equal(meta.loadedMcpTools?.length, 1)
    assert.ok(meta.loadedMcpTools![0].lastCalledAt > 0)
    const statePath = join(dir, "contextstate.json")
    const state = JSON.parse(await readFile(statePath, "utf8")) as { mcp: UnifiedToolDefinition[] }
    assert.deepEqual(state.mcp, [], "MCP 基线等待 Summary")
    /**
     * 重新创建 Runtime，确认持久化增量决定下一次请求的工具。
     */
    await writeFile(statePath, JSON.stringify({ ...state, mcp: [] }))
    resumed = createRuntime()
    const approvalResume = approve(resumed)
    const continued = await resumed.continueSession({ content: MESSAGE })
    await continued.completion
    assert.equal(continued.turn, 3)
    const events = await resumed.readEvents() as readonly SessionEvent[]
    assert.equal(events.filter((event) => event.type === "approval/request").length, 3)
    const changes = events.filter((event) => event.type === "mcp/tools_added" || event.type === "mcp/tools_removed")
    assert.equal(changes.length, 2)
    assert.equal(meta.loadedMcpToolsSeq, changes[1].seq)
    for (const change of changes) {
      const matching = events.filter((event) => event.type === "tool/result" && event.toolCallEventId === change.toolCallEventId)
      assert.equal(matching.length, 1)
      assert.equal(matching[0].seq, change.seq + 1)
    }
    const results = events.filter((event) => event.type === "tool/result")
    assert.equal(results.length, 7)
    for (const result of results) {
      assert.equal(result.result.status, "success")
      const call = events.find((event) => event.eventId === result.toolCallEventId)
      assert.ok(call?.type === "assistant/block_end" && call.block.type === "tool_call")
      assert.equal(call.block.toolCallId, result.toolCallId)
      assert.equal(call.blockId, result.blockId)
    }
    assert.equal(fixture.state.calls.every((call) => !Object.hasOwn(call.arguments!, "callDescription")), true)
    assert.deepEqual((JSON.parse(await readFile(statePath, "utf8")) as { mcp: UnifiedToolDefinition[] }).mcp, [])
    assert.equal(global.listToolDefinitions().some((tool) => tool.name === name), false, "全局基础工具列表不能泄露其他 Session 的载入工具")
    assert.equal(visible.length, 10)
    await resumed.updateSettings({ sandboxMode: "auto" })
    const automatic = await resumed.continueSession({ content: MESSAGE })
    await automatic.completion
    assert.equal(automatic.turn, 4)
    assert.equal(reviews.length, 1)
    assert.equal(JSON.parse(reviews[0]).candidate.toolName, name)
    const automaticEvents = (await resumed.readEvents() as SessionEvent[]).filter((event) => "turn" in event && event.turn === 4)
    assert.equal(automaticEvents.some((event) => event.type.startsWith("approval/")), false)
    assert.equal(fixture.state.calls.length, 4)
    assert.ok(automaticEvents.some((event) => event.type === "tool/result" && event.result.status === "success"))
    resumed.close(); await approvalResume
    console.log("mcp-turn.test.ts: 逐 Step 暴露、fallback、Queue、Continue、人工及自动审批和状态恢复通过")
  } finally {
    initial.close(); resumed?.close(); await global.disposeProcessTools(); await fixture.close()
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep))
    await rm(root, { recursive: true, force: true })
  }
}

void main().catch((error: unknown) => { console.error(error); process.exitCode = 1 })
