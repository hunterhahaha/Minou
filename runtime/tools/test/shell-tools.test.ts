import assert from "node:assert/strict"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createExecuteToolCall, ToolRegistry, RenderRegistry, ShellRouter, registerShellTools } from "../src/index.ts"
import type { ToolCallContext } from "../src/types.ts"

/**
 * 验证中间进程先退出后，Windows Job 仍会清理孙进程且不影响并发命令。
 * @param router 共用的原生 Shell 后端。
 * @param directory 仅供本次测试写入 PID 的工作目录。
 * @returns 所有命令和存活检查完成后兑现。
 * @throws Error 子进程启动、超时分类、进程清理或隔离断言失败。
 */
async function verifyWindowsJob(router: ShellRouter, directory: string): Promise<void> {
  const invalid = join(directory, "invalid.exe")
  await writeFile(invalid, "invalid")
  await assert.rejects(new ShellRouter(invalid).execute("exit 0", directory, directory, "invalid", new AbortController().signal),
    { code: "SHELL_START_FAILED" })
  const middle = [
    "$p = Start-Process -WindowStyle Hidden -PassThru (Join-Path $PSHOME 'pwsh.exe') -ArgumentList '-NoProfile -Command Start-Sleep -Seconds 45'",
    "[IO.File]::WriteAllText((Join-Path $pwd 'grandchild.pid'), [string]$p.Id)",
  ].join("; ")
  const command = [
    "& (Join-Path $PSHOME 'pwsh.exe') -NoProfile -EncodedCommand " + Buffer.from(middle, "utf16le").toString("base64"),
    "$grandchild = Get-Process -Id ([int](Get-Content grandchild.pid)) -ErrorAction Stop",
    "if (!$grandchild.HasExited) { [Console]::Write('middle exited') }",
    "Start-Sleep -Seconds 45",
  ].join("; ")
  const signal = new AbortController().signal
  const timed = assert.rejects(router.execute(command, directory, directory, "tree", signal, undefined, 10_000),
    { code: "SHELL_TIMEOUT", message: /middle exited/ })
  const other = router.execute("Start-Sleep -Seconds 12; [Console]::Write('alive')", directory, directory, "other", signal)
  await Promise.all([timed, other.then((result) => assert.equal(result.output, "alive"))])
  const pid = Number(await readFile(join(directory, "grandchild.pid"), "utf8"))
  assert.ok(Number.isInteger(pid) && pid > 0)
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
}

/**
 * 运行本文件的离线断言或本机临时进程验证，并在结束时释放测试资源。
 * @returns 本文件全部验证和资源清理完成时兑现的 Promise。
 * @throws Error - 断言、临时存储或本机后端验证失败；顶层测试出口记录异常并设置失败退出码。
 */
