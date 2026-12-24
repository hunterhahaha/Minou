/** 五个文件工具的登记、参数检查与文件操作；路径和 ripgrep 设施位于 filesystem/。 */
import { createReadStream, type Stats } from "node:fs"
import { lstat, mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import type { AppError } from "../../../error/src/types.ts"
import {
  MEMORY_ARCHIVE_DIR,
  readMemoryFileHash,
  withMemoryReadLock,
  writeOrEditMemoryFile,
} from "../../../memory/src/index.ts"
import type { SandboxMode } from "../../../session/src/session-state.ts"
import { canonicalPath, isWithinRoot, runRipgrep } from "../filesystem/index.ts"
import { renderEdit, renderGlob, renderGrep, renderRead, renderWrite } from "../render/index.ts"
import type { MxcBackend } from "../security/mxc.ts"
import { authorizeUnrestricted, executionPermissionProperties, grantPermissions, pathPermission, readExecutionPermission,
  reviewPermissions, setPathPermission, workspacePermissions, type ExecutionPermission, type ToolPermissions } from "../security/permissions.ts"
import { fileAccessDecision } from "../security/index.ts"
import { isPlainRecord, registerTool, type RenderRegistry, type ToolArgumentValidation, type ToolRegistry } from "../tool-registry.ts"
import type { ToolExecutionContext } from "../types.ts"
import { assertAllowedTextPath, assertValidTextContent, readVerifiedUtf8File } from "./text-guard.ts"
import { FILE_MODIFIED_SINCE_READ, FILE_NOT_READ, type ReadFileState } from "./read-file-state.ts"
import type { EditInput, EditResult, GlobInput, GlobResult, GrepInput, GrepMatch, GrepResult, ReadInput, ReadResult, WriteInput, WriteResult } from "./types.ts"

export * from "./types.ts"
export * from "./read-file-state.ts"

/** 每次调用从磁盘读取的当前沙箱信息。 */
export interface FileAccessState {
  /** Session Meta 中的当前沙箱模式。 */
  sandboxMode: SandboxMode
  /** workspace 与关联目录形成的允许根目录。 */
  roots: string[]
  /** 已持久化的额外权限。 */
  permissions?: ToolPermissions
}
/** 文件工具从主进程取得的应用内资源与数据库读取端口。 */
export interface FileToolDependencies {
  /** 随应用依赖安装的 ripgrep 可执行文件。 */
  rgPath: string
  /** 已探测的桌面沙箱；null 为受阻模式。 */
  sandbox?: MxcBackend | null
  /**
   * 每次调用独立读取 Meta 与工作区数据库，不得缓存。
   * @param projectId Project/default 分组身份。
   * @param sessionId 当前对话身份。
   * @returns 当前沙箱模式与允许目录。
   * @throws Error 数据缺失或无效时拒绝本次调用。
   */
  loadAccess(projectId: string, sessionId: string): FileAccessState
}

/**
 * 参与路径权限判断的文件工具名称。
 */
type FileToolName = "glob" | "grep" | "read" | "write" | "edit"

/**
 * 将五个文件相关工具和各自 render 成对登记到现有注册表。
 * @param tools 工具定义与执行业务注册表。
 * @param renders 专属结果整理器注册表。
 * @param dependencies 当前应用内 ripgrep 与实时数据库读取端口。
 */
export function registerFileTools(
  tools: ToolRegistry,
  renders: RenderRegistry,
  dependencies: FileToolDependencies,
): void {
  const permissionFields = dependencies.sandbox === undefined ? {} : executionPermissionProperties
  registerTool(tools, renders, {
    kind: "builtin", definition: definition("glob", "Find files matching a glob pattern within an absolute directory.",
      { ...permissionFields, pattern: { type: "string", minLength: 1 }, path: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 500 } }, ["pattern", "path"]),
    validateArguments: (value) => validateFileExecution(value, dependencies, validateGlob),
    execute: (input, context) => executeGlob(input, context, dependencies), render: renderGlob,
  })
  registerTool(tools, renders, {
    kind: "builtin", definition: definition("grep", "Search file contents by regex or literal text.",
      {
        ...permissionFields,
        pattern: { type: "string", minLength: 1 },
        path: { type: "string", description: "Absolute file or directory to search. Omit or pass an empty string to search the current workspace root." },
        include: { type: "string" },
        literal: { type: "boolean" },
        ignoreCase: { type: "boolean" },
        multiline: { type: "boolean", default: false, description: "Allow the pattern to match across line boundaries. Defaults to false." },
        type: { type: "string", description: "Restrict directory searches by ripgrep file type, such as js, py, or rust. Defaults to no type filter. When combined with include, files must satisfy both filters." },
        context: { type: "integer", minimum: 0, maximum: 20 },
        limit: { type: "integer", minimum: 1, maximum: 500 },
      }, ["pattern"]),
    validateArguments: (value) => validateFileExecution(value, dependencies, validateGrep),
    execute: (input, context) => executeGrep(input, context, dependencies), render: renderGrep,
  })
  registerTool(tools, renders, {
    kind: "builtin", definition: definition("read", "Read a known text file by absolute path and line range. Resume a long line with the offset and column returned in the result.",
      { ...permissionFields, path: { type: "string" }, offset: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, column: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, limit: { type: "integer", minimum: 1, maximum: 2000 } }, ["path"]),
    validateArguments: (value) => validateFileExecution(value, dependencies, validateRead),
    execute: (input, context) => executeRead(input, context, dependencies), render: renderRead,
  })
  registerTool(tools, renders, {
    kind: "builtin", definition: definition("write", "Write an entire UTF-8 text file, creating the file and missing parent directories.",
      { ...permissionFields, path: { type: "string" }, content: { type: "string" } }, ["path", "content"]),
    validateArguments: (value) => validateFileExecution(value, dependencies, validateWrite),
    execute: (input, context) => executeWrite(input, context, dependencies), render: renderWrite,
  })
  registerTool(tools, renders, {
    kind: "builtin", definition: definition("edit", "Read the target file first. Replace one exact, uniquely matching oldText in an existing UTF-8 text file; expand oldText when ambiguous.",
      { ...permissionFields, path: { type: "string" }, oldText: { type: "string", minLength: 1 }, newText: { type: "string" } }, ["path", "oldText", "newText"]),
    validateArguments: (value) => validateFileExecution(value, dependencies, validateEdit),
    execute: (input, context) => executeEdit(input, context, dependencies), render: renderEdit,
  })
}

