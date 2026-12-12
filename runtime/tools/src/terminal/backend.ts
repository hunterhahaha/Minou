import { createRequire } from "node:module"
import { randomUUID } from "node:crypto"
import { constants } from "node:os"
import { finished } from "node:stream/promises"
import { fileURLToPath } from "node:url"
import { getCallSites } from "node:util"
import type { IPty } from "node-pty"
import { mxcRequest } from "../security/mxc.ts"
import { resolveShellRunner } from "../process/pwsh.ts"
import type { ShellProcess, ShellStart } from "../shell/backend.ts"

/**
 * 启动持久交互式 Shell，先挂接输出和退出监听，再写入第一条命令。
 * @param options 传给 PTY 的可信启动信息及事件出口。
 * @param args 所选解释器的交互式启动参数。
 * @returns 可直接续写并进行退出清理的 PTY 句柄。
 * @throws PTY 初始化或第一条命令无法提交。
 */
export async function startPty(options: ShellStart, args: string[]): Promise<ShellProcess> {
  const { shell, command, cwd, sandbox, readMxcEnvironment, onData, onExit, onError } = options
  const firstInput = /[\r\n]$/.test(command) ? command : command + "\r"
  if (sandbox) {
    const sdk = await import("@microsoft/mxc-sdk/v1")
    const request = await mxcRequest(sandbox, shell.path, args, cwd, true, readMxcEnvironment)
    const child = await sdk.spawnWithPty(request, { size: { columns: 120, rows: 30 } })
    const { output, input } = child
    let exited = false
    let terminating = false
    const terminate = () => {
      if (exited || terminating) return
      child.kill()
      terminating = true
    }
    input.on("error", onError)
    output.on("data", (data: Buffer) => onData(data, "pty", "utf-8"))
    /** MXC 1.1.0 的 Windows 驱动使用 node-pty 1.1.0，自然退出只销毁输出套接字。
     * 流结束后释放其 ConPTY 工作线程，否则宿主仍持有活动句柄。 */
    const worker = (child as unknown as {
      driver?: { pty?: { _agent?: { _conoutSocketWorker?: { dispose(): void } } } }
    }).driver?.pty?._agent?._conoutSocketWorker
    const waiting = child.wait()
    const done = Promise.all([waiting, finished(output, { cleanup: true })]).then(([result]) => {
      exited = true
      child.dispose()
      worker?.dispose()
      onExit(result.exitCode)
    }, async (error: Error) => {
      onError(error)
      try {
        terminate()
        await waiting.catch(() => {})
      } finally {
        exited = true
        child.dispose()
        worker?.dispose()
        onExit(null)
      }
    }).catch(onError)
    const write = (chars: string) => {
      if (exited || terminating) throw new Error("MXC 终端不可写")
      input.write(chars)
    }
    try { write(firstInput) }
    catch (error) { terminate(); await done; throw error }
    return { write, kill: async () => { terminate(); await done } }
  }

  const moduleFile = typeof __filename === "string" ? __filename : fileURLToPath(getCallSites(1)[0].scriptName)
  const pty = createRequire(moduleFile)("node-pty") as typeof import("node-pty")
  const runner = process.platform === "win32" ? resolveShellRunner() : undefined
  const startupMarker = runner ? randomUUID() : undefined
  const child = pty.spawn(runner ?? shell.path, runner ? ["pty", startupMarker!, shell.path, ...args] : args, {
    cwd, cols: 120, rows: 30, name: "xterm-256color",
    env: { ...process.env, TERM: "xterm-256color" },
    useConptyDll: Boolean(runner),
  })
  let exited = false
  let terminating = false
  let force: ReturnType<typeof setTimeout> | undefined
  /** node-pty 启动的 Unix 解释器是本终端的会话首进程，其进程组使用同一个 PID。 */
  const signalGroup = (signal: NodeJS.Signals) => {
    try { process.kill(-child.pid, signal) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
    }
  }
  const write = (chars: string) => {
    if (exited || terminating) throw new Error("终端不可写")
    child.write(chars)
  }
  const kill = async () => {
    if (!exited && !terminating) {
      if (runner) child.kill()
      else {
        signalGroup("SIGHUP")
        force = setTimeout(() => {
          try { signalGroup("SIGKILL") } catch (error) { onError(error as Error) }
        }, 250)
      }
      terminating = true
    }
    await done
  }
  let startup = ""
  const data = child.onData((text) => {
    // runner 启动失败先于解释器输出，短前缀足以识别跨块错误标记。
    if (startupMarker && startup.length < 4096) startup += text.slice(0, 4096 - startup.length)
    onData(text, "pty")
  })
  const done = new Promise<void>((resolve) => {
    const exit = child.onExit(({ exitCode, signal }) => {
      exited = true
      clearTimeout(force)
      // Unix 解释器自然退出时也清理仍留在终端首进程组的后代。
      if (!runner) {
        try { signalGroup("SIGKILL") } catch (error) { onError(error as Error) }
      }
      exit.dispose()
      data.dispose()
      if (runner) {
        /** node-pty 1.1.0 在 ConPTY 关闭后可能收不到更多数据，退出后显式结束输出线程。 */
        const windowsPty = child as IPty & { _agent: { _conoutSocketWorker: { dispose(): void } } }
        windowsPty._agent._conoutSocketWorker.dispose()
      }
      const signalName = signal ? Object.keys(constants.signals).find((name) => constants.signals[name as NodeJS.Signals] === signal) : undefined
      const startupError = startupMarker && exitCode === 125 ? startup.indexOf(startupMarker) : -1
      if (startupMarker && startupError >= 0) {
        onError(new Error(startup.slice(startupError + startupMarker.length).trim()))
        onExit(null)
      } else {
        onExit(signal || !Number.isInteger(exitCode) ? null : exitCode, signalName)
      }
      resolve()
    })
  })
  try { write(firstInput) }
  catch (error) { await kill(); throw error }
  return { write, kill }
}
