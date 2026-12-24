import { homedir } from "node:os"
import { isDeepStrictEqual } from "node:util"
import { canonicalPath } from "../filesystem/index.ts"
import type { SandboxMode } from "../../../session/src/session-state.ts"
import type { ToolExecutionContext, ProcessToolRuntimeContext } from "../types.ts"
import type { MxcBackend, MxcProcessAccess } from "../security/mxc.ts"
import { authorizeUnrestricted, grantPermissions, reviewPermissions, workspacePermissions,
  type ExecutionPermission, type ToolPermissions } from "../security/permissions.ts"
import type { AppError } from "../../../error/src/types.ts"
import type { ShellCommandApprovalPayload } from "../../../session/src/events.ts"

/** 执行时从数据库重读的权限和初始 cwd。 */
export interface ProcessAccessState {
  /** 当前 Session Meta 的沙箱模式。 */
  sandboxMode: SandboxMode
  /** 第一个关联目录或分组 workspace。 */
  cwd: string
  /** 当前工作区和关联目录。 */
  roots?: readonly string[]
  /** 对话保存的长期授权。 */
  permissions?: ToolPermissions
}
/**
 * 读取当前对话的权限与新进程初始工作目录；实现不得跨调用缓存数据库结果。
 *
 * @param projectId - 对话所属的 Project ID 或 default 分组身份。
 * @param sessionId - 用于读取当前 Session Meta 的对话身份。
 * @returns 本次读取的沙箱模式和工作目录。
 * @throws Error - 配置、Meta 或工作区记录缺失或损坏；工具执行入口负责转换为错误结果。
 */
export type LoadProcessAccess = (projectId: string, sessionId: string) => ProcessAccessState

/**
 * 验证原生进程上下文。完全访问直接执行，其他模式根据命令检查或会话权限等待审批。
 * @param name - 当前请求执行的进程工具名称，用于审批记录和原因说明。
 * @param context - 已检查的业务参数、调用身份、取消信号和 Runtime 注入资源。
 * @param load - 从数据库读取当前权限与工作目录的端口。
 * @param commandApproval Bash 或 PowerShell 的免审判定；false 表示可使用受限启动环境直接执行。
 * @returns Runtime 控制的 Session 资源和最新读取的工作目录。
 * @throws Error - 上下文缺失、审批拒绝、取消或配置读取失败；业务工具负责转换为 AppError。
 */
export async function authorizeProcess(name: string, context: ToolExecutionContext<object>, load: LoadProcessAccess,
  commandApproval?: (state: ProcessAccessState) => Promise<string | false>,
): Promise<{ runtime: ProcessToolRuntimeContext; cwd: string; constrained?: boolean }> {
  const runtime = context.processRuntime
  if (!runtime) throw processException("PROCESS_RUNTIME_MISSING", "当前 Session 缺少进程工具上下文")
  if (commandApproval) {
    const state = load(runtime.projectId, runtime.sessionId)
    if (state.sandboxMode === "full-access") {
      if (context.signal.aborted) throw processException("CANCELLED", "工具调用已取消")
      return { runtime, cwd: state.cwd }
    }
    const reason = await commandApproval(state)
    if (reason !== false) await approveProcessCommand(name, reason, context)
    if (context.signal.aborted) throw processException("CANCELLED", "工具调用已取消")
    if (!isDeepStrictEqual(state, load(runtime.projectId, runtime.sessionId))) {
      throw processException("SHELL_ACCESS_CHANGED", "命令检查期间会话权限或工作目录发生变化，请重新发起调用")
    }
    return { runtime, cwd: state.cwd, constrained: reason === false }
  }
  let approved = false
  for (let attempt = 0; attempt < 2; attempt++) {
    const state = load(runtime.projectId, runtime.sessionId)
    if (!approved && state.sandboxMode !== "full-access") {
      const decision = await runtime.requestApproval(name, "tty" in context.validatedArguments && context.validatedArguments.tty ? "启动交互终端，授权持续到终端退出" : `执行进程工具需要授权：${name}`, context)
      if (decision !== "approved") throw processException(decision === "cancelled" ? "CANCELLED" : "APPROVAL_DENIED", decision === "cancelled" ? "工具调用已取消" : "进程操作未获批准")
      approved = true
    }
  }
  if (context.signal.aborted) throw processException("CANCELLED", "工具调用已取消")
  return { runtime, cwd: load(runtime.projectId, runtime.sessionId).cwd }
}

/**
 * 等待完整命令的审批，保留拒绝和取消的区别。
 * @param name 工具名称。
 * @param reason 完整命令不能使用免审批规则的原因。
 * @param context 原始调用身份、已校验参数和取消信号。
 * @param commandApproval 就绪权限表生成的候选。
 * @param unrestricted 是否显式要求完全访问。
 * @returns 是否选择将规则保存到项目。
 * @throws Error 审批被拒绝或调用已取消。
 */
