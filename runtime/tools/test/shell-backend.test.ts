import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { ShellRouter } from "../src/shell/router.ts"
import { ToolOutputStore } from "../src/process/output-store.ts"
import { startShell } from "../src/shell/backend.ts"
import { resolveShell, type ResolvedShell } from "../src/process/pwsh.ts"

/**
 * 绑定不同进程事件共用的测试等待。
 * @returns 可从事件处理器完成或拒绝的 Promise。
 */
function deferred<T>() {
  let resolve!: (result: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((fulfilled, rejected) => { resolve = fulfilled; reject = rejected })
  return { promise, resolve, reject }
}

/**
 * 用真实解释器核对普通 Shell 的字节输出、引号、非零退出码和提前可读的输出。
 * @param shell 本轮选择的解释器。
 * @param cwd 临时工作目录。
 * @returns 进程退出并完成字节校验后兑现。
 * @throws 命令输出或退出码不一致。
 */
async function verifyOrdinary(shell: ResolvedShell, cwd: string): Promise<void> {
  const commands = {
    pwsh: "[Console]::WriteLine('早 你好'); [Threading.Thread]::Sleep(700); [Console]::Error.WriteLine('晚 \"引号\"'); exit 7",
    powershell: "[Console]::WriteLine('早 你好'); [Threading.Thread]::Sleep(700); [Console]::Error.WriteLine('晚 \"引号\"'); exit 7",
    cmd: 'echo 早 你好& echo 晚 "引号" 1>&2& exit /b 7',
    bash: "printf '%s\\n' '早 你好'; sleep 0.7; printf '%s\\n' '晚 \"引号\"' >&2; exit 7",
    zsh: "printf '%s\\n' '早 你好'; sleep 0.7; printf '%s\\n' '晚 \"引号\"' >&2; exit 7",
    sh: "printf '%s\\n' '早 你好'; sleep 0.7; printf '%s\\n' '晚 \"引号\"' >&2; exit 7",
  }
  const stdout: Buffer[] = []
  const stderr: Buffer[] = []
  let failure: Error | undefined
  let finished = false
  const first = deferred<void>()
  const exited = deferred<number | null>()
  const proc = await startShell({
    shell, tty: false, cwd, command: commands[shell.kind],
    onData: (data, stream, encoding) => {
      assert.ok(Buffer.isBuffer(data))
      assert.equal(encoding, "utf-8")
      const chunks = stream === "stdout" ? stdout : stderr
      chunks.push(data)
      if (stream === "stdout") first.resolve()
    },
    onExit: (code) => { finished = true; first.resolve(); exited.resolve(code) },
    onError: (error) => { failure = error },
  })
  try {
    assert.throws(() => proc.write("input"), /不可写/)
    await first.promise
    if (shell.kind !== "cmd") assert.equal(finished, false)
    assert.equal(await exited.promise, 7)
    assert.equal(failure, undefined)
    assert.equal(Buffer.concat(stdout).toString("utf8").trim(), "早 你好")
    assert.equal(Buffer.concat(stderr).toString("utf8").trim(), '晚 "引号"')
  } finally { await proc.kill() }
}

/**
 * 验证普通 Windows 后端区分 runner 启动错误和解释器正常返回的 125。
 * @param cwd 临时工作目录，也用来构造不存在的解释器路径。
 * @param shell 可用的系统 PowerShell 解释器。
 * @returns 两种退出均完成检查后兑现。
 * @throws 启动错误或实际退出码不符合预期。
 */
async function verifyWindowsStartFailure(cwd: string, shell: ResolvedShell): Promise<void> {
  const name = basename(shell.path)
  for (const available of [false, true]) {
    const exited = deferred<number | null>()
    const stderr: Buffer[] = []
    let failure: Error | undefined
    const proc = await startShell({
      shell: available ? shell : { ...shell, path: join(cwd, name) },
      tty: false, cwd, command: "[Console]::Error.Write('ordinary stderr'); exit 125",
      onData: (data, stream) => { if (stream === "stderr") stderr.push(Buffer.from(data)) },
      onExit: exited.resolve,
      onError: (error) => { failure = error },
    })
    try {
      assert.equal(await exited.promise, available ? 125 : null)
      assert.equal(Buffer.concat(stderr).toString("utf8"), available ? "ordinary stderr" : "")
      if (available) assert.equal(failure, undefined)
      else assert.ok(failure?.message.includes(name))
    } finally { await proc.kill() }
  }
}

/**
 * 在隔离的 Node 宿主中创建 Windows Job，用于从父进程验证正常清理和宿主异常退出。
 * @param cwd 临时工作目录。
 * @param shellPath 系统 PowerShell 路径。
 * @returns 测试宿主正常完成时兑现。
 * @throws runner 或 PowerShell 启动失败。
 */
async function runHost(cwd: string, shellPath: string): Promise<void> {
  const executable = "'" + shellPath.replaceAll("'", "''") + "'"
  const joined = deferred<void>()
  const router = new ShellRouter(() => ({ shellPath, shellTimeoutMs: 60000 }))
  const runtime = { projectId: "p", sessionId: "s", outputDirectory: cwd, requestApproval: async () => "approved" as const }
  const log = new ToolOutputStore(cwd, "published")
  log.append("a".repeat(1048577), "stdout")
  log.finish()
  log.publish()
  log.dispose()
  const command = "$child = Start-Process -WindowStyle Hidden -PassThru " + executable +
    " -ArgumentList '-NoProfile -Command Start-Sleep -Seconds 60'; [Console]::WriteLine(\"$PID,$($child.Id)\"); [Console]::Write(('b' * 1100000)); Start-Sleep -Seconds 60"
  const result = await router.execute({ command, tty: false, execution: { mode: "default" }, yieldTimeMs: 5000, maxBytes: 16384 },
    { cwd, runtime }, "live", new AbortController().signal)
  while (!(await readdir(cwd)).some(name => name.startsWith(".pending_"))) await delay(10)
  process.stdin.once("data", () => joined.resolve())
  process.stdout.write(result.output.split(/\r?\n/)[0] + "," + result.sessionId + "\n")
  await joined.promise
  await router.dispose()
  process.stdin.pause()
}

/**
 * 核对 Windows runner 在正常关闭及宿主突然结束时回收 Job 成员。
 * @param cwd 临时工作目录。
 * @param shell 系统 PowerShell 解释器。
 * @param abrupt 是否模拟宿主异常退出。
 * @returns runner 的工作进程和子进程均结束后兑现。
 * @throws 宿主不报告进程 PID、关闭失败或存在残留进程。
 */
async function verifyWindowsHost(cwd: string, shell: ResolvedShell, abrupt: boolean): Promise<void> {
  cwd = await mkdtemp(join(cwd, "host-"))
  const child = spawn(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", process.argv[1], "--host", cwd, shell.path],
    { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
  const closed = deferred<number | null>()
  const pidsReady = deferred<number[]>()
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8").on("data", (text: string) => {
    stdout += text
    const pids = /^(\d+),(\d+),(\d{4})\r?\n/.exec(stdout)
    if (pids) pidsReady.resolve(pids.slice(1).map(Number))
  })
  child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text })
  child.once("error", pidsReady.reject)
  child.once("close", (code) => { pidsReady.reject(new Error(stderr || stdout)); closed.resolve(code) })
  try {
    const pids = await Promise.race([pidsReady.promise, delay(10000, undefined, { ref: false }).then(() => assert.fail(stderr || stdout))])
    const sessionId = pids.pop()!
    for (const pid of pids) process.kill(pid, 0)
    if (abrupt) child.kill()
    else child.stdin.write("close")
    const code = await closed.promise
    if (!abrupt) assert.equal(code, 0, stderr)
    const restarted = new ShellRouter()
    await assert.rejects(restarted.input({ sessionId, chars: "", maxBytes: 1024, yieldTimeMs: 100 },
      { projectId: "p", sessionId: "s", outputDirectory: cwd, requestApproval: async () => "approved" },
      new AbortController().signal, () => true), /不存在/)
    await restarted.dispose()
    assert.equal((await readdir(cwd)).filter(name => name.startsWith(".pending_")).length, 1)
    assert.equal(await readFile(join(cwd, "call_published.log"), "utf8"), "a".repeat(1048577))
    for (const pid of pids) {
      let alive = true
      for (let attempt = 0; alive && attempt < 100; attempt++) {
        try { process.kill(pid, 0); await delay(50) }
        catch (error) {
          assert.equal((error as NodeJS.ErrnoException).code, "ESRCH")
          alive = false
        }
      }
      assert.equal(alive, false, "Windows Job 关闭后进程仍存活：" + pid)
    }
  } finally {
    if (child.exitCode === null) child.kill()
    await closed.promise
  }
}

