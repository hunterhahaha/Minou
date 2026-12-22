import { createHash } from "node:crypto"
import type { Readable } from "node:stream"
import { isDeepStrictEqual } from "node:util"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { ToolListChangedNotificationSchema, ErrorCode } from "@modelcontextprotocol/sdk/types.js"
import type { Tool } from "@modelcontextprotocol/sdk/types.js"
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv-provider.js"
import type { AppError } from "../../error/src/types.ts"
import type { UnifiedToolDefinition } from "../../model/src/types.ts"
import type { MCPToolRuntimeContext, ToolCallContext, ToolExecutionContext } from "../../tools/src/types.ts"
import { renderCommonError, unknownToolArguments } from "../../tools/src/tool-executor.ts"
import { evaluateMcpPermission } from "../../tools/src/shell/command-permissions.ts"
import { MCPToolSearch } from "./search.ts"
import type { MCPCatalogTool, MCPConfig, MCPConnection, MCPToolCallResult, MCPToolNameInfo, SessionLoadedMCPTool } from "./types.ts"

/**
 * 构造可公开的 MCP 错误；不复制 SDK 异常、URL 或鉴权值。
 * @param code Runtime 稳定错误码。
 * @param message 可以提供给模型或宿主的固定说明。
 * @returns MCP 来源的统一错误。
 */
export function mcpError(code: string, message: string): AppError { return { source: "mcp", code, message } }

/** 生产环境的目录轮询间隔，单位为毫秒。 */
export const MCP_CATALOG_POLL_INTERVAL_MS = 60_000

/**
 * 以稳定的 JSON 键序标识模型能看到的工具定义。
 * @param description 远端工具描述，缺省与空字符串分别保留。
 * @param inputSchema 远端传输的 JSON Schema。
 * @returns 64 位小写十六进制 SHA-256。
 * @throws TypeError 输入不是可序列化的 JSON 数据。
 */
export function computeMCPToolDefinitionHash(description: string | undefined, inputSchema: unknown): string {
  const canonical = JSON.stringify({ description, inputSchema }, (_key, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, (value as Record<string, unknown>)[key]]))
  })
  return createHash("sha256").update(canonical).digest("hex")
}

/** 搜索与指定载入共用的预算计算结果，由 SessionState 负责持久化。 */
export interface MCPLoadResult {
  /** 新加入的工具数，不含已经载入项。 */ loadedCount: number
  /** 预算治理后的完整载入记录。 */ loaded: SessionLoadedMCPTool[]
  /** 此次载入或显式刷新的记录与当前定义快照；同名新增覆盖后续请求中的旧定义。 */ added: { entry: SessionLoadedMCPTool; definition: UnifiedToolDefinition }[]
  /** 此次载入移除的工具名。 */ removed: string[]
}

/** 应用启动时创建一次的 MCP 连接、Catalog、搜索和调用管理器。 */
export class MCPManager {
  private readonly connections = new Map<string, MCPConnection>()
  private fullCatalog = new Map<string, MCPCatalogTool>()
  private catalog = new Map<string, MCPCatalogTool>()
  private allowedCatalog: ReadonlyMap<string, Pick<MCPCatalogTool, "serverId" | "originalToolName">> | undefined
  private searchIndex: MCPToolSearch | undefined
  private readonly listeners = new Set<() => void>()
  private readonly refreshes = new Map<MCPConnection, Promise<void>>()
  private readonly pollTimers = new Map<MCPConnection, ReturnType<typeof setTimeout>>()
  private readonly startupControllers = new Set<AbortController>()
  private initialization: Promise<void> | undefined
  private disposal: Promise<void> | undefined
  private disposed = false
  /** 串行化连接配置变更；失败不阻塞后续重试。 */
  private operations: Promise<void> = Promise.resolve()
  private readonly estimateTokens: (text: string) => number
  /** 本实例连接成功后的目录轮询间隔，单位为毫秒。 */
  readonly pollIntervalMs: number

  /**
   * 绑定项目已有的 Token 估算器；构造时不启动任何连接。
   * @param estimateTokens 仅用于 MCP 定义预算的稳定本地估算函数。
   * @param options 可覆盖轮询间隔，用于定向测试。
   */
  constructor(estimateTokens: (text: string) => number, options: { pollIntervalMs?: number } = {}) {
    this.estimateTokens = estimateTokens
    this.pollIntervalMs = options.pollIntervalMs ?? MCP_CATALOG_POLL_INTERVAL_MS
  }