export async function approveProcessCommand(name: string, reason: string, context: ToolExecutionContext<object>,
  commandApproval?: ShellCommandApprovalPayload, unrestricted = false): Promise<boolean> {
  const runtime = context.processRuntime
  if (!runtime) throw processException("PROCESS_RUNTIME_MISSING", "当前 Session 缺少进程工具上下文")
  if (context.signal.aborted) throw processException("CANCELLED", "工具调用已取消")
  const decision = await runtime.requestApproval(name, reason, context, commandApproval, unrestricted)
  if (decision === "cancelled" || context.signal.aborted) throw processException("CANCELLED", "工具调用已取消")
  if (decision === "approved_and_persist" && commandApproval) return true
  if (decision !== "approved") throw processException("APPROVAL_DENIED", "进程操作未获批准")
  return false
}
/**
 * 解析桌面 Shell 或 PTY 新建的启动方式。只在模型显式选择相应执行模式时发起审批。
 * @param name 启动进程的模型工具名。
 * @param command 此次启动将执行的完整命令。
 * @param execution 已校验的执行模式及可选临时申请。
 * @param context 当前工具调用和 Session 注入的资源。
 * @param load 读取会话最新权限与工作区。
 * @param tty 是否批准持久终端。
 * @param backend 启动检测结果；null 表示受阻。
 * @param commandPermissionHandled 显式完全访问由项目命令权限流程统一处理。
 * @returns 启动使用的工作目录、会话资源及可选的 MXC 配置。
 * @throws Error 权限被拒绝、调用被取消或当前模式不可用。
 */
export async function authorizeSandboxedProcess(
  name: "shell", command: string, execution: ExecutionPermission, context: ToolExecutionContext<object>,
  load: LoadProcessAccess, backend: MxcBackend | null, tty = false, commandPermissionHandled = false,
): Promise<{ runtime: ProcessToolRuntimeContext; cwd: string; access?: MxcProcessAccess }> {
  const runtime = context.processRuntime
  if (!runtime) throw processException("PROCESS_RUNTIME_MISSING", "当前 Session 缺少进程工具上下文")
  const read = () => load(runtime.projectId, runtime.sessionId)
  const unrestricted = execution.mode === "unrestricted"
  const sessionFullAccess = read().sandboxMode === "full-access"
  if (unrestricted && !sessionFullAccess && !commandPermissionHandled) await authorizeUnrestricted(name, { command, tty }, context)
  if (context.signal.aborted) throw processException("CANCELLED", "工具调用已取消")
  if (!backend) {
    if (!unrestricted) throw processException("SANDBOX_BLOCKED", "当前沙箱模式受限，无法使用该模式，请使用 unrestricted 模式")
    return { runtime, cwd: read().cwd }
  }
  const full = unrestricted || sessionFullAccess
  if (full) {
    const { cwd } = read()
    if (tty && backend === "bubblewrap") {
      const path = await canonicalPath(homedir())
      return { runtime, cwd, access: { backend, policy: { paths: [{ path, access: "WRITE" }], network: true } } }
    }
    return { runtime, cwd }
  }
  const approved = execution.mode === "temporary"
    ? (await reviewPermissions(name, execution.permissions, "temporary", context, { command, tty })).approved : []
  const { cwd, sandboxMode, roots, permissions } = read()
  const base = await workspacePermissions(sandboxMode, roots ?? [cwd], permissions ?? { paths: [], network: false })
  if (context.signal.aborted) throw processException("CANCELLED", "工具调用已取消")
  return { runtime, cwd, access: { backend, policy: grantPermissions(base, approved) } }
}

/**
 * 构造带稳定错误码的异常，供进程操作抛出并由工具边界转换。
 * @param code - Runtime 使用的稳定错误码。
 * @param message - 可以向调用方公开的错误说明。
 * @returns 带 code 属性的 Error；本函数只构造异常，不抛出它。
 */
export function processException(code: string, message: string): Error { return Object.assign(new Error(message), { code }) }
/**
 * 将进程边界捕获的异常转为工具 AppError，不添加业务输出或内部堆栈。
 * @param error - 捕获的未知异常或带错误码的 Error。
 * @param fallback - 异常没有字符串 code 属性时使用的默认错误码。
 * @returns source 为 tool 的错误对象，保留可用的错误码和说明。
 */
export function processError(error: unknown, fallback: string): AppError {
  return { source: "tool", code: error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : fallback, message: error instanceof Error ? error.message : "进程工具执行失败" }
}
