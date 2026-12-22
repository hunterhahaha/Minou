import { isPlainRecord, registerTool, type RenderRegistry, type ToolArgumentValidation, type ToolRegistry } from "../tool-registry.ts"
import { renderCommonError } from "../tool-executor.ts"
import type { AskUserParams, AskUserResult } from "./types.ts"

/**
 * 校验模型参数并规范化问题和选项标签。
 * @param input 模型提交的参数对象。
 * @returns 可展示问题或带稳定错误码的校验错误。
 */
export function validateAskUser(input: Record<string, unknown>): ToolArgumentValidation<AskUserParams> {
  const invalid = (message: string): ToolArgumentValidation<AskUserParams> => ({
    success: false, error: { source: "tool", code: "INVALID_TOOL_ARGUMENTS", message },
  })
  const { question, options, multiple } = input
  if (typeof question !== "string" || !question.trim()) return invalid("question must be a nonblank string.")
  if (multiple !== undefined && typeof multiple !== "boolean") return invalid("multiple must be a boolean.")
  const data: AskUserParams = { question: question.trim(), multiple: multiple ?? false }
  if (options !== undefined) {
    if (!Array.isArray(options) || options.length < 2 || options.length > 4) return invalid("options must contain 2 to 4 items.")
    data.options = []
    for (const [index, option] of options.entries()) {
      if (!isPlainRecord(option)) return invalid(`options[${index}] must be an object.`)
      if (typeof option.label !== "string" || !option.label.trim()) return invalid(`options[${index}].label must be a nonblank string.`)
      if (option.description !== undefined && typeof option.description !== "string") {
        return invalid(`options[${index}].description must be a string.`)
      }
      const label = option.label.trim()
      if (data.options.some((item) => item.label === label)) return invalid(`options[${index}].label must be unique.`)
      data.options.push({ label, ...(option.description !== undefined && { description: option.description }) })
    }
  }
  return { success: true, data }
}

/**
 * 登记桌面对话的询问工具及模型可读的 JSON 结果。
 * @param tools 桌面工具注册表。
 * @param renders 桌面结果整理器注册表。
 * @throws Error 同名工具或结果整理器已登记。
 */
export function registerAskUserTool(tools: ToolRegistry, renders: RenderRegistry): void {
  registerTool<AskUserParams, AskUserResult>(tools, renders, {
    kind: "builtin",
    definition: {
      name: "ask_user",
      description: "Ask the user one necessary question and wait for their answer or cancellation. Use only for essential missing information or a material decision the user must make. Always accepts free text. Permission approvals use their dedicated tools.",
      inputSchema: {
        type: "object", required: ["question"], additionalProperties: false,
        properties: {
          question: { type: "string", minLength: 1 },
          options: {
            type: "array", minItems: 2, maxItems: 4,
            items: {
              type: "object", required: ["label"], additionalProperties: false,
              properties: { label: { type: "string", minLength: 1 }, description: { type: "string" } },
            },
          },
          multiple: { type: "boolean", default: false },
        },
      },
    },
    validateArguments: validateAskUser,
    async execute(input, context) {
      if (context.askUser) return context.askUser(input, context.signal)
      return { source: "tool", code: "ASK_USER_UNAVAILABLE", message: "当前会话无法向用户发起询问" }
    },
    render: (output) => "code" in output ? renderCommonError(output)
      : { status: "success", content: [{ type: "text", text: JSON.stringify(output) }] },
  })
}
