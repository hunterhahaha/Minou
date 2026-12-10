import type OpenAI from "openai"

import { joinTextBlocks, parseToolCallArguments, reasoningRequestFragment, serializeToolCallArguments, RetryableModelStreamError, splitSystemMessage, streamInterruptedError } from "../../shared.ts"
import type { ModelCompletion, ModelConfig, ModelStreamEvent, UnifiedModelRequest } from "../../types.ts"
import { convertChatCompletionsUsage } from "../../usage.ts"
import type { ChatCompletionsUsageFields } from "../../usage.ts"

/** 百炼 Chat 文档支持的推理档位。 */
const REASONING_EFFORTS = new Set<unknown>(["none", "minimal", "low", "medium", "high", "xhigh", "max"])

/**
 * 识别百炼 Chat 文档列出的输出上限字段适用系列，含同系列快照。
 * @param model API 模型名，仅在判断能力时忽略大小写。
 * @returns 文档注明支持 `max_completion_tokens` 的型号返回 true。
 */
function supportsCompletionTokens(model: string): boolean {
  const qwen = /^qwen(\d+)(?:\.(\d+))?-(max|plus|flash)(?:-|$)/i.exec(model)
  if (qwen) {
    const [, major, minor, tier] = qwen
    return Number(major) >= 4 || Number(major) === 3 && Number(minor) >= (tier.toLowerCase() === "max" ? 7 : 5)
  }
  if (/^(?:glm-5(?:\.[1-3])?|glm-5\.2-fast-preview|zhipu\/glm-5(?:\.[1-3])?|zhipu\/glm-5\.3-flashx?)$/i.test(model)) return true
  if (/^deepseek-(?:v4-pro(?:-|$)|v4-flash-0731$|v4\.\d+-)/i.test(model)) return true

  const version = /^(?:kimi-k|minimax-m)(\d+)(?:\.(\d+))?(?:-|$)/i.exec(model)
  if (!version) return false
  const [, major, minor] = version
  return Number(major) >= 3 || Number(major) === 2 && Number(minor) >= 5
}

/**
 * 构造百炼 Chat 请求，按 assistant 消息拼接明文思考，并保留工具关联。
 * 纯思考消息使用字符串 `"null"` 补足百炼要求的正文。
 * @param request 本轮上下文、模型引用及工具定义。
 * @param config 本轮输出上限与推理字段配置。
 * @returns 可由 OpenAI SDK 直接发送的流式请求。
 * @throws AppError 当统一上下文或推理配置无效时抛出。
 */
export function buildChatRequest(request: UnifiedModelRequest, config: ModelConfig): OpenAI.ChatCompletionCreateParamsStreaming {
  const { system, rest, tools } = splitSystemMessage(request)
  const messages: OpenAI.ChatCompletionMessageParam[] = [{ role: "system", content: system }]

  for (const message of rest) {
    if (message.role === "user") {
      const content = typeof message.content === "string" ? message.content : joinTextBlocks(message.content)
      if (content) messages.push({ role: "user", content })
    } else if (message.role === "assistant") {
      let content = ""
      let reasoningContent = ""
      const calls: OpenAI.ChatCompletionMessageToolCall[] = []
      for (const block of message.content) {
        if (block.type === "text") content += block.text
        if (block.type === "thinking" && block.text !== "") reasoningContent += block.text
        if (block.type === "tool_call") calls.push({ type: "function", id: block.toolCallId, function: {
          name: block.name, arguments: serializeToolCallArguments(block.arguments),
        } })
      }
      if (!content && !reasoningContent && calls.length === 0) continue
      const assistant = {
        role: "assistant" as const,
        content: content || (calls.length === 0 ? "null" : null),
        ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
        ...(calls.length ? { tool_calls: calls } : {}),
      }
      messages.push(assistant)
    } else if (message.role === "tool") {
      messages.push({ role: "tool", tool_call_id: message.toolCallId, content: joinTextBlocks(message.content) })
    }
  }

  const { reasoning_effort } = reasoningRequestFragment(request, config)
  return {
    model: request.model.name,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    ...(supportsCompletionTokens(request.model.name) ? { max_completion_tokens: config.maxOutputTokens } : { max_tokens: config.maxOutputTokens }),
    ...(REASONING_EFFORTS.has(reasoning_effort) ? { reasoning_effort: reasoning_effort as OpenAI.ReasoningEffort } : {}),
    ...(tools.length ? { tools: tools.map((tool) => ({ type: "function", function: {
      name: tool.name, description: tool.description, parameters: tool.inputSchema,
    } })) } : {}),
    ...(request.toolChoice === "none" ? { tool_choice: "none" } : {}),
  }
}

/** 当前连续思考或正文通道的 Runtime 位置与累计文本。 */
interface TextBlock {
  index: number
  type: "thinking" | "text"
  text: string
}

/** 按百炼工具序号关联的调用分片与 Runtime 位置。 */
interface ToolCall {
  index: number
  toolCallId: string
  name: string
  argumentsJson: string
}

