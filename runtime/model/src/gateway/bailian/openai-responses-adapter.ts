import type OpenAI from "openai"

import { invalidRequest, joinTextBlocks, parseToolCallArguments, reasoningRequestFragment, serializeToolCallArguments, splitSystemMessage, streamInterruptedError } from "../../shared.ts"
import type { AssistantContentBlock, ModelConfig, ModelMessage, ModelStreamEvent, UnifiedModelRequest } from "../../types.ts"
import { convertResponsesUsage } from "../../usage.ts"

/** 百炼 Responses 文档支持的推理档位。 */
const REASONING_EFFORTS = new Set<unknown>(["none", "minimal", "low", "medium", "high", "xhigh", "max"])

/**
 * 构造本地续接的百炼 Responses 请求，把每个结果紧接在对应函数调用后。
 * @param request 统一上下文、模型引用与工具定义。
 * @param config 本轮输出上限和推理字段配置。
 * @returns 可由 OpenAI SDK 发送的无状态流式请求。
 * @throws AppError 当统一上下文、推理配置或工具关联无效时抛出。
 */
export function buildResponsesRequest(request: UnifiedModelRequest, config: ModelConfig): OpenAI.Responses.ResponseCreateParamsStreaming {
  const { system, rest, tools } = splitSystemMessage(request)
  const input: OpenAI.Responses.ResponseInput = []
  const pending = new Map<string, Extract<AssistantContentBlock, { type: "tool_call" }>>()
  const results = new Map<AssistantContentBlock, Extract<ModelMessage, { role: "tool" }>>()
  for (const message of rest) {
    if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "tool_call") pending.set(block.toolCallId, block)
      }
    } else if (message.role === "tool") {
      const call = pending.get(message.toolCallId)
      if (!call) throw invalidRequest("百炼 Responses 的历史工具结果缺少对应调用")
      results.set(call, message)
      pending.delete(message.toolCallId)
    }
  }

  for (const message of rest) {
    if (message.role === "user") {
      const content = typeof message.content === "string" ? message.content : joinTextBlocks(message.content)
      if (content) input.push({ role: "user", content })
    } else if (message.role === "assistant") {
      let content = ""
      for (const block of message.content) {
        if (block.type === "text") content += block.text
        if (block.type !== "tool_call") continue
        if (content) input.push({ role: "assistant", content })
        content = ""
        const call_id = block.toolCallId
        input.push({ type: "function_call", call_id, name: block.name, arguments: serializeToolCallArguments(block.arguments) })
        const result = results.get(block)
        if (result) input.push({ type: "function_call_output", call_id, output: joinTextBlocks(result.content) })
      }
      if (content) input.push({ role: "assistant", content })
    }
  }

  const { reasoning } = reasoningRequestFragment(request, config)
  const effort = reasoning && typeof reasoning === "object" && "effort" in reasoning ? reasoning.effort : undefined
  return {
    model: request.model.name,
    instructions: system,
    input,
    stream: true,
    store: false,
    max_output_tokens: config.maxOutputTokens,
    ...(REASONING_EFFORTS.has(effort) ? { reasoning: { effort: effort as OpenAI.ReasoningEffort } } : {}),
    ...(tools.length ? { tools: tools.map((tool) => ({ type: "function", name: tool.name, description: tool.description,
      parameters: tool.inputSchema, strict: false })) } : {}),
    ...(request.toolChoice === "none" ? { tool_choice: "none" } : {}),
  }
}

/** 原生文本项，等到首个可读分片才开启 Runtime 块。 */
interface TextItem {
  type: "thinking" | "text"
  id?: string
  index?: number
  text: string
}

/** 原生函数项，等待完整输出项和成功响应终态才交付。 */
interface FunctionItem {
  type: "tool_call"
  id?: string
  index: number
  callId: string
  name: string
  argumentsJson: string
  complete: boolean
}

/**
 * 消费百炼 Responses 增量及完成快照，按 item ID 聚合并在响应终态读取用量。
 * @param events 本次尝试返回的 SDK 事件流。
 * @returns 统一块事件和最终完成状态。
 * @throws 服务端报告失败、提前断流或成功终态包含不完整调用时抛出。
 */