/**
 * 用名称、说明和业务字段构造不允许额外属性的文件工具定义。
 * @param name 工具名。
 * @param description 模型侧说明。
 * @param properties 业务字段。
 * @param required 必填字段。
 * @returns JSON Schema 工具定义。
 */
function definition(name: FileToolName, description: string, properties: Record<string, unknown>, required: string[]) {
  return { name, description, inputSchema: { type: "object", properties, required, additionalProperties: false } }
}

/**
 * 构造参数校验失败结果，供统一执行入口交给结果整理器。
 * @param message 参数错误说明。
 * @returns 标准检查失败结果。
 */
function invalid<T extends object>(message: string): ToolArgumentValidation<T> {
  return { success: false, error: { source: "tool", code: "INVALID_TOOL_ARGUMENTS", message } }
}

/**
 * 在业务校验后附加桌面文件工具的显式执行模式。
 * @param value 模型参数。
 * @param deps 宿主提供的沙箱模式。
 * @param validate 文件工具的业务校验器。
 * @returns 可供权限检查使用的业务参数。
 */
function validateFileExecution<T extends object>(
  value: unknown, deps: FileToolDependencies, validate: (value: unknown) => ToolArgumentValidation<T>,
): ToolArgumentValidation<T & { execution?: ExecutionPermission }> {
  const checked = validate(value)
  if (!checked.success || deps.sandbox === undefined) return checked
  const execution = isPlainRecord(value) && readExecutionPermission(value)
  return execution ? { success: true, data: { ...checked.data, execution } } : invalid("permissions is required when mode is temporary and is only allowed in that mode.")
}

/**
 * 检查未知值是否为不超过上限的正整数。
 * @param value 待检查数值。
 * @param maximum 上限。
 * @returns 是否为范围内正整数。
 */
function positiveInt(value: unknown, maximum: number): boolean {
  return Number.isInteger(value) && typeof value === "number" && value > 0 && value <= maximum
}

/**
 * 校验 glob 路径、模式和数量限制，返回业务参数或参数错误。
 * @param value 模型参数。
 * @returns glob 业务参数。
 */
function validateGlob(value: unknown): ToolArgumentValidation<GlobInput> {
  if (!isPlainRecord(value) || typeof value.pattern !== "string" || value.pattern.length === 0 || typeof value.path !== "string" || (value.limit !== undefined && !positiveInt(value.limit, 500))) return invalid("pattern and path must be strings, and limit must be an integer from 1 to 500.")
  return { success: true, data: { pattern: value.pattern, path: value.path, ...(value.limit === undefined ? {} : { limit: value.limit as number }) } }
}

