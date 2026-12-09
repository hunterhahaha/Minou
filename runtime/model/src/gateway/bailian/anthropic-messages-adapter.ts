import type Anthropic from "@anthropic-ai/sdk"

import { joinTextBlocks, parseToolCallArguments, reasoningRequestFragment, resolveToolCallInput, splitSystemMessage, streamInterruptedError } from "../../shared.ts"
import type { ModelCompletion, ModelConfig, ModelStreamEvent, UnifiedModelRequest } from "../../types.ts"
import { convertAnthropicUsage } from "../../usage.ts"
import type { AnthropicUsageFields } from "../../usage.ts"

/**
 * 构造百炼 Messages 请求，保留历史正文、工具调用及其结果。
 * @param request 本轮上下文和工具定义。
 * @param config 本轮输出上限与推理字段配置。
 * @returns 可由 Anthropic SDK 发送的普通 Messages 请求。
 * @throws AppError 当统一上下文或推理配置无效时抛出。
 */
export function buildMessagesRequest(request: UnifiedModelRequest, config: ModelConfig): Anthropic.Messages.MessageCreateParamsStreaming {
  const { system, rest, tools } = splitSystemMessage(request)
  const messages: Anthropic.Messages.MessageParam[] = []
  let toolResults: Anthropic.Messages.ToolResultBlockParam[] | undefined

  for (const message of rest) {
    if (message.role === "tool") {
      if (!toolResults) {
        toolResults = []
        messages.push({ role: "user", content: toolResults })
      }
      toolResults.push({ type: "tool_result", tool_use_id: message.toolCallId, content: joinTextBlocks(message.content),
        ...(message.isError ? { is_error: true } : {}) })
    } else if (message.role === "user") {
      const content = typeof message.content === "string" ? message.content : joinTextBlocks(message.content)
      if (!content) continue
      messages.push({ role: "user", content })
      toolResults = undefined
    } else if (message.role === "assistant") {
      const content: Anthropic.Messages.ContentBlockParam[] = []
      for (const block of message.content) {
        if (block.type === "text" && block.text) content.push({ type: "text", text: block.text })
        if (block.type === "tool_call") content.push({ type: "tool_use", id: block.toolCallId, name: block.name,
          input: resolveToolCallInput(block.arguments) })
      }
      if (content.length === 0) continue
      messages.push({ role: "assistant", content })
      toolResults = undefined
    }
  }

  const params: Anthropic.Messages.MessageCreateParamsStreaming = {
    model: request.model.name,
    system,
    messages,
    stream: true,
    max_tokens: config.maxOutputTokens,
    ...(tools.length ? { tools: tools.map((tool) => ({ name: tool.name, description: tool.description,
      input_schema: tool.inputSchema as Anthropic.Messages.Tool.InputSchema })) } : {}),
    ...(request.toolChoice === "none" ? { tool_choice: { type: "none" } } : {}),
  }
  const { thinking, output_config } = reasoningRequestFragment(request, config)
  if (thinking && typeof thinking === "object" && "type" in thinking &&
      (thinking.type === "enabled" || thinking.type === "disabled")) {
    /** 百炼的 budget_tokens 可省略，Anthropic SDK 的 enabled 类型仍要求该字段。 */
    Object.assign(params, { thinking: { type: thinking.type } })
  }
  if (output_config && typeof output_config === "object" && "effort" in output_config) {
    Object.assign(params, { output_config })
  }
  return params
}

/** 按 SDK 内容块索引保存的文本内容；有可读文本才分配 Runtime 索引。 */
interface TextBlock {
  type: "thinking" | "text"
  index?: number
  text: string
}

/** 按 SDK 内容块索引保存的工具调用，等待块结束及消息停止原因。 */
interface ToolCall {
  type: "tool_call"
  index: number
  toolCallId: string
  name: string
  input: unknown
  argumentsJson: string
  stopped: boolean
}

/**
 * 合并累计用量，按较新分片中实际提供的字段更新各计数桶。
 * @param previous 消息中此前收到的累计用量。
 * @param next 最新原生用量分片。
 * @returns 以最新报告值为准的累计用量。
 */
function mergeUsage(previous: AnthropicUsageFields, next: AnthropicUsageFields): AnthropicUsageFields {
  return {
    input_tokens: next.input_tokens ?? previous.input_tokens,
    output_tokens: next.output_tokens ?? previous.output_tokens,
    total_tokens: next.total_tokens ?? previous.total_tokens,
    cache_creation_input_tokens: next.cache_creation_input_tokens ?? previous.cache_creation_input_tokens,
    cache_read_input_tokens: next.cache_read_input_tokens ?? previous.cache_read_input_tokens,
    output_tokens_details: { thinking_tokens: next.output_tokens_details?.thinking_tokens ?? previous.output_tokens_details?.thinking_tokens },
  }
}

