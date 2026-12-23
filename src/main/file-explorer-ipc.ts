/** 文件查看器的目录授权、受限读取和文本保存。 */
import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { lstat, open, readdir, realpath, rename, unlink } from "node:fs/promises"
import { basename, dirname, extname, isAbsolute, join, parse, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"
import type { IpcMain, WebContents } from "electron"
import { requireProjectId } from "../../runtime/session/src/project-id.ts"
import type { FileReference, MessageFileReference } from "../../runtime/session/src/events.ts"
import { bundledRipgrepPath, runRipgrep } from "../../runtime/tools/src/filesystem/index.ts"
import { FILE_EXPLORER_CHANNELS, type FileExplorerEntry, type FileExplorerFile, type FileExplorerRoot } from "../preload/browser-api.ts"
import { readProjectWorkspace } from "./workspace-store.ts"

/** 回复链接允许预览的源码、标记和纯文本格式。 */
const replyTextExtensions = new Set([
  ".html", ".htm", ".txt", ".md", ".markdown", ".rst", ".log", ".csv", ".tsv",
  ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts", ".css", ".scss", ".less",
  ".json", ".jsonc", ".yaml", ".yml", ".toml", ".ini", ".xml", ".sql", ".graphql",
  ".py", ".rb", ".php", ".go", ".rs", ".java", ".kt", ".cs", ".c", ".h", ".cpp",
  ".cc", ".hpp", ".swift", ".sh", ".bash", ".zsh", ".ps1", ".bat", ".cmd", ".vue", ".svelte",
])

/**
 * 将回复链接解析为系统绝对路径。
 * @param href 绝对文件路径或 file URL。
 * @returns 系统文件路径。
 * @throws Error 当地址不是本机绝对文件路径。
 */
export function replyFilePath(href: unknown): string {
  if (typeof href !== "string" || href.length > 4096) throw new Error("无效的文件链接")
  const path = /^file:/i.test(href) ? fileURLToPath(href) : decodeURIComponent(href)
  if (!isAbsolute(path) || (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(path))) {
    throw new Error("文件链接必须指向本机绝对路径")
  }
  return path
}

const MiB = 1024 * 1024
const imageTypes: ReadonlyMap<string, string> = new Map([
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"],
  [".gif", "image/gif"], [".webp", "image/webp"], [".bmp", "image/bmp"],
  [".avif", "image/avif"], [".ico", "image/x-icon"],
])

/** 已授权的真实目录及其文件系统身份，用于拒绝被替换的根目录。 */
interface DirectoryGrant {
  path: string
  projectId: string
  directoryPath: string
  dev: bigint
  ino: bigint
}

/**
 * 读取配置中根目录的真实路径及文件系统身份。
 * @param projectId 所属项目。
 * @param directoryPath 项目配置中的关联路径。
 * @returns 可用于安全解析的目录授权。
 * @throws Error 当目录不存在或不是目录时抛出。
 */
async function directoryGrant(projectId: string, directoryPath: string): Promise<DirectoryGrant> {
  const path = await realpath(directoryPath)
  const state = await lstat(path, { bigint: true })
  if (!state.isDirectory()) throw new Error("所选路径不是目录")
  return { path, projectId, directoryPath, dev: state.dev, ino: state.ino }
}

/**
 * 判断绝对路径是否处于根内，允许根本身。
 * @param root 基准目录。
 * @param target 待检查路径。
 * @returns 路径是否在根内。
 */
function contains(root: string, target: string): boolean {
  const path = relative(root, target)
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep)
}

/**
 * 检查可用于树路径的单个实际文件名。
 * @param name 文件系统名称或请求中的路径片段。
 * @returns 名称是否能无歧义地传入树模型及文件系统。
 */
function isEntryName(name: string): boolean {
  return name !== "" && name !== "." && name !== ".." && !/[\\/\0]/.test(name)
    && (process.platform !== "win32" || (!name.includes(":") && !/[. ]$/.test(name)))
}

