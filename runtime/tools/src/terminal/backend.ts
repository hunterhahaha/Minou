import { createRequire } from "node:module"
import type { IPty } from "node-pty"
import { finished } from "node:stream/promises"
import { mxcRequest, type MxcProcessAccess } from "../security/mxc.ts"
import type { MxcEnvironmentConfig } from "../security/mxc-environment-config.ts"
import type { MxcPtyProcess } from "@microsoft/mxc-sdk/v1"
import { resolvePwsh, resolveShellRunner } from "../process/pwsh.ts"

/** 后端只报告真实输出和明确的生命周期标记。 */
export type PtyEvent =
  | { type: "data"; data: string }
  | { type: "start"; run: number }
  | { type: "done"; run: number; cwd: string }
  | { type: "exit" }
  | { type: "error"; error: unknown }

/** 单个本机 PTY 进程句柄。 */
export interface PtyProcess {
  /**
   * 向已创建的本机 PTY 原样发送字符，不自动追加回车。
   * @param input - 需要发送的命令、交互文本或控制字符。
   * @throws Error - 本机 PTY 输入写入失败；路由负责转换为工具错误。
   */
  write(input: string): void
  /**
   * 终止本机终端并等待退出，释放输出和退出事件的监听；关闭期间不再报告业务事件。
   * @returns 进程退出和监听资源释放完成时兑现的 Promise。
   * @throws Error - 本机进程关闭失败；路由或宿主负责报告清理异常。
   */
  dispose(): Promise<void>
}
/** 终端路由与本机 PTY 的具体模块边界，也允许测试用可控进程。 */
export interface PtyBackend {
  /**
   * 创建一个本机 PTY 并接入持续事件出口；首次就绪等待和 Session 归属由 TerminalRouter 管理。
   * @param cwd - Runtime 解析的终端初始工作目录。
   * @param nonce - 此终端独占的随机内部标记身份。
   * @param receive - 持续接收输出、命令开始/完成标记及退出事件的回调。
   * @param access MXC 启动权限；省略时用原生 PTY。
   * @returns 可以原样写入并显式清理的终端进程句柄。
   * @throws Error - 后端加载或本机进程创建失败；路由负责将失败交给工具边界。
   */
  spawn(cwd: string, nonce: string, receive: (event: PtyEvent) => void, access?: MxcProcessAccess): PtyProcess
}

/** 支持跨数据块的内部 OSC 标记解析器，只删除本终端匹配的协议。 */
export class PtyMarkerParser {
  private readonly receive: (event: PtyEvent) => void
  private buffer = ""
  private readonly prefix: string
  /**
   * 构造本终端的内部标记前缀并绑定事件出口；不读取或创建进程。
   * @param nonce - 此终端内部标记使用的随机身份。
   * @param receive - 按接收顺序处理可见文本和解析后标记的回调。
   */
  constructor(nonce: string, receive: (event: PtyEvent) => void) { this.prefix = `\x1b]633;Minou;${nonce};`; this.receive = receive }

