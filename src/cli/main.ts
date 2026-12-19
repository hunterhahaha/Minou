#!/usr/bin/env node
/** 独立 Node CLI 装配入口：直接组合现有 Runtime，无 Electron 或 IPC。 */
import { createHash, randomUUID } from "node:crypto"
import { mkdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import type { Writable } from "node:stream"
import { performance } from "node:perf_hooks"
import { SYSTEM_PROMPT } from "../../runtime/agent/src/index.ts"
import { composeSystemMessage, contextUpdates, repairSession } from "../../runtime/agent/src/session-runtime.ts"
import { runAgentLoop, toolResultEvent } from "../../runtime/agent/src/loop.ts"
import { reviewToolCall } from "../../runtime/agent/src/tool-approval.ts"
import { createAbortError } from "../../runtime/error/src/abort.ts"
import { MCPManager } from "../../runtime/mcp/src/index.ts"
import {
  archiveUnreferencedLeaves,
  MEMORY_INDEX_FILE,
  MemorySessionTracker,
  readMemoryBaseline,
  readMemoryFileSnapshot,
  resolveMemoryCanonicalPath,
} from "../../runtime/memory/src/index.ts"
import type { ModelRef } from "../../runtime/model/src/types.ts"
import { initNetworkDispatcher } from "../../runtime/network/src/dispatcher.ts"
import { createFileSessionEventLog, initializeSessionEventDatabase } from "../../runtime/session/src/event-log.ts"
import type { FileSessionEventLog } from "../../runtime/session/src/event-log.ts"
import type { ApprovalDecision, SessionEvent, SessionEventInput } from "../../runtime/session/src/events.ts"
import { indexAssistantBlocks, stepKey } from "../../runtime/session/src/events.ts"
import { createFileSessionState } from "../../runtime/session/src/session-state.ts"
import type { CurrentSessionBaseline } from "../../runtime/session/src/session-state.ts"
import { buildSkillContext } from "../../runtime/skill/src/context.ts"
import { TurnFileChangeTracker } from "../../runtime/session/src/file-changes.ts"
import { SkillManager } from "../../runtime/skill/src/index.ts"
import {
  bundledRipgrepPath, createExecuteToolCall, ReadFileState, registerFileTools, registerMCPTools,
  registerShellTools, registerSkillTools, RenderRegistry, ShellRouter, ToolRegistry,
  registerWebSearchTool, WEB_SEARCH_DATABASE_FILE,
  registerWebFetchTool,
} from "../../runtime/tools/src/index.ts"
import { renderCommonError, TOOL_NOT_FOUND } from "../../runtime/tools/src/tool-executor.ts"
import type { ToolExecutionContext } from "../../runtime/tools/src/types.ts"
import { readAgentsBaseline } from "../main/project-context.ts"
import { initializeConfigFilesSnapshot } from "../main/config-files.ts"
import { mcpToolChanges, modelHistory } from "../../runtime/agent/src/model-history.ts"
import { AdapterRoutingError } from "../../runtime/model/src/gateway/adapter-router.ts"
import { createTurnModelAdapter } from "../main/model-adapters.ts"
import { listProviders, readDefaultModel } from "../main/provider-store.ts"
import { estimateLocalTokens } from "../main/token-estimator.ts"
import {
  CLI_HELP, CliInputError, createStatistics, exitCode, observeEvent,
  readCliInput, readContinueInput, resultStatus, writeOutputFile,
} from "./protocol.ts"
import type { RunRequest, RunResult, StopReason, ToolGroup } from "./protocol.ts"
import { openCliSession } from "./session-store.ts"
import { executeProviderCommand } from "./provider-command.ts"

const CLEANUP_MS = 5000

/**
 * 有限等待一个输出写入，使用 write 回调处理背压，不为流式事件建立无界缓冲。
 * @param stream stdout 或 stderr；调用方负责安装流错误监听。
 * @param data 已序列化的协议或诊断文本。
 * @returns 本次写入已处理。
 * @throws Error 管道失败或五秒内无法处理写入。
 */
export function writeOutput(stream: Writable, data: string): Promise<void> {
  return new Promise<void>((resolveWrite, reject) => {
    const timer = setTimeout(() => reject(new Error("输出写入超时")), CLEANUP_MS)
    try {
      stream.write(data, (error) => {
        clearTimeout(timer)
        if (error) reject(error)
        else resolveWrite()
      })
    } catch (error) { clearTimeout(timer); reject(error) }
  })
}

/**
 * 有限等待现有资源清理；超时不丢弃任务的 rejection 处理器。
 * @param operation 已启动的资源清理任务。
 * @param milliseconds 剩余宽限时间。
 * @returns 所有资源清理完成。
 * @throws Error 清理失败或达到宽限时间。
 */
async function withinGrace(operation: Promise<unknown>, milliseconds: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([operation, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("资源清理超时")), Math.max(1, milliseconds))
    })])
  } finally { clearTimeout(timer) }
}