/**
 * 校验 grep 搜索参数及上下文、结果数量边界。
 * @param value 模型参数。
 * @returns grep 业务参数。
 */
function validateGrep(value: unknown): ToolArgumentValidation<GrepInput> {
  if (!isPlainRecord(value) || typeof value.pattern !== "string" || value.pattern.length === 0) return invalid("pattern must be a non-empty string.")
  if (value.path !== undefined && typeof value.path !== "string") return invalid("path must be a string when supplied.")
  if (value.multiline !== undefined && typeof value.multiline !== "boolean") return invalid("multiline must be a boolean.")
  if (value.type !== undefined && typeof value.type !== "string") return invalid("type must be a ripgrep file type string.")
  if ((value.include !== undefined && typeof value.include !== "string") ||
      (value.literal !== undefined && typeof value.literal !== "boolean") ||
      (value.ignoreCase !== undefined && typeof value.ignoreCase !== "boolean") ||
      (value.context !== undefined && (!Number.isInteger(value.context) || (value.context as number) < 0 || (value.context as number) > 20)) ||
      (value.limit !== undefined && !positiveInt(value.limit, 500))) return invalid("context must be an integer from 0 to 20, and limit must be an integer from 1 to 500.")
  return { success: true, data: value as unknown as GrepInput }
}

/**
 * 校验 read 的路径、起始行与行数限制，返回读取请求或参数错误。
 * @param value 模型参数。
 * @returns read 业务参数。
 */
function validateRead(value: unknown): ToolArgumentValidation<ReadInput> {
  if (!isPlainRecord(value) || typeof value.path !== "string" || (value.offset !== undefined && !positiveInt(value.offset, Number.MAX_SAFE_INTEGER)) || (value.column !== undefined && !positiveInt(value.column, Number.MAX_SAFE_INTEGER)) || (value.limit !== undefined && !positiveInt(value.limit, 2000))) return invalid("path must be a string, offset and column must be positive safe integers, and limit must be an integer from 1 to 2000.")
  return { success: true, data: value as unknown as ReadInput }
}

/**
 * 校验写入路径与完整文本，复制业务字段以排除额外参数。
 * @param value 模型参数。
 * @returns write 业务参数。
 */
function validateWrite(value: unknown): ToolArgumentValidation<WriteInput> {
  if (!isPlainRecord(value) || typeof value.path !== "string" || typeof value.content !== "string") return invalid("path and content must be strings.")
  return { success: true, data: { path: value.path, content: value.content } }
}

/**
 * 校验文件路径、非空匹配文本和替换文本，返回精确替换参数。
 * @param value 模型参数。
 * @returns edit 业务参数。
 */
function validateEdit(value: unknown): ToolArgumentValidation<EditInput> {
  if (!isPlainRecord(value) || typeof value.path !== "string" || typeof value.oldText !== "string" || value.oldText.length === 0 || typeof value.newText !== "string") return invalid("path and newText must be strings, and oldText must be a nonempty string.")
  return { success: true, data: { path: value.path, oldText: value.oldText, newText: value.newText } }
}

/**
 * 在单次调用内读取最新权限并完成路径审批。
 * @param name 当前工具名称。
 * @param inputPath 模型提供的绝对目标路径。grep 省略路径或传入空字符串时使用当前工作区。
 * @param context 包含调用身份、取消信号及 Session 注入资源的执行上下文。
 * @param dependencies 文件工具的路径设施和最新权限读取端口。
 * @returns 已规范化、完成必要审批并在执行前复查的目标路径。
 * @throws Error 上下文缺失、路径变化、权限读取失败、审批拒绝或取消时抛出，由文件业务边界转换为 AppError。
 */
