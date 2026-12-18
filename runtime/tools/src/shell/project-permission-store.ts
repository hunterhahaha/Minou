import { randomUUID } from "node:crypto"
import { lstatSync, realpathSync, renameSync, watch, type FSWatcher, type Stats } from "node:fs"
import { lstat, open, readFile, rename, unlink } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { commandRuleKey, parseCommandEntry, serializeCommandEntry, validateCommandPermissions,
  type ActiveExecutionScope, type CommandApprovalCandidate, type CommandPermissionRule, type ProjectCommandPermissionsDocument } from "./command-permissions.ts"

/** 读取项目配置时可向用户报告的错误。 */
export type ProjectCommandPermissionsErrorReason = "missing" | "not_file" | "read_error" | "invalid_json" | "invalid_schema"

/** 跨进程发布的状态，不包含策略正文。 */
export interface ProjectCommandPermissionsStatusSummary {
  projectId: string
  status: "ready" | "invalid"
  filePath: string
  backupPath: string
  reason?: ProjectCommandPermissionsErrorReason
  message?: string
  /** 可区分内容不同但错误类型相同的编辑。 */
  errorSignature?: string
}

/** 内存中的完整已校验策略或失败状态。 */
export type ProjectCommandPermissionsState = ProjectCommandPermissionsStatusSummary & (
  { status: "ready"; document: ProjectCommandPermissionsDocument; rules: readonly CommandPermissionRule[] } |
  { status: "invalid"; reason: ProjectCommandPermissionsErrorReason; message: string }
)

type Loaded = { state: ProjectCommandPermissionsState; fingerprint?: string; source?: string }
type Entry = {
  loaded?: Loaded
  pending?: Promise<ProjectCommandPermissionsState>
  tail: Promise<unknown>
  watcher?: FSWatcher
  timer?: ReturnType<typeof setTimeout>
  watcherFailed?: boolean
}

const permissionFile = "permissions.json"
const fingerprint = (stat: Stats) => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":")
const encode = (document: ProjectCommandPermissionsDocument) => JSON.stringify(document, null, 2) + "\n"

/**
 * 提取状态通知允许跨进程公开的字段。
 * @param state 当前项目内存快照。
 * @returns 可序列化的状态摘要。
 */
export function summarizeCommandPermissions(state: ProjectCommandPermissionsState): ProjectCommandPermissionsStatusSummary {
  const { projectId, status, filePath, backupPath, reason, message, errorSignature } = state
  return { projectId, status, filePath, backupPath, reason, message, errorSignature }
}

/** 主进程共享的项目策略缓存，按项目串行处理编辑与写回。 */
export class ProjectCommandPermissionStore {
  private readonly entries = new Map<string, Entry>()
  private readonly listeners = new Set<(status: ProjectCommandPermissionsStatusSummary) => void>()
  private disposed = false
  private readonly rootDir: string

  /** @param rootDir 启动初始化后的应用配置根目录。 */
  constructor(rootDir: string) {
    this.rootDir = rootDir
  }

  /**
   * 首次读取并监视项目权限表，随后返回内存快照。
   * @param projectId 已由宿主确认的项目分组身份。
   * @returns 首次读取期间共享同一个 Promise。
   * @throws Error 实例已释放或项目身份非法。
   */
  getOrLoad(projectId: string): Promise<ProjectCommandPermissionsState> {
    if (this.disposed) throw new Error("项目权限表已释放")
    if (!/^[a-zA-Z0-9_-]+$/.test(projectId)) throw new Error("项目身份无效")
    let entry = this.entries.get(projectId)
    if (entry?.pending) return entry.pending
    if (entry?.loaded) {
      if (!entry.watcher) this.attach(projectId, entry)
      if (entry.watcher && entry.watcherFailed) {
        entry.watcherFailed = false
        this.schedule(projectId, entry)
      }
      return Promise.resolve(entry.loaded.state)
    }
    entry = { tail: Promise.resolve() }
    this.entries.set(projectId, entry)
    const current = entry
    this.attach(projectId, entry)
    entry.pending = this.enqueue(entry, async () => {
      const loaded = await this.read(projectId)
      await this.publish(current, loaded)
      return loaded.state
    }).finally(() => { current.pending = undefined })
    return entry.pending
  }

