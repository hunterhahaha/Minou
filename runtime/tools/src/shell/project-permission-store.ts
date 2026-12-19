import { randomUUID } from "node:crypto"
import { lstatSync, realpathSync, renameSync, watch, type FSWatcher, type Stats } from "node:fs"
import { lstat, open, readFile, rename, unlink } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { commandRuleKey, diagnoseCommandPermissions, emptyCommandPermissions, formatJsonSyntaxError, parseCommandEntry,
  serializeCommandEntry, validateCommandPermissions,
  type ActiveExecutionScope, type CommandApprovalCandidate, type CommandPermissionRule, type ProjectCommandPermissionsDocument } from "./command-permissions.ts"

/** 读取项目配置时可向用户报告的错误。 */
export type ProjectCommandPermissionsErrorReason = "missing" | "not_file" | "read_error" | "invalid_json" | "invalid_schema"
/** 权限表不可用时，同目录备份文件的可用性状态。 */
export type ProjectCommandPermissionsBackupState = "valid" | "missing" | "invalid"
/** 用户在错误提示弹窗中主动发起的修复动作。 */
export type ProjectCommandPermissionsRepairAction = "restore_backup" | "create_default"

/** 跨进程发布的状态，不包含策略正文。 */
export interface ProjectCommandPermissionsStatusSummary {
  projectId: string
  status: "ready" | "invalid"
  filePath: string
  backupPath: string
  reason?: ProjectCommandPermissionsErrorReason
  message?: string
  /** JSON 语法错误片段或具体字段规则预览。 */
  detail?: string
  /** 仅在 status 为 invalid 时提供，用于决定是否提供「从备份恢复」操作。 */
  backupState?: ProjectCommandPermissionsBackupState
  /** 当 backupState 为 invalid 时的具体错因。 */
  backupError?: string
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
  const { projectId, status, filePath, backupPath, reason, message, detail, backupState, backupError, errorSignature } = state
  return {
    projectId, status, filePath, backupPath, reason, message,
    ...(detail !== undefined && { detail }),
    ...(backupState !== undefined && { backupState }),
    ...(backupError !== undefined && { backupError }),
    errorSignature,
  }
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
   * @param fresh 为真时串行重读磁盘，避免使用监视器防抖期间的旧规则。
   * @returns 首次读取期间共享同一个 Promise。
   * @throws Error 实例已释放或项目身份非法。
   */
  getOrLoad(projectId: string, fresh = false): Promise<ProjectCommandPermissionsState> {
    if (this.disposed) throw new Error("项目权限表已释放")
    if (!/^[a-zA-Z0-9_-]+$/.test(projectId)) throw new Error("项目身份无效")
    let entry = this.entries.get(projectId)
    if (entry?.pending && !fresh) return entry.pending
    if (entry && fresh) {
      const current = entry
      if (!current.watcher) this.attach(projectId, current)
      return this.enqueue(current, async () => {
        const loaded = await this.read(projectId)
        await this.publish(current, loaded)
        return loaded.state
      })
    }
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
    return this.updateDocument(projectId, checkAccess, document => {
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
    })
  }

  /**
   * 将审批快照并入项目中该 Server 的已批准定义。
   * @param projectId 当前项目身份。
   * @param serverId 当前 Server 身份。
   * @param entries 审批发起时冻结的一个或多个工具定义。
   * @param checkAccess 提交前重新核对审批调用与取消信号。
   * @returns 写盘状态；文件损坏或实例释放时降级为单次批准。
   * @throws Error 审批失效、定义数据非法或无法原子写入。
   */
  async upsertMcpApprovedTools(projectId: string, serverId: string,
    entries: ReadonlyArray<{ originalToolName: string; definitionHash: string }>,
    checkAccess: () => void = () => undefined): Promise<{ persisted: boolean; downgraded: boolean }> {
    return this.updateDocument(projectId, checkAccess, document => {
      const approved = document.mcp.approved
      const previous = Object.hasOwn(approved, serverId) ? approved[serverId] : {}
      Object.defineProperty(approved, serverId, { enumerable: true, configurable: true, writable: true,
        value: { ...previous, ...Object.fromEntries(entries.map(({ originalToolName, definitionHash }) => [originalToolName, definitionHash])) } })
    })
  }

