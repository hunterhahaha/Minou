/**
 * 项目级记忆存储：初始化、基线读取、会话级乐观并发守卫、原子写盘与后台归档。
 */
import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path"
import { requireProjectId } from "../../session/src/project-id.ts"
import {
  extractMemoryIndexFilenames,
  isValidLeafFilename,
  parseMemoryIndexStrict,
  tryExtractMemoryIndexFilenames,
  validateMemoryLeaf,
} from "./format.ts"
import { memoryPathKey, resolveMemoryCanonicalPath, withMemoryReadLock, withMemoryWriteLock } from "./lock.ts"
import {
  DEFAULT_ORPHAN_ARCHIVE_GRACE_MS,
  INITIAL_MEMORY_INDEX,
  MAX_MEMORY_INDEX_ENTRIES,
  MEMORY_ARCHIVE_DIR,
  MEMORY_INDEX_FILE,
  memoryError,
  type MemoryArchiveResult,
  type MemoryBaseline,
} from "./types.ts"

const DISALLOWED_CONTROL_CHAR = /[\x00-\x08\x0b\x0e-\x1f\x7f]/
const WIN_RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"])

/** 写入或编辑 `memory/` 目录文件的请求参数。 */
export interface MemoryWriteOrEditInput {
  /** 文件工具操作类型。 */
  operation: "write" | "edit"
  /** 已通过 `canonicalPath` 解析的目标文件绝对路径。 */
  canonicalTarget: string
  /** 已通过 `canonicalPath` 解析的项目 `memory/` 目录绝对路径。 */
  canonicalMemoryDir: string
  /** 当前会话的版本与本轮变更追踪器。 */
  tracker: MemorySessionTracker
  /** `write` 操作提供的完整 UTF-8 内容。 */
  content?: string
  /** `edit` 操作提供的精确原文片段。 */
  oldText?: string
  /** `edit` 操作提供的替换文本。 */
  newText?: string
  /** 本次工具调用取消信号。 */
  signal?: AbortSignal
}

/** 写入或编辑 `memory/` 目录文件成功后的结果。 */
export interface MemoryWriteOrEditOutput {
  /** 目标是新建还是覆写。 */
  operation: "created" | "overwritten"
  /** 最终写入的 UTF-8 字节数。 */
  bytesWritten: number
  /** 写锁内落盘后从文件系统读取的最新 `mtimeMs`。 */
  mtimeMs: number
  /** edit 实际变更时在写锁内取得的前后文本。 */
  change?: { before: string; after: string }
}

/**
 * 追踪单个会话对 `memory/` 文件的已读版本（乐观并发校验）与本轮 `MEMORY.md` 改动。
 */
export class MemorySessionTracker {
  private readonly seenHashes = new Map<string, string>()
  private turnIndexModified = false
  private readonly turnRemovedLeaves = new Set<string>()

  /**
   * 记录当前会话已观测到的文件版本摘要（通常在读取或同步基线后调用）。
   *
   * @param canonicalFilePath 规范化的文件绝对路径。
   * @param contentOrHash 文件完整 UTF-8 文本，或预计算的 SHA-256 十六进制摘要。
   * @param isHash 为 true 时表示第二个参数已经是 SHA-256 摘要。
   */
  recordSeen(canonicalFilePath: string, contentOrHash: string, isHash = false): void {
    const hash = isHash ? contentOrHash : sha256Text(contentOrHash)
    this.seenHashes.set(memoryPathKey(canonicalFilePath), hash)
  }

  /**
   * 判断当前会话是否已记录过该文件的版本摘要。
   *
   * @param canonicalFilePath 规范化的文件绝对路径。
   * @returns 已记录时返回 true。
   */
  hasSeen(canonicalFilePath: string): boolean {
    return this.seenHashes.has(memoryPathKey(canonicalFilePath))
  }

