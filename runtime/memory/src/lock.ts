/**
 * 项目级记忆目录的两层并发控制：进程内目录级公平读写锁 + 跨进程写互斥锁文件。
 *
 * 读锁支持同一项目记忆的多对话并发读取；写锁排队等待在途读结束后独占执行，
 * 并通过父目录的 `.memory.lock` 协调桌面端与 CLI 等多个进程对同一目录的并发写入。
 */
import { randomUUID } from "node:crypto"
import { lstat, open, readFile, realpath, unlink } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { MEMORY_LOCK_FILE, memoryError } from "./types.ts"

interface LockWaiter {
  kind: "read" | "write"
  grant: () => void
  reject: (error: unknown) => void
}

interface DirectoryLockState {
  activeReaders: number
  activeWriter: boolean
  waiters: LockWaiter[]
}

interface CrossProcessLockRecord {
  pid: number
  createdAt: number
  token: string
}

const DEFAULT_LOCK_TIMEOUT_MS = 10_000
const DEFAULT_STALE_LOCK_MS = 30_000
const LOCK_POLL_INTERVAL_MS = 20

const directoryLocks = new Map<string, DirectoryLockState>()

/** 跨进程写锁的可选超时与过期回收配置。 */
export interface MemoryWriteLockOptions {
  /** 取消等待锁的信号。 */
  signal?: AbortSignal
  /** 等待跨进程锁的最长毫秒数，默认 10,000 ms。 */
  lockTimeoutMs?: number
  /** 判定未清理锁文件为死锁的毫秒阈值，默认 30,000 ms。 */
  staleLockMs?: number
}

/**
 * 解析并规范化目标路径（若末端尚不存在则解析其最近现存父目录），作为锁键与文件定位基准。
 *
 * @param input 绝对文件或目录路径。
 * @returns 经过符号链接解析的规范绝对路径。
 * @throws Error 路径不是绝对路径或文件系统检查失败时抛出。
 */
export async function resolveMemoryCanonicalPath(input: string): Promise<string> {
  if (!isAbsolute(input)) {
    throw memoryError("MEMORY_INVALID_PATH", `记忆路径必须是绝对路径：${input}`)
  }
  const absolute = resolve(input)
  const missing: string[] = []
  let current = absolute
  while (true) {
    try {
      await lstat(current)
    } catch (error) {
      if (!isNodeError(error) || error.code !== "ENOENT") throw error
      const parent = dirname(current)
      if (parent === current) throw error
      missing.push(basename(current))
      current = parent
      continue
    }
    const base = await realpath(current)
    return resolve(base, ...missing.reverse())
  }
}

/**
 * 生成跨平台一致的路径查找键（Windows 下忽略大小写）。
 *
 * @param canonicalPath 已规范化的绝对路径。
 * @returns 用于锁表与哈希缓存的唯一键。
 */
export function memoryPathKey(canonicalPath: string): string {
  return process.platform === "win32" ? resolve(canonicalPath).toLowerCase() : resolve(canonicalPath)
}

/**
 * 在项目记忆目录的共享读锁内执行只读操作。
 *
 * 无写锁占用或排队时允许多个读操作并发；若有写者正在等待，新读请求排队在写者之后以防写饿死。
 * @param memoryDirectory 目标项目记忆目录绝对路径。
 * @param operation 获得读锁后执行的异步任务。
 * @param signal 可选取消信号，在等待排队和执行前后检查。
 * @returns `operation` 的返回值。
 * @throws Error 排队期间取消或内部操作异常时抛出。
 */
export async function withMemoryReadLock<T>(
  memoryDirectory: string,
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted()
  const canonicalDir = await resolveMemoryCanonicalPath(memoryDirectory)
  const key = memoryPathKey(canonicalDir)
  await acquireInProcessLock(key, "read", signal)
  try {
    signal?.throwIfAborted()
    return await operation()
  } finally {
    releaseInProcessLock(key, "read")
  }
}

/**
 * 在项目记忆目录的排他写锁（进程内读写锁 + 父目录跨进程 `.memory.lock`）内执行变更操作。
 *
 * @param memoryDirectory 目标项目记忆目录绝对路径。
 * @param operation 获得排他写权后执行的异步任务，传入已规范化的目录路径。
 * @param options 取消信号、锁等待超时及死锁过期配置。
 * @returns `operation` 的返回值。
 * @throws Error 排队取消、等待锁超时 `MEMORY_LOCK_TIMEOUT` 或内部操作失败时抛出。
 */
