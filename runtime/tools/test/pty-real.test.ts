import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { startShell, type ShellProcess } from "../src/shell/backend.ts"
import { resolveShell, type ResolvedShell } from "../src/process/pwsh.ts"

/**
 * 等待 PTY 输出或资源清理达到断言条件。
 * @param condition 可重复检查的条件。
 * @param description 条件无法达到时写入断言的诊断。
 * @returns 条件满足时兑现。
 * @throws 条件在预定时间内无法满足。
 */
async function waitFor(condition: () => boolean, description: () => string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (condition()) return
    await delay(50)
  }
  assert.fail(description())
}

/**
 * 校验系统 PTY 的第一条命令只提交一次、状态跨输入保留且只在解释器实际退出时结束。
 * @param shell 本轮要测试的系统解释器。
 * @param cwd 临时工作目录。
 * @returns 验证和终端清理完成时兑现。
 * @throws 命令结果、退出码或底层清理不符合预期。
 */
async function verifyPty(shell: ResolvedShell, cwd: string): Promise<void> {
  await mkdir(join(cwd, "sub"))
  const powershell = shell.kind === "pwsh" || shell.kind === "powershell"
  const first = powershell
    ? "cd sub; $env:MINOU_PTY_TEST='kept'; Add-Content runs.txt first; 'FIRST_'+'你好'"
    : shell.kind === "cmd"
      ? "cd sub & set MINOU_PTY_TEST=kept& echo first>>runs.txt & echo FIRST_你好"
      : "cd sub; export MINOU_PTY_TEST=kept; echo first >>runs.txt; printf '%s%s\\n' FIRST_ 你好"
  const query = powershell
    ? "'SECOND:' + $env:MINOU_PTY_TEST + ':' + (Split-Path -Leaf $PWD)"
    : shell.kind === "cmd" ? "echo SECOND:%MINOU_PTY_TEST%:%CD%" : "printf 'SECOND:%s:%s\\n' \"$MINOU_PTY_TEST\" \"${PWD##*/}\""
  let output = ""
  let exit: number | null | undefined
  let failure: Error | undefined
  const proc = await startShell({
    shell, tty: true, command: first, cwd,
    onData: (data, stream) => { assert.equal(stream, "pty"); output += data.toString() },
    onError: (error) => { failure = error },
    onExit: (code) => { exit = code },
  })
  try {
    // 输出标志与随后读取的文件共同验证命令执行，而非终端回显。
    await waitFor(() => output.includes("FIRST_你好") || Boolean(failure), () => JSON.stringify(output))
    assert.equal(failure, undefined)
    assert.equal(exit, undefined)
    proc.write(query + "\r")
    await waitFor(() => output.includes("SECOND:kept:") || Boolean(failure), () => JSON.stringify(output))
    assert.equal(failure, undefined)
    assert.ok(shell.kind === "cmd"
      ? output.includes("SECOND:kept:" + join(cwd, "sub"))
      : output.includes("SECOND:kept:sub"), JSON.stringify(output))
    assert.equal((await readFile(join(cwd, "sub", "runs.txt"), "utf8")).trim(), "first")
    if (powershell) {
      proc.write("Start-Sleep -Seconds 30\r")
      await delay(500)
      proc.write("\x03")
      await delay(200)
      proc.write("'CAN_'+'CONTINUE'\r")
      await waitFor(() => output.includes("CAN_CONTINUE") || Boolean(failure), () => JSON.stringify(output))
      assert.equal(exit, undefined)
    }
    proc.write("exit 7\r")
    await waitFor(() => exit !== undefined || Boolean(failure), () => JSON.stringify(output))
    assert.equal(failure, undefined)
    assert.equal(exit, 7)
  } finally { await proc.kill() }
}

/**
 * 验证 Windows PTY Job 隔离和对子进程、已脱离中间进程的孙进程的清理。
 * @param shell 系统 PowerShell 解释器。
 * @param cwd 临时工作目录。
 * @returns 两个终端均完成清理时兑现。
 * @throws 进程树创建、隔离或等待退出失败。
 */
