import { randomInt } from "node:crypto"
import { ToolOutputStore } from "../process/output-store.ts"
import { resolveShell, type ResolvedShell } from "../process/pwsh.ts"
import { processException } from "../process/access.ts"
import type { ProcessToolRuntimeContext } from "../types.ts"
import { startShell, type ShellStart, type ShellProcess } from "./backend.ts"
import type { ShellInput, ShellInteraction, ShellResult, ShellSettings, ShellWindow } from "./types.ts"

/** 可信启动信息。创建者身份在进程的整个生命期保持不变。 */
interface Launch {
  /** 所属会话及输出目录。 */ runtime: ProcessToolRuntimeContext
  /** 初始工作目录。 */ cwd: string
  /** 已批准的启动权限。 */ access?: ShellStart["sandbox"]
  /** 已用于权限判断的解释器。 */ shell?: ResolvedShell
  /** 是否使用免审批命令的隔离环境。 */ constrained?: boolean
}

/** 回调捕获记录本身，编号复用时不查表更新新记录。 */
interface Entry {
  id: number
  creator: { projectId: string; sessionId: string; toolCallId: string }
  /** 仅显式后台命令在首次通知被领取前保留。 */
  background?: boolean
  tty: boolean
  command: string
  process?: ShellProcess
  store: ToolOutputStore
  offset: number
  lastAccessAt: number
  closed: boolean
  removed: boolean
  code: number | null
  signal?: string
  timeout?: NodeJS.Timeout
  reason?: string
  killing?: Promise<void>
  failure?: Error
  waiters: Set<() => void>
}

const missing = () => processException("SHELL_SESSION_NOT_FOUND", "Shell Session 不存在")
const cancelled = () => processException("CANCELLED", "工具调用已取消")

/** 普通进程与 PTY 共用容量。只串行化资源分配和清理，等待输出不持有创建队列。 */
export class ShellRouter {
  private readonly entries = new Map<number, Entry>()
  private queue = Promise.resolve()
  private stopping = false
  private order = 0
  private readonly settings: () => ShellSettings
  private readonly environment?: ShellStart["readMxcEnvironment"]
  private readonly start: typeof startShell
  private readonly nextId: () => number

  /**
   * @param settings 新建进程时读取的用户配置。
   * @param environment MXC 环境快照读取端口。
   * @param start 真实或测试进程后端。
   * @param nextId 四位随机编号来源。
   */
  constructor(settings: () => ShellSettings = () => ({ shellTimeoutMs: 120000 }),
    environment?: ShellStart["readMxcEnvironment"], start = startShell, nextId = () => randomInt(1000, 10000)) {
    this.settings = settings
    this.environment = environment
    this.start = start
    this.nextId = nextId
  }

  /** 桌面宿主的串行调度入口。仅提示有结果可领取，不持有单轮 Runtime。 */
  onBackgroundExit?: (projectId: string, sessionId: string) => void

  /**
   * 合并同一会话的退出状态，原始输出保留给 shell_input。主动停止时也撤销未退出任务的通知。
   * @param projectId 所属项目。
   * @param sessionId 所属对话。
   * @param cancel 撤销全部通知，不终止进程。
   * @returns 尚未投递的退出信息，空数组表示无须唤醒。
   */
  takeBackgroundResults(projectId: string, sessionId: string, cancel = false): string[] {
    const results: string[] = []
    for (const entry of this.entries.values()) {
      if (!entry.background || entry.creator.projectId !== projectId || entry.creator.sessionId !== sessionId) continue
      if (!cancel && !entry.closed && !entry.failure) continue
      entry.background = false
      if (cancel) continue
      const status = entry.failure ? "output error" : entry.reason ?? (entry.signal ? "signal " + entry.signal :
        entry.code === null ? "exit code unavailable" : "exit " + entry.code)
      results.push(`shell sessionId: ${entry.id} — ${status}`)
    }
    return results
  }

  /** @returns 当前模型定义使用的启动与续读说明。 */
  description(background = false): string {
    return this.describe() + " Run a command once, or set tty=true for a persistent interactive shell. Returns sessionId and up to maxBytes of UTF-8 output. Read with shell_input. PTY permissions persist until exit." +
      (background ? " For a long non-interactive command, background=true returns immediately and notifies this session on exit." : "")
  }

  /** @returns 当前解释器说明。无效配置不阻塞其他工具的注册。 */
  describe(): string {
    try {
      const shell = this.resolveShell()
      return `System shell: ${shell.kind} (${shell.path}).`
    } catch { return "System shell unavailable. Check Shell settings." }
  }

  /** @returns 本次权限判断选中的解释器；配置失效时抛错。 */
  resolveShell(): ResolvedShell {
    return resolveShell(this.settings().shellPath)
  }