export async function withMemoryWriteLock<T>(
  memoryDirectory: string,
  operation: (canonicalDir: string) => Promise<T>,
  options: MemoryWriteLockOptions = {},
): Promise<T> {
  const { signal, lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS, staleLockMs = DEFAULT_STALE_LOCK_MS } = options
  signal?.throwIfAborted()
  const canonicalDir = await resolveMemoryCanonicalPath(memoryDirectory)
  const key = memoryPathKey(canonicalDir)
  await acquireInProcessLock(key, "write", signal)
  try {
    signal?.throwIfAborted()
    const lockPath = join(dirname(canonicalDir), MEMORY_LOCK_FILE)
    const token = await acquireCrossProcessLock(lockPath, lockTimeoutMs, staleLockMs, signal)
    try {
      signal?.throwIfAborted()
      return await operation(canonicalDir)
    } finally {
      await releaseCrossProcessLock(lockPath, token)
    }
  } finally {
    releaseInProcessLock(key, "write")
  }
}

/**
 * 获取进程内目录读写锁；当存在活跃不兼容锁或前方排队者时进入 FIFO 队列等待。
 *
 * @param key 规范目录锁键。
 * @param kind 请求的锁模式。
 * @param signal 可选取消信号。
 * @returns 获得锁后解析。
 */