  /**
   * 读取当前会话为指定文件记录的最近一次版本摘要。
   *
   * @param canonicalFilePath 规范化的文件绝对路径。
   * @returns SHA-256 十六进制摘要；未读取过时返回 `undefined`。
   */
  getSeenHash(canonicalFilePath: string): string | undefined {
    return this.seenHashes.get(memoryPathKey(canonicalFilePath))
  }

  /**
   * 标记本轮修改过 `MEMORY.md`，并记录被移出索引的叶子文件名以便 Turn 结束后优先归档。
   *
   * @param removedLeaves 本次修改从 `MEMORY.md` 移除的叶子文件名。
   */
  recordIndexEdit(removedLeaves: Iterable<string>): void {
    this.turnIndexModified = true
    for (const leaf of removedLeaves) {
      this.turnRemovedLeaves.add(leaf)
    }
  }

  /**
   * 读取并重置本轮 `MEMORY.md` 修改状态。
   *
   * @returns 本轮是否改写过 `MEMORY.md` 及显式移除的叶子列表。
   */
  consumeTurnIndexChanges(): { indexModified: boolean; removedLeaves: string[] } {
    const result = {
      indexModified: this.turnIndexModified,
      removedLeaves: [...this.turnRemovedLeaves],
    }
    this.turnIndexModified = false
    this.turnRemovedLeaves.clear()
    return result
  }
}

/**
 * 计算指定项目或 `default` 分组的 `memory/` 目录绝对路径。
 *
 * @param rootDirectory `.minou` 根目录绝对路径。
 * @param projectId 已校验的 Project UUID 或 `"default"`。
 * @returns `sessions/<projectId>/memory` 绝对路径。
 * @throws TypeError 当 `projectId` 无效或根目录非绝对路径时抛出。
 */
export function memoryDirectoryForProject(rootDirectory: string, projectId: string): string {
  if (!isAbsolute(rootDirectory)) {
    throw memoryError("MEMORY_ROOT_INVALID", `Memory 根目录必须是绝对路径：${rootDirectory}`)
  }
  return join(rootDirectory, "sessions", requireProjectId(projectId), "memory")
}

/**
 * 幂等初始化项目目录下的 `memory/` 文件夹与默认 `MEMORY.md` 索引文件。
 *
 * 已有 `MEMORY.md` 时保留原内容；若目标路径已存在但不是对应类型（目录/普通文件），抛出异常。
 * @param projectDirectory `sessions/<projectId>` 项目目录绝对路径。
 * @throws Error 路径不是绝对路径、类型不符或文件系统创建失败时抛出。
 */
export async function initializeMemoryDirectory(projectDirectory: string): Promise<void> {
  if (!isAbsolute(projectDirectory)) {
    throw memoryError("MEMORY_ROOT_INVALID", `Project 目录必须是绝对路径：${projectDirectory}`)
  }
  const memoryDir = join(projectDirectory, "memory")
  await mkdir(memoryDir, { recursive: true })
  const dirStat = await lstat(memoryDir)
  if (!dirStat.isDirectory()) {
    throw memoryError("MEMORY_DIR_INVALID", `记忆目录路径不是普通目录：${memoryDir}`)
  }
  const indexPath = join(memoryDir, MEMORY_INDEX_FILE)
  try {
    await writeFile(indexPath, INITIAL_MEMORY_INDEX, { encoding: "utf8", flag: "wx" })
  } catch (error) {
    if (!isNodeError(error) || error.code !== "EEXIST") {
      throw memoryError("MEMORY_INIT_FAILED", `无法创建记忆索引文件：${indexPath}`, error)
    }
  }
  if (!(await lstat(indexPath)).isFile()) {
    throw memoryError("MEMORY_FILE_INVALID", `记忆索引路径不是普通文件：${indexPath}`)
  }
}

