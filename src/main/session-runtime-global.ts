/** 进程启动时创建一次的 Session Runtime 共享能力。 */

import { SkillManager } from "../../runtime/skill/src/index.ts"
import { registerSkillTools } from "../../runtime/tools/src/skill/index.ts"
import { isAbsolute } from "node:path"
import type { ModelAdapter, ModelRef, UnifiedToolDefinition } from "../../runtime/model/src/types.ts"
import type { ExecuteToolCall } from "../../runtime/agent/src/loop.ts"
import type { ToolCallContext, ToolResult } from "../../runtime/tools/src/types.ts"
import { createExecuteToolCall, registerShellTools, registerMCPTools, registerPermissionTool, SessionReadFileStateStore, ShellRouter, type MxcBackend, type RenderRegistry, type ToolRegistry } from "../../runtime/tools/src/index.ts"
import { MCPManager } from "../../runtime/mcp/src/index.ts"
import { writeMxcEnvironmentConfig, type ConfigFilePaths } from "./config-files.ts"
import { DEFAULT_MXC_ENVIRONMENT_CONFIG, type MxcEnvironmentConfig } from "../../runtime/tools/src/security/mxc-environment-config.ts"
import type { ShellSettings } from "../../runtime/tools/src/shell/types.ts"
import { createTurnModelAdapter } from "./model-adapters.ts"
import { resolveProjectContext } from "./project-context.ts"
import { estimateLocalTokens } from "./token-estimator.ts"
import { loadFileAccessState } from "./file-access.ts"
import { registerTeamTools } from "../../runtime/tools/src/team/index.ts"
import { registerUpdatePlanTool } from "../../runtime/tools/src/plan/index.ts"
import { registerAskUserTool } from "../../runtime/tools/src/ask-user/index.ts"
import { ProjectCommandPermissionStore } from "../../runtime/tools/src/shell/project-permission-store.ts"

/**
 * 持有应用启动时确定的配置路径、工具注册表和共享进程路由。
 * 执行资源由 ShellRouter 按 Project 与 Session 身份管理，以便跨 Runtime 活动期复用；Session 持久化状态和 Turn 生命周期仍由 SessionRuntime 管理。
 */
export class SessionRuntimeGlobal {
  private readonly paths: ConfigFilePaths
  private readonly toolRegistry: ToolRegistry
  private readonly toolExecutor: ExecuteToolCall
  private mxcEnvironment: MxcEnvironmentConfig
  /** 全应用共享 Shell 进程资源。 */
  readonly shellRouter: ShellRouter
  /** 运行期按对话懒加载的内存文件读取状态表，不跨重启持久化。 */
  readonly readFileStates = new SessionReadFileStateStore()
  /** 桌面端按项目共享的命令和 MCP 权限表。 */
  readonly commandPermissions: ProjectCommandPermissionStore
  /** 全应用共享连接与目录，Session 载入状态由各自 SessionState 保存。 */
  readonly mcpManager = new MCPManager(estimateLocalTokens)
  /**
   * 全局共享的 Skill 来源配置与读取能力；对话载入历史由各自的 SessionState 保存。
   */
  readonly skillManager: SkillManager

  /**
   * 绑定启动路径与注册表，成对登记 Shell、PTY、Skill 和 MCP 发现工具并创建统一执行入口；构造时不启动外部进程或连接。
   *
   * @param paths - 启动时初始化的配置根目录及各数据库路径。
   * @param toolRegistry - 应用共用的模型工具定义和业务执行注册表。
   * @param renderRegistry - 应用共用的工具结果整理器注册表。
   * @param sandbox 桌面启动探测结果。
   * @param settings 当前生效的 Shell 设置。
   * @param mxcEnvironment 启动读取的 MXC 环境策略，省略时使用 SDK 默认环境。
   * @throws Error - 配置根目录无效，或 Shell、PTY、MCP、Skill 工具登记失败；启动装配负责报告初始化错误。
   */
  constructor(
    paths: ConfigFilePaths,
    toolRegistry: ToolRegistry,
    renderRegistry: RenderRegistry,
    sandbox?: MxcBackend | null,
    mxcEnvironment: MxcEnvironmentConfig = { ...DEFAULT_MXC_ENVIRONMENT_CONFIG, excludedVariables: [] },
    settings?: () => ShellSettings,
  ) {
    if (!isAbsolute(paths.rootDir)) {
      throw new Error("Project Context 根目录必须是绝对路径：" + paths.rootDir)
    }
    this.skillManager = new SkillManager(paths.rootDir, estimateLocalTokens)
    this.paths = paths
    this.toolRegistry = toolRegistry
    this.mxcEnvironment = structuredClone(mxcEnvironment)
    /** @returns 新进程请求在构造环境时读取的当前生效配置。 */
    const readMxcEnvironment = () => this.mxcEnvironment
    this.shellRouter = new ShellRouter(settings, readMxcEnvironment)
    const loadProcessAccess = (projectId: string, sessionId: string) => {
      const state = loadFileAccessState(this.paths, projectId, sessionId)
      return { ...state, cwd: state.roots[1] ?? state.roots[0] }
    }
    this.commandPermissions = new ProjectCommandPermissionStore(paths.rootDir)
    registerShellTools(toolRegistry, renderRegistry, this.shellRouter, loadProcessAccess, sandbox, this.commandPermissions)
    if (sandbox !== undefined) registerPermissionTool(toolRegistry, renderRegistry, loadProcessAccess)
    registerMCPTools(toolRegistry, renderRegistry, this.mcpManager)
    registerSkillTools(toolRegistry, renderRegistry, this.skillManager)
    registerTeamTools(toolRegistry, renderRegistry)
    registerUpdatePlanTool(toolRegistry, renderRegistry)
    registerAskUserTool(toolRegistry, renderRegistry)
    this.toolExecutor = createExecuteToolCall(toolRegistry, renderRegistry, this.mcpManager)
  }