/**
 * 按百炼原始结束原因区分成功、工具调用和截断。
 * @param reason 最后一个非空 `finish_reason`。
 * @param callCount 已确认完整的工具调用数。
 * @returns Runtime 使用的完成状态。
 */
function completionFor(reason: string, callCount: number): ModelCompletion {
  switch (reason) {
    case "stop": return "finished"
    case "tool_calls":
    case "function_call": return callCount > 0 ? "tool_calls" : "unknown"
    case "length":
    case "content_filter": return "incomplete"
    default: return "unknown"
  }
}

/**
 * 消费 Chat 增量及 finish_reason 后的流尾用量，工具调用只在工具终态下交付。
 * @param chunks 本次网络尝试的 SDK 响应流。
 * @param signal 本次尝试的取消信号，用于 SDK 静默结束迭代时确认取消。
 * @returns 当前块的增量、完整内容与唯一流终态。
 * @throws 取消、提前断流或工具终态包含无效调用时抛出。
 */
export async function* mapChatStream(chunks: AsyncIterable<OpenAI.ChatCompletionChunk>, signal?: AbortSignal): AsyncGenerator<ModelStreamEvent> {
  let nextIndex = 0
  let activeText: TextBlock | undefined
  const calls = new Map<number, ToolCall>()
  let finishReason: string | undefined
  let usage: ChatCompletionsUsageFields | undefined

  /**
   * 结束当前文本块并清除其活动状态。
   * @returns 有活动块时产出带完整文本的结束事件。
   */
  function* closeText(): Generator<ModelStreamEvent> {
    if (!activeText) return
    const { index, type, text } = activeText
    activeText = undefined
    yield { type: "block_end", index, block: { type, text } }
  }

  /**
   * 追加非空文本，通道切换时划出新的块。
   * @param type 当前分片对应的文本通道。
   * @param text 百炼报告的增量文本。
   * @returns 一个增量事件和相应的块边界事件。
   */
  function* appendText(type: TextBlock["type"], text: string): Generator<ModelStreamEvent> {
    if (activeText?.type !== type) {
      yield* closeText()
      activeText = { index: nextIndex++, type, text: "" }
      yield { type: "block_start", index: activeText.index, blockType: type }
    }
    activeText.text += text
    yield { type: "block_delta", index: activeText.index, delta: { type, text } }
  }

  for await (const chunk of chunks) {
    if (chunk.usage != null) usage = chunk.usage
    const choice = chunk.choices[0]
    if (!choice) continue
    if (choice.finish_reason) finishReason = choice.finish_reason
    const delta = choice.delta as (OpenAI.ChatCompletionChunk.Choice.Delta & { reasoning_content?: string | null }) | undefined
    if (!delta) continue
    if (typeof delta.reasoning_content === "string" && delta.reasoning_content !== "") yield* appendText("thinking", delta.reasoning_content)
    if (delta.content) yield* appendText("text", delta.content)
    if (delta.tool_calls?.length) yield* closeText()

    for (const fragment of delta.tool_calls ?? []) {
      let call = calls.get(fragment.index)
      if (!call) {
        call = { index: nextIndex++, toolCallId: "", name: "", argumentsJson: "" }
        calls.set(fragment.index, call)
        yield { type: "block_start", index: call.index, blockType: "tool_call" }
      }
      if (fragment.id) call.toolCallId = fragment.id
      const { name: nameDelta, arguments: argumentsDelta } = fragment.function ?? {}
      if (nameDelta) call.name += nameDelta
      if (argumentsDelta) call.argumentsJson += argumentsDelta
      if (nameDelta || argumentsDelta) yield { type: "block_delta", index: call.index, delta: {
        type: "tool_call", toolCallId: call.toolCallId, ...(nameDelta ? { nameDelta } : {}), ...(argumentsDelta ? { argumentsDelta } : {}),
      } }
    }
  }

  signal?.throwIfAborted()
  if (finishReason === undefined) throw streamInterruptedError("chat_completions")
  if (finishReason === "stop" && calls.size > 0) throw new RetryableModelStreamError("百炼 Chat Completions 在工具调用完成前正常停止")
  yield* closeText()

  const ends: Extract<ModelStreamEvent, { type: "block_end" }>[] = []
  if (finishReason === "tool_calls" || finishReason === "function_call") {
    for (const { index, toolCallId, name, argumentsJson } of calls.values()) {
      const args = parseToolCallArguments(argumentsJson)
      if (!toolCallId || !name || !argumentsJson.trim() || !args || typeof args !== "object" || Array.isArray(args)) {
        throw new RetryableModelStreamError("百炼 Chat Completions 返回了不完整的工具调用")
      }
      ends.push({ type: "block_end", index, block: { type: "tool_call", toolCallId, name, arguments: args } })
    }
  }
  yield* ends

  yield {
    type: "stream_end", completion: completionFor(finishReason, ends.length), finishReason,
    ...(usage && (usage.prompt_tokens != null || usage.completion_tokens != null || usage.total_tokens != null)
      ? { usage: convertChatCompletionsUsage(usage) } : {}),
  }
}