/**
 * 在共享读锁内读取指定记忆目录的 `MEMORY.md` 基线原文与哈希。
 *
 * 目录或 `MEMORY.md` 缺失时返回空字符串基线；不校验索引格式，防止人工编辑导致会话无法启动。
 * @param memoryDirectory 项目 `memory/` 目录绝对路径。
 * @param signal 可选取消信号。
 * @returns 路径、SHA-256 哈希和原文。
 * @throws Error 当目录/文件不是合法类型或读取失败时抛出。
 */
export async function readMemoryBaseline(memoryDirectory: string, signal?: AbortSignal): Promise<MemoryBaseline> {
  if (!isAbsolute(memoryDirectory)) {
    throw memoryError("MEMORY_INVALID_PATH", `记忆目录必须是绝对路径：${memoryDirectory}`)
  }
  const indexPath = join(memoryDirectory, MEMORY_INDEX_FILE)
  const dirStat = await lstatSafe(memoryDirectory)
  if (dirStat === undefined) {
    return { path: indexPath, content: "", hash: sha256Text("") }
  }
  if (!dirStat.isDirectory()) {
    throw memoryError("MEMORY_DIR_INVALID", `记忆目录不是普通目录：${memoryDirectory}`)
  }

  return withMemoryReadLock(memoryDirectory, async () => {
    const fileStat = await lstatSafe(indexPath)
    if (fileStat === undefined) {
      return { path: indexPath, content: "", hash: sha256Text("") }
    }
    if (!fileStat.isFile()) {
      throw memoryError("MEMORY_FILE_INVALID", `MEMORY.md 不是普通文件：${indexPath}`)
    }
    const content = await readFile(indexPath, { encoding: "utf8", signal })
    return { path: indexPath, content, hash: sha256Text(content) }
  }, signal)
}

/**
 * 在写锁与并发守卫下原子写入或编辑 `memory/` 目录内的 `MEMORY.md` 或叶子文件。
 *
 * 对 `MEMORY.md` 强制仅允许 `edit`（文件非空时拒绝 `write`）、校验索引格式、200 条上限与叶子存在性；
 * 对叶子文件校验单级命名、YAML frontmatter 和非空正文。所有修改均在修改前核对会话已知哈希。
 * @param input 操作类型、规范路径、会话追踪器及新内容或替换文本。
 * @returns 文件操作类型、UTF-8 字节数、修改时间以及 edit 的实际内容变更。
 * @throws Error 路径越界、只读违规、并发冲突、格式错误、上限超限或 I/O 失败时抛出带稳定错误码的异常。
 */
export async function writeOrEditMemoryFile(input: MemoryWriteOrEditInput): Promise<MemoryWriteOrEditOutput> {
  const { operation, canonicalTarget, canonicalMemoryDir, tracker, content, oldText, newText, signal } = input
  const rel = relative(canonicalMemoryDir, canonicalTarget)
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw memoryError("MEMORY_INVALID_PATH", `目标路径不在项目记忆目录内：${canonicalTarget}`)
  }
  const segments = rel.split(/[/\\]/)
  if (segments[0].toLowerCase() === MEMORY_ARCHIVE_DIR.toLowerCase()) {
    throw memoryError("MEMORY_ARCHIVE_FORBIDDEN", "归档目录 _archive 只读，不允许写入或修改。")
  }
  if (segments.length !== 1) {
    throw memoryError("MEMORY_INVALID_PATH", `记忆目录仅支持平铺的单级 .md 文件，不允许子目录：${rel}`)
  }
  const filename = segments[0]

  return withMemoryWriteLock(canonicalMemoryDir, async (lockedDir) => {
    const dirInfo = await lstatSafe(lockedDir)
    if (dirInfo === undefined) {
      await mkdir(lockedDir, { recursive: true })
    } else if (!dirInfo.isDirectory()) {
      throw memoryError("MEMORY_DIR_INVALID", `记忆目录不是普通目录：${lockedDir}`)
    }

    if (filename.toLowerCase() === MEMORY_INDEX_FILE.toLowerCase()) {
      if (filename !== MEMORY_INDEX_FILE) {
        throw memoryError("MEMORY_INVALID_FILENAME", `索引文件名必须为精确的 ${MEMORY_INDEX_FILE}，收到：${filename}`)
      }
      return writeOrEditIndexFile({ operation, targetPath: canonicalTarget, lockedDir, tracker, content, oldText, newText })
    }

    if (!isValidLeafFilename(filename)) {
      throw memoryError(
        "MEMORY_INVALID_FILENAME",
        `记忆叶子文件名无效（必须以 .md 结尾，不能以 . 或 _ 开头，且不能为 MEMORY.md）：${filename}`,
      )
    }
    return writeOrEditLeafFile({ operation, targetPath: canonicalTarget, tracker, content, oldText, newText })
  }, { signal })
}