  /** @returns 当前生效的 MXC 环境配置副本，仅包含模式和变量名称。 */
  getMxcEnvironmentConfig(): MxcEnvironmentConfig {
    return structuredClone(this.mxcEnvironment)
  }

  /**
   * 在配置文件保存成功后替换供后续 MXC 进程启动读取的快照。
   * @param input 可信设置 IPC 提交的待校验配置。
   * @returns 本次成功保存的配置副本。
   * @throws Error 配置无效或磁盘保存失败，原生效配置保留。
   */
  async setMxcEnvironmentConfig(input: unknown): Promise<MxcEnvironmentConfig> {
    this.mxcEnvironment = await writeMxcEnvironmentConfig(this.paths.configPath, input)
    return this.getMxcEnvironmentConfig()
  }

  /**
   * 关闭永久退出协作的 Team Session 所持有的活动终端，并释放其内存文件读取状态。
   * @param projectId 当前成员所属 Project。
   * @param sessionId 已提交关闭状态的成员 ID。
   * @returns 所有活动终端已完成清理后解析。
   * @throws AggregateError 当某个终端无法清理时抛出。
   */
  async closeSessionTerminals(projectId: string, sessionId: string): Promise<void> {
    this.readFileStates.delete(projectId, sessionId)
    await this.shellRouter.dispose(projectId, sessionId)
  }

  /**
   * 应用退出时释放权限表监听、内存文件状态，并并发清理共享 Shell、PTY 和 MCP 资源。
   *
   * @returns 全部进程工具清理完成时兑现的 Promise。
   * @throws AggregateError - 一个或多个清理任务失败；Electron 宿主负责记录并完成退出流程。
   */
  async disposeProcessTools(): Promise<void> {
    this.readFileStates.clear()
    this.commandPermissions.dispose()
    const results = await Promise.allSettled([this.shellRouter.dispose(), this.mcpManager.dispose()])
    const errors = results.filter((result) => result.status === "rejected").map((result) => result.reason)
    if (errors.length) throw new AggregateError(errors, "部分进程工具清理失败")
  }

  /**
   * 使用现有 Project Context 解析逻辑读取对应分组。
   * @param projectId 当前 Session 所属 Project/default 分组。
   * @returns 该分组的工作区说明和基线读取能力。
   * @throws Error Project 配置或目录不可用。
   */
  resolveProjectContext(projectId: string): ReturnType<typeof resolveProjectContext> {
    return resolveProjectContext({
      rootDirectory: this.paths.rootDir,
      skillManager: this.skillManager,
    }, projectId)
  }

  /**
   * 使用现有本地 Token 估算器计算 Skill 元信息。
   *
   * @param description 要估算的 Skill 元信息文本。
   * @returns 用于上下文计算的本地 Token 估算值。
   */
  estimateSkillTokens(description: string): number {
    return estimateLocalTokens(description)
  }

  /**
   * 每次调用现有模型工厂创建一个 Turn 的 Adapter。
   * @param model 当前 Turn 的模型引用。
   * @returns 此 Turn 独占的 Adapter。
   * @throws Error 模型配置或凭据不可用。
   */
  createTurnModelAdapter(model: ModelRef): Promise<ModelAdapter> {
    return createTurnModelAdapter(this.paths, model)
  }

  /**
   * 组合基础内置工具和当前 Session 的有效 MCP 定义。
   *
   * @param mcpDefinitions 当前 Session 依据 Meta 和有效 Catalog 生成的定义；省略时只返回内置工具。
   * @returns 当前模型请求可使用的工具定义副本，不把全局 Catalog 自动暴露给其他 Session。
   */
  listToolDefinitions(mcpDefinitions: readonly UnifiedToolDefinition[] = []): UnifiedToolDefinition[] {
    const builtin = this.toolRegistry.listDefinitions().filter((tool) => this.toolRegistry.get(tool.name)?.kind === "builtin")
    return [...builtin, ...mcpDefinitions].map((tool) => tool.name === "shell"
      ? { ...structuredClone(tool), description: this.shellRouter.description() }
      : structuredClone(tool))
  }

  /**
   * 通过启动时创建的统一执行器运行一次工具调用。
   * @param name 工具名称。
   * @param args 模型给出的原始参数。
   * @param context 当前工具调用身份和 Session 执行上下文。
   * @returns 现有统一工具执行器的结果。
   */
  executeTool(
    name: string,
    args: unknown,
    context: ToolCallContext,
  ): Promise<ToolResult> {
    return this.toolExecutor(name, args, context)
  }
}
