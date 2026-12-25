import { approveProcessCommand, authorizeProcess, authorizeSandboxedProcess, processError, processException, type LoadProcessAccess } from "../process/access.ts"
import { isDeepStrictEqual } from "node:util"
import { isPlainRecord, registerTool, type RenderRegistry, type ToolRegistry } from "../tool-registry.ts"
import { renderShell } from "../render/process.ts"
import type { MxcBackend, MxcProcessAccess } from "../security/mxc.ts"
import { executionPermissionProperties, readExecutionPermission, workspacePermissions } from "../security/permissions.ts"
import type { ToolExecutionContext } from "../types.ts"
import type { ShellRouter } from "./router.ts"
import type { ShellInput, ShellInteraction, ShellResult } from "./types.ts"
import { commandApprovalReason } from "./command-approval.ts"
import { commandCandidate, commandRuleKey, matchesCommandRule } from "./command-permissions.ts"
import { splitCommand } from "./command-prefix-tree.ts"
import type { ProjectCommandPermissionStore } from "./project-permission-store.ts"
export * from "./types.ts"
export * from "./router.ts"
export * from "./backend.ts"

const windowFields = {
  maxBytes: { type: "integer", minimum: 1024, maximum: 32768, default: 16384 },
  yieldTimeMs: { type: "integer", minimum: 100, maximum: 30000, default: 1000 },
}
/**
 * @param message The rejected field and its expected value.
 * @returns A Shell argument error for the tool result.
 */
function invalid(message: string) {
  return { success: false, error: { source: "tool", code: "INVALID_TOOL_ARGUMENTS", message } } as const
}

/**
 * @param value 原始参数。
 * @param fields 入口允许的字段。
 * @returns 仅缺省字段使用默认值，其他不合法输入返回空。
 */
function readWindow(value: Record<string, unknown>, fields: object) {
  if (Object.keys(value).some(key => !Object.hasOwn(fields, key))) return
  const maxBytes = "maxBytes" in value ? value.maxBytes : windowFields.maxBytes.default
  const yieldTimeMs = "yieldTimeMs" in value ? value.yieldTimeMs : windowFields.yieldTimeMs.default
  if (typeof maxBytes === "number" && Number.isInteger(maxBytes) && maxBytes >= 1024 && maxBytes <= 32768 &&
    typeof yieldTimeMs === "number" && Number.isInteger(yieldTimeMs) && yieldTimeMs >= 100 && yieldTimeMs <= 30000) {
    return { maxBytes, yieldTimeMs }
  }
}

/**
 * @param context 可信角色和 CLI 类别过滤器。
 * @param tty 已校验的创建模式或归属检查后的记录模式。
 * @returns 当前宿主及角色是否允许该模式。
 */
function allowed(context: ToolExecutionContext<object>, tty: boolean): boolean {
  return !(tty && context.teamRuntime?.role === "router") && (context.processRuntime?.allowedShell?.(tty) ?? true)
}

/**
 * 登记一对独占工具。权限仅在创建时审批。
 * @param tools 业务注册表。
 * @param renders 模型结果渲染表。
 * @param router 宿主共享管理器。
 * @param loadAccess 当前会话权限和工作目录。
 * @param sandbox 桌面后端，null 表示受阻，CLI 省略。
 * @param permissionStore 桌面宿主共享的项目权限表，CLI 省略。
 * @param background 桌面宿主支持退出唤醒时启用。
 * @throws Error 工具名称重复。
 */