  /**
   * 解析本次字符串数据，保留跨块未完整标记；仅删除符合本终端身份和结构的内部标记，无效标记仍作为业务输出交付。
   * @param text - PTY 本次收到的已解码字符串数据。
   * @throws receive 回调抛出异常时原样传播；后端与路由负责保持事件出口的错误边界。
   */
  push(text: string): void {
    this.buffer += text
    while (this.buffer.length > 0) {
      const start = this.buffer.indexOf(this.prefix)
      if (start < 0) {
        let keep = Math.min(this.buffer.length, this.prefix.length - 1)
        while (keep > 0 && !this.buffer.endsWith(this.prefix.slice(0, keep))) keep--
        const visible = this.buffer.slice(0, this.buffer.length - keep)
        if (visible) this.receive({ type: "data", data: visible })
        this.buffer = this.buffer.slice(this.buffer.length - keep)
        return
      }
      if (start > 0) { this.receive({ type: "data", data: this.buffer.slice(0, start) }); this.buffer = this.buffer.slice(start) }
      const end = this.buffer.indexOf("\x07", this.prefix.length)
      if (end < 0 && this.buffer.length <= 16384) return
      if (end < 0) { this.receive({ type: "data", data: this.buffer[0] }); this.buffer = this.buffer.slice(1); continue }
      const token = this.buffer.slice(this.prefix.length, end).split(";")
      const run = Number(token[1])
      if (Number.isSafeInteger(run) && run >= 0 && token.length === 2 && token[0] === "S") this.receive({ type: "start", run })
      else if (Number.isSafeInteger(run) && run >= 0 && token.length === 3 && token[0] === "D" && /^[A-Za-z0-9+/]*={0,2}$/.test(token[2])) {
        this.receive({ type: "done", run, cwd: Buffer.from(token[2], "base64").toString("utf8") })
      } else this.receive({ type: "data", data: this.buffer.slice(0, end + 1) })
      this.buffer = this.buffer.slice(end + 1)
    }
  }
  /**
   * 进程退出时把无法组成完整标记的剩余字符串作为业务输出交付，并清空解析缓冲。
   * @throws receive 回调抛出异常时原样传播；事件出口负责处理。
   */
  end(): void { if (this.buffer) this.receive({ type: "data", data: this.buffer }); this.buffer = "" }
}

/**
 * PowerShell 7 的真实 PTY 后端。PSConsoleHostReadLine 接受一条命令后报告开始，
 * prompt 报告相同执行序号的完成；交互程序绕过 ReadLine，不制造新命令标记。
 */