/**
 * 从既有 Provider 列表补齐 ModelRef，不保存或修改默认模型。
 * @param databasePath 已初始化的 Provider 数据库路径。
 * @param request 本次模型选择和可选等级。
 * @returns 唯一、完整的模型引用。
 * @throws CliInputError 默认模型为空、指定模型不存在或等级不支持。
 */
export function resolveModel(databasePath: string, request: Pick<RunRequest, "modelId" | "reasoningLevel" | "supportsReasoning">): ModelRef {
  const id = request.modelId ?? readDefaultModel(databasePath)?.modelId
  const providers = listProviders(databasePath)
  for (const provider of providers) {
    const model = provider.models.find((entry) => entry.modelId === id)
    if (!model) continue
    const reasoningLevel = request.reasoningLevel ?? model.reasoningLevels[0]
    if (request.supportsReasoning && !model.reasoningLevels.includes(reasoningLevel)) throw new CliInputError("所选推理等级不属于模型的可选等级。")
    return { providerId: provider.id, protocol: provider.protocol, modelId: model.modelId, name: model.name, reasoningLevel }
  }
  throw new CliInputError("未找到指定模型或有效默认模型；请先配置 Minou 模型。")
}

/**
 * 根据固定名单与真实注册元数据匹配自动审批工具组，不使用前缀或通配符。
 * @param name 模型侧精确工具名。
 * @param registry 本次真实注册表。
 * @param tty 创建进程时经校验的终端选项。
 * @returns 已知分组，未知工具返回 undefined。
 */
export function toolGroup(name: string, registry: ToolRegistry, tty = false): ToolGroup | undefined {
  const tool = registry.get(name)
  if (!tool) return undefined
  if (tool.kind === "mcp") return "mcp"
  if (["glob", "grep", "read", "write", "edit"].includes(name)) return "file"
  if (name === "shell") return tty ? "terminal" : "shell"
  if (["mcp_list_tools", "mcp_load_tools", "tool_search"].includes(name)) return "mcp"
  if (name === "skill_load") return "skill"
  return undefined
}

/**
 * 执行一次独立 CLI 调用。生产入口每进程只调用一次，并在返回后退出以关闭超宽限的残留句柄。
 * @param argv 包含 run、continue 或 provider 子命令的参数。
 * @returns 公共协议对应的退出码；所有正常输出已等待写入回调。
 * @throws 仅未预期的宿主异常可能向上传播；预期输入、运行和输出错误映射为退出码。
 */
