import { authorizeProcess, authorizeSandboxedProcess, processError, processException, type LoadProcessAccess } from "../process/access.ts"
import { isPlainRecord, registerTool, type RenderRegistry, type ToolRegistry } from "../tool-registry.ts"
import { renderShell } from "../render/process.ts"
import type { MxcBackend } from "../security/mxc.ts"
import { executionPermissionProperties, readExecutionPermission } from "../security/permissions.ts"
import type { ToolExecutionContext } from "../types.ts"
import type { ShellRouter } from "./router.ts"
import type { ShellInput, ShellInteraction, ShellResult } from "./types.ts"
export * from "./types.ts"
export * from "./router.ts"
export * from "./backend.ts"

const windowFields = {
  maxBytes: { type: "integer", minimum: 1024, maximum: 32768, default: 16384 },
  yieldTimeMs: { type: "integer", minimum: 100, maximum: 30000, default: 1000 },
}
const invalid = { success: false, error: { source: "tool", code: "INVALID_TOOL_ARGUMENTS", message: "Shell 参数无效" } } as const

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
 * @throws Error 工具名称重复。
 */
export function registerShellTools(tools: ToolRegistry, renders: RenderRegistry, router: ShellRouter, loadAccess: LoadProcessAccess, sandbox?: MxcBackend | null): void {
  const fields = { command: { type: "string", minLength: 1 }, tty: { type: "boolean", default: false },
    ...windowFields, ...(sandbox === undefined ? {} : executionPermissionProperties) }
  registerTool<ShellInput, ShellResult>(tools, renders, {
    kind: "builtin",
    definition: { name: "shell", description: router.description(),
      inputSchema: { type: "object", properties: fields, required: ["command"], additionalProperties: false } },
    validateArguments(value) {
      if (!isPlainRecord(value) || typeof value.command !== "string" || !value.command.trim()) return invalid
      const tty = "tty" in value ? value.tty : false
      const window = readWindow(value, fields)
      const execution = readExecutionPermission(value)
      if (!window || typeof tty !== "boolean" || !execution) return invalid
      return { success: true, data: { command: value.command, tty, execution, ...window } }
    },
    async execute(input, context) {
      try {
        if (!allowed(context, input.tty)) throw processException("SHELL_FORBIDDEN", "当前会话未允许此 Shell 类别")
        const launch = sandbox === undefined
          ? await authorizeProcess("shell", context, loadAccess)
          : await authorizeSandboxedProcess("shell", input.command, input.execution, context, loadAccess, sandbox, input.tty)
        return await router.execute(input, launch, context.toolCallId, context.signal)
      } catch (error) { return processError(error, "SHELL_EXECUTION_FAILED") }
    }, render: renderShell,
  })
  const interaction = { sessionId: { type: "integer", minimum: 1000, maximum: 9999 }, chars: { type: "string" }, ...windowFields }
  registerTool<ShellInteraction, ShellResult>(tools, renders, {
    kind: "builtin",
    definition: { name: "shell_input", description: "Read unread output with empty chars, or send exact characters to a running PTY. Include a carriage return to submit a command. Returns only this output.",
      inputSchema: { type: "object", properties: interaction, required: ["sessionId", "chars"], additionalProperties: false } },
    validateArguments(value) {
      if (!isPlainRecord(value) || typeof value.chars !== "string" || typeof value.sessionId !== "number" ||
        !Number.isInteger(value.sessionId) || value.sessionId < 1000 || value.sessionId > 9999) return invalid
      const window = readWindow(value, interaction)
      return window ? { success: true, data: { sessionId: value.sessionId, chars: value.chars, ...window } } : invalid
    },
    async execute(input, context) {
      try {
        if (!context.processRuntime) throw processException("PROCESS_RUNTIME_MISSING", "当前 Session 缺少进程工具上下文")
        return await router.input(input, context.processRuntime, context.signal, tty => allowed(context, tty))
      } catch (error) { return processError(error, "SHELL_INPUT_FAILED") }
    }, render: renderShell,
  })
}
