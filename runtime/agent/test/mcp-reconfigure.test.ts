import { splitSystemMessage } from "../../model/src/shared.ts"
/**
 * 通过本地 MCP 测试服务验证配置变化后的 Session 工具定义同步。
 *
 * 在服务删除、重新连接和改名后继续同一 Session，检查旧定义按历史回放，
 * 同名重新载入刷新后续请求并能按新 Schema 执行，且原始快照保持不变。
 */
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"
import { SessionRuntime } from "../src/session-runtime.ts"
import { SessionRuntimeGlobal } from "../../../src/main/session-runtime-global.ts"
import { initializeConfigFiles } from "../../../src/main/config-files.ts"
import { ToolRegistry, RenderRegistry } from "../../tools/src/index.ts"
import { createReloadableServer } from "../../mcp/test/reloadable-server.ts"
import { eventually, testTool } from "../../mcp/test/helpers.ts"
import type { MCPConfig } from "../../mcp/src/types.ts"
import type { ModelRef, UnifiedToolDefinition } from "../../model/src/types.ts"
import type { SessionEvent } from "../../session/src/events.ts"

/**
 * 启动本地 MCP 测试服务，验证删除、重连及改名后的工具定义并释放临时资源。
 *
 * @returns 下一模型请求使用当前 Catalog、contextstate 修复及改名隔离验证完成。
 * @throws Error 断言或场景执行失败时向上传播，测试入口记录错误并设置失败退出码。
 */