export async function runCli(argv: readonly string[]): Promise<number> {
  if (argv[0] === "provider") {
    const consumeError = (): void => {}
    process.stdout.on("error", consumeError)
    process.stderr.on("error", consumeError)
    try {
      const output = await executeProviderCommand(argv.slice(1), process.env.USERPROFILE ?? homedir())
      await writeOutput(process.stdout, output)
      return 0
    } catch (error) {
      const message = error instanceof Error ? error.message : "供应商命令失败。"
      await writeOutput(process.stderr, `${message}\n`).catch(() => undefined)
      return 1
    } finally {
      process.stdout.off("error", consumeError)
      process.stderr.off("error", consumeError)
    }
  }
  if ((argv.length === 1 && argv[0] === "--help") || (argv.length === 2 && ["run", "continue"].includes(argv[0]) && argv[1] === "--help")) {
    const consumeError = (): void => {}
    process.stdout.on("error", consumeError)
    try { await writeOutput(process.stdout, CLI_HELP); return 0 }
    catch { return 1 }
    finally { process.stdout.off("error", consumeError) }
  }
  const cwd = process.cwd()
  let sessionId: string = randomUUID()
  let turn = 1
  let session: ReturnType<typeof openCliSession> | undefined
  const userProfile = process.env.USERPROFILE ?? homedir()
  let outputPath: string | undefined
  let outputJsonPath: string | undefined
  const statistics = createStatistics()
  const controller = new AbortController()
  let model: ModelRef | null = null
  let recordDirectory: string | null = null
  let eventLogPath: string | null = null
  let eventLog: FileSessionEventLog | undefined
  let synchronizeUsage: (() => Promise<void>) | undefined
  let readSessionUsage: ReturnType<typeof createFileSessionState>["readUsage"] | undefined
  let fileTracker: TurnFileChangeTracker | undefined
  let reason: StopReason | undefined
  let error: RunResult["error"]
  let stage = "input"
  let startedAt = performance.now()
  let stoppedAt: number | undefined
  let stdoutFailed = false
  let finished = false
  let startedTurn = false
  let timeout: ReturnType<typeof setTimeout> | undefined
  let abandonTimer: ReturnType<typeof setTimeout> | undefined
  let outputTail: Promise<void> = Promise.resolve()
  let memoryDirectory: string | undefined
  let memoryTracker: MemorySessionTracker | undefined
  let mcp: MCPManager | undefined
  let shell: ShellRouter | undefined
  let dispatcher: ReturnType<typeof initNetworkDispatcher> | undefined
  let unsubscribeMcp: (() => void) | undefined
  let disposal: Promise<void> | undefined
  let releaseStopped!: () => void
  const stopped = new Promise<void>((resolveStopped) => { releaseStopped = resolveStopped })

  /**
   * 释放本次 CLI Run 的共享资源，重复调用复用同一清理任务。
   *
   * @returns 共享的清理任务，停止期间和 finally 可重复调用。
   * @throws Error 清理任一资源失败。
   */
  function dispose(): Promise<void> {
    return disposal ??= (async () => {
      unsubscribeMcp?.()
      const results = await Promise.allSettled([mcp?.dispose(), shell?.dispose(),
        controller.signal.aborted ? dispatcher?.destroy() : dispatcher?.close()])
      if (results.some((result) => result.status === "rejected")) throw new Error("部分运行资源清理失败")
    })()
  }
  /**
   * 记录首个停止原因、触发共享取消信号并立即开始资源释放。
   *
   * @param cause 首个取消原因。使现有工具和模型观察同一信号，并立即启动资源释放。
   */
  function stop(cause: StopReason): void {
    if (reason !== undefined || finished) return
    reason = cause
    stoppedAt = performance.now()
    controller.abort()
    releaseStopped()
    /** 每个异步初始化后都会检查取消状态，避免释放后继续创建新资源。 */
    void dispose().catch(() => undefined)
  }
  /**
   * 在 CLI 执行边界检查是否已有停止请求。
   *
   * @throws AbortError 本次已收到停止请求。
   */
  function checkStopped(): void { if (controller.signal.aborted) throw createAbortError() }
  /**
   * 向 stdout 按行写入已提交事件。
   * @param event 要原样序列化的输出对象。
   * @returns 有序写入完成。
   * @throws Error stdout 失败。
   */
  function emit(event: SessionEvent): Promise<void> {
    const writing = outputTail.then(async () => {
      if (stdoutFailed) throw new Error("stdout 已关闭")
      try { await writeOutput(process.stdout, `${JSON.stringify(event)}\n`) }
      catch { stdoutFailed = true; stop("error"); throw new Error("stdout 写入失败") }
    })
    outputTail = writing.catch(() => undefined)
    return writing
  }
  /**
   * 累计运行统计，并按事务返回的顺序输出完整事件。
   * @param events 已提交的事件，按日志序号排列。
   * @param blocksByStep 消息对应的块。恢复时可来自更早提交的事件。
   * @returns 该批事件的输出全部完成后兑现。
   * @throws Error stdout 写入失败。
   */
  async function publishCommittedEvents(events: readonly SessionEvent[], blocksByStep = indexAssistantBlocks(events)): Promise<void> {
    await Promise.all(events.map((event) => {
      observeEvent(statistics, event, event.type === "assistant/message" ? blocksByStep.get(stepKey(event.turn, event.step)) : undefined)
      return emit(event)
    }))
  }

  /**
   * 先提交事件，再同步权威用量，最后更新运行统计并输出完整记录。
   *
   * @param input 未分配身份的现有事件。
   * @param blocksByStep 恢复时已提交的历史消息块。
   * @returns 已持久化事件。
   * @throws Error 存储或公共输出失败。
   */
  async function appendEvent(input: SessionEventInput, blocksByStep?: ReturnType<typeof indexAssistantBlocks>) {
    if (finished || !eventLog) throw new Error("本次事件日志不可写")
    const event = await eventLog.appendEvent(input)
    if (event.type === "assistant/message" && event.usage !== undefined) await synchronizeUsage?.()
    await publishCommittedEvents([event], blocksByStep)
    return event
  }
  /** 将进程信号统一映射为用户中断。 */
  const interrupt = (): void => stop("interrupted")
  /** stdout 错误必须被消费，避免 EPIPE 成为未处理异常。 */
  const outputError = (): void => { stdoutFailed = true; stop("error") }
  process.stdout.on("error", outputError)
  process.on("SIGINT", interrupt)
  process.on("SIGTERM", interrupt)

  /**
   * 独立装配本次 CLI Run 的模型与工具，执行 AgentLoop 并映射运行结果。
   *
   * @returns 完成模型与工具执行。
   * @throws Error 所有阶段的错误由外层映射为公共结果。
   */
  async function execute(): Promise<void> {
    const continuation = argv[0] === "continue" ? readContinueInput(argv) : undefined
    const input = continuation ? undefined : await readCliInput(argv, cwd)
    const prompt = continuation?.prompt ?? input?.request.prompt
    outputPath = input?.output
    outputJsonPath = input?.outputJson
    startedAt = performance.now()
    checkStopped()
    stage = "initialization"
    if (!isAbsolute(userProfile)) throw new CliInputError("USERPROFILE 必须是非空的绝对路径。")
    sessionId = continuation?.sessionId ?? sessionId
    const directory = join(userProfile, ".minou", "logs", "cli", sessionId)
    const sessionPath = join(directory, "cli-session.sqlite")
    const resumed = continuation ? (session = openCliSession(sessionPath)).settings : undefined
    const request = resumed ?? input?.request
    if (!request || prompt === undefined) throw new Error("CLI 请求未初始化。")
    timeout = setTimeout(() => stop("timeout"), request.timeoutSeconds * 1000)
    const { paths, config } = await initializeConfigFilesSnapshot(userProfile, {
      skipSkills: request.isolated.skill, skipMemory: request.isolated.memory, skipCommandPermissions: true,
    })
    checkStopped()
    recordDirectory = directory
    const outputDirectory = join(directory, "tool_output")
    const databasePath = join(directory, "events.sqlite")
    if (!continuation) {
      await mkdir(outputDirectory, { recursive: true, mode: 0o700 })
      await initializeSessionEventDatabase(databasePath)
      checkStopped()
    }
    eventLogPath = databasePath
    const log = eventLog = createFileSessionEventLog({ sessionId, projectGroupId: "default", sessionDirectory: directory, databasePath })
    dispatcher = initNetworkDispatcher()
    const selectedModel = model = "model" in request ? request.model : resolveModel(paths.providerDatabasePath, request)
    const adapter = await createTurnModelAdapter(paths, selectedModel, request.supportsReasoning)
    checkStopped()
    const tools = new ToolRegistry()
    const renders = new RenderRegistry()
    const tracker = fileTracker = new TurnFileChangeTracker()
    const mode = request.sandboxMode
    const workspace = request.workspace
    if (continuation) {
      try { if (!(await stat(workspace)).isDirectory()) throw new Error() }
      catch { throw new CliInputError("会话绑定的工作区目录不可用。") }
      checkStopped()
    }
    const roots = [workspace, outputDirectory]
    /** 编译入口位于 dist/src/cli；源码导入仅供仓库内的离线测试。 */
    const applicationRoot = typeof __dirname === "string" ? resolve(__dirname, "../../..") : cwd
    registerFileTools(tools, renders, { rgPath: bundledRipgrepPath(applicationRoot), loadAccess: () => ({ sandboxMode: mode, roots }) })
    registerWebSearchTool(tools, renders, join(paths.rootDir, WEB_SEARCH_DATABASE_FILE), estimateLocalTokens)
    registerWebFetchTool(tools, renders)
    const shellTimeoutMs = continuation?.shellTimeoutMs ?? input!.request.shellTimeoutMs
    shell = new ShellRouter(() => ({ shellPath: config.runtime.shellPath, shellTimeoutMs }))
    /** @returns 本次固定的沙箱模式和新进程初始目录。 */
    const processAccess = () => ({ sandboxMode: mode, cwd: workspace, roots })
    registerShellTools(tools, renders, shell, processAccess)
    const skills = request.isolated.skill ? undefined : new SkillManager(paths.rootDir, estimateLocalTokens)
    if (skills) registerSkillTools(tools, renders, skills)
    if (!request.isolated.mcp) {
      mcp = new MCPManager(estimateLocalTokens)
      if (resumed) mcp.restrictCatalog(resumed.mcpTools)
      unsubscribeMcp = registerMCPTools(tools, renders, mcp)
    }
    const original = input?.request
    const chosenSystemTools = resumed?.systemTools ?? (original?.restrictSystemTools ? original.systemTools : undefined)
    if (chosenSystemTools) {
      for (const name of chosenSystemTools) {
        if (name !== "terminal" && (name === "shell_input" || tools.get(name)?.kind !== "builtin")) {
          throw new CliInputError(`本次运行没有可用的内置工具：${name}。`)
        }
      }
    }
    const selectedNames = chosenSystemTools && new Set(chosenSystemTools)
    /**
     * @param tty 创建参数或归属校验后读取的目标模式。
     * @returns 本会话是否允许访问该类进程。
     */
    const allowedShell = (tty: boolean): boolean => !selectedNames || selectedNames.has(tty ? "terminal" : "shell")
    const systemTools = tools.listDefinitions().filter(({ name }) =>
      tools.get(name)?.kind === "builtin" && (name === "shell" || name === "shell_input"
        ? allowedShell(false) || allowedShell(true) : !selectedNames || selectedNames.has(name)))
    const allowedSystemTools = new Set<string>(systemTools.map(({ name }) => name))
    const serverSettings = resumed?.mcpServers ?? original?.mcpServers ?? (original?.useConfiguredMcp ? config.mcpServers : [])
    const mcpServers = mcp ? serverSettings.map((server) =>
      server.transport === "stdio" ? { ...server, cwd: resolve(cwd, server.cwd ?? ".") } : server) : []
    if (mcp) {
      await mcp.initialize(mcpServers)
      checkStopped()
      for (const connection of mcp.getConnectionStates()) {
        if (connection.error) await writeOutput(process.stderr, `MCP 服务连接失败：${connection.name}\n`)
      }
    }
    checkStopped()
    const systemPrompt = resumed?.systemPrompt ?? SYSTEM_PROMPT
    if (!continuation) {
      const mcpTools = mcp?.listTools().flatMap(({ name }) => {
        const tool = mcp?.getTool(name)
        return tool ? [{ name: tool.name, serverId: tool.serverId, originalToolName: tool.originalToolName }] : []
      }) ?? []
      mcp?.restrictCatalog(mcpTools)
      session = openCliSession(sessionPath, {
        model: selectedModel, workspace, systemPrompt, mcpTools, mcpServers,
        systemTools: chosenSystemTools ?? [...[...allowedSystemTools].filter(name => name !== "shell_input"), "terminal"],
        supportsReasoning: request.supportsReasoning,
        isolated: request.isolated, sandboxMode: mode, approveGroups: request.approveGroups,
        approveTools: request.approveTools, maxSteps: request.maxSteps, timeoutSeconds: request.timeoutSeconds,
      })
    }
    const agentsPath = join(workspace, "AGENTS.md")
    const memoryIndexPath = join(paths.rootDir, "sessions", "default", "memory", MEMORY_INDEX_FILE)
    if (!request.isolated.memory) {
      memoryDirectory = join(paths.rootDir, "sessions", "default", "memory")
      memoryTracker = new MemorySessionTracker()
    }
    let turnBaseline: Promise<CurrentSessionBaseline> | undefined
    /** @returns 本轮用于初始化和比较的同一份项目上下文。 */
    const resolveCurrentBaseline = (): Promise<CurrentSessionBaseline> => turnBaseline ??= Promise.all([
      readAgentsBaseline(agentsPath, true),
      memoryDirectory
        ? readMemoryBaseline(memoryDirectory)
        : Promise.resolve({ path: memoryIndexPath, content: "", hash: createHash("sha256").update("").digest("hex") }),
      skills?.resolveSkills("default") ?? buildSkillContext([], estimateLocalTokens),
    ]).then(([agentsmd, memorymd, skillBaseline]) => ({ agentsmd, memorymd, skills: skillBaseline, mcp: [] }))
    const sessionState = createFileSessionState({
      projectId: "default", sessionId, sessionDirectory: directory, databasePath,
      metaDatabasePath: paths.metaDatabasePath, initialSettings: { model: selectedModel, sandboxMode: mode },
      readEvents: () => log.readEvents(!continuation), resolveCurrentBaseline,
      estimateSkillTokens: estimateLocalTokens,
    })
    synchronizeUsage = sessionState.synchronizeUsage
    if (continuation) {
      const priorEvents = await log.readEvents()
      checkStopped()
      let blocksByStep: ReturnType<typeof indexAssistantBlocks> | undefined
      const recovered = await repairSession(sessionId, {
        readEvents: () => Promise.resolve(priorEvents),
        initializeSession: sessionState.initializeSession,
        repairDerivedState: sessionState.repairDerivedState,
        appendEvent: (input) => {
          if (input.type === "assistant/message") blocksByStep ??= indexAssistantBlocks(priorEvents as SessionEvent[])
          return appendEvent(input, blocksByStep)
        },
      })
      turn = recovered.lastTurn + 1
    } else {
      await sessionState.initializeSession()
    }
    readSessionUsage = sessionState.readUsage
    checkStopped()
    const baseline = await resolveCurrentBaseline()
    const comparison = await sessionState.readContextComparisonState()
    const updates = contextUpdates(turn, baseline, comparison)
    const fixed = await sessionState.readSystemBaseline()
    const workspaceInfo = `<workspace_info>\n${JSON.stringify({
      cwd: workspace,
      directories: [workspace],
      allowedRoots: roots,
      toolOutputDirectory: outputDirectory,
      ...(memoryDirectory ? { memoryDirectory } : {}),
    }, null, 2)}\n</workspace_info>`
    const system = composeSystemMessage(systemPrompt, workspaceInfo + "\n" + shell.describe(), {
      ...baseline, agentsmd: { ...baseline.agentsmd, ...fixed.agentsmd },
      memorymd: { ...baseline.memorymd, ...fixed.memorymd },
      skills: { ...baseline.skills, content: fixed.skills.content },
    })
    const readFileState = new ReadFileState()
    if (memoryTracker && memoryDirectory) {
      const canonicalIndex = await resolveMemoryCanonicalPath(memoryIndexPath).catch(() => resolve(memoryIndexPath))
      memoryTracker.recordSeen(canonicalIndex, baseline.memorymd.hash, true)
      const snapshot = await readMemoryFileSnapshot(memoryDirectory, canonicalIndex, controller.signal)
      if (snapshot !== undefined && snapshot.hash === baseline.memorymd.hash) {
        readFileState.record(canonicalIndex, snapshot.mtimeMs)
      }
    }
    checkStopped()
    const initial = await log.appendTurnStartAndUserMessage([
      { type: "turn/start", turn, model: selectedModel },
      { type: "user/message", turn, message: { id: randomUUID(), role: "user", content: [{ type: "text", text: prompt }] } },
    ], undefined, checkStopped, updates)
    startedTurn = true
    await publishCommittedEvents(initial)
    if (updates.length) await sessionState.repairDerivedState(await log.readEvents() as SessionEvent[])
    await sessionState.synchronizeSkillStatus(baseline.skills.entries)
    checkStopped()
    const executeTool = createExecuteToolCall(tools, renders, mcp)
    /**
     * 记录本次审批，并按沙箱模式交给模型审核或匹配现有自动批准名单。
     * @param name 触发审批的注册名。
     * @param reason 工具提供的审批说明。
     * @param context 原始调用身份、已校验参数和停止信号。
     * @returns 审核、名单匹配或取消产生的决定。
     * @throws Error 缺少调用身份或审批记录写入失败。
     */
    const approve = async (name: string, reason: string, context: ToolExecutionContext<object>): Promise<ApprovalDecision> => {
      if (!context.toolCallEventId) throw new Error("审批缺少工具调用事件身份")
      const approvalId = randomUUID()
      await appendEvent({ type: "approval/request", turn: context.turn, step: context.step, approvalId,
        toolCallEventId: context.toolCallEventId, toolCallId: context.toolCallId, blockId: context.blockId,
        toolName: name, arguments: context.validatedArguments, reason })
      let decision: ApprovalDecision
      if (mode === "auto") {
        decision = await reviewToolCall(adapter, selectedModel, context, { toolName: name, arguments: context.validatedArguments, reason }, workspace,
          async () => await log.readEvents() as SessionEvent[])
      } else {
        const args = context.validatedArguments
        const group = toolGroup(name, tools, "tty" in args && args.tty === true)
        const approvalName = group === "terminal" ? "terminal" : name
        const matched = request.approveTools.includes(approvalName) || (group !== undefined && request.approveGroups.includes(group))
        decision = context.signal.aborted ? "cancelled" : matched ? "approved" : "denied"
      }
      await appendEvent({ type: "approval/result", turn: context.turn, step: context.step, approvalId, decision })
      return decision
    }
    stage = "execution"
    let synchronizationFailure: { error: unknown } | undefined
    const result = await runAgentLoop({
      turn, model: selectedModel, adapter, content: [], signal: controller.signal, appendEvent,
      appendAssistantResponse: async (blocks, message) => {
        if (finished) throw new Error("Session event log is closed")
        const events = await log.appendAssistantResponse(blocks, message)
        if (message.usage !== undefined) await synchronizeUsage?.()
        await publishCommittedEvents(events)
        return events
      },
      tools: systemTools,
      prepareHistory: async () => modelHistory(system, await log.readEvents() as SessionEvent[]),
      executeTool: async (name, args, context) => {
        if (finished) throw createAbortError()
        if (synchronizationFailure) {
          return renderCommonError({ source: "storage", code: "MCP_META_SYNC_FAILED", message: "MCP 状态同步失败，工具未执行。" })
        }
        if (tools.get(name)?.kind === "builtin" && !allowedSystemTools.has(name)) {
          return renderCommonError({ source: "tool", code: TOOL_NOT_FOUND, message: `未找到可用工具：${name}` })
        }
        return executeTool(name, args, {
          ...context, projectId: "default",
          fileRuntime: {
            projectId: "default", sessionId, tracker, readFileState, requestApproval: approve,
            ...(memoryDirectory && memoryTracker ? {
              memory: { directory: memoryDirectory, access: "read-write" as const, tracker: memoryTracker },
            } : {}),
          },
          processRuntime: { projectId: "default", sessionId, outputDirectory, requestApproval: approve, allowedShell },
          ...(mcp ? { mcpRuntime: {
            projectId: "default", sessionId, contextWindow: adapter.contextWindow,
            readLoadedTools: sessionState.readLoadedMCPTools,
            writeLoadedTools: async (entries, batch) => {
              const inputs = batch ? mcpToolChanges(batch.change, context.turn, context.step, context.toolCallEventId) : []
              if (finished) throw createAbortError()
              const committed = batch ? await log.appendToolResult(() => {
                context.signal.throwIfAborted()
                if (finished) throw createAbortError()
                return toolResultEvent(context, batch.result)
              }, inputs) : []
              if (batch) context.onResultCommitted?.(batch.result)
              try { await sessionState.writeLoadedMCPTools(entries, inputs.length ? committed[inputs.length - 1].seq : undefined) }
              catch (error) {
                if (committed.length > 0) synchronizationFailure = { error }
                throw error
              } finally { await publishCommittedEvents(committed) }
            },
            readSandboxMode: async () => mode, requestApproval: approve,
          } } : {}),
        })
      },
      afterTools: () => { if (synchronizationFailure) throw synchronizationFailure.error },
      beforeStep: async ({ step }) => {
        checkStopped()
        if (step > request.maxSteps) { stop("max_steps"); throw createAbortError() }
      },
    })
    if (!reason) reason = !result.stopped && result.completion === "finished" ? "finished" : "model_incomplete"
  }

  try {
    await Promise.race([execute(), stopped.then(() => new Promise<never>((_resolve, reject) => {
      abandonTimer = setTimeout(() => reject(createAbortError()), CLEANUP_MS)
    }))])
  } catch (failure) {
    const invalidRequest = failure instanceof CliInputError || failure instanceof AdapterRoutingError
    if (!reason || reason === "finished") reason = invalidRequest ? "invalid_request" : "error"
    if (reason === "error" || reason === "invalid_request") error = {
      code: invalidRequest ? "INVALID_REQUEST" : stdoutFailed ? "OUTPUT_FAILED" : "RUN_FAILED",
      stage, message: invalidRequest ? failure.message : "本次运行失败，请检查本地运行记录和配置。",
    }
  } finally {
    clearTimeout(timeout)
    clearTimeout(abandonTimer)
    finished = true
    try { await withinGrace(dispose(), stoppedAt === undefined ? CLEANUP_MS : CLEANUP_MS - (performance.now() - stoppedAt)) }
    catch {
      void dispatcher?.destroy().catch(() => undefined)
      if (reason === "finished" || !reason) reason = "error"
      error ??= { code: "CLEANUP_FAILED", stage: "cleanup", message: "部分资源清理失败或超时。" }
    }
    if (eventLog && startedTurn) {
      const committed: SessionEvent[] = []
      try {
        if (error) committed.push(await eventLog.appendEvent({ type: "app/error", turn, error: { source: "runtime", code: error.code, message: error.message } }))
        const changes = fileTracker?.summarize() ?? []
        if (changes.length) committed.push(await eventLog.appendEvent({ type: "turn/file_changes", turn, files: changes }))
        committed.push(await eventLog.appendEvent({ type: "turn/end", turn, reason: reason === "finished" ? "completed" : reason === "error" || reason === "invalid_request" ? "error" : "stopped" }))
      } catch {
        reason = "error"
        error = { code: "EVENT_WRITE_FAILED", stage: "output", message: "运行记录无法完成写入。" }
      }
      /** stdout 失败统一在日志收尾后处理。 */
      await publishCommittedEvents(committed).catch(() => undefined)
      if (memoryDirectory && memoryTracker) {
        const memoryChanges = memoryTracker.consumeTurnIndexChanges()
        if (memoryChanges.indexModified) {
          await withinGrace(archiveUnreferencedLeaves(memoryDirectory, memoryChanges.removedLeaves), CLEANUP_MS)
            .catch((err) => { console.error("CLI 后台归档记忆叶子失败。", err) })
        }
      }
    }
    try { session?.close() }
    catch {
      reason = "error"
      error ??= { code: "CLEANUP_FAILED", stage: "cleanup", message: "无法关闭 CLI 会话设置库。" }
    }
    process.off("SIGINT", interrupt)
    process.off("SIGTERM", interrupt)
  }
  await outputTail
  if (stdoutFailed) {
    reason = "error"
    error = { code: "OUTPUT_FAILED", stage: "output", message: "stdout 无法完成事件输出。" }
  }
  if (outputPath !== undefined && startedTurn) {
    try {
      await writeOutputFile(outputPath, statistics.answer)
      await writeOutput(process.stderr, `回答文件：${outputPath}\n`).catch(() => undefined)
    } catch {
      reason = "error"
      error = { code: "OUTPUT_FAILED", stage: "output", message: "最终回答无法原子写入输出路径。" }
    }
  }
  if (outputJsonPath !== undefined) {
    let usage: RunResult["metrics"]["usage"] = null
    try { usage = await readSessionUsage?.() ?? null }
    catch {
      reason = "error"
      error ??= { code: "USAGE_READ_FAILED", stage: "output", message: "无法读取已保存的会话用量。" }
    }
    const finalReason = reason ?? "error"
    const result: RunResult = {
      session_id: sessionId, status: resultStatus(finalReason), stop_reason: finalReason,
      answer: statistics.answer, answer_complete: finalReason === "finished", model, record_directory: recordDirectory, event_log_path: eventLogPath,
      metrics: { turns: statistics.turns, steps: statistics.steps, tool_calls: statistics.toolCalls, duration_ms: Math.round(performance.now() - startedAt),
        usage },
      ...(error ? { error } : {}),
    }
    try {
      await writeOutputFile(outputJsonPath, `${JSON.stringify(result, null, 2)}\n`)
      await writeOutput(process.stderr, `运行结果文件：${outputJsonPath}\n`).catch(() => undefined)
    } catch {
      reason = "error"
      error = { code: "OUTPUT_FAILED", stage: "output", message: "运行结果无法原子写入 JSON 输出路径。" }
    }
  }
  if (error) await writeOutput(process.stderr, `${error.code}: ${error.message}\n`).catch(() => undefined)
  process.stdout.off("error", outputError)
  return exitCode(reason ?? "error")
}

if (typeof require !== "undefined" && require.main === module) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code
    /** 先让 Node 排空网络/原生句柄的 close 回调；仅残留句柄阻止退出时才强制结束。 */
    setTimeout(() => process.exit(code), 1000).unref()
  }, () => {
    process.stderr.write("CLI 启动失败。\n", () => process.exit(1))
  })
}