async function verifyWindowsJobs(shell: ResolvedShell, cwd: string): Promise<void> {
  const executable = "'" + shell.path.replaceAll("'", "''") + "'"
  const spawn = "(Start-Process -WindowStyle Hidden -PassThru " + executable + " -ArgumentList '-NoProfile -Command Start-Sleep -Seconds 60').Id"
  const middle = Buffer.from(spawn, "utf16le").toString("base64")
  const command = [
    "$grand = & " + executable + " -NoProfile -EncodedCommand " + middle,
    "$direct = " + spawn,
    "[IO.File]::WriteAllText((Join-Path $pwd 'tree.pid'), \"$PID,$direct,$grand\")",
    "'TREE_'+'READY'",
  ].join("; ")
  let firstOutput = ""
  let secondOutput = ""
  const first = await startShell({
    shell, tty: true, command, cwd,
    onData: (data) => { firstOutput += data.toString() },
    onExit: (code) => { firstOutput += "exit=" + code },
    onError: (error) => { firstOutput += error.message },
  })
  let second: ShellProcess | undefined
  try {
    await waitFor(() => firstOutput.includes("TREE_READY"), () => JSON.stringify(firstOutput))
    const tree = (await readFile(join(cwd, "tree.pid"), "utf8")).trim().split(",").map(Number)
    assert.equal(new Set(tree).size, 3)
    second = await startShell({
      shell, tty: true, cwd,
      command: "[IO.File]::WriteAllText((Join-Path $pwd 'other.pid'), [string]" + spawn + "); 'OTHER_'+'READY'",
      onData: (data) => { secondOutput += data.toString() },
      onExit: (code) => { secondOutput += "exit=" + code },
      onError: (error) => { secondOutput += error.message },
    })
    await waitFor(() => secondOutput.includes("OTHER_READY"), () => JSON.stringify(secondOutput))
    const other = Number(await readFile(join(cwd, "other.pid"), "utf8"))
    for (const pid of [...tree, other]) {
      assert.ok(Number.isInteger(pid) && pid > 0)
      process.kill(pid, 0)
    }
    await first.kill()
    await verifyExited(tree)
    process.kill(other, 0)
    second.write("'OTHER_'+'REUSED'\r")
    await waitFor(() => secondOutput.includes("OTHER_REUSED"), () => JSON.stringify(secondOutput))
    await second.kill()
    await verifyExited([other])
  } finally { await Promise.all([first.kill(), second?.kill()]) }
}

/**
 * 检查 Windows Job 成员都已退出。
 * @param pids 关闭前已确认存活的进程。
 * @returns 全部进程均已退出后兑现。
 * @throws 进程仍存活或系统拒绝查询。
 */
async function verifyExited(pids: number[]): Promise<void> {
  for (const pid of pids) {
    await waitFor(() => {
      try { process.kill(pid, 0); return false }
      catch (error) {
        assert.equal((error as NodeJS.ErrnoException).code, "ESRCH")
        return true
      }
    }, () => "终端关闭后进程仍存活：" + pid)
  }
}

/**
 * 验证 Unix PTY 在自然退出或主动关闭时结束留在解释器进程组里的后台进程。
 * @param cwd 临时工作目录。
 * @param shell 本机选定的 Unix 解释器。
 * @returns 两种关闭方式均完成终端和子进程清理后兑现。
 * @throws 解释器未退出，或同组子进程仍在运行。
 */