  /**
   * 在项目写入队列中重读、校验和原子替换磁盘文件。
   * @param projectId 已校验的项目身份。
   * @param checkAccess 提交前的调用权限检查。
   * @param mutate 在一份独立文档中更新已批准条目。
   * @returns 实际替换状态与降级状态。
   * @throws Error 校验、权限或写盘失败。
   */
  private async updateDocument(projectId: string, checkAccess: () => void,
    mutate: (document: ProjectCommandPermissionsDocument) => void): Promise<{ persisted: boolean; downgraded: boolean }> {
    if (this.disposed) return { persisted: false, downgraded: true }
    await this.getOrLoad(projectId)
    const entry = this.entries.get(projectId)
    if (!entry || this.disposed) return { persisted: false, downgraded: true }
    return this.enqueue(entry, async () => {
      // An editor can save during the debounce window, so revalidate on disk.
      while (!this.disposed) {
        checkAccess()
        const latest = await this.read(projectId)
        await this.publish(entry, latest)
        if (this.disposed) break
        checkAccess()
        if (latest.state.status === "invalid") return { persisted: false, downgraded: true }
        const document = JSON.parse(latest.source!) as ProjectCommandPermissionsDocument
        const previous = encode(document)
        mutate(document)
        const source = encode(document)
        if (source === previous) return { persisted: false, downgraded: false }
        const updated = validateCommandPermissions(document)
        if (!updated) throw new TypeError("审批权限记录无效")
        const { filePath, backupPath } = latest.state
        const temp = this.tempPath(filePath)
        let created = false
        try {
          await this.writeTemporary(temp, source)
          created = true
          if (this.disposed) break
          checkAccess()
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
   * 响应用户在弹窗中显式发起的修复操作：从合法备份恢复，或在文件缺失时新建默认空白权限表。
   * @param projectId 目标项目身份。
   * @param action 修复动作：restore_backup 或 create_default。
   * @returns 修复并重新发布后的最新状态摘要。
   * @throws Error 实例已释放、当前状态不支持该修复动作、备份无效或文件写入失败。
   */
  async repair(projectId: string, action: ProjectCommandPermissionsRepairAction): Promise<ProjectCommandPermissionsStatusSummary> {
    if (this.disposed) throw new Error("项目权限表已释放")
    if (action !== "restore_backup" && action !== "create_default") throw new TypeError("权限表修复操作无效")
    await this.getOrLoad(projectId)
    const entry = this.entries.get(projectId)
    if (!entry || this.disposed) throw new Error("项目权限表已释放")
    return this.enqueue(entry, async () => {
      if (this.disposed) throw new Error("项目权限表已释放")
      const latest = await this.read(projectId)
      await this.publish(entry, latest)
      if (latest.state.status === "ready") return summarizeCommandPermissions(latest.state)
      const { filePath, backupPath, reason } = latest.state
      if (action === "create_default") {
        if (reason !== "missing") throw new Error("仅当权限表文件缺失时才可新建默认权限表")
        const document = emptyCommandPermissions()
        const source = encode(document)
        const validated = validateCommandPermissions(document)!
        try {
          await this.writeTemporary(filePath, source)
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "EEXIST") {
            const refreshed = await this.read(projectId)
            await this.publish(entry, refreshed)
            if (refreshed.state.status === "ready") return summarizeCommandPermissions(refreshed.state)
            throw new Error("权限表文件已存在，未覆盖现有文件")
          }
          throw error
        }
        const state: ProjectCommandPermissionsState = { projectId, filePath, backupPath, status: "ready", ...validated }
        await this.publish(entry, { state, source, fingerprint: fingerprint(lstatSync(filePath)) })
        return summarizeCommandPermissions(state)
      }
      if (reason !== "missing" && reason !== "invalid_json" && reason !== "invalid_schema") {
        throw new Error("当前权限表错误类型不支持从备份恢复")
      }
      const backup = await this.readBackup(backupPath)
      if (!backup.ok) throw new Error(backup.state === "missing" ? "未找到备份文件，无法恢复" : `备份文件无效，无法恢复：${backup.error}`)
      const temp = this.tempPath(filePath)
      let created = false
      try {
        await this.writeTemporary(temp, backup.source)
        created = true
        if (this.disposed) throw new Error("项目权限表已释放")
        renameSync(temp, filePath)
        created = false
        const state: ProjectCommandPermissionsState = { projectId, filePath, backupPath, status: "ready", document: backup.document, rules: backup.rules }
        await this.publish(entry, { state, source: backup.source, fingerprint: fingerprint(lstatSync(filePath)) })
        return summarizeCommandPermissions(state)
      } finally {
        if (created) await unlink(temp).catch(console.error)
      }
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

  /**
   * 检查同目录备份文件是否完整且符合 V1 权限表格式。
   * @param backupPath 备份文件绝对路径。
   * @returns 备份可用时的完整内容，或缺失/损坏状态及错因。
   */
  private async readBackup(backupPath: string): Promise<
    | { ok: true; state: "valid"; source: string; document: ProjectCommandPermissionsDocument; rules: CommandPermissionRule[]; stamp: string }
    | { ok: false; state: "missing" | "invalid"; error?: string; stamp?: string }
  > {
    let stamp: string | undefined
    let source: string
    try {
      const stat = await lstat(backupPath)
      stamp = fingerprint(stat)
      if (!stat.isFile()) return { ok: false, state: "invalid", error: "备份路径不是普通文件", stamp }
      source = await readFile(backupPath, "utf8")
    } catch (error) {
      return this.isMissing(error)
        ? { ok: false, state: "missing" }
        : { ok: false, state: "invalid", error: error instanceof Error ? error.message : "无法读取备份文件", stamp }
    }
    let parsed: unknown
    try { parsed = JSON.parse(source) }
    catch (error) { return { ok: false, state: "invalid", error: formatJsonSyntaxError(source, error).message, stamp } }
    const diagnosed = diagnoseCommandPermissions(parsed)
    if (!diagnosed.ok) return { ok: false, state: "invalid", error: diagnosed.message, stamp }
    return { ok: true, state: "valid", source, document: diagnosed.document, rules: diagnosed.rules, stamp }
  }

  private async read(projectId: string): Promise<Loaded> {
    const filePath = join(this.rootDir, "sessions", projectId, permissionFile)
    const backupPath = filePath + ".bak"
    const base = { projectId, filePath, backupPath }
    let stamp: string | undefined
    const invalid = async (reason: ProjectCommandPermissionsErrorReason, message: string, detail?: string): Promise<Loaded> => {
      const backup = await this.readBackup(backupPath)
      const backupState: ProjectCommandPermissionsBackupState = backup.state
      const backupError = backup.ok ? undefined : backup.error
      const backupStamp = backup.stamp ?? backupState
      return {
        state: {
          ...base, status: "invalid", reason, message,
          ...(detail !== undefined && { detail }),
          backupState,
          ...(backupError !== undefined && { backupError }),
          errorSignature: [reason, stamp ?? message, backupState, backupStamp].join(":"),
        },
        fingerprint: stamp,
      }
    }
    let source: string
    try {
      const stat = await lstat(filePath)
      stamp = fingerprint(stat)
      if (!stat.isFile()) return await invalid("not_file", "权限表路径不是普通文件")
      source = await readFile(filePath, "utf8")
    } catch (error) {
      return this.isMissing(error)
        ? await invalid("missing", "找不到 permissions.json")
        : await invalid("read_error", error instanceof Error ? error.message : "读取权限表失败")
    }
    let parsed: unknown
    try { parsed = JSON.parse(source) }
    catch (error) {
      const syntax = formatJsonSyntaxError(source, error)
      return await invalid("invalid_json", syntax.message, syntax.detail)
    }
    const diagnosed = diagnoseCommandPermissions(parsed)
    if (!diagnosed.ok) return await invalid("invalid_schema", diagnosed.message, diagnosed.detail)
    return { state: { ...base, status: "ready", document: diagnosed.document, rules: diagnosed.rules }, source, fingerprint: stamp }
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
        const normalized = name ? (process.platform === "win32" ? name.toLowerCase() : name) : undefined
        if (!normalized || normalized === permissionFile ||
            (normalized === permissionFile + ".bak" && entry.loaded?.state.status === "invalid")) {
          this.schedule(projectId, entry)
        }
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