async function acquireInProcessLock(key: string, kind: "read" | "write", signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw memoryError("CANCELLED", "记忆操作已取消")
  let state = directoryLocks.get(key)
  if (state === undefined) {
    state = { activeReaders: 0, activeWriter: false, waiters: [] }
    directoryLocks.set(key, state)
  }

  const canEnterImmediately = kind === "read"
    ? !state.activeWriter && state.waiters.length === 0
    : !state.activeWriter && state.activeReaders === 0 && state.waiters.length === 0

  if (canEnterImmediately) {
    if (kind === "read") state.activeReaders += 1
    else state.activeWriter = true
    return
  }

  await new Promise<void>((resolveWait, rejectWait) => {
    const waiter: LockWaiter = {
      kind,
      grant: () => {
        signal?.removeEventListener("abort", onAbort)
        resolveWait()
      },
      reject: (error) => {
        signal?.removeEventListener("abort", onAbort)
        rejectWait(error)
      },
    }
    const onAbort = () => {
      const idx = state!.waiters.indexOf(waiter)
      if (idx >= 0) state!.waiters.splice(idx, 1)
      dispatchWaiters(key, state!)
      waiter.reject(memoryError("CANCELLED", "等待记忆锁时已取消"))
    }
    state!.waiters.push(waiter)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/**
 * 释放进程内锁并按 FIFO 顺序唤醒后续可并发或独占的等待者。
 *
 * @param key 规范目录锁键。
 * @param kind 要释放的锁模式。
 */
function releaseInProcessLock(key: string, kind: "read" | "write"): void {
  const state = directoryLocks.get(key)
  if (state === undefined) return
  if (kind === "read") {
    state.activeReaders = Math.max(0, state.activeReaders - 1)
  } else {
    state.activeWriter = false
  }
  dispatchWaiters(key, state)
}

/**
 * 从队列头部唤醒所有当前可立即进入的等待者；全部空闲时清理锁条目。
 *
 * @param key 规范目录锁键。
 * @param state 该目录的当前锁状态。
 */
function dispatchWaiters(key: string, state: DirectoryLockState): void {
  while (state.waiters.length > 0) {
    const head = state.waiters[0]
    if (head.kind === "read") {
      if (state.activeWriter) break
      state.waiters.shift()
      state.activeReaders += 1
      head.grant()
    } else {
      if (state.activeWriter || state.activeReaders > 0) break
      state.waiters.shift()
      state.activeWriter = true
      head.grant()
    }
  }
  if (!state.activeWriter && state.activeReaders === 0 && state.waiters.length === 0) {
    directoryLocks.delete(key)
  }
}

/**
 * 排他创建跨进程 `.memory.lock` 文件；发现已死亡进程或超期锁时自动回收并重试。
 *
 * @param lockPath 父目录下的锁文件路径。
 * @param timeoutMs 最大等待毫秒数。
 * @param staleMs 判定死锁的过期毫秒数。
 * @param signal 可选取消信号。
 * @returns 本次持有锁的唯一令牌。
 * @throws Error 等待超时、父目录不可用或调用被取消时抛出。
 */
async function acquireCrossProcessLock(
  lockPath: string,
  timeoutMs: number,
  staleMs: number,
  signal?: AbortSignal,
): Promise<string> {
  const token = randomUUID()
  const deadline = Date.now() + timeoutMs
  while (true) {
    if (signal?.aborted) throw memoryError("CANCELLED", "等待跨进程记忆写锁时已取消")
    try {
      const handle = await open(lockPath, "wx")
      try {
        const record: CrossProcessLockRecord = { pid: process.pid, createdAt: Date.now(), token }
        await handle.writeFile(JSON.stringify(record), "utf8")
      } finally {
        await handle.close()
      }
      return token
    } catch (error) {
      if (!isNodeError(error) || error.code !== "EEXIST") {
        throw memoryError("MEMORY_LOCK_FAILED", `无法获取记忆写锁：${lockPath}`, error)
      }
    }

    const reclaimed = await tryReclaimStaleLock(lockPath, staleMs)
    if (reclaimed) continue

    if (Date.now() >= deadline) {
      throw memoryError("MEMORY_LOCK_TIMEOUT", `获取记忆目录写锁超时：${lockPath}`)
    }
    await sleepWithAbort(LOCK_POLL_INTERVAL_MS, signal)
  }
}

/**
 * 检查现有锁文件是否已过期或持有进程已不存在；满足条件则尽力清理。
 *
 * @param lockPath 锁文件路径。
 * @param staleMs 锁过期阈值。
 * @returns 清理成功或锁已消失时返回 true。
 */
async function tryReclaimStaleLock(lockPath: string, staleMs: number): Promise<boolean> {
  let info
  try {
    info = await lstat(lockPath)
  } catch (error) {
    return isNodeError(error) && error.code === "ENOENT"
  }
  const ageMs = Date.now() - info.mtimeMs
  let pidAlive = true
  try {
    const raw = await readFile(lockPath, "utf8")
    const parsed = JSON.parse(raw) as Partial<CrossProcessLockRecord>
    if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      pidAlive = isProcessAlive(parsed.pid)
    }
  } catch {
    // 刚创建尚未写入完 JSON 时不按死进程清理，仅靠 ageMs 兜底。
  }
  if (!pidAlive || ageMs > staleMs) {
    try {
      await unlink(lockPath)
      return true
    } catch (error) {
      return isNodeError(error) && error.code === "ENOENT"
    }
  }
  return false
}

/**
 * 仅在锁文件令牌仍匹配当前持有者时删除锁文件。
 *
 * @param lockPath 锁文件路径。
 * @param token 本次获取的唯一令牌。
 */
async function releaseCrossProcessLock(lockPath: string, token: string): Promise<void> {
  try {
    const raw = await readFile(lockPath, "utf8")
    const parsed = JSON.parse(raw) as Partial<CrossProcessLockRecord>
    if (parsed.token !== token) return
    await unlink(lockPath)
  } catch {
    // 锁已不存在或无法读取时静默忽略。
  }
}

/**
 * 探测操作系统进程是否仍然存活。
 *
 * @param pid 目标进程号。
 * @returns 进程存活或无权发送信号时返回 true；确定无此进程（ESRCH）时返回 false。
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (isNodeError(error) && error.code === "ESRCH") return false
    return true
  }
}

/**
 * 可由 AbortSignal 中断的短退避等待。
 *
 * @param ms 等待毫秒数。
 * @param signal 可选取消信号。
 */
function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(memoryError("CANCELLED", "记忆操作已取消"))
  return new Promise((resolveSleep, rejectSleep) => {
    const onAbort = () => {
      clearTimeout(timer)
      rejectSleep(memoryError("CANCELLED", "记忆操作已取消"))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolveSleep()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/**
 * 检查异常是否携带 Node.js 错误码。
 *
 * @param error 捕获的未知异常。
 * @returns 是否可作为 `NodeJS.ErrnoException` 读取。
 */
function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error
}