/**
 * 扫描并归档不再被 `MEMORY.md` 引用的旧叶子文件到 `memory/_archive/`。
 *
 * `explicitlyRemoved` 中的文件立即归档；其余未引用叶子需超过 `graceMs` 宽限期（默认 60 秒）才归档，
 * 避免误移其他并发会话刚写完第一步、尚未更新索引的新叶子。若 `MEMORY.md` 缺失或结构受损则跳过归档。
 * @param memoryDirectory 项目 `memory/` 目录绝对路径。
 * @param explicitlyRemoved 本轮被当前会话从 `MEMORY.md` 显式移除的叶子文件名。
 * @param options 宽限期、时钟函数和取消信号。
 * @returns 本次成功归档的叶子列表。
 */
export async function archiveUnreferencedLeaves(
  memoryDirectory: string,
  explicitlyRemoved: readonly string[],
  options: { graceMs?: number; now?: () => number; signal?: AbortSignal } = {},
): Promise<MemoryArchiveResult> {
  const { graceMs = DEFAULT_ORPHAN_ARCHIVE_GRACE_MS, now = () => Date.now(), signal } = options
  const dirInfo = await lstatSafe(memoryDirectory)
  if (dirInfo === undefined || !dirInfo.isDirectory()) return { archived: [] }

  return withMemoryWriteLock(memoryDirectory, async (lockedDir) => {
    const indexPath = join(lockedDir, MEMORY_INDEX_FILE)
    const indexInfo = await lstatSafe(indexPath)
    if (indexInfo === undefined || !indexInfo.isFile()) return { archived: [] }

    let indexText: string
    try {
      indexText = decodeStrictUtf8(await readFile(indexPath))
    } catch {
      return { archived: [] }
    }
    const referenced = tryExtractMemoryIndexFilenames(indexText)
    if (referenced === undefined) return { archived: [] }

    const referencedKeys = new Set([...referenced].map(leafComparisonKey))
    const explicitKeys = new Set(explicitlyRemoved.map(leafComparisonKey))
    const entries = await readdir(lockedDir, { withFileTypes: true })
    const candidates: string[] = []
    const currentMs = now()

    for (const entry of entries) {
      if (!entry.isFile()) continue
      if (!isValidLeafFilename(entry.name)) continue
      const key = leafComparisonKey(entry.name)
      if (referencedKeys.has(key)) continue

      if (explicitKeys.has(key)) {
        candidates.push(entry.name)
        continue
      }
      const statInfo = await lstatSafe(join(lockedDir, entry.name))
      if (statInfo !== undefined && currentMs - statInfo.mtimeMs >= graceMs) {
        candidates.push(entry.name)
      }
    }

    if (candidates.length === 0) return { archived: [] }
    const archiveDir = join(lockedDir, MEMORY_ARCHIVE_DIR)
    await mkdir(archiveDir, { recursive: true })
    const archiveStat = await lstat(archiveDir)
    if (!archiveStat.isDirectory()) {
      throw memoryError("MEMORY_ARCHIVE_INVALID", `归档目录不是普通目录：${archiveDir}`)
    }

    const archived: Array<{ filename: string; archivedPath: string }> = []
    for (const filename of candidates) {
      const sourcePath = join(lockedDir, filename)
      const destinationPath = await resolveArchiveDestination(archiveDir, filename, now())
      await renameWithRetry(sourcePath, destinationPath)
      archived.push({ filename, archivedPath: destinationPath })
    }
    return { archived }
  }, { signal })
}

