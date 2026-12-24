import type { AppError } from "../../../error/src/types.ts"
import { canonicalPath } from "../filesystem/index.ts"
import { processError, type LoadProcessAccess } from "../process/access.ts"
import { registerTool, type RenderRegistry, type ToolRegistry } from "../tool-registry.ts"
import { isPermissionRequest, permissionError, permissionRequestSchema, reviewPermissions, type PermissionItem, type PermissionRequest } from "./permissions.ts"

/** 已完成审批批次的模型结果。 */
interface PermissionRequestResult {
  /** 本次审批项数。 */ total: number
  /** 已批准并写入会话的项数。 */ approved: number
  /** 已明确拒绝的项数。 */ rejected: number
  /** 拒绝项的类型和相关路径。 */ rejectedRequests: PermissionItem[]
}

/**
 * 注册模型主动发起的会话长期授权工具。
 * @param tools 模型工具注册表。
 * @param renders 工具结果注册表。
 * @param loadAccess 读取当前会话沙箱模式；处于完全访问时跳过审批且不写入持久授权。
 * @throws Error 工具已注册或定义无效。
 */
export function registerPermissionTool(tools: ToolRegistry, renders: RenderRegistry, loadAccess?: LoadProcessAccess): void {
  registerTool<PermissionRequest, PermissionRequestResult | AppError>(tools, renders, {
    kind: "builtin",
    definition: {
      name: "request_permissions",
      description: "Request durable permissions for this conversation. Call this tool when an operation fails due to insufficient permissions, or before running a command if you expect it will need file or network access you do not already have. A write grant includes read access to the same path. Use path.write alone when you need both. Each requested absolute path and the optional network grant is reviewed separately. Approved grants remain active in later calls. Unlisted paths and process networking are denied by default. Request only the access you need.",
      inputSchema: permissionRequestSchema,
    },
    validateArguments: (value) => isPermissionRequest(value) ? { success: true, data: value } :
      { success: false, error: { source: "tool", code: "INVALID_TOOL_ARGUMENTS", message: "path.read and path.write must be arrays of strings, and network must be a boolean." } },
    execute: async (input, context): Promise<PermissionRequestResult | AppError> => {
      try {
        const owner = context.processRuntime ?? context.fileRuntime
        if (loadAccess && owner && loadAccess(owner.projectId, owner.sessionId).sandboxMode === "full-access") {
          await Promise.all([...input.path.read, ...input.path.write].map(canonicalPath))
          if (context.signal.aborted) throw permissionError("CANCELLED", "工具调用已取消")
          const total = input.path.read.length + input.path.write.length + (input.network ? 1 : 0)
          return { total, approved: total, rejected: 0, rejectedRequests: [] }
        }
        const { approved, rejected } = await reviewPermissions("request_permissions", input, "persistent", context)
        return { total: approved.length + rejected.length, approved: approved.length, rejected: rejected.length, rejectedRequests: rejected }
      } catch (error) {
        return processError(error, "PERMISSION_REQUEST_FAILED")
      }
    },
    render: (value) => "code" in value
      ? { status: "error", error: value, content: [{ type: "text", text: value.message }] }
      : { status: "success", content: [{ type: "text", text: JSON.stringify(value) }] },
  })
}
