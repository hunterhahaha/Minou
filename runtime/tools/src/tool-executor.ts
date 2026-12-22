/**
 * 工具查表、参数校验、取消检查、业务执行与结果整理的统一入口。
 *
 * 普通业务失败转换为错误 ToolResult；专属整理器失败时使用公共错误结果。
 * 调度由 ToolScheduler 处理，事件关联由运行层处理，具体权限与审批由各工具实现和注入资源完成。
 */

import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv-provider.js"
import { isAbortError } from "../../error/src/abort.ts"
import { CANCELLED, normalizeError } from "../../error/src/normalizer.ts"
import type { AppError } from "../../error/src/types.ts"
import type { MCPManager } from "../../mcp/src/manager.ts"
import {
  isPlainRecord,
  type RenderRegistry,
  type ToolRegistry,
  type ToolRender,
} from "./tool-registry.ts"
import type {
  ExecuteToolCall,
  ToolCallContext,
  ToolResult,
} from "./types.ts"

/** 模型请求了当前注册表中不存在的工具。 */
export const TOOL_NOT_FOUND = "TOOL_NOT_FOUND"
/** 工具存在，但没有同名结果整理器。 */
export const TOOL_RENDER_NOT_FOUND = "TOOL_RENDER_NOT_FOUND"
/** 统一入口收到的参数外壳不合法。 */
export const INVALID_TOOL_ARGUMENTS = "INVALID_TOOL_ARGUMENTS"
/** 已登记的参数检查器意外抛出或返回了非法成功值。 */
export const TOOL_VALIDATION_FAILED = "TOOL_VALIDATION_FAILED"
/** 工具业务函数抛出了非取消异常。 */
export const TOOL_EXECUTION_FAILED = "TOOL_EXECUTION_FAILED"
/** 工具专属结果整理器抛出了异常。 */
export const TOOL_RENDER_FAILED = "TOOL_RENDER_FAILED"

/**
 * Selects the unique object branch identified by a supplied constant or enum field.
 * @param schema The tool schema with optional oneOf alternatives.
 * @param input The rejected argument object.
 * @returns The matching branch, if the input identifies exactly one.
 */
function argumentSchemaBranch(schema: Record<string, unknown>, input: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!Array.isArray(schema.oneOf)) return undefined
  const branches = schema.oneOf.filter(branch => isPlainRecord(branch) && isPlainRecord(branch.properties))
  if (branches.length !== schema.oneOf.length) return undefined
  const discriminator = Object.keys(input).find(key => branches.every(branch => {
    const rule: unknown = branch.properties[key]
    return isPlainRecord(rule) && (Object.hasOwn(rule, "const") || Array.isArray(rule.enum))
  }))
  if (discriminator === undefined) return undefined
  const matches = branches.filter(branch => {
    const rule = branch.properties[discriminator]
    return Object.hasOwn(rule, "const") ? rule.const === input[discriminator] : rule.enum.includes(input[discriminator])
  })
  return matches.length === 1 ? matches[0] : undefined
}

/**
 * Adds the names of unknown fields to SDK diagnostics for closed object schemas.
 * @param schema The tool's input schema or a nested subschema.
 * @param input The rejected value.
 * @param path The location of the value in the input.
 * @returns English diagnostics without argument values.
 */
export function unknownToolArguments(schema: unknown, input: unknown, path = "$"): string[] {
  if (!isPlainRecord(schema)) return []
  if (Array.isArray(input)) {
    return input.flatMap((value, index) => unknownToolArguments(schema.items, value, `${path}[${index}]`))
  }
  if (!isPlainRecord(input)) return []
  const properties = isPlainRecord(schema.properties) ? schema.properties : {}
  const closed = schema.additionalProperties === false && schema.patternProperties === undefined
  return Object.entries(input).flatMap(([key, value]) => {
    const field = `${path}[${JSON.stringify(key)}]`
    if (Object.hasOwn(properties, key)) return unknownToolArguments(properties[key], value, field)
    if (!closed) return []
    const normalized = key.replaceAll("_", "").toLowerCase()
    const expected = Object.keys(properties).find(name => name.replaceAll("_", "").toLowerCase() === normalized)
    return [expected === undefined ? `Unknown argument ${field}.` : `Unknown argument ${field}. Use "${expected}" instead.`]
  })
}

const argumentSchemaValidators = new WeakMap<Record<string, unknown>, ReturnType<AjvJsonSchemaValidator["getValidator"]>>()

/**
 * Explains schema violations after the authoritative tool validator rejects a call.
 * @param schema The tool's published input schema.
 * @param input The original arguments.
 * @returns A diagnostic when the schema identifies a violation.
 */
function argumentSchemaDiagnostic(schema: Record<string, unknown>, input: Record<string, unknown>): string | undefined {
  try {
    const branch = argumentSchemaBranch(schema, input)
    if (branch) {
      const branchDiagnostic = argumentSchemaDiagnostic(branch, input)
      if (branchDiagnostic) return branchDiagnostic
    }
    let validate = argumentSchemaValidators.get(schema)
    if (!validate) {
      validate = new AjvJsonSchemaValidator().getValidator(schema)
      argumentSchemaValidators.set(schema, validate)
    }
    const result = validate(input)
    if (result.valid) return undefined
    const unknown = unknownToolArguments(schema, input)
    const schemaMessage = result.errorMessage?.replace(/\bdata(?=\/| )/gu, "$")
    return [unknown.join(" "), schemaMessage].filter(Boolean).join(" ") || undefined
  } catch {
    return undefined
  }
}

