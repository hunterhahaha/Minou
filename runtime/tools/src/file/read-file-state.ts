/**
 * 对话级内存文件读取状态（ReadFileState）与按会话懒加载的进程级容器。
 *
 * 仅在应用运行时内存中维护，不做持久化；记录本对话通过 `read`、`write`、`edit`
 * （或宿主同步的 `MEMORY.md`）观测到的规范文件路径及对应磁盘 `mtimeMs`。
 */
import { resolve } from "node:path"

/** 写工具试图修改已存在但当前会话尚未读取过的文件。 */
export const FILE_NOT_READ = "FILE_NOT_READ"

/** 写工具发现目标文件磁盘 mtime 与会话最近一次读取/写入记录不一致。 */
export const FILE_MODIFIED_SINCE_READ = "FILE_MODIFIED_SINCE_READ"

/**
 * 生成跨平台一致的路径查找键（Windows 忽略大小写）。
 * @param canonicalFilePath 已经过 `canonicalPath` 规范化的绝对路径。
 * @returns 用于内存缓存索引的规范路径键。
 */
export function readFileStatePathKey(canonicalFilePath: string): string {
  const normalized = resolve(canonicalFilePath)
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

/**
 * 单个对话在当前应用运行期内的文件读取时间缓存。
 */
export class ReadFileState {
  private readonly entries = new Map<string, number>()

  /**
   * 记录或刷新指定文件的磁盘 `mtimeMs`。
   * @param canonicalFilePath 已规范化的绝对文件路径。
   * @param mtimeMs 文件系统 `stat.mtimeMs`。
   */
  record(canonicalFilePath: string, mtimeMs: number): void {
    this.entries.set(readFileStatePathKey(canonicalFilePath), mtimeMs)
  }

  /**
   * 读取指定文件已记录的 `mtimeMs`。
   * @param canonicalFilePath 已规范化的绝对文件路径。
   * @returns 已记录的 `mtimeMs`，未记录时返回 `undefined`。
   */
  get(canonicalFilePath: string): number | undefined {
    return this.entries.get(readFileStatePathKey(canonicalFilePath))
  }

  /**
   * 判断当前对话是否已有指定文件的读取记录。
   * @param canonicalFilePath 已规范化的绝对文件路径。
   * @returns 存在记录时返回 `true`。
   */
  has(canonicalFilePath: string): boolean {
    return this.entries.has(readFileStatePathKey(canonicalFilePath))
  }

  /**
   * 移除单个文件的缓存记录。
   * @param canonicalFilePath 已规范化的绝对文件路径。
   * @returns 若原本存在记录并已移除则返回 `true`。
   */
  delete(canonicalFilePath: string): boolean {
    return this.entries.delete(readFileStatePathKey(canonicalFilePath))
  }

  /**
   * 清空当前对话的所有文件读取记录（例如 Summary 压缩后调用）。
   */
  clear(): void {
    this.entries.clear()
  }

  /**
   * 返回当前对话已缓存的文件数量。
   * @returns 内存中的条目数。
   */
  get size(): number {
    return this.entries.size
  }
}

/**
 * 进程级对话文件状态容器，按 `(projectId, sessionId)` 联合身份懒加载 `ReadFileState`。
 */
export class SessionReadFileStateStore {
  private readonly states = new Map<string, ReadFileState>()

  /**
   * 获取指定对话的 `ReadFileState`；尚不存在时才懒创建。
   * @param projectId 所属 Project UUID 或 `"default"`。
   * @param sessionId 对话身份。
   * @returns 该对话独享的内存 `ReadFileState`。
   */
  getOrCreate(projectId: string, sessionId: string): ReadFileState {
    const key = sessionStateKey(projectId, sessionId)
    let state = this.states.get(key)
    if (state === undefined) {
      state = new ReadFileState()
      this.states.set(key, state)
    }
    return state
  }

  /**
   * 仅查询已创建的 `ReadFileState`，不会触发懒创建。
   * @param projectId 所属 Project UUID 或 `"default"`。
   * @param sessionId 对话身份。
   * @returns 已创建的实例，或 `undefined`。
   */
  get(projectId: string, sessionId: string): ReadFileState | undefined {
    return this.states.get(sessionStateKey(projectId, sessionId))
  }

  /**
   * 检查指定对话是否已创建过 `ReadFileState`。
   * @param projectId 所属 Project UUID 或 `"default"`。
   * @param sessionId 对话身份。
   * @returns 已创建时返回 `true`。
   */
  has(projectId: string, sessionId: string): boolean {
    return this.states.has(sessionStateKey(projectId, sessionId))
  }

  /**
   * 释放指定对话的 `ReadFileState`。
   * @param projectId 所属 Project UUID 或 `"default"`。
   * @param sessionId 对话身份。
   * @returns 原本存在且已删除时返回 `true`。
   */
  delete(projectId: string, sessionId: string): boolean {
    return this.states.delete(sessionStateKey(projectId, sessionId))
  }

  /**
   * 清空全部对话的内存状态。
   */
  clear(): void {
    this.states.clear()
  }

  /**
   * 返回当前已懒创建状态的对话数。
   * @returns 已分配的对话条目数量。
   */
  get size(): number {
    return this.states.size
  }
}

/**
 * 构造不含拼接歧义的对话联合键。
 * @param projectId 所属 Project/default 分组。
 * @param sessionId 对话 ID。
 * @returns JSON 序列化的联合键。
 */
function sessionStateKey(projectId: string, sessionId: string): string {
  return JSON.stringify([projectId, sessionId])
}