  /**
   * 将当前 Manager 的有效目录限制到会话在启动时允许的工具身份。
   * @param tools 首轮目录快照；缺席或身份不符的工具不会进入搜索、注册和执行。
   */
  restrictCatalog(tools: readonly Pick<MCPCatalogTool, "name" | "serverId" | "originalToolName">[]): void {
    this.allowedCatalog = new Map(tools.map((tool) => [tool.name, tool]))
    this.publish(new Map(this.fullCatalog))
  }

  /**
   * 对最终同名覆盖后的启用配置并行初始化，单个失败保留错误状态。
   * @param configs 已由启动配置入口校验的 Server 配置。
   * @returns 所有初始化尝试结束后解析；重复调用复用同一次初始化。
   * @throws Error Manager 已经释放时拒绝再次初始化。
   */
  initialize(configs: readonly MCPConfig[]): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("MCPManager 已释放"))
    return this.initialization ??= this.applyConfigurations(configs)
  }

  /**
   * 在同一 Manager 内同步已持久化配置，先使旧目录失效，再关闭和替换连接。
   * @param configs 已校验配置；同名以后项为准，禁用项不建立连接。
   * @param options restartAll 为 true 时也重启未变化的连接。
   * @returns 全部连接尝试结束；单项启动失败保留为 error 状态。
   * @throws Error Manager 已释放，或旧资源清理失败；清理失败的身份不会启动替代实例。
   */
  applyConfigurations(configs: readonly MCPConfig[], options: { restartAll?: boolean } = {}): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("MCPManager 已释放"))
    const final = new Map(configs.map((config) => [config.name, structuredClone(config)]))
    const operation = this.operations.then(async () => {
      if (this.disposed) throw new Error("MCPManager 已释放")
      const retiring = [...this.connections].filter(([name, connection]) => {
        const next = final.get(name)
        return options.restartAll || !next?.enabled || !isDeepStrictEqual(connection.config, next)
      })
      const removed = new Set(retiring.map(([name]) => name))
      for (const [, connection] of retiring) {
        connection.status = "disconnected"
        this.clearPoll(connection)
      }
      if (removed.size) this.publish(this.nameCatalog([...this.fullCatalog.values()].filter((tool) => !removed.has(tool.serverId))))
      const results = await Promise.allSettled(retiring.map(async ([name, connection]) => {
        try {
          await this.closeConnection(connection)
          if (this.connections.get(name) === connection) this.connections.delete(name)
        } catch {
          connection.status = "error"
          connection.error = mcpError("MCP_CLOSE_FAILED", "MCP 连接清理失败，配置已保存，请刷新重试。")
          throw new Error("MCP 连接清理失败")
        } finally { this.refreshes.delete(connection) }
      }))
      if (results.some((result) => result.status === "rejected")) throw new Error("MCP 配置已保存，但旧连接清理失败，请刷新重试。")
      if (this.disposed) throw new Error("MCPManager 已释放")
      await Promise.all([...final.values()].filter((config) => config.enabled && !this.connections.has(config.name)).map((config) => this.connect(config)))
    })
    this.operations = operation.catch(() => undefined)
    return operation
  }

  /**
   * 订阅完整 Catalog 的替换或失效；回调只同步维护注册表。
   * @param listener Catalog 发布后的同步订阅者。
   * @returns 解除订阅函数。
   */
  onCatalogChanged(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** @returns 不含配置或凭据的连接状态副本。 */
  getConnectionStates(): Array<{ name: string; status: MCPConnection["status"]; error?: AppError }> {
    return [...this.connections].map(([name, connection]) => ({ name, status: connection.status, ...(connection.error ? { error: { ...connection.error } } : {}) }))
  }

  /** @returns 当前启用且已连接 Server 的轻量工具列表。 */
  listTools(): MCPToolNameInfo[] { return [...this.catalog.values()].map(({ name, serverId }) => ({ name, serverId })) }

  /**
   * 查找当前有效的完整工具定义，仅用于 Runtime 注册，不返回给发现工具。
   * @param name 模型侧稳定名称。
   * @returns 有效 Catalog 条目；不存在或断开时为 undefined。
   */
  getTool(name: string): MCPCatalogTool | undefined { return this.catalog.get(name) }

  /**
   * 复制 Server 的完整目录身份，供审批冻结显示与写回的范围。
   * @param serverId 连接配置的名称。
   * @returns 审批发起时能看到的所有原始工具名及定义哈希。
   */
  getServerToolSnapshots(serverId: string): Array<Pick<MCPCatalogTool, "originalToolName" | "definitionHash">> {
    return [...this.fullCatalog.values()].flatMap(({ serverId: id, originalToolName, definitionHash }) =>
      id === serverId ? [{ originalToolName, definitionHash }] : [])
  }

  /** @param query 查询文本。 @returns 至多八个实际匹配工具的稳定名称。 */
  searchTools(query: string): string[] {
    if (!this.searchIndex) {
      const search = new MCPToolSearch()
      search.rebuild([...this.catalog.values()])
      this.searchIndex = search
    }
    return this.searchIndex.search(query)
  }

  /**
   * 根据当前 Catalog 过滤 Session 工具，绝不使用持久化的旧 Schema 发起请求。
   * @param loaded Session 已载入的身份与治理记录。
   * @returns 仍然匹配 Server 和原始工具身份的定义副本。
   */
  getDefinitions(loaded: readonly SessionLoadedMCPTool[]): UnifiedToolDefinition[] {
    return loaded.flatMap((entry) => {
      const tool = this.catalog.get(entry.name)
      return tool && tool.serverId === entry.serverId && tool.originalToolName === entry.originalToolName ? [structuredClone(tool.definition)] : []
    })
  }

  /**
   * 对去重后的有效新工具应用 5% 预算与 LRU，并刷新指定的已载入工具定义。
   * @param names 搜索或名称载入选出的工具标识。
   * @param previous 当前 Session 持久化的载入状态。
   * @param contextWindow 本 Turn 模型配置快照中的上下文窗口。
   * @returns 新载入数量、完整治理状态与定义增量；刷新不增加 loadedCount，不在此方法写磁盘。
   * @throws Error 上下文窗口无效，调用边界应转换为统一错误。
   */
  loadTools(names: readonly string[], previous: readonly SessionLoadedMCPTool[], contextWindow: number): MCPLoadResult {
    if (!Number.isFinite(contextWindow) || contextWindow <= 0) throw new Error("MCP 预算缺少有效模型上下文窗口")
    const requested = new Set(names)
    const loaded = previous.filter((entry) => {
      const tool = this.catalog.get(entry.name)
      return tool?.serverId === entry.serverId && tool.originalToolName === entry.originalToolName
    }).map((entry) => {
      if (!requested.has(entry.name)) return entry
      const tool = this.catalog.get(entry.name)!
      return { ...entry, definitionHash: tool.definitionHash, estimatedTokens: this.estimateTokens(JSON.stringify(tool.definition)) }
    })
    const existing = new Set(loaded.map((entry) => entry.name))
    const batch = [...requested].flatMap((name) => {
      const tool = this.catalog.get(name)
      return !tool || existing.has(name) ? [] : [{ name, serverId: tool.serverId, originalToolName: tool.originalToolName,
        definitionHash: tool.definitionHash,
        estimatedTokens: this.estimateTokens(JSON.stringify(this.exposeDefinition(tool.definition))), lastCalledAt: 0 }]
    })
    const batchTokens = batch.reduce((sum, entry) => sum + entry.estimatedTokens, 0)
    const budget = contextWindow * 0.05
    if (batchTokens <= budget && batch.length > 0) {
      let total = batchTokens + loaded.reduce((sum, entry) => sum + entry.estimatedTokens, 0)
      const oldest = [...loaded].sort((a, b) => a.lastCalledAt - b.lastCalledAt)
      while (total > budget && oldest.length) {
        const entry = oldest.shift()!
        loaded.splice(loaded.indexOf(entry), 1)
        total -= entry.estimatedTokens
      }
    }
    loaded.push(...batch)
    const retained = new Set(loaded.map((entry) => entry.name))
    return {
      loadedCount: batch.length,
      loaded,
      added: loaded.filter((entry) => requested.has(entry.name))
        .map((entry) => ({ entry, definition: this.exposeDefinition(this.catalog.get(entry.name)!.definition) })),
      removed: previous.filter((entry) => !retained.has(entry.name)).map((entry) => entry.name),
    }
  }

  /**
   * 建立单工具卸载增量，不触碰其他载入记录。
   * @param name 失效工具的模型名称。
   * @param previous 会话当前载入记录。
   * @returns 卸载后的完整记录及移除增量。
   */
  buildRemovedToolResult(name: string, previous: readonly SessionLoadedMCPTool[]): MCPLoadResult {
    return { loadedCount: 0, loaded: previous.filter((entry) => entry.name !== name),
      added: [], removed: previous.some((entry) => entry.name === name) ? [name] : [] }
  }

  /**
   * 保留工具在载入列表中的位置与调用时间，更新单项定义及估算。
   * @param name 已载入工具的模型名称。
   * @param previous 会话当前载入记录。
   * @returns 原位替换增量；工具当前不可用时仅移除。
   */
  buildReloadedToolResult(name: string, previous: readonly SessionLoadedMCPTool[]): MCPLoadResult {
    const current = this.catalog.get(name)
    const old = previous.find((entry) => entry.name === name)
    if (!current || !old) return this.buildRemovedToolResult(name, previous)
    const definition = this.exposeDefinition(current.definition)
    const entry = { ...old, definitionHash: current.definitionHash, estimatedTokens: this.estimateTokens(JSON.stringify(definition)) }
    return { loadedCount: 0, loaded: previous.map((item) => item.name === name ? entry : item),
      removed: [name], added: [{ entry, definition }] }
  }

  /**
   * 复制模型工具定义，保持远端业务 Schema 不变。
   * @param definition Catalog 的业务定义。
   * @returns 独立的工具定义副本。
   */
  exposeDefinition(definition: UnifiedToolDefinition): UnifiedToolDefinition {
    return structuredClone(definition)
  }

  /**
   * 卸载已失去注册项的动态工具并提交错误结果。
   * @param name 注册表未找到的工具。
   * @param context 当前调用与 Session 持久化端口。
   * @returns 已卸载时的工具错误；该名称未载入时由统一入口处理。
   */
  async unloadUnavailableTool(name: string, context: ToolCallContext): Promise<AppError | undefined> {
    if (!name.startsWith("mcp_") || !context.mcpRuntime) return
    const runtime = context.mcpRuntime
    try {
      const loaded = await runtime.readLoadedTools()
      if (context.signal.aborted) return mcpError("CANCELLED", "MCP 工具调用已取消。")
      if (!loaded.some((entry) => entry.name === name) || this.catalog.has(name)) return
      return await this.commitCatalogChange(runtime, this.buildRemovedToolResult(name, loaded), this.unavailableToolError())
    } catch {
      return context.signal.aborted ? mcpError("CANCELLED", "MCP 工具调用已取消。")
        : mcpError("MCP_LOAD_FAILED", "MCP 工具状态读取或保存失败。")
    }
  }

  /** @returns 工具已失效时提供给模型的说明。 */
  private unavailableToolError(): AppError { return mcpError("MCP_TOOL_UNAVAILABLE", "MCP 工具已移除或连接不可用。") }

  /**
   * 通过 Session 端口在同一事务提交目录增量和调用错误。
   * @param runtime 会话的 MCP 状态端口。
   * @param change 单工具卸载或重载结果。
   * @param error 模型需要看到的错误。
   * @returns 已提交的同一错误。
   * @throws Error Session 写入失败，由调用边界处理。
   */
  private async commitCatalogChange(runtime: MCPToolRuntimeContext, change: MCPLoadResult, error: AppError): Promise<AppError> {
    await runtime.writeLoadedTools(change.loaded, { change, result: renderCommonError(error) })
    return error
  }

  /**
   * 在统一 execute 内检查 Session 载入状态、审批和取消，再调用唯一 Client。
   * @param name 当前模型侧工具名称。
   * @param args 已检查为普通对象的业务参数。
   * @param context 当前 Session 的状态端口、审批出口及调用身份。
   * @returns SDK 原始返回对象或不含内部详情的 AppError。
   */
  async executeMCPTool(name: string, args: Record<string, unknown>, context: ToolExecutionContext<object>): Promise<MCPToolCallResult | AppError> {
    const runtime = context.mcpRuntime
    if (!runtime) return mcpError("MCP_RUNTIME_MISSING", "当前 Session 缺少 MCP 执行上下文。")
    try {
      if (context.signal.aborted) return mcpError("CANCELLED", "MCP 工具调用已取消。")
      const loaded = await runtime.readLoadedTools()
      const entry = loaded.find((item) => item.name === name)
      if (!entry) return mcpError("MCP_TOOL_NOT_LOADED", "当前 Session 尚未载入此 MCP 工具。")
      const tool = this.catalog.get(name)
      const connection = tool && this.connections.get(tool.serverId)
      if (!tool || connection?.status !== "connected" || !connection.client ||
          tool.serverId !== entry.serverId || tool.originalToolName !== entry.originalToolName) {
        return await this.commitCatalogChange(runtime, this.buildRemovedToolResult(name, loaded), this.unavailableToolError())
      }
      if (entry.definitionHash !== tool.definitionHash) {
        return await this.commitCatalogChange(runtime, this.buildReloadedToolResult(name, loaded),
          mcpError("MCP_TOOL_DEFINITION_CHANGED", "MCP 工具定义已变更并自动重载，请按最新定义重试。"))
      }
      const validated = tool.validate(args)
      if (!validated.valid || !validated.data) {
        return mcpError("INVALID_TOOL_ARGUMENTS", [
          ...unknownToolArguments(tool.definition.inputSchema, args),
          validated.errorMessage ?? "$: Arguments must match the MCP tool input schema.",
        ].join(" "))
      }
      const { serverId, originalToolName, definitionHash } = tool
      /** @returns 当前已核对的工具，或连接／定义在异步操作期间失效的错误。 */
      const currentTool = (): MCPCatalogTool | AppError => {
        const current = this.catalog.get(name)
        if (!current || connection.status !== "connected" || this.connections.get(serverId) !== connection || this.disposed) {
          return this.unavailableToolError()
        }
        if (current.definitionHash !== definitionHash) {
          return mcpError("MCP_TOOL_DEFINITION_CHANGED", "MCP 工具定义已变更，请重新调用以更新定义。")
        }
        return current
      }
      const store = runtime.commandPermissions
      const permissions = await store?.getOrLoad(runtime.projectId, true)
      const permission = permissions?.status === "ready"
        ? evaluateMcpPermission(permissions.document, serverId, originalToolName, definitionHash) : "prompt"
      if (permission === "deny") return mcpError("APPROVAL_DENIED", "项目权限表拒绝此 MCP 工具。")
      const mode = await runtime.readSandboxMode()
      context.signal.throwIfAborted()
      if (permission === "prompt" && (mode !== "full-access" || await runtime.readSandboxMode() !== "full-access")) {
        const current = currentTool()
        if ("code" in current) return current
        const canPersist = store !== undefined && permissions?.status === "ready"
        const serverTools = this.getServerToolSnapshots(serverId)
        const decision = await runtime.requestApproval(name, `执行 MCP 工具需要授权：${originalToolName}`,
          { ...context, validatedArguments: validated.data }, { serverId, originalToolName, definitionHash, serverTools, canPersist })
        if (decision === "denied" || decision === "cancelled") {
          return mcpError(decision === "cancelled" ? "CANCELLED" : "APPROVAL_DENIED", "MCP 工具调用未获批准。")
        }
        if (decision === "approved_and_persist" || decision === "approved_and_persist_server") {
          if (!canPersist) return mcpError("APPROVAL_DENIED", "此 MCP 审批不支持保存项目权限。")
          await store.upsertMcpApprovedTools(runtime.projectId, serverId,
            decision === "approved_and_persist_server" ? serverTools : [{ originalToolName, definitionHash }],
            () => context.signal.throwIfAborted())
        }
      }
      context.signal.throwIfAborted()
      const beforeWrite = currentTool()
      if ("code" in beforeWrite) return beforeWrite
      const updated = loaded.map((entry) => entry.name === name ? { ...entry, lastCalledAt: Date.now() } : entry)
      await runtime.writeLoadedTools(updated)
      context.signal.throwIfAborted()
      const current = currentTool()
      if ("code" in current) return current
      const finalArgs = current.validate(args)
      if (!finalArgs.valid || !finalArgs.data) {
        return mcpError("INVALID_TOOL_ARGUMENTS", [
          ...unknownToolArguments(current.definition.inputSchema, args),
          finalArgs.errorMessage ?? "$: Arguments must match the MCP tool input schema.",
        ].join(" "))
      }
      const timeout = (connection.config.tool_timeout_sec ?? 60) * 1000
      const result = await connection.client.callTool({ name: originalToolName, arguments: finalArgs.data }, undefined,
        { signal: context.signal, timeout, maxTotalTimeout: timeout, resetTimeoutOnProgress: false })
      return { serverId, rawToolName: originalToolName, result }
    } catch (error) {
      if (context.signal.aborted) return mcpError("CANCELLED", "MCP 工具调用已取消。")
      const timeout = typeof error === "object" && error !== null && "code" in error && error.code === ErrorCode.RequestTimeout
      return mcpError(timeout ? "MCP_TOOL_TIMEOUT" : "MCP_REQUEST_FAILED", timeout ? "MCP 工具执行超时。" : "MCP 工具调用失败。")
    }
  }

  /**
   * 中止初始化并关闭所有 Client/Transport；不会中断其他 Session 的普通工具。
   * @returns 全部 MCP 清理完成；重复调用共用 Promise。
   * @throws AggregateError 一个或多个 Transport 无法清理，宿主应记录后完成退出。
   */
  dispose(): Promise<void> {
    return this.disposal ??= (async () => {
      this.disposed = true
      for (const controller of this.startupControllers) controller.abort()
      for (const connection of this.connections.values()) {
        connection.status = "disconnected"
        this.clearPoll(connection)
      }
      this.publish(new Map())
      await this.operations
      const results = await Promise.allSettled([...this.connections.values()].map(async (connection) => {
        connection.status = "disconnected"
        await this.closeConnection(connection)
      }))
      this.refreshes.clear()
      this.publish(new Map())
      const failures = results.filter((result) => result.status === "rejected")
      if (failures.length) throw new AggregateError(failures.map((result) => result.reason), "MCP 连接清理失败。")
    })()
  }

  /**
   * 尽力关闭同一连接的 Client 和 Transport，保留失败供宿主或后续刷新重试。
   * @param connection 待清理且已从有效目录移除的连接。
   * @returns 两项资源均完成清理。
   * @throws AggregateError 任一资源关闭失败。
   */
  private async closeConnection(connection: MCPConnection): Promise<void> {
    const errors: unknown[] = []
    try { await connection.client?.close() } catch (error) { errors.push(error) }
    try { await connection.transport?.close() } catch (error) { errors.push(error) }
    if (errors.length) throw new AggregateError(errors, "MCP 连接清理失败")
  }

  /**
   * 连接一个 Server；其整个首次目录加载共用一个截止信号。
   * @param config 已决定同名覆盖后的单项配置。
   * @returns 成功或失败状态均已写入 Map 后解析。
   */
  private async connect(config: MCPConfig): Promise<void> {
    if (this.disposed) return
    const connection: MCPConnection = { config, status: "connecting" }
    this.connections.set(config.name, connection)
    const controller = new AbortController()
    this.startupControllers.add(controller)
    const timeout = (config.startup_timeout_sec ?? 10) * 1000
    const timer = setTimeout(() => controller.abort(), timeout)
    let changedDuringStartup = false
    try {
      const client = new Client({ name: "Minou", version: "0.1.0" })
      connection.client = client
      if (config.transport === "stdio") {
        const transport = new StdioClientTransport({ command: config.command, args: config.args, cwd: config.cwd, env: config.env, stderr: "pipe" })
        const stderr = transport.stderr as Readable | null
        stderr?.resume()
        connection.transport = transport
      } else {
        const headers = new Headers(config.http_headers)
        if (config.bearer_token_env_var !== undefined) {
          if (headers.has("authorization")) throw new Error("重复鉴权来源")
          const token = process.env[config.bearer_token_env_var]
          if (!token?.trim()) throw new Error("缺少 Bearer 环境变量")
          headers.set("Authorization", `Bearer ${token}`)
        }
        connection.transport = new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers } })
      }
      client.onclose = () => {
        if (this.connections.get(config.name) === connection && connection.status === "connected") {
          connection.status = "disconnected"
          this.clearPoll(connection)
          this.removeServer(config.name)
        }
      }
      client.onerror = () => {
        if (this.connections.get(config.name) === connection && connection.status === "connected") connection.error = mcpError("MCP_CONNECTION_ERROR", "MCP 连接发生错误。")
      }
      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        if (this.disposed || this.connections.get(config.name) !== connection) return
        if (connection.status === "connecting") { changedDuringStartup = true; return }
        await this.refreshCatalog(connection, timeout)
      })
      await client.connect(connection.transport, { signal: controller.signal, timeout, maxTotalTimeout: timeout })
      let tools: MCPCatalogTool[]
      do {
        changedDuringStartup = false
        tools = await this.readTools(connection, controller.signal, timeout)
      } while (changedDuringStartup && !controller.signal.aborted)
      if (controller.signal.aborted || this.disposed) throw new Error("初始化取消")
      connection.status = "connected"
      this.replaceServer(config.name, tools)
      connection.error = undefined
      this.schedulePoll(connection, timeout)
    } catch {
      connection.status = "error"
      connection.error = mcpError(controller.signal.aborted ? "MCP_STARTUP_TIMEOUT" : "MCP_STARTUP_FAILED", "MCP Server 初始化失败或超时。")
      try { await connection.client?.close() } catch { /* 原始初始化错误仍是此 Server 的主要状态。 */ }
      try { await connection.transport?.close() } catch { /* SDK close 已尽力清理。 */ }
      this.removeServer(config.name)
    } finally {
      clearTimeout(timer)
      this.startupControllers.delete(controller)
    }
  }

  /**
   * 串行刷新完整目录，一次超时保留此前已发布的内容。
   * @param connection 待刷新的连接实例。
   * @param timeout 目录读取的毫秒时限。
   * @returns 此次刷新结束后解析。
   */
  private async refreshCatalog(connection: MCPConnection, timeout: number): Promise<void> {
    const name = connection.config.name
    const isCurrent = () => !this.disposed && this.connections.get(name) === connection && connection.status === "connected"
    if (!isCurrent()) return
    const refresh = (this.refreshes.get(connection) ?? Promise.resolve()).then(async () => {
      if (!isCurrent()) return
      try {
        const tools = await this.readTools(connection, AbortSignal.timeout(timeout), timeout)
        if (isCurrent()) {
          this.replaceServer(name, tools)
          connection.error = undefined
        }
      } catch {
        if (isCurrent()) connection.error = mcpError("MCP_CATALOG_REFRESH_FAILED", "MCP 工具目录刷新失败，保留上次完整目录。")
      }
    })
    this.refreshes.set(connection, refresh)
    try { await refresh }
    finally { if (this.refreshes.get(connection) === refresh) this.refreshes.delete(connection) }
  }

  /**
   * 当前轮询完成后再预约下一次，等待中的刷新最多只排一轮轮询。
   * @param connection 当前连接。
   * @param timeout 目录读取的毫秒时限。
   */
  private schedulePoll(connection: MCPConnection, timeout: number): void {
    if (this.disposed || connection.status !== "connected") return
    const timer = setTimeout(async () => {
      this.pollTimers.delete(connection)
      await this.refreshCatalog(connection, timeout)
      this.schedulePoll(connection, timeout)
    }, this.pollIntervalMs)
    timer.unref()
    this.pollTimers.set(connection, timer)
  }

  /** @param connection 已离开连接态的实例，取消其下一次轮询。 */
  private clearPoll(connection: MCPConnection): void {
    clearTimeout(this.pollTimers.get(connection))
    this.pollTimers.delete(connection)
  }

  /**
   * 获取并编译完整分页目录，在成功返回之前不改变共享 Catalog。
   * @param connection 具有 Client 的连接。
   * @param signal 本轮目录获取的总截止信号。
   * @param timeout 每个 SDK 请求的最大毫秒数。
   * @returns 已完成全部 Schema 编译的条目。
   * @throws Error SDK 请求、分页或 Schema 编译失败。
   */
  private async readTools(connection: MCPConnection, signal: AbortSignal, timeout: number): Promise<MCPCatalogTool[]> {
    const client = connection.client!
    if (!client.getServerCapabilities()?.tools) return []
    const tools: Tool[] = []
    const cursors = new Set<string>()
    let cursor: string | undefined
    do {
      const page = await client.listTools(cursor === undefined ? undefined : { cursor }, { signal, timeout, maxTotalTimeout: timeout })
      tools.push(...page.tools)
      cursor = page.nextCursor
      if (cursor !== undefined && cursors.has(cursor)) throw new Error("MCP 工具目录重复分页")
      if (cursor !== undefined) cursors.add(cursor)
    } while (cursor !== undefined)
    return tools.map((tool) => {
      const name = `mcp__${connection.config.name}__${tool.name}` as const
      const title = tool.title ?? tool.annotations?.title
      const schema = structuredClone(tool.inputSchema)
      // 每份 Schema 独立编译，避免不同 Server 重用 $id 时共享错误的校验器。
      const validate = new AjvJsonSchemaValidator().getValidator<Record<string, unknown>>(schema)
      return { name, serverId: connection.config.name, originalToolName: tool.name, ...(title === undefined ? {} : { title }),
        definitionHash: computeMCPToolDefinitionHash(tool.description, schema),
        definition: { name, ...(tool.description === undefined ? {} : { description: tool.description }), inputSchema: schema }, validate }
    })
  }

  /** @param serverId 待替换 Server。 @param tools 此 Server 完整新目录。 @throws Error 目录标识冲突。 */
  private replaceServer(serverId: string, tools: readonly MCPCatalogTool[]): void {
    const unchangedServers = [...this.fullCatalog.values()].filter((tool) => tool.serverId !== serverId)
    this.publish(this.nameCatalog([...unchangedServers, ...tools]), true)
  }

  /** @param serverId 已断开的 Server 身份，从有效目录与索引同时移除。 */
  private removeServer(serverId: string): void {
    this.publish(this.nameCatalog([...this.fullCatalog.values()].filter((tool) => tool.serverId !== serverId)))
  }

  /**
   * 为全局目录分配模型名称，并以最终名称建立远端工具映射。
   * @param tools 所有 Server 当前工具。
   * @returns 以最终可调用名称为键的目录。
   * @throws Error 未截断的名称发生冲突。
   */
  private nameCatalog(tools: readonly MCPCatalogTool[]): Map<string, MCPCatalogTool> {
    const groups = new Map<string, number>()
    const fullNames = new Set<string>()
    const entries = tools.map((tool) => {
      const fullName = `mcp__${tool.serverId}__${tool.originalToolName}`.replace(/[^a-zA-Z0-9_-]/g, "_")
      if (fullNames.has(fullName)) throw new Error("MCP 工具标识冲突")
      fullNames.add(fullName)
      const name = fullName.slice(0, 64)
      groups.set(name, (groups.get(name) ?? 0) + 1)
      return { tool, fullName, name, identity: JSON.stringify([tool.serverId, tool.originalToolName]) }
    })
    const occupied = new Set<string>()
    const conflicts = entries.filter((entry) => {
      if (entry.fullName.length > 64 && groups.get(entry.name)! > 1) return true
      occupied.add(entry.name)
      return false
    })
    conflicts.sort((left, right) => left.identity < right.identity ? -1 : left.identity > right.identity ? 1 : 0)
    for (const entry of conflicts) {
      let attempt = 0
      do {
        const input = attempt === 0 ? entry.identity : JSON.stringify([entry.identity, attempt])
        const suffix = createHash("sha256").update(input).digest("hex").slice(0, 16)
        entry.name = `${entry.fullName.slice(0, 46)}__${suffix}`
        attempt++
      } while (occupied.has(entry.name))
      occupied.add(entry.name)
    }
    return new Map(entries.map(({ name, tool }) => {
      const callableName = name as MCPCatalogTool["name"]
      return [name, { ...tool, name: callableName, definition: { ...tool.definition, name } }]
    }))
  }

  /**
   * 发布有效目录并使搜索索引失效。
   * @param next 已完整验证的新目录。
   * @param skipEquivalent 工具定义相同时省略发布通知。
   * @throws Error Catalog 监听器同步注册失败。
   */
  private publish(next: Map<string, MCPCatalogTool>, skipEquivalent = false): void {
    if (skipEquivalent && next.size === this.fullCatalog.size && [...next].every(([name, tool]) => {
      const previous = this.fullCatalog.get(name)
      return previous?.serverId === tool.serverId && previous.originalToolName === tool.originalToolName &&
        previous.title === tool.title && previous.definitionHash === tool.definitionHash &&
        isDeepStrictEqual(previous.definition, tool.definition)
    })) return
    const catalog = new Map(next)
    if (this.allowedCatalog) {
      for (const [name, tool] of catalog) {
        const allowed = this.allowedCatalog.get(name)
        if (allowed?.serverId !== tool.serverId || allowed.originalToolName !== tool.originalToolName) catalog.delete(name)
      }
    }
    this.fullCatalog = next
    this.catalog = catalog
    this.searchIndex = undefined
    for (const listener of this.listeners) listener()
  }
}