  /**
   * 启动已批准的命令并执行首次读取。
   * @param input 已校验参数。
   * @param launch 可信上下文。
   * @param toolCallId 日志创建者。
   * @param signal 只取消调用等待。
   * @returns 编号及本次内容。
   * @throws Error 启动、读取或清理失败，由工具边界报告。
   */
  async execute(input: ShellInput, launch: Launch, toolCallId: string, signal: AbortSignal): Promise<ShellResult> {
    const opening = this.queue.then(async () => {
      if (signal.aborted || this.stopping) throw cancelled()
      const { shellPath, shellTimeoutMs } = this.settings()
      const shell = launch.shell ?? resolveShell(shellPath)
      const { projectId, sessionId, outputDirectory } = launch.runtime
      const store = new ToolOutputStore(outputDirectory, toolCallId)
      if (this.entries.size >= 32) {
        const oldest = [...this.entries.values()].reduce((a, b) => a.lastAccessAt < b.lastAccessAt ? a : b)
        await this.remove(oldest)
      }
      if (signal.aborted || this.stopping) throw cancelled()
      let id = this.nextId()
      while (this.entries.has(id)) id = this.nextId()
      const entry: Entry = { id, creator: { projectId, sessionId, toolCallId }, tty: input.tty, command: input.command,
        store, offset: 0, lastAccessAt: ++this.order, closed: false, removed: false, code: null, waiters: new Set() }
      const notify = () => {
        entry.waiters.forEach(wake => wake())
        if (entry.background && (entry.closed || entry.failure)) this.onBackgroundExit?.(projectId, sessionId)
      }
      const fail = (error: unknown) => {
        if (entry.removed || entry.closed) return
        entry.failure ??= error instanceof Error ? error : new Error(String(error))
        this.terminate(entry)
        notify()
      }
      const limit = () => {
        if (store.exceeded && !entry.reason) {
          entry.reason = "[输出超过 64 MiB，进程已终止，输出已截断]"
          this.terminate(entry)
        }
      }
      try {
        entry.process = await this.start({
          shell, tty: input.tty, command: input.command, cwd: launch.cwd, sandbox: launch.access, constrained: launch.constrained,
          readMxcEnvironment: this.environment,
          onData: (data, stream, encoding) => {
            if (entry.removed || entry.closed || entry.failure || store.exceeded) return
            try { store.append(data, stream, encoding); limit(); notify() } catch (error) { fail(error) }
          },
          onError: fail,
          onExit: (code, exitSignal) => {
            if (entry.removed || entry.closed) return
            clearTimeout(entry.timeout)
            entry.closed = true
            entry.code = code
            entry.signal = exitSignal
            entry.process = undefined
            try { store.finish(); limit() } catch (error) { entry.failure ??= error as Error }
            notify()
          },
        })
        if (entry.closed) entry.process = undefined
        if (entry.failure) throw entry.failure
        if (entry.reason) this.terminate(entry)
        else if (!entry.tty && !entry.closed) {
          entry.timeout = setTimeout(() => {
            if (entry.closed || entry.removed || entry.killing) return
            entry.reason = `[命令执行超时，进程已终止，限制 ${shellTimeoutMs} ms]`
            this.terminate(entry)
          }, shellTimeoutMs)
        }
        this.entries.set(id, entry)
        if (input.background && !signal.aborted && !this.stopping) {
          entry.background = true
          /** 同步退出可能发生在 start 返回之前。 */
          if (entry.closed) notify()
        }
        return entry
      } catch (error) { await this.remove(entry); throw error }
    })
    this.queue = opening.then(() => {}, () => {})
    const entry = await opening
    try {
      if (input.background && !signal.aborted) {
        return { sessionId: entry.id, output: "Background command started. Exit notification scheduled. Read output with shell_input." }
      }
      return { sessionId: entry.id, output: await this.read(entry, input, signal) }
    } catch (error) {
      if (entry.failure) await this.remove(entry)
      if (entry.removed) throw error
      /** 首次等待取消或读取失败也要让下一轮能定位未消费的输出。 */
      const code = error instanceof Error && "code" in error ? String(error.code) : "SHELL_READ_FAILED"
      throw processException(code, "sessionId: " + entry.id + "\n" + (error instanceof Error ? error.message : "读取失败"))
    }
  }