async function verifyUnixGroup(cwd: string, shell: ResolvedShell): Promise<void> {
  for (const natural of [true, false]) {
    let output = ""
    let exited = false
    let pid: number | undefined
    const proc = await startShell({
      shell, tty: true, cwd,
      command: "set +m; (trap '' HUP; exec sleep 60) & printf 'CHILD_%s\\n' \"$!\"",
      onData: (data) => { output += data.toString() },
      onExit: () => { exited = true },
      onError: (error) => { output += error.message },
    })
    try {
      await waitFor(() => /CHILD_\d+/.test(output), () => JSON.stringify(output))
      pid = Number(/CHILD_(\d+)/.exec(output)![1])
      process.kill(pid, 0)
      if (natural) proc.write("exit 7\r")
      else await proc.kill()
      await waitFor(() => exited, () => JSON.stringify(output))
      if (process.platform === "linux") {
        // 容器中的 PID 1 可能稍后才回收僵尸进程，进程必须先停止执行。
        let stopped = false
        for (let attempt = 0; attempt < 200 && !stopped; attempt++) {
          try { stopped = /\) Z /.test(await readFile(`/proc/${pid}/stat`, "utf8")) }
          catch (error) {
            const code = (error as NodeJS.ErrnoException).code
            if (code !== "ENOENT" && code !== "ESRCH") throw error
            stopped = true
          }
          if (!stopped) await delay(50)
        }
        assert.ok(stopped, "Unix PTY 关闭后同组进程仍在运行：" + pid)
      } else {
        await verifyExited([pid])
      }
      pid = undefined
    } finally {
      if (pid) {
        try { process.kill(pid, "SIGKILL") }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error }
      }
      await proc.kill()
    }
  }
}

/**
 * 区分 Windows runner 启动失败和解释器主动返回相同的 125。
 * @param cwd 临时工作目录。
 * @param shell 可用的系统解释器。
 * @returns 对失败及正常退出的验证结束时兑现。
 * @throws 两种退出未被准确区分。
 */
async function verifyWindowsStartFailure(cwd: string, shell: ResolvedShell): Promise<void> {
  const missing = join(cwd, basename(shell.path))
  for (const available of [false, true]) {
    let exit: number | null | undefined
    let failure: Error | undefined
    const proc = await startShell({
      shell: available ? shell : { ...shell, path: missing },
      tty: true, cwd, command: "exit 125",
      onData: () => {},
      onExit: (code) => { exit = code },
      onError: (error) => { failure = error },
    })
    try {
      await waitFor(() => exit !== undefined, () => "未收到实际退出：" + String(failure))
      if (available) {
        assert.equal(failure, undefined)
        assert.equal(exit, 125)
      } else {
        assert.ok(failure?.message.includes(basename(shell.path)))
        assert.equal(exit, null)
      }
    } finally { await proc.kill() }
  }
}

/**
 * 执行本机可用平台和解释器的 PTY 测试。
 * @returns 所有临时目录清理后兑现。
 * @throws 实机断言或进程创建失败。
 */
async function main(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "minou-pty-real-"))
  try {
    const automatic = resolveShell()
    const shells = [automatic]
    if (process.platform === "win32") {
      const system = process.env.SystemRoot ?? "C:\\Windows"
      for (const path of [
        join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        join(system, "System32", "cmd.exe"),
      ]) {
        if (basename(path).toLowerCase() !== basename(automatic.path).toLowerCase()) shells.push(resolveShell(path))
      }
    }
    for (const shell of shells) {
      const cwd = join(directory, shell.kind)
      await mkdir(cwd)
      await verifyPty(shell, cwd)
      console.log("PTY tests passed:", process.platform, shell.kind, shell.path)
    }
    const powershell = shells.find((shell) => shell.kind === "pwsh" || shell.kind === "powershell")
    if (process.platform === "win32" && powershell) {
      await verifyWindowsStartFailure(directory, powershell)
      await verifyWindowsJobs(powershell, directory)
      console.log("Windows PTY Job tests passed")
    } else if (process.platform !== "win32") {
      await verifyUnixGroup(directory, automatic)
      console.log("Unix PTY process group tests passed")
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
}

void main().catch((error) => { console.error(error); process.exitCode = 1 })