async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "minou-mcp-reconfigure-"))
  const fixture = await createReloadableServer([testTool("sample")])
  const paths = await initializeConfigFiles(root)
  const global = new SessionRuntimeGlobal(paths, new ToolRegistry(), new RenderRegistry())
  const config: MCPConfig = { name: "remote", enabled: true, transport: "streamable-http", url: fixture.url }
  await global.mcpManager.initialize([config])
  const name = global.mcpManager.listTools()[0].name
  const directory = join(paths.rootDir, "sessions", "default", "reconfigure")
  /**
   * 为同一持久化 Session 创建新的活动实例，模型脚本与全局能力由当前场景共用。
   * @returns 绑定测试 Session 目录和数据库的新 Runtime。
   * @throws Error Runtime 构造失败时抛出，调用方负责释放场景资源。
   */
  const createRuntime = () => new SessionRuntime({ projectGroupId: "default", sessionId: "reconfigure", sessionDirectory: directory,
    databasePath: join(paths.rootDir, "events.sqlite"), metaDatabasePath: paths.metaDatabasePath, systemPrompt: "offline", global })
  let runtime = createRuntime()
  let turn = 0, renamed = ""
  const visible: UnifiedToolDefinition[][] = []
  global.createTurnModelAdapter = async () => {
    const current = ++turn
    let step = 0
    return { contextWindow: 128000, maxOutputTokens: 4096, stream: async function* (request) {
      step++
      const definitions = splitSystemMessage(request).tools
      visible.push(definitions)
      if ((current === 1 || current === 3 || current === 4) && step === 1) {
        assert.equal(definitions.some((tool) => tool.name === name), current !== 1)
        if (current === 3) assert.equal((definitions.find((tool) => tool.name === name)!.inputSchema.properties as Record<string, { type: string }>).value.type, "string")
        yield { type: "block_start", index: 0, blockType: "tool_call" }
        yield { type: "block_end", index: 0, block: { type: "tool_call", toolCallId: `load-${current}`, name: "mcp_load_tools", arguments: { names: [current === 4 ? renamed : name] } } }
        yield { type: "stream_end", completion: "tool_calls" }
      } else if (current === 3 && step === 2) {
        const schema = definitions.find((tool) => tool.name === name)!.inputSchema
        assert.equal((schema.properties as Record<string, { type: string }>).value.type, "integer")
        yield { type: "block_start", index: 0, blockType: "tool_call" }
        yield { type: "block_end", index: 0, block: { type: "tool_call", toolCallId: "updated-schema", name, arguments: { value: 42 } } }
        yield { type: "stream_end", completion: "tool_calls" }
      } else {
        if (current === 1) assert.equal(definitions.some((tool) => tool.name === name), true)
        if (current === 2) assert.equal(definitions.some((tool) => tool.name === name), true)
        if (current === 3) {
          const schema = definitions.find((tool) => tool.name === name)!.inputSchema
          assert.equal((schema.properties as Record<string, { type: string }>).value.type, "integer")
        }
        if (current === 4) { assert.equal(definitions.some((tool) => tool.name === name), false); assert.equal(definitions.some((tool) => tool.name === renamed), true) }
        yield { type: "stream_end", completion: "finished" }
      }
    } }
  }
  const model: ModelRef = { providerId: "offline", modelId: "offline", name: "Offline", protocol: "responses", reasoningLevel: "medium" }
  const input = { content: [{ type: "text" as const, text: "check" }], model, sandboxMode: "full-access" as const }
  try {
    const started = await runtime.startNewSession(input)
    await runtime.processMessageQueue(started).completion
    await global.mcpManager.applyConfigurations([])
    runtime = createRuntime()
    await (await runtime.continueSession(input)).completion
    /**
     * 从派生文件重新读取当前 Session 的 MCP 定义，不使用内存缓存。
     * @returns 已写入 contextstate 的 MCP 定义。
     * @throws Error 文件读取或 JSON 解析失败时拒绝，由当前场景报告。
     */
    const context = async () => (JSON.parse(await readFile(join(directory, "contextstate.json"), "utf8")) as { mcp: UnifiedToolDefinition[] }).mcp
    assert.deepEqual(await context(), [])
    fixture.state.tools = [{ ...testTool("sample"), inputSchema: { type: "object", properties: { value: { type: "integer" } }, required: ["value"] } }]
    await global.mcpManager.applyConfigurations([config])
    runtime = createRuntime()
    await (await runtime.continueSession(input)).completion
    assert.equal(fixture.state.calls, 1, "新 Schema 参数应到达 MCP 服务")
    const events = await runtime.readEvents() as SessionEvent[]
    const additions = events.filter((event) => event.type === "mcp/tools_added")
    assert.deepEqual(additions.map((event) => (event.tools[0].definition.inputSchema.properties as Record<string, { type: string }>).value.type), ["string", "integer"])
    const result = events.find((event) => event.type === "tool/result" && event.toolCallId === "updated-schema")
    assert.ok(result?.type === "tool/result" && result.result.status === "success")
    assert.deepEqual(await context(), [])
    await global.mcpManager.applyConfigurations([{ ...config, name: "renamed" }])
    renamed = global.mcpManager.listTools()[0].name
    runtime = createRuntime()
    await (await runtime.continueSession(input)).completion
    assert.deepEqual(await context(), [])
    assert.equal(visible.length, 8)

    const active = { ...config, name: "automatic" }
    fixture.state.tools = [testTool("sample"), testTool("keep"), testTool("remove")]
    await global.mcpManager.applyConfigurations([active])
    const [sample, keep, remove] = global.mcpManager.listTools().map(tool => tool.name)
    let action: { name: string; arguments: object }
    let modelTools: UnifiedToolDefinition[] = []
    global.createTurnModelAdapter = async () => {
      let sent = false
      return { contextWindow: 128000, maxOutputTokens: 1000, stream: async function* (request) {
        modelTools = splitSystemMessage(request).tools
        if (sent) { yield { type: "stream_end", completion: "finished" }; return }
        sent = true
        yield { type: "block_start", index: 0, blockType: "tool_call" }
        yield { type: "block_end", index: 0, block: { type: "tool_call", toolCallId: "automatic", ...action } }
        yield { type: "stream_end", completion: "tool_calls" }
      } }
    }
    /** 在同一持久化会话重新启动一轮并读取该轮日志。 */
    const invoke = async (name: string, args: object) => {
      action = { name, arguments: args }
      runtime = createRuntime()
      await (await runtime.continueSession(input)).completion
      const events = await runtime.readEvents() as SessionEvent[]
      const turn = events.filter(event => event.type === "turn/start").at(-1)!.turn
      return events.filter(event => "turn" in event && event.turn === turn)
    }
    await invoke("mcp_load_tools", { names: [sample, keep, remove] })
    const success = (await invoke(sample, { value: "good" })).find(event => event.type === "tool/result")
    assert.equal(success?.result.status, "success")
    const calls = fixture.state.calls
    const firstHash = global.mcpManager.getTool(sample)!.definitionHash
    const changedDescription = "Large description ".repeat(4000)
    fixture.state.tools[0] = testTool("sample", changedDescription)
    await fixture.notify()
    await eventually(() => global.mcpManager.getTool(sample)?.definitionHash !== firstHash)
    /** 确认日志中动态调用的增量和错误有序且只写一次。 */
    const assertChange = (events: SessionEvent[], codes: string[], removed: string, errorCode: string) => {
      const changes = events.filter(event => event.type === "mcp/tools_added" || event.type === "mcp/tools_removed" || event.type === "tool/result")
      assert.deepEqual(changes.map(event => event.type), codes)
      assert.ok(changes[0].type === "mcp/tools_removed")
      assert.deepEqual(changes[0].toolNames, [removed])
      assert.ok(changes.every(event => event.toolCallEventId === changes[0].toolCallEventId))
      const result = changes.at(-1)!
      assert.ok(result.type === "tool/result" && result.result.status === "error")
      assert.equal(result.result.error.code, errorCode)
    }
    const reloadTypes = ["mcp/tools_removed", "mcp/tools_added", "tool/result"]
    const changed = await invoke(sample, { value: 42 })
    assertChange(changed, reloadTypes, sample, "MCP_TOOL_DEFINITION_CHANGED")
    const added = changed.find(event => event.type === "mcp/tools_added")!
    assert.equal(added.tools[0].entry.definitionHash, global.mcpManager.getTool(sample)?.definitionHash)
    assert.ok(added.tools[0].entry.lastCalledAt > 0 && added.tools[0].entry.estimatedTokens > 6400)
    assert.ok(modelTools.some(tool => tool.name === keep))
    assert.ok(modelTools.some(tool => tool.name === remove))
    assert.equal(modelTools.find(tool => tool.name === sample)?.description, changedDescription)

    const previousHash = added.tools[0].entry.definitionHash
    fixture.state.tools[0] = { ...fixture.state.tools[0], inputSchema: { type: "object", properties: { value: { type: "integer" } }, required: ["value"] } }
    fixture.state.tools.pop()
    await fixture.notify()
    await eventually(() => global.mcpManager.getTool(sample)?.definitionHash !== previousHash && !global.mcpManager.getTool(remove))
    assertChange(await invoke(sample, { value: "old" }), reloadTypes, sample, "MCP_TOOL_DEFINITION_CHANGED")
    assertChange(await invoke(remove, {}), ["mcp/tools_removed", "tool/result"], remove, "MCP_TOOL_UNAVAILABLE")
    assert.equal(modelTools.some(tool => tool.name === remove), false)
    assert.equal(fixture.state.calls, calls)
    const untracked = (await invoke(remove, {})).filter(event => event.type === "tool/result" || event.type === "mcp/tools_removed")
    assert.equal(untracked.length, 1)
    assert.ok(untracked[0].type === "tool/result" && untracked[0].result.status === "error")
    assert.equal(untracked[0].result.error.code, "TOOL_NOT_FOUND")
    await global.mcpManager.applyConfigurations([])
    assertChange(await invoke(keep, {}), ["mcp/tools_removed", "tool/result"], keep, "MCP_TOOL_UNAVAILABLE")
    await invoke("mcp_list_tools", {})
    console.log("mcp-reconfigure.test.ts: 显式刷新、动态卸载与重载、预算隔离、事务关联和会话恢复通过")
  } finally {
    runtime.close(); await global.disposeProcessTools(); await fixture.close()
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep))
    await rm(root, { recursive: true, force: true })
  }
}

void main().catch((error: unknown) => { console.error(error); process.exitCode = 1 })