export async function* mapResponsesStream(events: AsyncIterable<OpenAI.Responses.ResponseStreamEvent>): AsyncGenerator<ModelStreamEvent> {
  const byId = new Map<string, TextItem | FunctionItem>()
  const byPosition = new Map<number, TextItem | FunctionItem>()
  const items = new Set<TextItem | FunctionItem>()
  let nextIndex = 0

  /**
   * 优先用 item ID 关联快照；仅在至少一侧缺失 ID 时用原生位置补充关联。
   * @param type 要查找的 Runtime 通道。
   * @param id 原生 item ID，函数事件也可使用已登记的 call_id。
   * @param position 原生 output_index，缺失时只按 ID 查找。
   * @returns 同通道且身份兼容的已有项，或 undefined。
   */
  function findItem(type: TextItem["type"] | "tool_call", id: string | undefined, position: number | undefined): TextItem | FunctionItem | undefined {
    const named = id ? byId.get(id) : undefined
    if (named) return named.type === type ? named : undefined
    const positional = position === undefined ? undefined : byPosition.get(position)
    if (positional?.type === type && (!id || !positional.id)) return positional
    return undefined
  }

  /**
   * 补充项的 ID 和最近一次原生索引，保留已经分配的 Runtime 索引。
   * @param item 已创建或已关联的项。
   * @param id 事件携带的原生 item ID。
   * @param position 事件携带的原生 output_index。
   */
  function register(item: TextItem | FunctionItem, id: string | undefined, position: number | undefined): void {
    if (id) {
      item.id ??= id
      byId.set(id, item)
    }
    if (position !== undefined && !byPosition.has(position)) byPosition.set(position, item)
    items.add(item)
  }

  /**
   * 追加文本增量，或从完整快照补齐尚未发出的后缀。
   * @param type 思考或正文通道。
   * @param id 原生 item ID。
   * @param position 原生 output_index。
   * @param text 分片文本或完整文本。
   * @param snapshot 文本来自完成快照时为 true。
   * @returns 首个非空片段的开始事件，以及可追加的文本增量。
   */
  function* addText(type: TextItem["type"], id: string | undefined, position: number | undefined, text: string, snapshot: boolean): Generator<ModelStreamEvent> {
    const found = findItem(type, id, position)
    const item: TextItem = found?.type === type ? found : { type, text: "" }
    register(item, id, position)
    const delta = snapshot ? (text.startsWith(item.text) ? text.slice(item.text.length) : "") : text
    if (!delta) return
    if (item.index === undefined) {
      item.index = nextIndex++
      yield { type: "block_start", index: item.index, blockType: type }
    }
    item.text += delta
    yield { type: "block_delta", index: item.index, delta: { type, text: delta } }
  }

  /**
   * 接收原生输出项；完成快照可补齐此前未发送的内容或函数参数。
   * @param item 新增事件、完成事件或最终响应中的输出项。
   * @param position 原生 output_index 或最终数组的位置。
   * @param snapshot 此项来自完成事件或终态响应时为 true。
   * @returns 新出现的内容块及增量事件。
   */
  function* readItem(item: OpenAI.Responses.ResponseOutputItem, position: number | undefined, snapshot: boolean): Generator<ModelStreamEvent> {
    if (item.type === "reasoning") {
      const content = item.content?.map((part) => part.text).join("") ?? ""
      const summary = item.summary?.map((part) => part.text).join("") ?? ""
      yield* addText("thinking", item.id, position, content || summary, true)
      if (content && summary) yield* addText("thinking", item.id, position, summary, true)
    } else if (item.type === "message") {
      const text = item.content?.map((part) => part.type === "output_text" ? part.text : part.refusal).join("") ?? ""
      yield* addText("text", item.id, position, text, true)
    } else if (item.type === "function_call") {
      const found = findItem("tool_call", item.id, position) ?? byId.get(item.call_id)
      let call: FunctionItem
      if (found?.type === "tool_call") {
        call = found
      } else {
        call = { type: "tool_call", index: nextIndex++, callId: item.call_id, name: "", argumentsJson: "", complete: false }
        yield { type: "block_start", index: call.index, blockType: "tool_call" }
      }
      register(call, item.id, position)
      if (item.call_id) {
        call.callId = item.call_id
        byId.set(item.call_id, call)
      }
      if (!call.name && item.name) {
        call.name = item.name
        yield { type: "block_delta", index: call.index, delta: { type: "tool_call", toolCallId: call.callId, nameDelta: call.name } }
      }
      if (item.arguments) {
        const suffix = item.arguments.startsWith(call.argumentsJson) ? item.arguments.slice(call.argumentsJson.length) : ""
        call.argumentsJson = item.arguments
        if (suffix) yield { type: "block_delta", index: call.index, delta: {
          type: "tool_call", toolCallId: call.callId, argumentsDelta: suffix,
        } }
      }
      if (snapshot) call.complete = item.status !== "incomplete" && item.status !== "in_progress"
    }
  }

  for await (const event of events) {
    switch (event.type) {
      case "response.output_item.added":
      case "response.output_item.done":
        yield* readItem(event.item, event.output_index, event.type === "response.output_item.done")
        break
      case "response.reasoning_text.delta":
        yield* addText("thinking", event.item_id, event.output_index, event.delta, false)
        break
      case "response.reasoning_text.done":
        yield* addText("thinking", event.item_id, event.output_index, event.text, true)
        break
      case "response.output_text.delta":
        yield* addText("text", event.item_id, event.output_index, event.delta, false)
        break
      case "response.output_text.done":
        if (!event.content_index) yield* addText("text", event.item_id, event.output_index, event.text, true)
        break
      case "response.function_call_arguments.delta":
      case "response.function_call_arguments.done": {
        const call = findItem("tool_call", event.item_id, event.output_index)
        if (call?.type !== "tool_call") break
        if (event.type === "response.function_call_arguments.done") {
          call.argumentsJson = event.arguments
        } else if (event.delta) {
          call.argumentsJson += event.delta
          yield { type: "block_delta", index: call.index, delta: {
            type: "tool_call", toolCallId: call.callId, argumentsDelta: event.delta,
          } }
        }
        break
      }
      case "response.completed":
      case "response.incomplete": {
        const { response } = event
        if (response.status === "failed" || response.error) throw new Error(response.error?.message ?? "百炼 Responses 请求失败")
        if (response.status === "cancelled") throw new Error("百炼 Responses 服务端取消了请求")
        const incomplete = event.type === "response.incomplete" || response.status === "incomplete"
        const finished = !incomplete && response.status === "completed"
        const finishReason = response.incomplete_details?.reason ?? response.status
        for (const [position, item] of (response.output ?? []).entries()) yield* readItem(item, position, true)

        const ends: Extract<ModelStreamEvent, { type: "block_end" }>[] = []
        let completedCalls = 0
        for (const item of items) {
          if (item.type !== "tool_call") {
            if (item.index !== undefined) ends.push({ type: "block_end", index: item.index, block: { type: item.type, text: item.text } })
          } else if (finished) {
            const args = parseToolCallArguments(item.argumentsJson)
            if (!item.complete || !item.callId || !item.name || !item.argumentsJson.trim() || !args || typeof args !== "object" || Array.isArray(args)) {
              throw new Error("百炼 Responses 返回了不完整的工具调用")
            }
            ends.push({ type: "block_end", index: item.index, block: {
              type: "tool_call", toolCallId: item.callId, name: item.name, arguments: args,
            } })
            completedCalls++
          }
        }
        yield* ends
        yield {
          type: "stream_end",
          completion: incomplete ? "incomplete" : !finished ? "unknown" : completedCalls > 0 ? "tool_calls" : "finished",
          ...(finishReason ? { finishReason } : {}),
          ...(response.usage ? { usage: convertResponsesUsage(response.usage) } : {}),
        }
        return
      }
      case "response.failed":
        throw new Error(event.response.error?.message ?? "百炼 Responses 请求失败")
      case "error":
        throw new Error(event.message)
    }
  }
  throw streamInterruptedError("responses")
}
