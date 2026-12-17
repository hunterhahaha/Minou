import { registerTool, type RenderRegistry, type ToolRegistry } from "../tool-registry.ts"
import { renderCommonError } from "../tool-executor.ts"
import { isUpdatePlanParams, PLAN_STEP_STATUSES, type UpdatePlanParams } from "./types.ts"

/**
 * 注册普通会话的计划工具。计划随成功的常规工具结果生效。
 * @param tools 工具注册表。
 * @param renders 工具结果注册表。
 * @throws Error 工具名称冲突或定义无效。
 */
export function registerUpdatePlanTool(tools: ToolRegistry, renders: RenderRegistry): void {
  registerTool<UpdatePlanParams, string>(tools, renders, {
    kind: "builtin",
    definition: {
      name: "update_plan",
      description: "Replace the current task plan with the complete list of steps. At most one step can be in_progress. Pass an empty list to clear the plan.",
      inputSchema: {
        type: "object",
        properties: {
          plan: {
            type: "array",
            items: {
              type: "object",
              properties: {
                step: { type: "string", minLength: 1 },
                status: { type: "string", enum: [...PLAN_STEP_STATUSES] },
              },
              required: ["step", "status"],
              additionalProperties: false,
            },
          },
        },
        required: ["plan"],
        additionalProperties: false,
      },
    },
    validateArguments: (input) => isUpdatePlanParams(input)
      ? { success: true, data: input }
      : { success: false, error: {
        source: "tool",
        code: "INVALID_TOOL_ARGUMENTS",
        message: "plan 必须是由非空 step 和有效 status 组成的数组，且最多一项可为 in_progress。",
      } },
    execute: async ({ plan }) => plan.length === 0 ? "Plan cleared." : "Plan updated.",
    render: (result) => typeof result === "string"
      ? { status: "success", content: [{ type: "text", text: result }] }
      : renderCommonError(result),
  })
}
