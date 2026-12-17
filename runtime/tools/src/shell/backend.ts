import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { finished } from "node:stream/promises"
import { delimiter, dirname, join } from "node:path"
import { mxcRequest, type MxcProcessAccess } from "../security/mxc.ts"
import type { MxcEnvironmentConfig } from "../security/mxc-environment-config.ts"
import { resolveShellRunner, type ResolvedShell } from "../process/pwsh.ts"
import { startPty } from "../terminal/backend.ts"

/** 创建一个普通 Shell 或持久 PTY 所需的已校验启动信息和事件出口。 */
export interface ShellStart {
  /** 发现或明确选择的解释器。 */
  shell: ResolvedShell
  /** 是否打开持久交互终端。 */
  tty: boolean
  /** 普通模式的脚本或 PTY 的第一条命令。 */
  command: string
  /** 本次执行使用的绝对工作目录。 */
  cwd: string
  /** 已批准的 MXC 隔离范围，缺省使用系统原生后端。 */
  sandbox?: MxcProcessAccess
  /** 免审批命令使用固定命令搜索范围，且不继承启动脚本、函数或凭据环境。 */
  constrained?: boolean
  /** MXC 构造请求时读取当前环境配置的入口。 */
  readMxcEnvironment?: () => MxcEnvironmentConfig
  /** 接收原始字节及其已知编码，或后端已解码的终端文本。 */
  onData: (data: string | Buffer, stream: "stdout" | "stderr" | "pty", encoding?: string) => void
  /** 在输出结束并释放底层资源后报告真实退出状态。 */
  onExit: (code: number | null, signal?: string) => void
  /** 报告已开始的执行中出现的进程或流错误。 */
  onError: (error: Error) => void
}

/** 管理器持有的统一进程句柄，存储和超时由管理器负责。 */
export interface ShellProcess {
  /**
   * 将输入原样写入运行中的 PTY。
   * @param chars 要提交的终端字符。
   * @throws 普通进程无可写输入，或 PTY 已退出或写入失败。
   */
  write(chars: string): void
  /**
   * 请求终止进程并等待输出和进程资源收尾，允许多次调用。
   * @returns 退出及底层清理完成时兑现。
   * @throws 进程清理请求失败。
   */
  kill(): Promise<void>
}

/**
 * 按解释器选择执行参数，启动指定后端并持续报告其输出。PTY 挂接监听后提交第一条命令一次。
 * @param options 解释器、启动环境、脚本和输出事件出口。
 * @returns 已启动、可由管理器清理的句柄。
 * @throws 后端初始化或进程启动失败。
 */
export async function startShell(options: ShellStart): Promise<ShellProcess> {
  const { shell, tty, command } = options
  let args: string[]
  switch (shell.kind) {
    case "cmd":
      args = tty ? ["/D"] : ["/D", "/S", "/C", command]
      break
    case "pwsh":
    case "powershell": {
      args = ["-NoLogo", "-NoProfile"]
      if (!tty) {
        const script = "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding;\n" + command
        args.push("-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"))
      }
      break
    }
    case "bash":
      args = tty ? ["--noprofile", "--norc", "-i"] : ["--noprofile", "--norc", "-c", command]
      break
    case "zsh":
      args = tty ? ["-f", "-i"] : ["-f", "-c", command]
      break
    case "sh":
      args = tty ? ["-i"] : ["-c", command]
      break
  }
  if (tty) return startPty(options, args)
  const { cwd, sandbox, readMxcEnvironment, onData, onExit, onError } = options
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows"
  const environment = options.constrained
    ? process.platform === "win32"
      ? { SystemRoot: systemRoot, PATH: join(systemRoot, "System32"), PSModulePath: join(dirname(shell.path), "Modules") }
      : { PATH: ["/usr/bin", "/bin"].join(delimiter), LANG: "C.UTF-8" }
    : undefined
  const write = () => { throw new Error("普通 Shell 进程不可写") }
  if (sandbox) {
    const sdk = await import("@microsoft/mxc-sdk/v1")
    const request = await mxcRequest(sandbox, shell.path, args, cwd, false, readMxcEnvironment)
    if (environment) {
      request.environment = environment
      request.inheritDefaultEnvironment = false
    }
    const child = await sdk.spawn(request)
    const stdout = child.standardOutput
    const stderr = child.standardError
    stdout?.on("data", (data: Buffer) => onData(data, "stdout", "utf-8"))
    stderr?.on("data", (data: Buffer) => onData(data, "stderr", "utf-8"))
    let exited = false
    let terminating = false
    const terminate = () => {
      if (exited || terminating) return
      child.kill()
      terminating = true
    }
    const waiting = child.wait()
    const done = Promise.all([
      waiting,
      stdout && finished(stdout, { cleanup: true }),
      stderr && finished(stderr, { cleanup: true }),
    ]).then(async ([result]) => {
      exited = true
      child.dispose()
      onExit(result.exitCode)
    }, async (error: Error) => {
      onError(error)
      try {
        terminate()
        await waiting.catch(() => {})
      } finally {
        exited = true
        child.dispose()
        onExit(null)
      }
    }).catch(onError)
    return { write, kill: async () => { terminate(); await done } }
  }

  const runner = process.platform === "win32" ? resolveShellRunner() : undefined
  const marker = runner ? randomUUID() : ""
  const child = spawn(runner ?? shell.path, runner ? ["shell", marker, shell.path, ...args] : args, {
    cwd, windowsHide: true, detached: !runner, env: environment,
    stdio: [runner ? "pipe" : "ignore", "pipe", "pipe"],
  })
  let errorPrefix: Buffer | undefined = runner ? Buffer.alloc(0) : undefined
  const markerBytes = Buffer.from(marker)
  child.stdout!.on("data", (data: Buffer) => onData(data, "stdout", "utf-8"))
  child.stderr!.on("data", (data: Buffer) => {
    if (errorPrefix) {
      const prefix = Buffer.concat([errorPrefix, data])
      const length = Math.min(prefix.length, markerBytes.length)
      if (prefix.subarray(0, length).equals(markerBytes.subarray(0, length))) {
        errorPrefix = prefix
        return
      }
      errorPrefix = undefined
      data = prefix
    }
    onData(data, "stderr", "utf-8")
  })
  let closed = false
  let terminating = false
  const terminate = () => {
    if (closed || terminating) return
    if (runner) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    } else if (child.pid) {
      try { process.kill(-child.pid, "SIGKILL") }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
      }
    }
    terminating = true
  }
  const started = new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve)
    child.once("error", reject)
  })
  child.once("exit", () => {
    // Unix Shell 正常退出时也清理留在同一进程组、仍可能占用输出管道的后代。
    if (!runner) {
      try { terminate() } catch (error) { onError(error as Error) }
    }
  })
  const done = new Promise<void>((resolve) => {
    child.once("close", (code, signal) => {
      closed = true
      if (errorPrefix?.length) {
        if (code === 125 && errorPrefix.subarray(0, markerBytes.length).equals(markerBytes)) {
          onError(new Error(errorPrefix.subarray(markerBytes.length).toString("utf8").trim()))
          onExit(null)
          resolve()
          return
        }
        onData(errorPrefix, "stderr", "utf-8")
      }
      onExit(code, signal ?? undefined)
      resolve()
    })
  })
  child.stdin?.on("error", onError)
  child.stdout!.on("error", onError)
  child.stderr!.on("error", onError)
  try { await started } catch (error) { await done; throw error }
  child.removeAllListeners("error")
  child.on("error", onError)
  return { write, kill: async () => { terminate(); await done } }
}