async function authorizedPath<T extends object>(
  name: FileToolName, inputPath: string | undefined, context: ToolExecutionContext<T>, dependencies: FileToolDependencies,
): Promise<{ path: string; memoryDir?: string }> {
  const runtime = context.fileRuntime
  if (runtime === undefined) throw coded("FILE_RUNTIME_MISSING", "当前 Session 缺少文件工具运行上下文")
  if (name === "grep" && !inputPath) inputPath = runtime.workspaceRoot
  if (inputPath === undefined) throw coded("FILE_RUNTIME_MISSING", "当前 Session 缺少文件工具的工作区根目录")
  const path = await canonicalPath(inputPath)
  const memoryDir = runtime.memory ? await canonicalPath(runtime.memory.directory) : undefined
  if (memoryDir !== undefined && isWithinRoot(path, memoryDir)) {
    if ((name === "write" || name === "edit") && runtime.memory!.access !== "read-write") {
      throw coded("MEMORY_READ_ONLY", "当前会话仅允许读取项目记忆，不允许修改")
    }
    if (context.signal.aborted) throw coded("CANCELLED", "工具调用已取消")
    if (await canonicalPath(inputPath) !== path) throw coded("PATH_CHANGED", "权限检查期间目标路径发生变化")
    return { path, memoryDir }
  }
  if (dependencies.sandbox !== undefined) {
    const execution = (context.validatedArguments as { execution?: ExecutionPermission }).execution
    if (!execution) throw coded("INVALID_TOOL_ARGUMENTS", "mode: Validated execution mode is missing.")
    const { execution: _mode, ...operation } = context.validatedArguments as { execution?: ExecutionPermission }
    const initial = dependencies.loadAccess(runtime.projectId, runtime.sessionId)
    if (initial.sandboxMode !== "full-access") {
      if (execution.mode === "unrestricted") {
        await authorizeUnrestricted(name, { ...operation, path }, context)
      } else {
        if (execution.mode === "temporary" && dependencies.sandbox === null) {
          throw coded("SANDBOX_BLOCKED", "当前沙箱模式受限，无法使用该模式")
        }
        const approved = execution.mode === "temporary"
          ? (await reviewPermissions(name, execution.permissions, "temporary", context, { ...operation, path })).approved : []
        const { sandboxMode, roots, permissions } = execution.mode === "temporary"
          ? dependencies.loadAccess(runtime.projectId, runtime.sessionId) : initial
        if (sandboxMode !== "full-access") {
          const base = await workspacePermissions(sandboxMode, roots, permissions ?? { paths: [], network: false })
          if (context.processRuntime) {
            const output = await canonicalPath(context.processRuntime.outputDirectory)
            if (pathPermission(base.paths, output) === "DENY" && !base.paths.some((rule) => isWithinRoot(output, rule.path))) {
              setPathPermission(base.paths, { path: output, access: "READ" })
            }
          }
          const policy = grantPermissions(base, approved)
          const access = pathPermission(policy.paths, path)
          const write = name === "write" || name === "edit"
          const recursive = name === "glob" || name === "grep"
          if (access === "DENY" || (write && access !== "WRITE") ||
              (recursive && policy.paths.some((rule) => rule.access === "DENY" && isWithinRoot(rule.path, path)))) {
            throw coded("FILE_PERMISSION_DENIED", "文件访问超出当前权限。可用 request_permissions 申请所需路径")
          }
        }
      }
    }
    if (context.signal.aborted) throw coded("CANCELLED", "工具调用已取消")
    if (await canonicalPath(inputPath) !== path) throw coded("PATH_CHANGED", "权限检查期间目标路径发生变化")
    return { path }
  }
  const state = dependencies.loadAccess(runtime.projectId, runtime.sessionId)
  const outputDirectory = context.processRuntime?.outputDirectory
  if (outputDirectory && state.roots.includes(outputDirectory) && !(await lstat(outputDirectory)).isDirectory()) {
    throw coded("PATH_CHANGED", "会话输出目录已被替换")
  }
  const roots = await Promise.all(state.roots.map(canonicalPath))
  const output = outputDirectory && await canonicalPath(outputDirectory)
  const ownOutput = output && roots.includes(output) && isWithinRoot(path, output)
  let approved = false
  if (!ownOutput && fileAccessDecision(state.sandboxMode, name, path, roots) === "APPROVAL") {
    const decision = await runtime.requestApproval(name, path, context)
    if (decision !== "approved") throw coded(decision === "cancelled" ? "CANCELLED" : "APPROVAL_DENIED", decision === "cancelled" ? "工具调用已取消" : "文件访问未获批准")
    approved = true
  }
  const current = await canonicalPath(inputPath)
  if (current !== path) throw coded("PATH_CHANGED", "审批或路径检查期间目标路径发生变化")
  /** 审批等待期间配置可能变化；实际文件 I/O 前再次从数据库读取。 */
  const latest = dependencies.loadAccess(runtime.projectId, runtime.sessionId)
  const latestRoots = await Promise.all(latest.roots.map(canonicalPath))
  if (!approved && !(ownOutput && latestRoots.includes(output)) && fileAccessDecision(latest.sandboxMode, name, current, latestRoots) === "APPROVAL") {
    const decision = await runtime.requestApproval(name, current, context)
    if (decision !== "approved") throw coded(decision === "cancelled" ? "CANCELLED" : "APPROVAL_DENIED", decision === "cancelled" ? "工具调用已取消" : "文件访问未获批准")
    if (await canonicalPath(inputPath) !== current) throw coded("PATH_CHANGED", "审批期间目标路径发生变化")
  }
  if (context.signal.aborted) throw coded("CANCELLED", "工具调用已取消")
  return { path: current }
}