/**
 * 启动本机解释器测试，内部测试宿主参数用于检验 Windows Job 清理。
 * @returns 测试及资源清理结束时兑现。
 * @throws 任一测试断言或启动失败。
 */
async function main(): Promise<void> {
  if (process.argv[2] === "--host") return runHost(process.argv[3], process.argv[4])
  const directory = await mkdtemp(join(tmpdir(), "minou-shell-backend-"))
  try {
    const shell = resolveShell()
    const shells = [shell]
    if (process.platform === "win32") {
      const system = process.env.SystemRoot ?? "C:\\Windows"
      if (shell.kind !== "powershell") shells.push(resolveShell(join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")))
      if (shell.kind !== "cmd") shells.push(resolveShell(join(system, "System32", "cmd.exe")))
      // 工作目录内的同名命令不能参与 CMD 的系统代码页初始化。
      await writeFile(join(directory, "chcp.cmd"), "@echo SHADOW_CHCP\r\n@exit /b 1\r\n")
    }
    for (const interpreter of shells) {
      await verifyOrdinary(interpreter, directory)
      console.log("Ordinary Shell tests passed:", process.platform, interpreter.kind, interpreter.path)
    }
    const powershell = shells.find((interpreter) => interpreter.kind === "pwsh" || interpreter.kind === "powershell")
    if (process.platform === "win32" && powershell) {
      await verifyWindowsStartFailure(directory, powershell)
      await verifyWindowsHost(directory, powershell, false)
      await verifyWindowsHost(directory, powershell, true)
      console.log("Windows ordinary Shell Job tests passed")
    }
  } finally { await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) }
}

void main().catch((error) => { console.error(error); process.exitCode = 1 })