/**
 * 验证根身份与相对路径，避免沿链接读取，并确认目标类型。
 * @param root 主进程保存的目录授权。
 * @param value 根目录相对路径，目录可带末尾斜杠。
 * @param kind 所需的目标类型。
 * @returns 真实绝对路径及校验时的文件系统状态。
 * @throws Error 当路径越界、失效或与指定类型不符时抛出。
 */
async function resolveEntry(root: DirectoryGrant, value: unknown, kind: FileExplorerEntry["kind"]) {
  if (typeof value !== "string") throw new TypeError("文件路径必须是字符串")
  const path = kind === "directory" && value.endsWith("/") ? value.slice(0, -1) : value
  if ((path === "" && value !== "") || (path === "" && kind === "file")
    || isAbsolute(path) || (path !== "" && !path.split("/").every(isEntryName))) {
    throw new Error("无效的文件资源路径")
  }
  const rootState = await lstat(root.path, { bigint: true })
  if (!rootState.isDirectory() || rootState.dev !== root.dev || rootState.ino !== root.ino
    || relative(root.path, await realpath(root.path)) !== "") {
    throw new Error("根目录已更改，请重新打开文件夹")
  }
  const target = join(root.path, ...path.split("/"))
  const state = await lstat(target, { bigint: true })
  if (kind === "directory" ? !state.isDirectory() : !state.isFile()) {
    throw new Error("文件资源已更改或不支持查看")
  }
  const actual = await realpath(target)
  if (!contains(root.path, actual) || relative(target, actual) !== "") {
    throw new Error("文件资源路径包含链接或超出根目录")
  }
  return { path: actual, state }
}

/**
 * 验证消息中引用的项目、文件及其在原文中的位置，返回规范元数据。
 * @param databasePath 工作区数据库。
 * @param projectId 当前会话所属项目。
 * @param text 完整的首个消息文本块。
 * @param value IPC 附带的引用数组。
 * @returns 可写入用户事件的有序引用。
 * @throws Error 当引用与文本、目录授权或真实文件不一致时抛出。
 */
export async function validateMessageFileReferences(databasePath: string, projectId: string, text: string, value: unknown): Promise<MessageFileReference[]> {
  if (projectId === "default" || !Array.isArray(value) || value.length === 0) throw new Error("无效的项目文件引用")
  const directories = readProjectWorkspace(databasePath, projectId).directories
  const roots = new Map<string, DirectoryGrant>()
  const validated: MessageFileReference[] = []
  let end = 0
  for (const item of value) {
    if (!item || typeof item !== "object" || item.projectId !== projectId || typeof item.directoryPath !== "string" || !directories.includes(item.directoryPath)
      || typeof item.relativePath !== "string" || typeof item.absolutePath !== "string"
      || !Number.isSafeInteger(item.offset) || item.offset < end || !text.startsWith(item.absolutePath, item.offset)) {
      throw new Error("文件引用不属于当前项目或与消息正文不符")
    }
    let root = roots.get(item.directoryPath)
    if (!root) {
      root = await directoryGrant(projectId, item.directoryPath)
      roots.set(item.directoryPath, root)
    }
    const { path } = await resolveEntry(root, item.relativePath, "file")
    if (path !== item.absolutePath) throw new Error("文件引用的绝对路径已更改")
    validated.push({ projectId, directoryPath: root.directoryPath, relativePath: item.relativePath,
      absolutePath: path, name: basename(path), offset: item.offset })
    end = item.offset + path.length
  }
  const current = readProjectWorkspace(databasePath, projectId).directories
  if ([...roots.keys()].some((directory) => !current.includes(directory))) throw new Error("引用文件的目录已取消项目关联")
  return validated
}

/**
 * 获取字节指纹及保存时须使用的 Unicode 编码。
 * @param content 完整的文件字节。
 * @returns 供保存请求回传的版本。
 */
function textVersion(content: Uint8Array): string {
  const format = content[0] === 0xff && content[1] === 0xfe ? "utf-16le"
    : content[0] === 0xfe && content[1] === 0xff ? "utf-16be"
      : content[0] === 0xef && content[1] === 0xbb && content[2] === 0xbf ? "utf-8-bom" : "utf-8"
  return format + ":" + createHash("sha256").update(content).digest("hex")
}