  /**
   * 校验归属和模式后原样写入，再从共享偏移读取。
   * @param input 续写或轮询请求。
   * @param owner 当前可信身份。
   * @param signal 当前调用取消信号。
   * @param allowed 宿主按记录模式限制工具类别。
   * @returns 仅本次内容。
   * @throws Error 记录不可用、无权限或读写失败。
   */
  async input(input: ShellInteraction, owner: ProcessToolRuntimeContext, signal: AbortSignal,
    allowed: (tty: boolean) => boolean): Promise<ShellResult> {
    const entry = this.entries.get(input.sessionId)
    if (!entry || entry.creator.projectId !== owner.projectId || entry.creator.sessionId !== owner.sessionId) throw missing()
    if (!allowed(entry.tty)) throw processException("SHELL_FORBIDDEN", "当前会话未允许此 Shell 类别")
    if (signal.aborted) throw cancelled()
    if (entry.failure) { await this.remove(entry); throw entry.failure }
    if (input.chars) {
      if (!entry.tty || !entry.process || entry.killing) throw processException("SHELL_NOT_WRITABLE", "只能写入运行中的 PTY")
      entry.process.write(input.chars)
    }
    entry.lastAccessAt = ++this.order
    try { return { output: await this.read(entry, input, signal) } }
    finally { if (entry.failure) await this.remove(entry) }
  }

  /**
   * 等待只观察计数。读取和发布成功后才提交偏移。
   * @param entry 绑定的记录。
   * @param window 读取上限和单次截止时间。
   * @param signal 取消时保留全部未交付字节。
   * @returns 原始内容及必要的结束提示。
   * @throws Error 已淘汰、取消或存储失败。
   */
  private async read(entry: Entry, window: ShellWindow, signal: AbortSignal): Promise<string> {
    const { store } = entry
    const ready = () => entry.removed || entry.failure || signal.aborted || entry.closed || store.totalBytes - entry.offset >= window.maxBytes
    if (!ready()) await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer)
        signal.removeEventListener("abort", finish)
        entry.waiters.delete(wake)
        resolve()
      }
      const wake = () => { if (ready()) finish() }
      const timer = setTimeout(finish, window.yieldTimeMs)
      entry.waiters.add(wake)
      signal.addEventListener("abort", finish, { once: true })
      wake()
    })
    if (entry.removed) throw missing()
    if (signal.aborted) throw cancelled()
    if (entry.failure) throw entry.failure
    const bytes = store.read(entry.offset, window.maxBytes)
    const next = entry.offset + bytes.length
    const remaining = next < store.totalBytes
    let output = bytes.toString("utf8") || "当前没有可读内容"
    if (entry.closed && (!remaining || store.overflow)) {
      const path = store.overflow ? store.publish() : undefined
      const reason = entry.reason ?? (entry.signal ? `[进程因信号 ${entry.signal} 终止]` :
        entry.code === null ? "[进程已退出，退出码不可用]" : undefined)
      if (reason) output += "\n" + reason
      if (entry.code !== null) output += "\nexit " + entry.code
      if (remaining) output += `\n完整输出：${path}\n请使用 shell 从字节偏移 ${next} 继续读取。`
      await this.remove(entry)
    }
    entry.offset = next
    return output
  }

  /**
   * 每个进程至多发起一次终止，真实退出仍由后端通知。
   * @param entry 超时、超限或待回收记录。
   */
  private terminate(entry: Entry): void {
    if (!entry.process || entry.killing) return
    const handle = entry.process
    entry.killing = Promise.resolve().then(() => handle.kill())
    void entry.killing.catch(error => {
      entry.failure ??= error
      if (entry.background && !entry.removed) this.onBackgroundExit?.(entry.creator.projectId, entry.creator.sessionId)
      entry.waiters.forEach(wake => wake())
    })
  }

  /**
   * 先解除编号和等待，再释放资源。
   * @param entry 被回收的原始记录。
   * @returns 进程树清理完成的承诺。
   * @throws Error 后端清理失败。
   */
  private async remove(entry: Entry): Promise<void> {
    if (entry.removed) return
    entry.removed = true
    this.entries.delete(entry.id)
    clearTimeout(entry.timeout)
    entry.waiters.forEach(wake => wake())
    this.terminate(entry)
    try { await entry.killing } finally { entry.store.dispose() }
  }

  /**
   * 和创建共用队列，销毁指定会话或整个宿主。
   * @param projectId 销毁单个会话时指定项目。
   * @param sessionId 销毁单个会话时指定会话。
   * @returns 全部匹配记录的清理结果。
   * @throws AggregateError 存在清理失败的进程。
   */
  dispose(projectId?: string, sessionId?: string): Promise<void> {
    if (projectId === undefined) this.stopping = true
    const cleanup = this.queue.then(async () => {
      const records = [...this.entries.values()].filter(({ creator }) => projectId === undefined ||
        (creator.projectId === projectId && creator.sessionId === sessionId))
      const results = await Promise.allSettled(records.map(entry => this.remove(entry)))
      const errors = results.filter(result => result.status === "rejected").map(result => result.reason)
      if (errors.length) throw new AggregateError(errors, "Shell 清理失败")
    })
    this.queue = cleanup.catch(() => {})
    return cleanup
  }
}
