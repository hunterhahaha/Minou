import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TerminalRouter } from "../src/terminal/router.ts"
import { PwshPtyBackend } from "../src/terminal/backend.ts"

/**
 * 验证 Windows 原生 PTY 按终端隔离 Job，关闭时回收独立子进程和已失去中间进程的孙进程。
 * @param directory 测试专用的工作目录和 PID 记录目录。
 * @param signal 本次测试调用共用的取消信号。
 * @returns 关闭和宿主清理后的 PID 检查全部完成时兑现。
 * @throws Error 进程启动失败、终端无法复用或进程生命周期不符合预期。
 */
async function verifyWindowsJobs(directory: string, signal: AbortSignal): Promise<void> {
  const router = new TerminalRouter()
  const spawn = "(Start-Process -WindowStyle Hidden -PassThru (Join-Path $PSHOME 'pwsh.exe') -ArgumentList '-NoProfile -Command Start-Sleep -Seconds 60').Id"
  const middle = Buffer.from(spawn, "utf16le").toString("base64")
  const command = [
    "$grand = & (Join-Path $PSHOME 'pwsh.exe') -NoProfile -EncodedCommand " + middle,
    "$direct = " + spawn,
    "[IO.File]::WriteAllText((Join-Path $pwd 'tree.pid'), \"$PID,$direct,$grand\")",
  ].join("; ")
  try {
    const first = await router.openAndRun("default", "jobs", directory, directory, command, "tree", signal)
    let status = first.status
    for (let i = 0; i < 4 && status === "running"; i++) {
      status = (await router.input("default", "jobs", first.terminalId, "", "poll-" + i, signal)).status
    }
    assert.equal(status, "idle")
    const tree = (await readFile(join(directory, "tree.pid"), "utf8")).trim().split(",").map(Number)
    assert.equal(new Set(tree).size, 3)
    const second = await router.openAndRun("default", "jobs", directory, directory,
      "[IO.File]::WriteAllText((Join-Path $pwd 'other.pid'), [string]" + spawn + ")", "other", signal)
    assert.equal(second.status, "idle")
    const other = Number(await readFile(join(directory, "other.pid"), "utf8"))
    for (const pid of [...tree, other]) {
      assert.ok(Number.isInteger(pid) && pid > 0)
      process.kill(pid, 0)
    }
    await router.close("default", "jobs", first.terminalId)
    await verifyExited(tree)
    process.kill(other, 0)
    const reused = await router.input("default", "jobs", second.terminalId, "Start-Sleep -Seconds 20\r", "reuse-job", signal)
    assert.equal(reused.status, "running")
    await router.dispose()
    await verifyExited([other])
  } finally { await router.dispose() }
}

/**
 * 等待 Windows 完成 Job 清理，避免在进程退出通知到达前判断残留。
 * @param pids 关闭前已确认存活的测试进程。
 * @returns 全部 PID 已消失时兑现。
 * @throws Error 超过等待期限仍存活，或系统拒绝查询 PID。
 */
async function verifyExited(pids: number[]): Promise<void> {
  for (const pid of pids) {
    for (let i = 0; i < 40; i++) {
      try { process.kill(pid, 0) }
      catch (error) {
        assert.equal((error as NodeJS.ErrnoException).code, "ESRCH")
        break
      }
      if (i === 39) assert.fail("终端关闭后进程仍存活：" + pid)
      await delay(50)
    }
  }
}

/**
 * 运行本文件的离线断言或本机临时进程验证，并在结束时释放测试资源。
 * @returns 本文件全部验证和资源清理完成时兑现的 Promise。
 * @throws Error - 断言、临时存储或本机后端验证失败；顶层测试出口记录异常并设置失败退出码。
 */
async function main(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "minou-pty-real-"))
  const router = new TerminalRouter()
  const signal = new AbortController().signal
  try {
    if (process.platform === "win32") await verifyWindowsJobs(directory, signal)
    const missing = join(directory, "missing-pwsh")
    const unavailable = new TerminalRouter(new PwshPtyBackend(missing))
    try {
      await assert.rejects(() => unavailable.open("default", "missing", directory, directory, signal), (error: unknown) =>
        error instanceof Error && "code" in error && error.code === "TERMINAL_START_FAILED" && error.message.includes(missing))
    } finally { await unavailable.dispose() }
    const result = await router.openAndRun("default", "one", directory, directory, "[Console]::WriteLine('PTY_OK_你好|' + $PSVersionTable.PSVersion.Major + '|' + $PSHOME + '|')\r", "first", signal)
    assert.equal(result.status, "idle")
    const terminalId = result.terminalId
    let initialOutput = result.output
    const host = /PTY_OK_你好\|7\|([^|\r\n]+)\|/
    for (let attempt = 0; attempt < 20 && !host.test(initialOutput); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      initialOutput += (await router.input("default", "one", terminalId, "", `initial-late-${attempt}`, signal)).output
    }
    const home = host.exec(initialOutput)?.[1]
    assert.ok(home, JSON.stringify(initialOutput))
    assert.equal(await realpath(home), await realpath("resources/powershell"))
    assert.equal(result.output.includes("Minou;"), false)
    const childDirectory = join(directory, "cwd-test")
    await mkdir(childDirectory)
    const moved = await router.input("default", "one", terminalId, `Set-Location -LiteralPath '${childDirectory.replaceAll("'", "''")}'\r`, "move", signal)
    assert.equal(moved.status, "idle")
    assert.equal((await realpath(router.list("default", "one")[0].cwd)).toLowerCase(), (await realpath(childDirectory)).toLowerCase())
    const long = await router.input("default", "one", terminalId, "Start-Sleep -Seconds 30\r", "long", signal)
    assert.equal(long.status, "running")
    router.interrupt("default", "one")
    const stopped = await router.input("default", "one", terminalId, "", "stopped", signal)
    assert.equal(stopped.status, "idle")
    assert.equal(router.list("default", "one")[0].status, "idle")
    const reused = await router.input("default", "one", terminalId, "[Console]::WriteLine('REUSED')\r", "reuse", signal)
    assert.equal(reused.status, "idle")
    let received = reused.output
    for (let attempt = 0; attempt < 20 && !received.includes("REUSED"); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      received += (await router.input("default", "one", terminalId, "", `late-${attempt}`, signal)).output
    }
    assert.ok(received.includes("REUSED"), JSON.stringify(received))
    await router.close("default", "one", terminalId)
    const exiting = await router.open("default", "natural-exit", directory, directory, signal)
    const exitResult = await router.input("default", "natural-exit", exiting.id, "exit\r", "natural-exit", signal)
    assert.equal(exitResult.status, "unknown")
    assert.deepEqual(router.list("default", "natural-exit"), [])
  } finally { await router.dispose(); await rm(directory, { recursive: true, force: true }) }
  console.log("real PTY tests passed")
}
void main().catch((error) => { console.error(error); process.exitCode = 1 })