/**
 * 从已校验的普通文件读取有界快照，超过上限时仅返回元数据。
 * @param root 文件所属根目录。
 * @param value 文件的根目录相对路径。
 * @param absolutePath 引用保存的绝对路径，存在时必须与当前目标一致。
 * @param editable 是否为文本计算保存版本。
 * @returns 文本、已知媒体字节或仅含元数据的结果。
 * @throws Error 当文件无法打开、读取或在打开时已替换时抛出。
 */
async function readPreview(root: DirectoryGrant, value: unknown, absolutePath: unknown, editable = false): Promise<FileExplorerFile> {
  const { path, state } = await resolveEntry(root, value, "file")
  if (absolutePath !== undefined && absolutePath !== path) throw new Error("引用文件的绝对路径已更改")
  const extension = extname(path).toLowerCase()
  const mimeType = imageTypes.get(extension)
  const limit = extension === ".pdf" ? 32 * MiB : mimeType ? 16 * MiB : MiB
  const flags = constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)
  const file = await open(path, flags)
  try {
    const current = await file.stat({ bigint: true })
    if (!current.isFile() || current.dev !== state.dev || current.ino !== state.ino) {
      throw new Error("文件在打开时已更改，请重试")
    }
    const size = Number(current.size)
    if (current.size > BigInt(limit)) return { size, kind: "unsupported", reason: "size" }
    const bytes = new Uint8Array(size + 1)
    let length = 0
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    if (length !== size) throw new Error("文件在读取时已更改，请重试")
    if (editable) {
      const after = await file.stat({ bigint: true })
      if (after.mtimeNs !== current.mtimeNs || after.ctimeNs !== current.ctimeNs) {
        throw new Error("文件在读取时已更改，请重试")
      }
    }
    const content = bytes.subarray(0, length)
    if (extension === ".pdf") return { size, kind: "pdf", bytes: content }
    if (mimeType) return { size, kind: "image", mimeType, bytes: content }
    try {
      const encoding = content[0] === 0xff && content[1] === 0xfe ? "utf-16le"
        : content[0] === 0xfe && content[1] === 0xff ? "utf-16be" : "utf-8"
      const text = new TextDecoder(encoding, { fatal: true }).decode(content)
      if (!/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(text)) {
        return editable ? { size, kind: "text", text, version: textVersion(content) } : { size, kind: "text", text }
      }
    } catch {
      // Invalid Unicode is displayed as an unsupported file.
    }
    return { size, kind: "unsupported", reason: "binary" }
  } finally {
    await file.close()
  }
}

/** 文件树菜单支持的系统操作。 */
type ExplorerMenuAction = "show" | "copyRelative" | "copyAbsolute"

/** 文件树菜单的系统交互，由桌面入口提供。 */
interface ExplorerMenuPlatform {
  /** 显示菜单。 @param sender 菜单所属窗口的内容。 @param actions 有序的操作及标签。 @returns 选中的操作，取消时为空。 */
  pick(sender: WebContents, actions: ReadonlyMap<ExplorerMenuAction, string>): Promise<ExplorerMenuAction | undefined>
  /** 打开目录或定位文件。 @param path 已验证的绝对路径。 @param kind 目标类型。 @returns 操作结果。 @throws Error 系统无法打开目标时抛出。 */
  show(path: string, kind: FileExplorerEntry["kind"]): Promise<void>
  /** 写入系统剪贴板。 @param text 要复制的路径。 */
  copy(text: string): void
}

/**
 * 注册可信主窗口使用的文件查看器 IPC。窗口更换主文档时撤销其目录授权。
 * @param ipc 已限制来源的主进程 IPC。
 * @param workspaceDatabasePath 当前工作区数据库。
 * @param rgPath 应用已安装的文件枚举程序路径。
 * @param rootDir 应用数据根目录，用于定位项目自带工作目录。
 * @param menu 文件树菜单的系统交互。
 */
