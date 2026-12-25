import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createExecuteToolCall, registerShellTools, RenderRegistry, ShellRouter, ToolRegistry, type ToolCallContext, type ShellStart } from "../src/index.ts"

/** 通过真实执行入口核对协议、审批、副作用和渲染。 */
async function main() {
  const directory = await mkdtemp(join(tmpdir(), "minou-shell-"))
  const tools = new ToolRegistry(), renders = new RenderRegistry()
  const starts: ShellStart[] = [], writes: string[] = []
  const router = new ShellRouter(undefined, undefined, async options => {
    starts.push(options)
    if (options.command === "quick") {
      options.onData("ok", "stdout")
      options.onExit(7)
    } else if (options.command === "empty") options.onExit(0)
    return { write: chars => writes.push(chars), kill: async () => options.onExit(null) }
  })
  let approve = false, approvals = 0
  const runtime = { projectId: "default", sessionId: "session", outputDirectory: directory,
    requestApproval: async () => { approvals++; return approve ? "approved" as const : "denied" as const } }
  const context: ToolCallContext = { turn: 1, step: 1, blockId: "block", toolCallId: "call", signal: new AbortController().signal, processRuntime: runtime }
  registerShellTools(tools, renders, router, () => ({ sandboxMode: "sandbox-read-only", cwd: directory }))
  const execute = createExecuteToolCall(tools, renders)
  const code = (result: Awaited<ReturnType<typeof execute>>) => result.status === "error" ? result.error.code : undefined
  try {
    assert.deepEqual(tools.listDefinitions().map(t => t.name), ["shell", "shell_input"])
    for (const [name, base] of [["shell", { command: "test" }], ["shell_input", { chars: "", sessionId: 1234 }]] as const) {
      const validate = tools.get(name)!.validateArguments
      const defaults = validate(base)
      assert.ok(defaults.success)
      assert.equal(defaults.data.maxBytes, 16384)
      assert.equal(defaults.data.yieldTimeMs, 1000)
      if (name === "shell") assert.equal(defaults.data.tty, false)
      for (const [key, min, max] of [["maxBytes", 1024, 32768], ["yieldTimeMs", 100, 30000]] as const) {
        for (const n of [min, max]) assert.ok(validate({ ...base, [key]: n }).success)
        for (const n of [min-1, max+1, min+0.5, null, String(min)]) assert.equal(code(await execute(name, { ...base, [key]: n }, context)), "INVALID_TOOL_ARGUMENTS")
      }
    }
    for (const args of [{}, { command: " " }, { command: "x", tty: 1 }, { command: "x", timeout_ms: 5 }, { command: "x", cwd: directory }]) {
      assert.equal(code(await execute("shell", args, context)), "INVALID_TOOL_ARGUMENTS")
    }
    const typo = await execute("shell", { command: "cd /app && python3", yield_time_ms: 30000 }, context)
    assert.equal(typo.status, "error")
    if (typo.status === "error") assert.match(typo.error.message, /Unknown argument .*yield_time_ms.*Use "yieldTimeMs" instead/)
    const range = await execute("shell", { command: "pwd", yieldTimeMs: 30001 }, context)
    assert.equal(range.status, "error")
    if (range.status === "error") assert.match(range.error.message, /yieldTimeMs.*30000/)
    for (const args of [{ sessionId: 999, chars: "" }, { sessionId: 10000, chars: "" }, { sessionId: 1234.5, chars: "" }, { sessionId: 1000 }, { sessionId: 9999, chars: null }]) {
      assert.equal(code(await execute("shell_input", args, context)), "INVALID_TOOL_ARGUMENTS")
    }
    assert.equal(code(await execute("shell", { command: "x", tty: true }, { ...context, teamRuntime: { role: "router" } as ToolCallContext["teamRuntime"] })), "SHELL_FORBIDDEN")
    assert.equal(approvals, 0)
    for (const tty of [true, false]) assert.equal(code(await execute("shell", { command: "x", tty }, context)), "APPROVAL_DENIED")
    assert.equal(starts.length, 0)
    approve = true
    for (const command of ["quick", "empty", "ordinary", "pty"]) {
      const result = await execute("shell", { command, tty: command === "pty", yieldTimeMs: 100 }, context)
      assert.equal(result.status, "success")
      const text = (result.content[0] as { text: string }).text
      const sessionId = Number(/^sessionId: (\d{4})\n/.exec(text)![1])
      const poll = (chars: string, extra = {}) => execute("shell_input", { sessionId, chars, yieldTimeMs: 100, ...extra }, context)
      if (command === "quick" || command === "empty") {
        assert.equal(text.split("\n").slice(1).join("\n"), command === "quick" ? "ok\nexit 7" : "当前没有可读内容\nexit 0")
        assert.equal(code(await poll("")), "SHELL_SESSION_NOT_FOUND")
      } else {
        assert.ok(text.endsWith("当前没有可读内容"))
        assert.equal(code(await poll("bad", { mode: "unrestricted" })), "INVALID_TOOL_ARGUMENTS")
        starts.at(-1)!.onData("history", "stdout")
        assert.equal(code(await execute("shell_input", { sessionId, chars: "" }, { ...context,
          processRuntime: { ...runtime, allowedShell: tty => tty !== (command === "pty") } })), "SHELL_FORBIDDEN")
        if (command === "ordinary") assert.equal(code(await poll("bad")), "SHELL_NOT_WRITABLE")
        else assert.deepEqual((await poll("raw")).content, [{ type: "text", text: "history" }])
        starts.at(-1)!.onExit(3)
        assert.equal(code(await poll("bad")), "SHELL_NOT_WRITABLE")
        assert.deepEqual((await poll("")).content, [{ type: "text", text: (command === "ordinary" ? "history" : "当前没有可读内容") + "\nexit 3" }])
      }
    }
    assert.deepEqual(writes, ["raw"])
    assert.equal(code(await execute("shell", { command: "quick", background: true }, context)), "INVALID_TOOL_ARGUMENTS")
    const desktop = new ToolRegistry(), desktopRenders = new RenderRegistry()
    registerShellTools(desktop, desktopRenders, router, () => ({ sandboxMode: "full-access", cwd: directory }), undefined, undefined, true)
    const run = createExecuteToolCall(desktop, desktopRenders)
    const exits: string[] = []
    router.onBackgroundExit = (project, session) => exits.push(project + "/" + session)
    for (const args of [{ background: "yes" }, { background: true, tty: true }]) {
      assert.equal(code(await run("shell", { command: "quick", ...args }, context)), "INVALID_TOOL_ARGUMENTS")
    }
    for (const command of ["quick", "delayed", "cancel", "already-read"]) {
      const result = await run("shell", { command, background: true }, context)
      assert.equal(result.status, "success")
      assert.equal(result.content[0].type, "text")
      const id = Number(/sessionId: (\d+)/.exec(result.content[0].text)![1])
      if (command === "cancel") router.takeBackgroundResults("default", "session", true)
      starts.at(-1)!.onExit(0)
      assert.deepEqual(router.takeBackgroundResults("other", "session"), [])
      assert.deepEqual(router.takeBackgroundResults("default", "other"), [])
      const read = () => run("shell_input", { sessionId: id, chars: "" }, context)
      if (command === "already-read") await read()
      const results = router.takeBackgroundResults("default", "session")
      assert.deepEqual(results, command === "cancel" || command === "already-read" ? [] :
        ["shell sessionId: " + id + " — exit " + (command === "quick" ? 7 : 0)])
      assert.deepEqual(router.takeBackgroundResults("default", "session"), [])
      if (command === "quick") assert.deepEqual((await read()).content, [{ type: "text", text: "ok\nexit 7" }])
    }
    assert.deepEqual(exits, Array(3).fill("default/session"))
  } finally { await router.dispose(); await rm(directory, { recursive: true, force: true }) }
  console.log("shell tools tests passed")
}
void main().catch(error => { console.error(error); process.exitCode = 1 })