/**
 * 读取指定普通文件的原始字节并计算 SHA-256 摘要，供文件工具记录当前已读版本。
 *
 * @param targetPath 规范化的绝对文件路径。
 * @returns 文件字节内容的 SHA-256 十六进制摘要。
 */
export async function readMemoryFileHash(targetPath: string): Promise<string> {
  const info = await lstat(targetPath)
  if (!info.isFile()) {
    throw memoryError("INVALID_FILE_TYPE", `目标不是普通文件：${targetPath}`)
  }
  return sha256Buffer(await readFile(targetPath))
}

/**
 * 在共享读锁内读取指定记忆文件的 SHA-256 摘要与磁盘 `mtimeMs`，供运行时同步 `ReadFileState`。
 *
 * 目录或目标文件不存在时返回 `undefined`；若目标存在但不是普通文件，抛出 `INVALID_FILE_TYPE`。
 * @param memoryDirectory 项目 `memory/` 目录绝对路径。
 * @param targetPath 规范化的目标记忆文件绝对路径。
 * @param signal 可选取消信号。
 * @returns 文件哈希与 `mtimeMs`；缺失时为 `undefined`。
 * @throws Error 路径非法、类型不符、读取失败或取消时抛出。
 */
export async function readMemoryFileSnapshot(
  memoryDirectory: string,
  targetPath: string,
  signal?: AbortSignal,
): Promise<{ hash: string; mtimeMs: number } | undefined> {
  const dirStat = await lstatSafe(memoryDirectory)
  if (dirStat === undefined) return undefined
  if (!dirStat.isDirectory()) {
    throw memoryError("MEMORY_DIR_INVALID", `记忆目录不是普通目录：${memoryDirectory}`)
  }
  return withMemoryReadLock(memoryDirectory, async () => {
    const fileStat = await lstatSafe(targetPath)
    if (fileStat === undefined) return undefined
    if (!fileStat.isFile()) {
      throw memoryError("INVALID_FILE_TYPE", `目标不是普通文件：${targetPath}`)
    }
    const content = await readFile(targetPath, { signal })
    return { hash: sha256Buffer(content), mtimeMs: fileStat.mtimeMs }
  }, signal)
}

/**
 * 以临时文件 + 原子重命名的方式写入 UTF-8 文本文件。
 *
 * @param targetPath 目标文件绝对路径。
 * @param text 要写入的 UTF-8 文本。
 * @returns 实际写入的 UTF-8 字节数。
 */
export async function atomicWriteMemoryFile(targetPath: string, text: string): Promise<number> {
  const buffer = Buffer.from(text, "utf8")
  const tempPath = join(dirname(targetPath), `.${basename(targetPath)}.${randomUUID()}.tmp`)
  try {
    await writeFile(tempPath, buffer, { flag: "wx" })
    await renameWithRetry(tempPath, targetPath)
    return buffer.length
  } finally {
    await unlink(tempPath).catch(() => undefined)
  }
}

/**
 * 执行 `MEMORY.md` 的写入/编辑守卫（写锁内部调用）。
 *
 * @param params 已获取目录写锁的参数集合。
 * @returns 成功状态与字节数。
 */