export function registerFileExplorerIpc(
  ipc: Pick<IpcMain, "handle">,
  workspaceDatabasePath: string,
  rgPath?: string,
  rootDir?: string,
  menu?: ExplorerMenuPlatform,
): void {
  const windows = new WeakMap<WebContents, Map<string, DirectoryGrant>>()
  const registered = new WeakSet<WebContents>()
  const searches = new WeakMap<WebContents, AbortController>()
  const savingPaths = new Set<string>()

  ipc.handle(FILE_EXPLORER_CHANNELS.search, async ({ sender }, rawProjectId: unknown, rawQuery: unknown): Promise<FileReference[]> => {
    const projectId = requireProjectId(rawProjectId)
    if (typeof rawQuery !== "string" || rawQuery.length > 4096) throw new TypeError("无效的文件搜索词")
    if (projectId === "default") return []
    searches.get(sender)?.abort()
    const search = new AbortController()
    searches.set(sender, search)
    const signal = AbortSignal.any([search.signal, AbortSignal.timeout(5000)])
    const query = rawQuery.replaceAll("\\", "/").toLowerCase()
    const results = new Map<string, FileReference>()
    let rootCount = 0
    let rootError: unknown
    try {
      for (const directory of readProjectWorkspace(workspaceDatabasePath, projectId).directories) {
        signal.throwIfAborted()
        let root: DirectoryGrant
        try { root = await directoryGrant(projectId, directory) }
        catch (error) { rootError = error; continue }
        rootCount++
        const candidates: string[] = []
        await runRipgrep(rgPath ?? bundledRipgrepPath(process.cwd()), ["--no-config", "--files", "--hidden", "-g", "!.git", "-g", "!node_modules", "--", root.path], signal, (path) => {
          const local = relative(root.path, path).split(sep).join("/")
          if (local.toLowerCase().includes(query)) candidates.push(local)
          return candidates.length < 40
        })
        for (const local of candidates) {
          signal.throwIfAborted()
          try {
            const { path } = await resolveEntry(root, local, "file")
            if (!results.has(path)) results.set(path, { projectId, directoryPath: directory, relativePath: local, absolutePath: path, name: basename(path) })
          } catch { /* 文件在搜索期间失效时跳过。 */ }
          if (results.size >= 30) break
        }
        if (results.size >= 30) break
      }
      if (!rootCount && rootError) throw rootError
      const current = readProjectWorkspace(workspaceDatabasePath, projectId).directories
      return [...results.values()].filter((file) => current.includes(file.directoryPath))
    } catch (error) {
      if (search.signal.aborted) return []
      throw error
    } finally {
      if (searches.get(sender) === search) searches.delete(sender)
    }
  })

  /**
   * 获取当前项目文件树可打开的根目录。
   * @param projectId 已校验的项目 ID。
   * @returns 关联目录与配置根下的内置工作目录。
   * @throws Error 当非默认项目不存在时抛出。
   */
  function explorerDirectories(projectId: string): string[] {
    const directories = projectId === "default" ? [] : readProjectWorkspace(workspaceDatabasePath, projectId).directories
    return rootDir ? [...directories, join(rootDir, "sessions", projectId, "workspace")] : directories
  }

  /**
   * 查找发起窗口仍持有的目录授权。
   * @param sender 发起请求的主窗口 WebContents。
   * @param handle 主进程发放的读取句柄。
   * @returns 根目录授权。
   * @throws Error 当句柄不存在或属于其他窗口时抛出。
   */
  function grantFor(sender: WebContents, handle: unknown): DirectoryGrant {
    const grant = typeof handle === "string" ? windows.get(sender)?.get(handle) : undefined
    if (!grant) throw new Error("目录访问已失效，请重新打开文件夹")
    if (!explorerDirectories(grant.projectId).includes(grant.directoryPath)) {
      if (typeof handle === "string") windows.get(sender)?.delete(handle)
      throw new Error("此目录已取消项目关联")
    }
    return grant
  }

  /**
   * 解析回复链接与其当前授权目录。
   * @param rawProjectId 项目身份。
   * @param href 原始绝对路径或文件 URL。
   * @returns 根目录授权、相对路径及文件扩展名。
   * @throws Error 当文件格式或目录未经允许。
   */
  async function resolveReply(rawProjectId: unknown, href: unknown) {
    const projectId = requireProjectId(rawProjectId)
    const target = replyFilePath(href)
    const extension = extname(target).toLowerCase()
    if (!replyTextExtensions.has(extension) && !/^(Dockerfile|Makefile|README|LICENSE)$/i.test(basename(target))) {
      throw new Error("回复链接仅支持代码或文本格式")
    }
    const directories = projectId === "default" ? [] : readProjectWorkspace(workspaceDatabasePath, projectId).directories
    const workspace = rootDir && join(rootDir, "sessions", projectId, "workspace")
    for (const directory of workspace ? [...directories, workspace] : directories) {
      if (!contains(directory, target)) continue
      const root = await directoryGrant(projectId, directory)
      const path = relative(directory, target).split(sep).join("/")
      return { root, path, extension }
    }
    throw new Error("文件不在当前项目的工作目录或关联目录内")
  }

  /**
   * 确认回复引用的根目录仍属于原项目。
   * @param root 主进程发放的目录授权。
   * @throws Error 当关联目录已移除。
   */
  function checkReplyRoot(root: DirectoryGrant): void {
    if (rootDir && root.directoryPath === join(rootDir, "sessions", root.projectId, "workspace")) return
    if (!readProjectWorkspace(workspaceDatabasePath, root.projectId).directories.includes(root.directoryPath)) {
      throw new Error("此目录已取消项目关联")
    }
  }

  ipc.handle(FILE_EXPLORER_CHANNELS.readReplyFile, async (_event, projectId: unknown, href: unknown) => {
    const { root, path } = await resolveReply(projectId, href)
    const preview = await readPreview(root, path, undefined)
    checkReplyRoot(root)
    return preview
  })

  ipc.handle(FILE_EXPLORER_CHANNELS.open, async ({ sender }, source: unknown): Promise<FileExplorerRoot> => {
    if (source === null || typeof source !== "object" || !("projectId" in source)) {
      throw new Error("请提供项目及关联目录")
    }
    const projectId = requireProjectId(source.projectId)
    const roots = explorerDirectories(projectId)
    let directoryPath: string | undefined
    if ("workspace" in source && source.workspace === true && !("directoryPath" in source)) {
      directoryPath = rootDir ? roots.at(-1) : undefined
    } else if ("directoryPath" in source && typeof source.directoryPath === "string" && isAbsolute(source.directoryPath)) {
      const selected = source.directoryPath
      directoryPath = roots.find((directory) => relative(directory, selected) === "")
    } else {
      throw new Error("请提供项目及关联目录")
    }
    if (directoryPath === undefined) throw new Error("只能打开项目关联目录")

    if (!registered.has(sender)) {
      registered.add(sender)
      sender.on("did-start-navigation", (details, _url, isSameDocument, isMainFrame) => {
        if ((details.isMainFrame ?? isMainFrame) && !(details.isSameDocument ?? isSameDocument)) windows.delete(sender)
      })
      sender.on("render-process-gone", () => windows.delete(sender))
      sender.once("destroyed", () => windows.delete(sender))
    }
    let grants = windows.get(sender)
    if (!grants) windows.set(sender, grants = new Map())
    const grant = await directoryGrant(projectId, directoryPath)
    if (windows.get(sender) !== grants) throw new Error("文件夹打开请求已失效")
    if (!explorerDirectories(projectId).includes(directoryPath)) {
      throw new Error("此目录已取消项目关联")
    }
    const handle = randomUUID()
    grants.set(handle, grant)
    return { handle, path: grant.path, name: basename(grant.path) || parse(grant.path).root }
  })

  ipc.handle(FILE_EXPLORER_CHANNELS.list, async ({ sender }, handle: unknown, value: unknown): Promise<FileExplorerEntry[]> => {
    const root = grantFor(sender, handle)
    const { path } = await resolveEntry(root, value, "directory")
    const entries = await readdir(path, { withFileTypes: true })
    await resolveEntry(root, value, "directory")
    grantFor(sender, handle)
    return entries.flatMap((entry): FileExplorerEntry[] =>
      isEntryName(entry.name) && (entry.isDirectory() || entry.isFile())
        ? [{ name: entry.name, kind: entry.isDirectory() ? "directory" : "file" }]
        : [])
  })

  ipc.handle(FILE_EXPLORER_CHANNELS.read, async ({ sender }, handle: unknown, value: unknown, absolutePath: unknown, editable: unknown) => {
    const file = await readPreview(grantFor(sender, handle), value, absolutePath, editable === true && absolutePath === undefined)
    grantFor(sender, handle)
    return file
  })

  ipc.handle(FILE_EXPLORER_CHANNELS.save, async ({ sender }, handle: unknown, value: unknown, version: unknown, text: unknown): Promise<string> => {
    if (typeof version !== "string" || typeof text !== "string" || text.length > MiB
      || /[\x00-\x08\x0b\x0e-\x1f\x7f\uD800-\uDFFF]/u.test(text)) {
      throw new TypeError("无效的文件内容或版本")
    }
    const root = grantFor(sender, handle)
    const { path, state } = await resolveEntry(root, value, "file")
    const lockPath = process.platform === "win32" ? path.toLowerCase() : path
    if (savingPaths.has(lockPath)) throw new Error("此文件正在保存，请重试")
    savingPaths.add(lockPath)
    let temporaryPath: string | undefined
    try {
      const current = await readPreview(root, value, path, true)
      if (current.kind !== "text" || current.version !== version) {
        throw new Error("文件已在磁盘上更改，请核对后再保存")
      }
      if (current.text === text) return version
      const format = version.split(":", 1)[0]
      const bytes = format === "utf-16le" || format === "utf-16be"
        ? Buffer.from("\uFEFF" + text, "utf16le")
        : Buffer.from(format === "utf-8-bom" ? "\uFEFF" + text : text, "utf8")
      if (format === "utf-16be") bytes.swap16()
      if (bytes.length > MiB) throw new Error("文件超过保存大小上限")
      const candidate = join(dirname(path), ".minou-save-" + randomUUID() + ".tmp")
      const temporary = await open(candidate, "wx", Number(state.mode & 0o777n))
      temporaryPath = candidate
      try {
        await temporary.writeFile(bytes)
        await temporary.chmod(Number(state.mode & 0o777n))
        await temporary.sync()
      } finally {
        await temporary.close()
      }
      const latest = await readPreview(grantFor(sender, handle), value, path, true)
      const target = await resolveEntry(root, value, "file")
      if (latest.kind !== "text" || latest.version !== version
        || target.state.dev !== state.dev || target.state.ino !== state.ino
        || target.state.mtimeNs !== state.mtimeNs || target.state.ctimeNs !== state.ctimeNs) {
        throw new Error("文件已在磁盘上更改，请核对后再保存")
      }
      grantFor(sender, handle)
      await rename(temporaryPath, path)
      temporaryPath = undefined
      return textVersion(bytes)
    } finally {
      try {
        if (temporaryPath) await unlink(temporaryPath)
      } finally {
        savingPaths.delete(lockPath)
      }
    }
  })
  ipc.handle(FILE_EXPLORER_CHANNELS.contextMenu, async ({ sender }, handle: unknown, value: unknown, kind: unknown) => {
    if (typeof value !== "string" || (kind !== "file" && kind !== "directory")) throw new TypeError("无效的文件资源菜单目标")
    if (!menu) throw new Error("文件资源菜单不可用")
    await resolveEntry(grantFor(sender, handle), value, kind)
    grantFor(sender, handle)
    const actions = new Map<ExplorerMenuAction, string>([["show", kind === "file" ? "在资源管理器中显示" : "在资源管理器中打开"]])
    if (value !== "") actions.set("copyRelative", "复制相对路径")
    actions.set("copyAbsolute", "复制完整路径")
    const action = await menu.pick(sender, actions)
    if (!action || !actions.has(action)) return
    const grant = grantFor(sender, handle)
    const { path } = await resolveEntry(grant, value, kind)
    grantFor(sender, handle)
    if (action === "show") await menu.show(path, kind)
    else menu.copy(action === "copyAbsolute" ? path : relative(grant.path, path).split(sep).join("/"))
  })

  ipc.handle(FILE_EXPLORER_CHANNELS.close, ({ sender }, handle: unknown) => {
    if (typeof handle === "string") windows.get(sender)?.delete(handle)
  })
}