/**
 * 转换百炼 Messages 内容；收到 message_stop 后交付工具调用和最终统计。
 * @param events 本次尝试返回的 Anthropic SDK 流。
 * @returns 文本、思考、工具增量和消息终态对应的统一事件。
 * @throws 流缺失消息终态或工具终态包含不完整调用时抛出。
 */
export async function* mapMessagesStream(events: AsyncIterable<Anthropic.Messages.RawMessageStreamEvent>): AsyncGenerator<ModelStreamEvent> {
  const blocks = new Map<number, TextBlock | ToolCall>()
  let nextIndex = 0
  let stopReason: string | undefined
  let usage: AnthropicUsageFields | undefined

  /**
   * 为首个非空片段开启文本块，后续增量沿用同一索引。
   * @param block SDK 内容块对应的 Runtime 文本状态。
   * @param text 当前思考或正文增量。
   * @returns 新块边界及非空增量。
   */
  function* appendText(block: TextBlock, text: string): Generator<ModelStreamEvent> {
    if (!text) return
    if (block.index === undefined) {
      block.index = nextIndex++
      yield { type: "block_start", index: block.index, blockType: block.type }
    }
    block.text += text
    yield { type: "block_delta", index: block.index, delta: { type: block.type, text } }
  }

  for await (const event of events) {
    switch (event.type) {
      case "message_start":
        if (event.message.usage) usage = mergeUsage(usage ?? {}, event.message.usage)
        if (event.message.stop_reason) stopReason = event.message.stop_reason
        break
      case "content_block_start": {
        const content = event.content_block
        if (content.type === "text" || content.type === "thinking") {
          const block: TextBlock = { type: content.type, text: "" }
          blocks.set(event.index, block)
          yield* appendText(block, content.type === "text" ? content.text : content.thinking)
        } else if (content.type === "tool_use") {
          const index = nextIndex++
          blocks.set(event.index, { type: "tool_call", index, toolCallId: content.id, name: content.name,
            input: content.input, argumentsJson: "", stopped: false })
          yield { type: "block_start", index, blockType: "tool_call" }
          if (content.name) yield { type: "block_delta", index, delta: { type: "tool_call", toolCallId: content.id, nameDelta: content.name } }
        }
        break
      }
      case "content_block_delta": {
        const block = blocks.get(event.index)
        const { delta } = event
        if (block?.type === "thinking" && delta.type === "thinking_delta") yield* appendText(block, delta.thinking)
        if (block?.type === "text" && delta.type === "text_delta") yield* appendText(block, delta.text)
        if (block?.type === "tool_call" && !block.stopped && delta.type === "input_json_delta" && delta.partial_json) {
          block.argumentsJson += delta.partial_json
          yield { type: "block_delta", index: block.index, delta: {
            type: "tool_call", toolCallId: block.toolCallId, argumentsDelta: delta.partial_json,
          } }
        }
        break
      }
      case "content_block_stop": {
        const block = blocks.get(event.index)
        if (!block) break
        if (block.type === "tool_call") {
          block.stopped = true
        } else {
          blocks.delete(event.index)
          if (block.index !== undefined) yield { type: "block_end", index: block.index, block: { type: block.type, text: block.text } }
        }
        break
      }
      case "message_delta":
        if (event.delta.stop_reason) stopReason = event.delta.stop_reason
        if (event.usage) usage = mergeUsage(usage ?? {}, event.usage)
        break
      case "message_stop": {
        const finished = stopReason === "end_turn" || stopReason === "stop_sequence" || stopReason === "refusal"
        const ends: Extract<ModelStreamEvent, { type: "block_end" }>[] = []
        let completedCalls = 0
        for (const block of blocks.values()) {
          if (block.type !== "tool_call") {
            if (block.index !== undefined) ends.push({ type: "block_end", index: block.index, block: { type: block.type, text: block.text } })
          } else if (stopReason === "tool_use") {
            const args = block.argumentsJson ? parseToolCallArguments(block.argumentsJson) : block.input
            if (!block.stopped || !block.toolCallId || !block.name || !args || typeof args !== "object" || Array.isArray(args)) {
              throw new Error("百炼 Messages 返回了不完整的工具调用")
            }
            ends.push({ type: "block_end", index: block.index, block: {
              type: "tool_call", toolCallId: block.toolCallId, name: block.name, arguments: args,
            } })
            completedCalls++
          } else if (finished) {
            throw new Error("百炼 Messages 在工具调用完成前正常停止")
          }
        }
        yield* ends

        let completion: ModelCompletion = "unknown"
        if (stopReason === "max_tokens" || stopReason === "model_context_window_exceeded") completion = "incomplete"
        if (finished) completion = "finished"
        if (stopReason === "tool_use" && completedCalls > 0) completion = "tool_calls"
        yield { type: "stream_end", completion, ...(stopReason ? { finishReason: stopReason } : {}),
          ...(usage ? { usage: convertAnthropicUsage(usage) } : {}) }
        return
      }
    }
  }
  throw streamInterruptedError("anthropic_messages")
}