  /**
   * 合并用户已选定的规则并原子替换合法配置。
   * @param projectId 已加载的项目身份。
   * @param scope 本次启动的实际沙箱作用域。
   * @param candidates 原审批事件展示的候选规则。
   * @param checkAccess 提交前再次核对会话状态及取消信号。
   * @returns 是否写入文件，及是否因当前配置无效而降级。
   * @throws Error 会话权限变化、规则无效或文件写入失败。
   */
  async appendAllowRules(projectId: string, scope: ActiveExecutionScope, candidates: readonly CommandApprovalCandidate[],
    checkAccess: () => void = () => undefined): Promise<{ persisted: boolean; downgraded: boolean }> {
    await this.getOrLoad(projectId)
    const entry = this.entries.get(projectId)
    if (!entry || this.disposed) return { persisted: false, downgraded: true }
    return this.enqueue(entry, async () => {
      // An editor can save during the debounce window, so revalidate on disk.
      while (!this.disposed) {
        checkAccess()
        const latest = await this.read(projectId)
        await this.publish(entry, latest)
        checkAccess()
        if (latest.state.status === "invalid") return { persisted: false, downgraded: true }
        const document = structuredClone(latest.state.document)
        for (const candidate of candidates) {
          const canonical = serializeCommandEntry(candidate.shell, candidate.pattern)
          const rule = parseCommandEntry(canonical, candidate.matchType)
          if (!rule) throw new TypeError("命令审批规则无效")
          const bucket = document.allow[scope][candidate.matchType]
          const key = commandRuleKey(rule)
          if (!bucket.some(value => {
            const previous = parseCommandEntry(value, candidate.matchType)
            return previous && commandRuleKey(previous) === key
          })) bucket.push(canonical)
        }
        if (encode(document) === encode(latest.state.document)) return { persisted: false, downgraded: false }
        const updated = validateCommandPermissions(document)!
        const { filePath, backupPath } = latest.state
        const source = encode(document)
        const temp = this.tempPath(filePath)
        let created = false
        try {
          await this.writeTemporary(temp, source)
          created = true
          checkAccess()
          if (this.disposed) break
          let current: Stats
          try { current = lstatSync(filePath) }
          catch (error) { if (this.isMissing(error)) continue; throw error }
          if (fingerprint(current) !== latest.fingerprint) continue
          renameSync(temp, filePath)
          created = false
          await this.publish(entry, { state: { projectId, filePath, backupPath, status: "ready", ...updated },
            source, fingerprint: fingerprint(lstatSync(filePath)) })
          return { persisted: true, downgraded: false }
        } finally {
          if (created) await unlink(temp).catch(console.error)
        }
      }
      return { persisted: false, downgraded: true }
    })
  }