/**
 * 使用指定注册表创建可直接注入 AgentLoop 的统一工具执行函数。
 * @param toolRegistry 保存工具定义、参数检查器和业务函数的注册表。
 * @param renderRegistry 保存同名结果整理器的注册表。
 * @param mcpManager 用于卸载会话中已失效的动态工具。
 * @returns 与 AgentLoop `ExecuteToolCall` 契约一致的异步函数。
 */
export function createExecuteToolCall(
  toolRegistry: ToolRegistry,
  renderRegistry: RenderRegistry,
  mcpManager?: MCPManager,
): ExecuteToolCall {
  return async (toolName, toolArguments, context) => {
    let tool = toolRegistry.get(toolName)
    if (tool === undefined && mcpManager && toolName.startsWith("mcp_")) {
      const removed = await mcpManager.unloadUnavailableTool(toolName, context)
      if (removed) return renderCommonError(removed)
      tool = toolRegistry.get(toolName)
    }
    if (tool === undefined) {
      return renderCommonError({
        source: "tool",
        code: TOOL_NOT_FOUND,
        message: `未找到可用工具：${toolName}`,
      })
    }

    const render = renderRegistry.get(toolName)
    if (render === undefined) {
      return renderCommonError({
        source: "runtime",
        code: TOOL_RENDER_NOT_FOUND,
        message: `工具缺少结果整理器：${toolName}`,
      })
    }

    if (!isPlainRecord(toolArguments)) {
      return renderWithFallback(toolName, render, {
        source: "tool",
        code: INVALID_TOOL_ARGUMENTS,
        message: "$: Tool arguments must be an object.",
      })
    }

    let validation: ReturnType<typeof tool.validateArguments>
    try {
      validation = tool.validateArguments({ ...toolArguments })
    } catch (error) {
      return renderWithFallback(
        toolName,
        render,
        normalizeError(error, "runtime", TOOL_VALIDATION_FAILED),
      )
    }

    if (!validation.success) {
      const diagnostic = validation.error.code === INVALID_TOOL_ARGUMENTS
        ? argumentSchemaDiagnostic(tool.definition.inputSchema, toolArguments)
        : undefined
      return renderWithFallback(toolName, render, diagnostic && diagnostic !== "$ must NOT be valid"
        ? { ...validation.error, message: diagnostic }
        : validation.error)
    }
    if (!isPlainRecord(validation.data)) {
      return renderWithFallback(toolName, render, {
        source: "runtime",
        code: TOOL_VALIDATION_FAILED,
        message: `工具参数检查器返回了非对象结果：${toolName}`,
      })
    }

    const businessArguments = { ...validation.data }
    const validatedArguments = { ...businessArguments }

    /** 参数错误比取消更早进入对应 render；但取消后绝不调用业务函数。 */
    if (context.signal.aborted) {
      return renderWithFallback(toolName, render, cancellationError())
    }

    let result: unknown
    try {
      result = await tool.execute(businessArguments, {
        ...context,
        validatedArguments,
      })
    } catch (error) {
      result = normalizeToolExecutionError(error, context)
    }

    return renderWithFallback(toolName, render, result)
  }
}

/**
 * 将公共注册表或结果整理失败转换为统一错误结果。
 *
 * 该函数只输出稳定错误码与说明，不读取未知异常的堆栈或附加字段。
 * @param error 要保留在 ToolResult 中的统一错误。
 * @returns 模型可见文本为 `错误码: 错误说明` 的错误 ToolResult。
 */
export function renderCommonError(error: AppError): ToolResult {
  return {
    status: "error",
    content: [{ type: "text", text: `${error.code}: ${error.message}` }],
    error,
  }
}

/**
 * 调用工具专属结果整理器；整理器自身失败时改用公共错误结果，且不重复调用失败整理器。
 * @param toolName 当前工具名称，用于稳定错误说明。
 * @param render 当前工具的结果整理器。
 * @param result 工具专属结果或 AppError。
 * @returns 专属结果整理器的 ToolResult，或公共 `TOOL_RENDER_FAILED` 结果。
 */
function renderWithFallback(
  toolName: string,
  render: ToolRender<unknown>,
  result: unknown,
): ToolResult {
  try {
    return render(result)
  } catch {
    return renderCommonError({
      source: "runtime",
      code: TOOL_RENDER_FAILED,
      message: `工具结果整理失败：${toolName}`,
    })
  }
}

/**
 * 将工具业务函数抛出的异常归一为工具错误。
 * @param error 工具业务函数抛出的未知值。
 * @param context 当前调用上下文；其信号可能在业务函数运行期间变为已取消。
 * @returns 取消错误或普通工具执行错误。
 */
function normalizeToolExecutionError(
  error: unknown,
  context: ToolCallContext,
): AppError {
  if (context.signal.aborted || isAbortError(error)) return cancellationError()
  return normalizeError(error, "tool", TOOL_EXECUTION_FAILED)
}

/**
 * 构造标准工具取消错误，不携带底层异常细节。
 * @returns 不包含底层异常细节的标准工具取消错误。
 */
function cancellationError(): AppError {
  return { source: "tool", code: CANCELLED, message: "工具调用已取消" }
}
