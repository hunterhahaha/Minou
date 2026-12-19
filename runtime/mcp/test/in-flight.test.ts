/** 配置变更立即中断外部调用，并在审批/持久化让出执行权后阻止旧连接发送。 */
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"
import { MCPManager } from "../src/manager.ts"
import type { MCPConfig, SessionLoadedMCPTool } from "../src/types.ts"
import { createExecuteToolCall, registerMCPTools, ToolRegistry, RenderRegistry } from "../../tools/src/index.ts"
import type { MCPToolRuntimeContext, ToolCallContext } from "../../tools/src/types.ts"
import { createReloadableServer } from "./reloadable-server.ts"
import { eventually, testTool } from "./helpers.ts"
import { emptyCommandPermissions } from "../../tools/src/shell/command-permissions.ts"
import { ProjectCommandPermissionStore } from "../../tools/src/shell/project-permission-store.ts"

/** @returns 进行中、等待审批、持久化间隙以及初始化期间退出的验证完成。 */
async function main(): Promise<void> {
  const fixture = await createReloadableServer([testTool("sample")])
  const root = await mkdtemp(join(tmpdir(), "minou-mcp-in-flight-"))
  const store = new ProjectCommandPermissionStore(root)
  const manager = new MCPManager(() => 1)
  const tools = new ToolRegistry(), renders = new RenderRegistry()
  registerMCPTools(tools, renders, manager)
  const execute = createExecuteToolCall(tools, renders)
  const config: MCPConfig = { name: "remote", enabled: true, transport: "streamable-http", url: fixture.url }
  let loaded: SessionLoadedMCPTool[] = []
  const runtime: MCPToolRuntimeContext = {
    projectId: "default", sessionId: "test", contextWindow: 1000,
    readLoadedTools: async () => loaded,
    writeLoadedTools: async (next) => { loaded = next },
    readSandboxMode: async () => "full-access", requestApproval: async () => "approved",
  }
  const context: ToolCallContext = { turn: 1, step: 1, blockId: "b", toolCallId: "c", signal: new AbortController().signal, mcpRuntime: runtime }
  let releaseCall: (() => void) | undefined, releaseWrite: (() => void) | undefined
  let releaseApproval: (() => void) | undefined, releaseList: (() => void) | undefined
  try {
    const directory = join(root, "sessions", "default")
    await mkdir(directory, { recursive: true })
    const permissionFile = join(directory, "permissions.json")
    await writeFile(permissionFile, JSON.stringify(emptyCommandPermissions()))
    await manager.initialize([config])
    const name = manager.listTools()[0].name
    loaded = manager.loadTools([name], [], 1000).loaded
    fixture.state.callGate = new Promise<void>((resolve) => { releaseCall = resolve })
    const calling = execute(name, { value: "before" }, context)
    await eventually(() => fixture.state.calls === 1)
    await manager.applyConfigurations([{ ...config, tool_timeout_sec: 2 }])
    assert.equal((await calling).status, "error")
    assert.equal(fixture.state.calls, 1, "重连不能自动重放原调用")
    releaseCall!(); fixture.state.callGate = undefined
    assert.equal((await execute(name, { value: "after" }, context)).status, "success")

    let writing = false
    const persist = runtime.writeLoadedTools
    runtime.writeLoadedTools = async (...args) => { writing = true; await new Promise<void>((resolve) => { releaseWrite = resolve }); await persist(...args) }
    const beforeWrite = fixture.state.calls
    const waitingWrite = execute(name, { value: "unsent" }, context)
    await eventually(() => writing)
    await manager.applyConfigurations([{ ...config, tool_timeout_sec: 3 }])
    releaseWrite!()
    assert.match(JSON.stringify(await waitingWrite), /MCP_TOOL_UNAVAILABLE/)
    assert.equal(fixture.state.calls, beforeWrite)
    runtime.writeLoadedTools = persist

    let approving = false
    runtime.readSandboxMode = async () => "sandbox-read-only"
    runtime.requestApproval = async () => { approving = true; await new Promise<void>((resolve) => { releaseApproval = resolve }); return "approved" }
    const waitingDescription = execute(name, { value: "same schema" }, context)
    await eventually(() => approving)
    fixture.state.tools = [testTool("sample", "new description only")]
    await fixture.notify()
    await eventually(() => manager.getTool(name)?.definition.description === "new description only")
    releaseApproval!()
    assert.match(JSON.stringify(await waitingDescription), /MCP_TOOL_DEFINITION_CHANGED/)
    assert.equal(fixture.state.calls, beforeWrite)
    loaded = manager.loadTools([name], loaded, 1000).loaded
    approving = false
    const waitingApproval = execute(name, { value: "old schema" }, context)
    await eventually(() => approving)
    fixture.state.tools = [{ ...testTool("sample"), inputSchema: { type: "object", properties: { value: { type: "integer" } }, required: ["value"] } }]
    const oldHash = manager.getTool(name)?.definitionHash
    await fixture.notify()
    await eventually(() => manager.getTool(name)?.definitionHash !== oldHash)
    releaseApproval!()
    assert.match(JSON.stringify(await waitingApproval), /MCP_TOOL_DEFINITION_CHANGED/)
    assert.equal(fixture.state.calls, beforeWrite)

    loaded = manager.loadTools([name], loaded, 1000).loaded
    runtime.commandPermissions = store
    let frozen: string[] | undefined
    runtime.requestApproval = async (_name, _reason, _context, payload) => {
      assert.equal(payload.canPersist, true)
      frozen = payload.serverTools.map(tool => tool.originalToolName)
      await new Promise<void>((resolve) => { releaseApproval = resolve })
      return "approved_and_persist_server"
    }
    const waitingServer = execute(name, { value: 1 }, context)
    await eventually(() => frozen !== undefined)
    fixture.state.tools.push(testTool("new-tool"))
    await fixture.notify()
    await eventually(() => manager.listTools().length === 2)
    releaseApproval!()
    assert.equal((await waitingServer).status, "success")
    assert.deepEqual(frozen, ["sample"])
    assert.deepEqual(JSON.parse(await readFile(permissionFile, "utf8")).mcp.approved,
      { remote: { sample: loaded[0].definitionHash } })

    const beforeList = fixture.state.lists
    fixture.state.listGate = new Promise<void>((resolve) => { releaseList = resolve })
    const initializing = manager.applyConfigurations([{ ...config, tool_timeout_sec: 5 }])
    await eventually(() => fixture.state.lists > beforeList)
    await manager.dispose()
    releaseList!()
    await initializing
    assert.deepEqual(manager.listTools(), [])
    assert.ok(manager.getConnectionStates().every((state) => state.status === "disconnected"))
    console.log("in-flight.test.ts: 立即中断、不重放、持久化/审批间隙重新校验、初始化退出通过")
  } finally {
    releaseCall?.(); releaseWrite?.(); releaseApproval?.(); releaseList?.()
    await manager.dispose(); await fixture.close()
    store.dispose()
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep))
    await rm(root, { recursive: true, force: true })
  }
}

void main().catch((error: unknown) => { console.error(error); process.exitCode = 1 })