async function main(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "minou-shell-"))
  const router = new ShellRouter()
  try {
    const signal = new AbortController().signal
    const host = await router.execute("[Console]::Write($PSVersionTable.PSVersion.Major); [Console]::Write('|'); [Console]::Write($PSHOME)", directory, directory, "host", signal)
    const [major, home] = host.output.split("|")
    assert.equal(major, "7")
    assert.equal(await realpath(home), await realpath("resources/powershell"))
    const mixed = await router.execute("[Console]::Out.Write('你好'); [Console]::Error.Write('error'); exit 7", directory, directory, "mixed", signal)
    assert.equal(mixed.exitCode, 7)
    assert.ok(mixed.output.includes("你好") && mixed.output.includes("error"))
    assert.equal(mixed.totalBytes, Buffer.byteLength(mixed.output))
    const cwd = await router.execute("[Console]::Write((Get-Location).Path)", directory, directory, "cwd", signal)
    assert.equal((await realpath(cwd.output)).toLowerCase(), (await realpath(directory)).toLowerCase())
    const empty = await router.execute("exit 0", directory, directory, "empty", signal)
    assert.equal(empty.output, "")
    const large = await router.execute("[Console]::Write(('x' * 100000))", directory, directory, "large", signal)
    assert.equal(large.totalBytes, 100000)
    assert.equal((await readFile(large.fullOutputPath!)).length, 100000)
    const missing = join(directory, "missing-pwsh")
    await assert.rejects(() => new ShellRouter(missing).execute("x", directory, directory, "bad", signal), (error: unknown) =>
      error instanceof Error && "code" in error && error.code === "SHELL_START_FAILED" && error.message.includes(missing))
    if (process.platform === "win32") await verifyWindowsJob(router, directory)
    const controller = new AbortController()
    const stopped = router.execute("[Console]::Write('partial'); Start-Sleep -Seconds 30", directory, directory, "stop", controller.signal)
    setTimeout(() => controller.abort(), 300)
    await assert.rejects(() => stopped, (error: unknown) => error instanceof Error && "code" in error && error.code === "CANCELLED")
    const shutdown = router.execute("Start-Sleep -Seconds 30", directory, directory, "shutdown", signal)
    const shutdownResult = assert.rejects(() => shutdown, (error: unknown) => error instanceof Error && "code" in error && error.code === "CANCELLED")
    await router.dispose()
    await shutdownResult
    assert.equal(signal.aborted, false, "应用清理必须主动取消命令，不依赖用户 Stop 信号")

    const tools = new ToolRegistry(), renders = new RenderRegistry()
    let approval = "denied" as "approved" | "denied" | "cancelled"
    let approvals = 0
    registerShellTools(tools, renders, router, () => ({ sandboxMode: "sandbox-read-only", cwd: directory }))
    assert.ok(tools.listDefinitions()[0].description?.includes(`Current platform: ${process.platform}. Use PowerShell 7 syntax.`))
    const execute = createExecuteToolCall(tools, renders)
    const context: ToolCallContext = { turn: 1, step: 1, blockId: "block", toolCallId: "call", signal,
      processRuntime: { projectId: "default", sessionId: "session", outputDirectory: directory, requestApproval: async () => { approvals++; return approval } } }
    const invalid = await execute("shell", { command: "exit 0", cwd: directory }, context)
    assert.equal(invalid.status, "error")
    for (const timeout_ms of [0, -1, 1.5, 600_001, "500", null]) {
      const result = await execute("shell", { command: "exit 0", timeout_ms }, context)
      assert.equal(result.status, "error")
      if (result.status === "error") assert.equal(result.error.code, "INVALID_TOOL_ARGUMENTS")
    }
    assert.equal(approvals, 0)
    const denied = await execute("shell", { command: "[Console]::Write('must not run')" }, context)
    assert.equal(denied.status, "error")
    if (denied.status === "error") assert.equal(denied.error.code, "APPROVAL_DENIED")
    assert.equal(JSON.stringify(denied.content).includes("must not run"), false)
    approval = "approved"
    const timeout = await execute("shell", { command: "[Console]::Write('partial'); Start-Sleep -Seconds 30", timeout_ms: 2000 }, context)
    assert.equal(timeout.status, "error")
    if (timeout.status === "error") {
      assert.equal(timeout.error.code, "SHELL_TIMEOUT")
      assert.match(timeout.error.message, /2000 ms.*partial/s)
    }
    const maximum = await execute("shell", { command: "exit 0", timeout_ms: 600_000 }, context)
    assert.equal(maximum.status, "success")
    const success = await execute("shell", { command: "exit 9" }, context)
    assert.equal(success.status, "success")
    assert.match(JSON.stringify(success.content), /Exit code: 9/)
    approval = "cancelled"
    const cancelled = await execute("shell", { command: "exit 0" }, context)
    if (cancelled.status === "error") assert.equal(cancelled.error.code, "CANCELLED"); else assert.fail("expected cancelled")
  } finally { await router.dispose(); await rm(directory, { recursive: true, force: true }) }
  console.log("shell tools tests passed")
}
void main().catch((error) => { console.error(error); process.exitCode = 1 })