/**
 * 构造带稳定错误码的 Error，不在此处抛出。
 * @param code 稳定错误码。
 * @param message 模型可见说明。
 * @returns 带错误码的异常。
 */
function coded(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

/**
 * 将文件工具捕获的异常转换为工具 AppError，保留可用错误码。
 * @param error 底层异常。
 * @param fallback 默认错误码。
 * @returns 可交给专属 render 的 AppError。
 */
function fileError(error: unknown, fallback: string): AppError {
  const code = error instanceof Error && error.name === "AbortError" ? "CANCELLED"
    : error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : fallback
  return { source: "tool", code, message: error instanceof Error ? error.message : String(error) }
}

/**
 * 读取目标类型并要求其为普通文件或目录。
 * @param path 已授权文件或目录。
 * @param directory 是否要求目录。
 * @returns 目标类型检查通过后的文件系统元信息。
 * @throws Error 目标不存在、无法读取或类型不符时抛出，由工具业务边界转换为错误结果。
 */
async function requireKind(path: string, directory: boolean): Promise<Stats> {
  const info = await stat(path)
  if (directory ? !info.isDirectory() : !info.isFile()) throw coded("INVALID_FILE_TYPE", directory ? "目标不是目录" : "目标不是普通文件")
  return info
}

/**
 * 校验已有文件在当前会话 `ReadFileState` 中已读取过，且磁盘最新 `mtimeMs` 与记录一致。
 * @param path 已规范化的绝对文件路径。
 * @param readFileState 当前会话的内存读取状态。
 * @param currentMtimeMs 写入前从磁盘取得的最新 `mtimeMs`。
 * @throws Error 未读取过或文件已被修改时抛出带稳定错误码的异常，提醒模型先读取文件。
 */
function assertReadFileStateFresh(path: string, readFileState: ReadFileState, currentMtimeMs: number): void {
  const recorded = readFileState.get(path)
  if (recorded === undefined) {
    throw coded(
      FILE_NOT_READ,
      `修改已有文件前必须先使用 read 工具读取该文件，请先读取后再重试：${path}`,
    )
  }
  if (currentMtimeMs !== recorded) {
    throw coded(
      FILE_MODIFIED_SINCE_READ,
      `目标文件在最近一次读取后已发生变化（磁盘状态与当前会话记录不一致），请先使用 read 工具重新读取最新内容后再修改：${path}`,
    )
  }
}

/**
 * 写入成功后从磁盘读取最新 `mtimeMs` 并刷新 `ReadFileState`；若目标刚写入即消失则移除过期缓存。
 * @param path 已规范化的绝对文件路径。
 * @param readFileState 当前会话的内存读取状态。
 */
async function refreshReadFileState(path: string, readFileState: ReadFileState): Promise<void> {
  try {
    const info = await stat(path)
    readFileState.record(path, info.mtimeMs)
  } catch {
    readFileState.delete(path)
  }
}

/**
 * 执行 glob 并返回规范绝对路径。
 * @param input 已通过参数检查的业务输入。
 * @param context 包含调用身份、取消信号及 Session 注入资源的执行上下文。
 * @param deps 文件工具的 ripgrep 路径及最新权限读取端口。
 * @returns 当前工具业务结果；捕获的路径、审批、取消及 I/O 异常转换为 AppError。
 */
async function executeGlob(input: GlobInput, context: ToolExecutionContext<GlobInput>, deps: FileToolDependencies): Promise<GlobResult | AppError> {
  try {
    const { path, memoryDir } = await authorizedPath("glob", input.path, context, deps)
    const archiveDir = memoryDir !== undefined ? join(memoryDir, MEMORY_ARCHIVE_DIR) : undefined
    if (archiveDir !== undefined && isWithinRoot(path, archiveDir)) {
      return { files: [], truncated: false }
    }
    await requireKind(path, true)
    const limit = input.limit ?? 100
    const run = async (): Promise<GlobResult> => {
      const raw: string[] = []
      const args = [
        "--no-config", "--no-follow", "--files",
        "--glob", input.pattern,
        ...(memoryDir !== undefined ? ["--glob", `!**/${MEMORY_ARCHIVE_DIR}/**`] : []),
        "--", path,
      ]
      const truncated = await runRipgrep(deps.rgPath, args, context.signal, (line) => {
        raw.push(line)
        return raw.length <= limit
      })
      const files: string[] = []
      for (const item of raw.slice(0, limit)) {
        const candidate = await canonicalPath(item)
        if (!isWithinRoot(candidate, path)) continue
        if (archiveDir !== undefined && isWithinRoot(candidate, archiveDir)) continue
        files.push(candidate)
      }
      return { files, truncated }
    }
    return memoryDir !== undefined ? await withMemoryReadLock(memoryDir, run, context.signal) : await run()
  } catch (error) { return fileError(error, "GLOB_FAILED") }
}

/**
 * 执行 grep 并在需要时读取匹配行上下文。
 * @param input 已通过参数检查的业务输入。
 * @param context 包含调用身份、取消信号及 Session 注入资源的执行上下文。
 * @param deps 文件工具的 ripgrep 路径及最新权限读取端口。
 * @returns 当前工具业务结果；捕获的路径、审批、取消及 I/O 异常转换为 AppError。
 */
async function executeGrep(input: GrepInput, context: ToolExecutionContext<GrepInput>, deps: FileToolDependencies): Promise<GrepResult | AppError> {
  try {
    const { path, memoryDir } = await authorizedPath("grep", input.path, context, deps)
    const archiveDir = memoryDir !== undefined ? join(memoryDir, MEMORY_ARCHIVE_DIR) : undefined
    if (archiveDir !== undefined && isWithinRoot(path, archiveDir)) {
      return { matches: [], truncated: false }
    }
    const kind = await stat(path)
    if (!kind.isDirectory() && !kind.isFile()) throw coded("INVALID_FILE_TYPE", "grep 目标必须是普通文件或目录")
    const limit = input.limit ?? 100
    const run = async (): Promise<GrepResult> => {
      const typedPaths = new Set<string>()
      const intersectFilters = kind.isDirectory() && input.type !== undefined && Boolean(input.include)
      if (intersectFilters) {
        /** Glob 可以让 rg 搜索被忽略的文件，因此此处只判定类型归属，可见性由实际搜索决定。 */
        await runRipgrep(deps.rgPath, [
          "--no-config", "--no-follow", "--files", "--null", "--no-ignore", "--hidden",
          "--type", input.type!, "--", path,
        ], context.signal, (file) => {
          typedPaths.add(file)
          return true
        }, true)
      }
      const args = [
        "--no-config", "--no-follow", "--json",
        ...(input.literal ? ["--fixed-strings"] : []),
        ...(input.ignoreCase ? ["--ignore-case"] : []),
        ...(input.multiline ? ["--multiline"] : []),
        ...(input.type === undefined ? [] : ["--type", input.type]),
        ...(input.include ? ["--glob", input.include] : []),
        ...(memoryDir !== undefined ? ["--glob", `!**/${MEMORY_ARCHIVE_DIR}/**`] : []),
        "--", input.pattern, path,
      ]
      const raw: GrepMatch[] = []
      const truncated = await runRipgrep(deps.rgPath, args, context.signal, (line) => {
        const event = JSON.parse(line) as { type?: string; data?: { path?: { text?: string }; line_number?: number; lines?: { text?: string } } }
        if (event.type !== "match" || typeof event.data?.path?.text !== "string" || typeof event.data.line_number !== "number") return true
        if (intersectFilters && !typedPaths.has(event.data.path.text)) return true
        raw.push({ path: event.data.path.text, line: event.data.line_number, text: event.data.lines?.text?.replace(/\r?\n$/, "") ?? "" })
        return raw.length <= limit
      })
      const matches: GrepMatch[] = []
      for (const match of raw.slice(0, limit)) {
        if (context.signal.aborted) throw coded("CANCELLED", "工具调用已取消")
        const candidate = await canonicalPath(match.path)
        if (!(kind.isFile() ? candidate === path : isWithinRoot(candidate, path))) continue
        if (archiveDir !== undefined && isWithinRoot(candidate, archiveDir)) continue
        match.path = candidate
        if ((input.context ?? 0) > 0) {
          const lines = (await readFile(candidate, "utf8")).split(/\r?\n/)
          const distance = input.context ?? 0
          match.before = lines.slice(Math.max(0, match.line - distance - 1), match.line - 1)
            .map((text, index) => ({ line: Math.max(1, match.line - distance) + index, text }))
          const endLine = match.line + match.text.split("\n").length - 1
          match.after = lines.slice(endLine, endLine + distance)
            .map((text, index) => ({ line: endLine + index + 1, text }))
        }
        matches.push(match)
      }
      return { matches, truncated }
    }
    return memoryDir !== undefined ? await withMemoryReadLock(memoryDir, run, context.signal) : await run()
  } catch (error) { return fileError(error, "GREP_FAILED") }
}

/**
 * 使用流式读取按行号及大小限制读取文本文件。
 * @param input 已通过参数检查的业务输入。
 * @param context 包含调用身份、取消信号及 Session 注入资源的执行上下文。
 * @param deps 文件工具的 ripgrep 路径及最新权限读取端口。
 * @returns 当前工具业务结果；捕获的路径、审批、取消及 I/O 异常转换为 AppError。
 */
async function executeRead(input: ReadInput, context: ToolExecutionContext<ReadInput>, deps: FileToolDependencies): Promise<ReadResult | AppError> {
  try {
    const { path, memoryDir } = await authorizedPath("read", input.path, context, deps)
    const run = async (): Promise<ReadResult> => {
      const info = await requireKind(path, false)
      const memoryHash = memoryDir !== undefined ? await readMemoryFileHash(path) : undefined
      const offset = input.offset ?? 1
      const limit = input.limit ?? 500
      const lines: ReadResult["lines"] = []
      let number = 0
      let bytes = 0
      let truncated = false
      let nextOffset: number | undefined
      let nextColumn: number | undefined
      const stream = createReadStream(path, { encoding: "utf8" })
      const reader = createInterface({ input: stream, crlfDelay: Infinity })
      try {
        for await (const line of reader) {
          if (context.signal.aborted) throw coded("CANCELLED", "工具调用已取消")
          number += 1
          if (number < offset) continue
          const start = number === offset ? (input.column ?? 1) - 1 : 0
          if (start > line.length || (start > 0 && /[\uD800-\uDBFF]/.test(line[start - 1]) && /[\uDC00-\uDFFF]/.test(line[start] ?? ""))) {
            throw coded("INVALID_COLUMN", "column 超出起始行或位于 Unicode 字符内部，请使用返回的续读位置")
          }
          let end = Math.min(line.length, start + 2000)
          if (end < line.length && /[\uD800-\uDBFF]/.test(line[end - 1]) && /[\uDC00-\uDFFF]/.test(line[end])) end--
          const text = line.slice(start, end)
          if (lines.length >= limit || bytes + Buffer.byteLength(text, "utf8") > 50 * 1024) {
            truncated = true
            nextOffset = number
            if (start > 0) nextColumn = start + 1
            break
          }
          lines.push({ number, text, ...(start === 0 ? {} : { column: start + 1 }) })
          bytes += Buffer.byteLength(text, "utf8")
          if (end < line.length) {
            truncated = true
            nextOffset = number
            nextColumn = end + 1
            break
          }
        }
      } finally { reader.close(); stream.destroy() }
      if (memoryHash !== undefined) {
        context.fileRuntime!.memory!.tracker.recordSeen(path, memoryHash, true)
      }
      context.fileRuntime?.readFileState?.record(path, info.mtimeMs)
      return { path, offset, lines, truncated, ...(nextOffset === undefined ? {} : { nextOffset }), ...(nextColumn === undefined ? {} : { nextColumn }) }
    }
    return memoryDir !== undefined ? await withMemoryReadLock(memoryDir, run, context.signal) : await run()
  } catch (error) { return fileError(error, "READ_FAILED") }
}

/**
 * 校验目标路径、待写入内容及已有普通文件的 UTF-8 合法性后，完整写入文件、隐式创建父目录并更新 Turn 追踪器与读取状态。
 * @param input 已通过参数检查的业务输入。
 * @param context 包含调用身份、取消信号及 Session 注入资源的执行上下文。
 * @param deps 文件工具的 ripgrep 路径及最新权限读取端口。
 * @returns 当前工具业务结果；捕获的路径、审批、文本校验、读取状态、取消及 I/O 异常转换为 AppError。
 */
async function executeWrite(input: WriteInput, context: ToolExecutionContext<WriteInput>, deps: FileToolDependencies): Promise<WriteResult | AppError> {
  try {
    const { path, memoryDir } = await authorizedPath("write", input.path, context, deps)
    assertAllowedTextPath(path)
    assertValidTextContent(input.content)
    const readFileState = context.fileRuntime?.readFileState
    if (memoryDir !== undefined) {
      if (readFileState !== undefined) {
        let existingInfo: Stats | undefined
        try { existingInfo = await requireKind(path, false) }
        catch (error) { if (!isMissing(error)) throw error }
        if (existingInfo !== undefined) {
          assertReadFileStateFresh(path, readFileState, existingInfo.mtimeMs)
        }
      }
      const result = await writeOrEditMemoryFile({
        operation: "write",
        canonicalTarget: path,
        canonicalMemoryDir: memoryDir,
        tracker: context.fileRuntime!.memory!.tracker,
        content: input.content,
        signal: context.signal,
      })
      readFileState?.record(path, result.mtimeMs)
      return { path, operation: result.operation, bytesWritten: result.bytesWritten }
    }
    const tracker = context.fileRuntime?.tracker
    if (tracker === undefined) throw coded("FILE_RUNTIME_MISSING", "当前 Session 缺少文件变更追踪器")
    let before: Buffer | null = null
    let existingInfo: Stats | undefined
    try { existingInfo = await requireKind(path, false) }
    catch (error) { if (!isMissing(error)) throw error }
    if (existingInfo !== undefined) {
      if (readFileState !== undefined) {
        assertReadFileStateFresh(path, readFileState, existingInfo.mtimeMs)
      }
      before = (await readVerifiedUtf8File(path)).buffer
    }
    await mkdir(dirname(path), { recursive: true })
    const current = await canonicalPath(input.path)
    if (current !== path) throw coded("PATH_CHANGED", "创建父目录期间目标路径发生变化")
    if (context.signal.aborted) throw coded("CANCELLED", "工具调用已取消")
    const after = Buffer.from(input.content, "utf8")
    await writeFile(path, after)
    tracker.record(path, before, after)
    if (readFileState !== undefined) {
      await refreshReadFileState(path, readFileState)
    }
    return { path, operation: before === null ? "created" : "overwritten", bytesWritten: after.length }
  } catch (error) { return fileError(error, "WRITE_FAILED") }
}

/**
 * 校验文本并唯一匹配 oldText 后写回文件，更新读取状态，并将实际变更的前后文本交给结果整理器。
 * 普通文件同时更新 Turn 追踪器，项目记忆由其存储层单独追踪。
 * @param input 已通过参数检查的业务输入。
 * @param context 包含调用身份、取消信号及 Session 注入资源的执行上下文。
 * @param deps 文件工具的 ripgrep 路径及最新权限读取端口。
 * @returns 当前工具业务结果；捕获的路径、审批、文本校验、读取状态、取消及 I/O 异常转换为 AppError。
 */
async function executeEdit(input: EditInput, context: ToolExecutionContext<EditInput>, deps: FileToolDependencies): Promise<EditResult | AppError> {
  try {
    const { path, memoryDir } = await authorizedPath("edit", input.path, context, deps)
    assertAllowedTextPath(path)
    assertValidTextContent(input.newText)
    const readFileState = context.fileRuntime?.readFileState
    if (memoryDir !== undefined) {
      if (readFileState !== undefined) {
        const info = await requireKind(path, false)
        assertReadFileStateFresh(path, readFileState, info.mtimeMs)
      }
      const result = await writeOrEditMemoryFile({
        operation: "edit",
        canonicalTarget: path,
        canonicalMemoryDir: memoryDir,
        tracker: context.fileRuntime!.memory!.tracker,
        oldText: input.oldText,
        newText: input.newText,
        signal: context.signal,
      })
      readFileState?.record(path, result.mtimeMs)
      return { path, replacements: 1, bytesWritten: result.bytesWritten, change: result.change }
    }
    const info = await requireKind(path, false)
    if (readFileState !== undefined) {
      assertReadFileStateFresh(path, readFileState, info.mtimeMs)
    }
    const { buffer: before, text: content } = await readVerifiedUtf8File(path)
    const first = content.indexOf(input.oldText)
    if (first < 0) throw coded("MATCH_NOT_FOUND", "oldText 未匹配目标文件")
    if (content.indexOf(input.oldText, first + input.oldText.length) >= 0) throw coded("AMBIGUOUS_MATCH", "oldText 匹配多处，请扩大上下文")
    const current = await canonicalPath(input.path)
    if (current !== path) throw coded("PATH_CHANGED", "写入前目标路径发生变化")
    if (context.signal.aborted) throw coded("CANCELLED", "工具调用已取消")
    const after = Buffer.from(content.slice(0, first) + input.newText + content.slice(first + input.oldText.length), "utf8")
    await writeFile(path, after)
    context.fileRuntime?.tracker.record(path, before, after)
    if (readFileState !== undefined) {
      await refreshReadFileState(path, readFileState)
    }
    return {
      path,
      replacements: 1,
      bytesWritten: after.length,
      change: before.equals(after) ? undefined : { before: before.toString("utf8"), after: after.toString("utf8") },
    }
  } catch (error) { return fileError(error, "EDIT_FAILED") }
}

/**
 * 检查文件系统异常是否带 ENOENT 错误码。
 * @param error 文件系统异常。
 * @returns 是否为目标不存在。
 */
function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}