  /**
   * 订阅项目状态摘要的变化。
   * @param listener 接收状态摘要的宿主回调。
   * @returns 移除该回调的函数。
   */
  subscribe(listener: (status: ProjectCommandPermissionsStatusSummary) => void): () => void {
    if (!this.disposed) this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** 释放监听器、定时器和项目快照，阻止新操作。 */
  dispose(): void {
    this.disposed = true
    for (const entry of this.entries.values()) {
      entry.watcher?.close()
      clearTimeout(entry.timer)
    }
    this.entries.clear()
    this.listeners.clear()
  }

  private enqueue<T>(entry: Entry, operation: () => Promise<T>): Promise<T> {
    const next = entry.tail.then(operation)
    entry.tail = next.catch(() => undefined)
    return next
  }

  private isMissing(error: unknown): boolean {
    return error instanceof Error && "code" in error && error.code === "ENOENT"
  }

  private async read(projectId: string): Promise<Loaded> {
    const filePath = join(this.rootDir, "sessions", projectId, permissionFile)
    const base = { projectId, filePath, backupPath: filePath + ".bak" }
    let stamp: string | undefined
    const invalid = (reason: ProjectCommandPermissionsErrorReason, message: string): Loaded => ({
      state: { ...base, status: "invalid", reason, message, errorSignature: reason + ":" + (stamp ?? message) },
      fingerprint: stamp,
    })
    let source: string
    try {
      const stat = await lstat(filePath)
      stamp = fingerprint(stat)
      if (!stat.isFile()) return invalid("not_file", "权限表路径不是普通文件")
      source = await readFile(filePath, "utf8")
    } catch (error) {
      return this.isMissing(error) ? invalid("missing", "找不到 permissions.json")
        : invalid("read_error", error instanceof Error ? error.message : "读取权限表失败")
    }
    let parsed: unknown
    try { parsed = JSON.parse(source) }
    catch { return invalid("invalid_json", "权限表包含无效的 JSON") }
    const validated = validateCommandPermissions(parsed)
    if (!validated) return invalid("invalid_schema", "权限表字段或命令规则不符合 V1 格式")
    return { state: { ...base, status: "ready", ...validated }, source, fingerprint: stamp }
  }

  private async publish(entry: Entry, loaded: Loaded): Promise<void> {
    if (this.disposed || (entry.loaded && entry.loaded.fingerprint === loaded.fingerprint &&
        entry.loaded.source === loaded.source && entry.loaded.state.status === loaded.state.status &&
        entry.loaded.state.errorSignature === loaded.state.errorSignature)) return
    const previous = entry.loaded?.state
    entry.loaded = loaded
    if (loaded.state.status === "ready" && loaded.source !== undefined) {
      await this.backup(loaded.state.backupPath, loaded.source).catch(console.error)
    }
    if (this.disposed || (previous?.status === loaded.state.status && previous.errorSignature === loaded.state.errorSignature)) return
    const summary = summarizeCommandPermissions(loaded.state)
    for (const listener of this.listeners) {
      try { listener(summary) } catch (error) { console.error(error) }
    }
  }

  private tempPath(path: string): string {
    return join(dirname(path), "." + basename(path) + "." + randomUUID() + ".tmp")
  }

  /**
   * 独占创建暂存文件。写入或关闭失败时清理已创建的文件。
   * @param path 同目录随机暂存路径。
   * @param source 已校验的权限表文本。
   * @throws Error 无法创建、写入或关闭暂存文件。
   */
  private async writeTemporary(path: string, source: string): Promise<void> {
    const handle = await open(path, "wx")
    try {
      try { await handle.writeFile(source, "utf8") }
      finally { await handle.close() }
    } catch (error) {
      await unlink(path).catch(console.error)
      throw error
    }
  }

  private async backup(path: string, source: string): Promise<void> {
    if (this.disposed) return
    const temp = this.tempPath(path)
    await this.writeTemporary(temp, source)
    try {
      if (!this.disposed) await rename(temp, path)
    } finally {
      await unlink(temp).catch(error => { if (!this.isMissing(error)) console.error(error) })
    }
  }

  private schedule(projectId: string, entry: Entry): void {
    clearTimeout(entry.timer)
    if (this.disposed) return
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      if (!this.disposed) void this.enqueue(entry, async () => {
        if (!this.disposed) await this.publish(entry, await this.read(projectId))
      }).catch(console.error)
    }, 200)
  }

  private attach(projectId: string, entry: Entry): void {
    try {
      // Windows change notifications can use long names even when TEMP uses an 8.3 path.
      const directory = realpathSync.native(join(this.rootDir, "sessions", projectId))
      const watcher = watch(directory, { persistent: false }, (_event, name) => {
        if (!name || (process.platform === "win32" ? name.toLowerCase() : name) === permissionFile) this.schedule(projectId, entry)
      })
      entry.watcher = watcher
      watcher.on("error", error => {
        console.error(error)
        watcher.close()
        entry.watcher = undefined
        entry.watcherFailed = true
      })
    } catch (error) {
      console.error(error)
      entry.watcherFailed = true
    }
  }
}