async function writeOrEditIndexFile(params: {
  operation: "write" | "edit"
  targetPath: string
  lockedDir: string
  tracker: MemorySessionTracker
  content?: string
  oldText?: string
  newText?: string
}): Promise<MemoryWriteOrEditOutput> {
  const { operation, targetPath, lockedDir, tracker, content, oldText, newText } = params
  const existing = await readOptionalUtf8File(targetPath)

  const seenHash = tracker.getSeenHash(targetPath)
  if (existing !== null) {
    if (seenHash !== existing.hash) {
      throw memoryError(
        "MEMORY_CONFLICT",
        "MEMORY.md 已被其他对话更新或尚未同步最新版本，请先使用 read 读取最新 MEMORY.md 并合并后再修改。",
      )
    }
    if (operation === "write" && existing.text.trim().length > 0) {
      throw memoryError(
        "MEMORY_INDEX_EDIT_ONLY",
        "MEMORY.md 非空时只能使用 edit 进行局部修改，禁止使用 write 整文件覆盖。",
      )
    }
  } else if (seenHash !== undefined && seenHash !== sha256Text("")) {
    throw memoryError(
      "MEMORY_CONFLICT",
      "MEMORY.md 已被其他对话删除，请先检查记忆目录状态。",
    )
  }

  let afterText: string
  if (operation === "write") {
    if (typeof content !== "string") throw memoryError("INVALID_TOOL_ARGUMENTS", "content must be a string.")
    afterText = content
  } else {
    if (existing === null) {
      const missing = new Error(`目标文件不存在：${targetPath}`)
      Object.assign(missing, { code: "ENOENT" })
      throw missing
    }
    if (typeof oldText !== "string" || oldText.length === 0 || typeof newText !== "string") {
      throw memoryError("INVALID_TOOL_ARGUMENTS", "oldText must be a nonempty string and newText must be a string.")
    }
    afterText = applyUniqueEdit(existing.text, oldText, newText)
  }

  const afterEntries = parseMemoryIndexStrict(afterText)
  const beforeRefs = existing === null ? new Set<string>() : extractMemoryIndexFilenames(existing.text)
  if (afterEntries.length > MAX_MEMORY_INDEX_ENTRIES) {
    const isShrinkingOverLimit = beforeRefs.size > MAX_MEMORY_INDEX_ENTRIES && afterEntries.length < beforeRefs.size
    if (!isShrinkingOverLimit) {
      throw memoryError(
        "MEMORY_INDEX_LIMIT_EXCEEDED",
        `MEMORY.md 索引数量已达到或超过上限（${MAX_MEMORY_INDEX_ENTRIES} 条），请先整理、合并相关记忆叶子文件并精简索引后再添加新条目。`,
      )
    }
  }

  const diskNames = new Set(
    (await readdir(lockedDir, { withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name),
  )
  const beforeRefKeys = new Set([...beforeRefs].map(leafComparisonKey))
  for (const entry of afterEntries) {
    if (!diskNames.has(entry.filename)) {
      throw memoryError(
        "MEMORY_LEAF_MISSING",
        `MEMORY.md 引用的叶子文件不存在（请先创建或写入该叶子文件再更新索引）：${entry.filename}`,
      )
    }
    const leafPath = join(lockedDir, entry.filename)
    const leafInfo = await lstatSafe(leafPath)
    if (leafInfo === undefined || !leafInfo.isFile()) {
      throw memoryError("MEMORY_LEAF_MISSING", `MEMORY.md 引用的目标不是普通文件：${entry.filename}`)
    }
    if (!beforeRefKeys.has(leafComparisonKey(entry.filename))) {
      const leafData = await readOptionalUtf8File(leafPath)
      if (leafData === null) {
        throw memoryError("MEMORY_LEAF_MISSING", `MEMORY.md 引用的叶子文件不可读：${entry.filename}`)
      }
      validateMemoryLeaf(leafData.text)
    }
  }

  const bytesWritten = await atomicWriteMemoryFile(targetPath, afterText)
  const writtenStat = await lstat(targetPath)
  tracker.recordSeen(targetPath, afterText)
  const afterRefKeys = new Set(afterEntries.map((entry) => leafComparisonKey(entry.filename)))
  const removed = [...beforeRefs].filter((filename) => !afterRefKeys.has(leafComparisonKey(filename)))
  tracker.recordIndexEdit(removed)

  return {
    operation: existing === null ? "created" : "overwritten",
    bytesWritten,
    mtimeMs: writtenStat.mtimeMs,
    ...(operation === "edit" && existing !== null && existing.text !== afterText
      ? { change: { before: existing.text, after: afterText } } : {}),
  }
}

/**
 * 执行叶子记忆文件的写入/编辑守卫（写锁内部调用）。
 *
 * @param params 已获取目录写锁的参数集合。
 * @returns 成功状态与字节数。
 */
async function writeOrEditLeafFile(params: {
  operation: "write" | "edit"
  targetPath: string
  tracker: MemorySessionTracker
  content?: string
  oldText?: string
  newText?: string
}): Promise<MemoryWriteOrEditOutput> {
  const { operation, targetPath, tracker, content, oldText, newText } = params
  const existing = await readOptionalUtf8File(targetPath)

  if (existing !== null) {
    if (tracker.getSeenHash(targetPath) !== existing.hash) {
      throw memoryError(
        "MEMORY_CONFLICT",
        "该记忆叶子文件已被其他对话更新或尚未读取最新版本，请先使用 read 读取最新内容后再修改。",
      )
    }
  } else if (operation === "edit") {
    const missing = new Error(`目标文件不存在：${targetPath}`)
    Object.assign(missing, { code: "ENOENT" })
    throw missing
  }

  let afterText: string
  if (operation === "write") {
    if (typeof content !== "string") throw memoryError("INVALID_TOOL_ARGUMENTS", "content must be a string.")
    afterText = content
  } else {
    if (typeof oldText !== "string" || oldText.length === 0 || typeof newText !== "string") {
      throw memoryError("INVALID_TOOL_ARGUMENTS", "oldText must be a nonempty string and newText must be a string.")
    }
    afterText = applyUniqueEdit(existing!.text, oldText, newText)
  }

  validateMemoryLeaf(afterText)
  const bytesWritten = await atomicWriteMemoryFile(targetPath, afterText)
  const writtenStat = await lstat(targetPath)
  tracker.recordSeen(targetPath, afterText)

  return {
    operation: existing === null ? "created" : "overwritten",
    bytesWritten,
    mtimeMs: writtenStat.mtimeMs,
    ...(operation === "edit" && existing !== null && existing.text !== afterText
      ? { change: { before: existing.text, after: afterText } } : {}),
  }
}

/**
 * 执行唯一精确文本替换，语义与常规 `edit` 工具一致。
 *
 * @param source 原文。
 * @param oldText 待匹配文本。
 * @param newText 替换文本。
 * @returns 替换后的完整文本。
 * @throws Error 未匹配时抛出 `MATCH_NOT_FOUND`，多处匹配时抛出 `AMBIGUOUS_MATCH`。
 */
function applyUniqueEdit(source: string, oldText: string, newText: string): string {
  const first = source.indexOf(oldText)
  if (first < 0) throw memoryError("MATCH_NOT_FOUND", "oldText 未匹配目标文件")
  if (source.indexOf(oldText, first + oldText.length) >= 0) {
    throw memoryError("AMBIGUOUS_MATCH", "oldText 匹配多处，请扩大上下文")
  }
  return source.slice(0, first) + newText + source.slice(first + oldText.length)
}

/**
 * 读取已存在普通文件的 UTF-8 原文和 SHA-256；文件不存在时返回 `null`。
 *
 * @param targetPath 规范化的文件绝对路径。
 * @returns 文件文本与哈希，或缺失时返回 `null`。
 * @throws Error 目标不是普通文件、含二进制/非法 UTF-8 字节或 I/O 失败时抛出。
 */
async function readOptionalUtf8File(targetPath: string): Promise<{ text: string; hash: string } | null> {
  const info = await lstatSafe(targetPath)
  if (info === undefined) return null
  if (!info.isFile()) {
    throw memoryError("INVALID_FILE_TYPE", `目标不是普通文件：${targetPath}`)
  }
  const buffer = await readFile(targetPath)
  return { text: decodeStrictUtf8(buffer), hash: sha256Buffer(buffer) }
}

/**
 * 严格解码 UTF-8 文本，拒绝 NUL 字节与禁用控制字符。
 *
 * @param bytes 文件原始字节。
 * @returns 解码后的 UTF-8 字符串。
 */
function decodeStrictUtf8(bytes: Uint8Array): string {
  if (bytes.includes(0)) {
    throw memoryError("BINARY_FILE_NOT_SUPPORTED", "记忆文件包含 NUL 字节，疑似二进制文件")
  }
  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw memoryError("BINARY_FILE_NOT_SUPPORTED", "记忆文件不是有效的 UTF-8 文本")
  }
  if (DISALLOWED_CONTROL_CHAR.test(text)) {
    throw memoryError("BINARY_FILE_NOT_SUPPORTED", "记忆文件包含不允许的控制字符")
  }
  return text
}

/**
 * 为待归档叶子文件解析不覆盖已有归档的目标路径；重名时附加 UTC 时间戳与序号。
 *
 * @param archiveDir `_archive` 目录路径。
 * @param filename 原叶子文件名。
 * @param timestampMs 当前时间戳毫秒数。
 * @returns 尚不存在的归档目标路径。
 */
async function resolveArchiveDestination(archiveDir: string, filename: string, timestampMs: number): Promise<string> {
  const direct = join(archiveDir, filename)
  if ((await lstatSafe(direct)) === undefined) return direct

  const stem = filename.slice(0, -3)
  const stamp = formatUtcStamp(timestampMs)
  const stamped = join(archiveDir, `${stem}.${stamp}.md`)
  if ((await lstatSafe(stamped)) === undefined) return stamped

  let counter = 1
  while (true) {
    const candidate = join(archiveDir, `${stem}.${stamp}.${counter}.md`)
    if ((await lstatSafe(candidate)) === undefined) return candidate
    counter += 1
  }
}

/**
 * 将时间戳格式化为紧凑的 UTC 时间后缀 `YYYYMMDDTHHMMSSZ`。
 *
 * @param timestampMs 毫秒时间戳。
 * @returns 文件名安全的时间字符串。
 */
function formatUtcStamp(timestampMs: number): string {
  return new Date(timestampMs).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")
}

/**
 * 在 Windows 上为偶发文件占用短暂重试 `rename`。
 *
 * @param from 源文件路径。
 * @param to 目标文件路径。
 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      if (attempt === 3 || !isNodeError(error) || typeof error.code !== "string" || !WIN_RETRYABLE_RENAME_CODES.has(error.code)) {
        throw error
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 15))
    }
  }
}

/**
 * 安全调用 `lstat`，缺失时返回 `undefined` 而非抛出 ENOENT。
 *
 * @param targetPath 待检查路径。
 * @returns 文件状态或 `undefined`。
 */
async function lstatSafe(targetPath: string) {
  try {
    return await lstat(targetPath)
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return undefined
    throw error
  }
}

/**
 * 生成用于平台大小写对比的叶子名键。
 *
 * @param filename 叶子文件名。
 * @returns Windows 返回小写，其余平台返回原值。
 */
function leafComparisonKey(filename: string): string {
  return process.platform === "win32" ? filename.toLowerCase() : filename
}

/**
 * 计算 UTF-8 文本的 SHA-256 十六进制摘要。
 *
 * @param text 输入文本。
 * @returns 小写十六进制 SHA-256。
 */
function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

/**
 * 计算原始字节缓冲区的 SHA-256 十六进制摘要。
 *
 * @param buffer 原始字节。
 * @returns 小写十六进制 SHA-256。
 */
function sha256Buffer(buffer: Uint8Array): string {
  return createHash("sha256").update(buffer).digest("hex")
}

/**
 * 判断异常是否为带错误码的 Node.js 异常。
 *
 * @param error 未知异常。
 * @returns 是否具备 `code` 字段。
 */
function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error
}