export function registerShellTools(tools: ToolRegistry, renders: RenderRegistry, router: ShellRouter, loadAccess: LoadProcessAccess,
  sandbox?: MxcBackend | null, permissionStore?: ProjectCommandPermissionStore, background = false): void {
  const fields = { command: { type: "string", minLength: 1 }, tty: { type: "boolean", default: false },
    ...(background && { background: { type: "boolean", default: false,
      description: "Non-PTY only. Return sessionId immediately without reading. On exit the desktop wakes this session once. Normal timeout applies." } }),
    ...windowFields, ...(sandbox === undefined ? {} : executionPermissionProperties) }
  registerTool<ShellInput, ShellResult>(tools, renders, {
    kind: "builtin",
    definition: { name: "shell", description: router.description(background),
      inputSchema: { type: "object", properties: fields, required: ["command"], additionalProperties: false } },
    validateArguments(value) {
      if (!isPlainRecord(value) || typeof value.command !== "string" || !value.command.trim()) {
        return invalid("command must be a nonblank string.")
      }
      if (permissionStore && value.command.includes("\0")) return invalid("command must not contain NUL characters.")
      const tty = "tty" in value ? value.tty : false
      const window = readWindow(value, fields)
      const execution = readExecutionPermission(value)
      if (typeof tty !== "boolean") return invalid("tty must be a boolean.")
      if ("background" in value && (!background || typeof value.background !== "boolean" || (tty && value.background))) {
        return invalid("background must be a boolean and can only be enabled for non-interactive desktop commands.")
      }
      if (!execution) return invalid("permissions is required when mode is temporary and is only allowed in that mode.")
      if (!window) return invalid("Check maxBytes, yieldTimeMs, and any unknown arguments.")
      return { success: true, data: { command: value.command, tty, execution, ...(value.background === true && { background: true }), ...window } }
    },
    async execute(input, context) {
      try {
        if (!allowed(context, input.tty)) throw processException("SHELL_FORBIDDEN", "当前会话未允许此 Shell 类别")
        const shell = router.resolveShell()
        const inspect = shell.kind === "bash" || shell.kind === "pwsh" || shell.kind === "powershell"
        /** 根据本次启动策略判断完整命令。 */
        const check = async (state: ReturnType<LoadProcessAccess>, access?: MxcProcessAccess) => {
          const policy = access?.policy ?? await workspacePermissions(
            state.sandboxMode, state.roots ?? [state.cwd], state.permissions ?? { paths: [], network: false },
          )
          return commandApprovalReason(shell.kind, input.command, input.tty, state.cwd, policy, access !== undefined)
        }
        if (sandbox === undefined) {
          const launch = await authorizeProcess("shell", context, loadAccess, inspect ? check : undefined)
          return await router.execute(input, { ...launch, shell }, context.toolCallId, context.signal)
        }
        const runtime = context.processRuntime
        if (!runtime) throw processException("PROCESS_RUNTIME_MISSING", "当前 Session 缺少进程工具上下文")
        const explicit = input.execution.mode === "unrestricted"
        if (explicit && context.teamRuntime?.role === "member") {
          throw processException("APPROVAL_DENIED", "团队成员不能显式申请完全访问")
        }
        const read = () => loadAccess(runtime.projectId, runtime.sessionId)
        const state = read()
        const verifyAccess = () => {
          if (context.signal.aborted) throw processException("CANCELLED", "工具调用已取消")
          if (!isDeepStrictEqual(state, read())) {
            throw processException("SHELL_ACCESS_CHANGED", "命令检查期间会话权限或工作目录发生变化，请重新发起调用")
          }
        }
        const executionScope = explicit || (input.execution.mode === "default" && state.sandboxMode === "full-access")
          ? "unrestricted" : "sandbox"
        const permissions = sandbox === null && !explicit ? undefined : await permissionStore?.getOrLoad(runtime.projectId)
        const ready = permissions?.status === "ready"
        const launch = await authorizeSandboxedProcess("shell", input.command, input.execution, context, loadAccess, sandbox, input.tty, ready)
        verifyAccess()
        let constrained = false
        if (ready) {
          const segments = splitCommand(shell.kind, input.command)
          const whole = { text: input.command.trim(), tokens: [], prefixEligible: false, piped: false }
          const rules = permissions.rules.filter(rule => rule.shell === shell.kind &&
            (rule.scope === executionScope || rule.scope === "any"))
          if (rules.some(rule => rule.effect === "deny" &&
              (matchesCommandRule(rule, whole) || segments.some(segment => matchesCommandRule(rule, segment))))) {
            throw processException("APPROVAL_DENIED", "命令命中项目权限表的拒绝规则")
          }
          const staticPolicy = inspect && !input.tty && !explicit
            ? launch.access?.policy ?? await workspacePermissions(state.sandboxMode, state.roots ?? [launch.cwd],
              state.permissions ?? { paths: [], network: false })
            : undefined
          const reason = staticPolicy ? await commandApprovalReason(shell.kind, input.command, false, launch.cwd,
            staticPolicy, launch.access !== undefined)
            : input.tty ? "启动交互终端，授权持续到终端退出" : "执行 Shell 命令需要授权"
          constrained = reason === false
          const allow = rules.filter(rule => rule.effect === "allow")
          const wholeAllowed = allow.some(rule => matchesCommandRule(rule, whole))
          const candidates = new Map<string, ReturnType<typeof commandCandidate>>()
          let autoAllowedCount = 0
          for (const [index, segment] of segments.entries()) {
            const needsSandbox = segment.piped || segments[index + 1]?.piped || segment.conditional
            const staticallyAllowed = constrained || (staticPolicy && segment.prefixEligible &&
              (!needsSandbox || (launch.access && !launch.access.policy.network)) &&
              await commandApprovalReason(shell.kind, segment.text, false, launch.cwd,
                staticPolicy, launch.access !== undefined, true, segment.piped) === false)
            if (wholeAllowed || staticallyAllowed || allow.some(rule => matchesCommandRule(rule, segment))) {
              autoAllowedCount++
            } else {
              const candidate = commandCandidate(shell.kind, segment)
              candidates.set(commandRuleKey(candidate), candidate)
            }
          }
          if (candidates.size) {
            const degradedToFullCommand = candidates.size > 4
            const selected = degradedToFullCommand ? [commandCandidate(shell.kind, whole)] : [...candidates.values()]
            verifyAccess()
            const persist = await approveProcessCommand("shell", (reason || "执行 Shell 命令需要授权") +
              "。待审规则：" + selected.map(candidate => candidate.entry).join("，"), context, {
              command: input.command, shell: shell.kind, executionScope, candidates: selected, degradedToFullCommand, autoAllowedCount,
            }, explicit)
            verifyAccess()
            if (persist) await permissionStore!.appendAllowRules(runtime.projectId, executionScope, selected, verifyAccess)
          }
        } else if (inspect && !explicit) {
          const reason = await check({ ...state, cwd: launch.cwd }, launch.access)
          constrained = reason === false
          if (reason !== false) await approveProcessCommand("shell", reason, context)
        } else if (permissions?.status === "invalid" && !explicit) {
          await approveProcessCommand("shell", input.tty ? "启动交互终端，授权持续到终端退出" : "执行 Shell 命令需要授权", context)
        }
        verifyAccess()
        return await router.execute(input, { ...launch, shell, constrained }, context.toolCallId, context.signal)
      } catch (error) { return processError(error, "SHELL_EXECUTION_FAILED") }
    }, render: renderShell,
  })
  const interaction = { sessionId: { type: "integer", minimum: 1000, maximum: 9999 }, chars: { type: "string" }, ...windowFields }
  registerTool<ShellInteraction, ShellResult>(tools, renders, {
    kind: "builtin",
    definition: { name: "shell_input", description: "Read unread output with empty chars, or send exact characters to a running PTY. Include a carriage return to submit a command. Returns only this output." +
      (background ? " After a background exit notification, pass its sessionId and empty chars to collect output through the final exit status." : ""),
      inputSchema: { type: "object", properties: interaction, required: ["sessionId", "chars"], additionalProperties: false } },
    validateArguments(value) {
      if (!isPlainRecord(value) || typeof value.chars !== "string") return invalid("chars must be a string.")
      if (typeof value.sessionId !== "number" ||
        !Number.isInteger(value.sessionId) || value.sessionId < 1000 || value.sessionId > 9999) {
        return invalid("sessionId must be an integer from 1000 to 9999.")
      }
      const window = readWindow(value, interaction)
      return window ? { success: true, data: { sessionId: value.sessionId, chars: value.chars, ...window } }
        : invalid("Check maxBytes, yieldTimeMs, and any unknown arguments.")
    },
    async execute(input, context) {
      try {
        if (!context.processRuntime) throw processException("PROCESS_RUNTIME_MISSING", "当前 Session 缺少进程工具上下文")
        return await router.input(input, context.processRuntime, context.signal, tty => allowed(context, tty))
      } catch (error) { return processError(error, "SHELL_INPUT_FAILED") }
    }, render: renderShell,
  })
}