export class PwshPtyBackend implements PtyBackend {
  private readonly executable?: string
  private readonly readMxcEnvironment?: () => MxcEnvironmentConfig
  /**
   * 绑定 PowerShell 7 后端的可执行文件，构造时不加载 node-pty 或创建终端。
   * @param executable - 可选的绝对路径，默认使用内置 PowerShell 7。
   * @param readMxcEnvironment MXC 启动时读取生效配置的入口。
   */
  constructor(executable?: string, readMxcEnvironment?: () => MxcEnvironmentConfig) {
    this.executable = executable
    this.readMxcEnvironment = readMxcEnvironment
  }
  /**
   * 从 MXC 或 node-pty 启动持久 PowerShell，注入随机身份和执行序号标记，挂接跨块解析与退出监听。该方法返回句柄，不等待首次就绪标记。
   * @param cwd - 本次新终端的初始工作目录。
   * @param nonce - 注入 PowerShell 并用于过滤内部协议的随机终端身份。
   * @param receive - 接收可见输出、明确命令状态标记和自然退出事件的持续回调。
   * @param access 本次启动采用的 MXC 策略；省略时采用 node-pty。
   * @returns 已接入监听的 PTY 句柄；调用方通过 dispose 结束进程并释放监听。
   * @throws Error - PowerShell 路径解析、node-pty 加载或进程创建失败；TerminalRouter 负责处理启动失败和就绪超时。
   */
  spawn(cwd: string, nonce: string, receive: (event: PtyEvent) => void, access?: MxcProcessAccess): PtyProcess {
    const script = `
$ErrorActionPreference = 'Stop'
Import-Module PSReadLine
Set-PSReadLineOption -HistorySaveStyle SaveNothing -PredictionSource None
$global:MinouRun = 0
$global:MinouPrefix = [char]27 + ']633;Minou;${nonce};'
function global:PSConsoleHostReadLine {
  $lastRunStatus = $?
  Microsoft.PowerShell.Core\\Set-StrictMode -Off
  $line = [Microsoft.PowerShell.PSConsoleReadLine]::ReadLine($host.Runspace, $ExecutionContext, $lastRunStatus)
  if (-not [string]::IsNullOrWhiteSpace($line)) {
    $global:MinouRun++
    [Console]::Write($global:MinouPrefix + 'S;' + $global:MinouRun + [char]7)
  }
  return $line
}
function global:prompt {
  $path = $ExecutionContext.SessionState.Path.CurrentLocation.Path
  $encodedPath = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($path))
  [Console]::Write($global:MinouPrefix + 'D;' + $global:MinouRun + ';' + $encodedPath + [char]7)
  return 'PS> '
}
$ErrorActionPreference = 'Continue'
`
    const executable = resolvePwsh(this.executable)
    const args = ["-NoLogo", "-NoProfile", "-NoExit", "-OutputFormat", "Text", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]
    if (access) {
      let child: MxcPtyProcess | undefined
      let disposed = false
      let ended = false
      const parser = new PtyMarkerParser(nonce, (event) => { if (!disposed) receive(event) })
      const lifecycle = (async () => {
        const sdk = await import("@microsoft/mxc-sdk/v1")
        if (disposed) return
        const request = await mxcRequest(access, executable, args, cwd, true, this.readMxcEnvironment)
        if (disposed) return
        child = await sdk.spawnWithPty(request, { size: { columns: 120, rows: 30 } })
        let waiting: ReturnType<MxcPtyProcess["wait"]> | undefined
        try {
          if (disposed) child.kill()
          const stream = child.output
          const writer = child.input
          writer.on("error", (error) => { if (!disposed) receive({ type: "error", error }) })
          stream.setEncoding("utf8").on("data", (text: string) => parser.push(text))
          waiting = child.wait()
          await Promise.all([waiting, finished(stream, { cleanup: true })])
        } finally {
          ended = true
          try {
            child.kill()
            await waiting?.catch(() => {})
          } finally { child.dispose() }
        }
      })().catch((error: unknown) => {
        if (!disposed) receive({ type: "error", error })
      }).finally(() => {
        if (!disposed) { parser.end(); receive({ type: "exit" }) }
      })
      return {
        write: (input) => {
          if (disposed || ended || !child) throw new Error("MXC 终端不可写")
          child.input.write(input)
        },
        dispose: async () => {
          disposed = true
          if (!ended) child?.kill()
          await lifecycle
        },
      }
    }
    const requirePty = createRequire(typeof __filename === "string" ? __filename : `${process.cwd()}/package.json`)
    const pty = requirePty("node-pty") as { spawn(file: string, args: string[], options: object): IPty }
    const runner = process.platform === "win32" ? resolveShellRunner() : undefined
    const child = pty.spawn(runner ?? executable, runner ? ["pty", nonce, executable, ...args] : args, {
      cwd, cols: 120, rows: 30, name: "xterm-256color",
      env: { ...process.env, TERM: "xterm-256color" },
      /** Windows 使用随 node-pty 分发的 ConPTY，关闭时无需另起进程枚举控制台。 */
      useConptyDll: process.platform === "win32",
    })
    let disposed = false
    let killRequested = false
    let resolveExit!: () => void
    const exitedPromise = new Promise<void>((resolve) => { resolveExit = resolve })
    const parser = new PtyMarkerParser(nonce, (event) => { if (!disposed) receive(event) })
    const data = child.onData((text) => parser.push(text))
    const exit = child.onExit(() => {
      resolveExit()
      if (runner) {
        /** node-pty 1.1.0 的 DLL 分支仅在 kill 后又收到数据时释放输出线程。退出后可能再无数据，需显式结束该终端的线程。 */
        const windowsPty = child as IPty & { _agent: { _conoutSocketWorker: { dispose(): void } } }
        windowsPty._agent._conoutSocketWorker.dispose()
      }
      if (!disposed) parser.end()
      receive({ type: "exit" })
    })
    return {
      write: (input) => child.write(input),
      dispose: async () => {
        disposed = true
        data.dispose()
        /** 显式关闭与自然退出后的清理共用一次 node-pty 释放请求。 */
        if (!killRequested) {
          child.kill()
          killRequested = true
        }
        await exitedPromise
        exit.dispose()
      },
    }
  }
}
