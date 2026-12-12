import type { AppError } from "../../../error/src/types.ts"
import type { ShellResult } from "../shell/types.ts"
import { renderCommonError } from "../tool-executor.ts"
import type { ToolResult } from "../types.ts"
/**
 * 将已经格式化的文本封装为统一成功工具结果。
 * @param text - 本次工具返回给模型和 UI 的文本。
 * @returns 包含一个 text 内容块的 success 结果。
 */
function success(text: string): ToolResult { return { status: "success", content: [{ type: "text", text }] } }
/**
 * @param result 当前读取结果或错误。
 * @returns 仅创建调用附带编号，续读直接交付内容。
 */
export function renderShell(result: ShellResult | AppError): ToolResult {
  if ("source" in result) return renderCommonError(result)
  return success(result.sessionId === undefined ? result.output : "sessionId: " + result.sessionId + "\n" + result.output)
}
