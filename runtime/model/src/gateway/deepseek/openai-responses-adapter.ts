import type OpenAI from "openai"

import { historyMessage, joinTextBlocks, parseToolCallArguments, reasoningRequestFragment, serializeToolCallArguments, splitSystemMessage, streamInterruptedError } from "../../shared.ts"
import { convertResponsesUsage } from "../../usage.ts"
import type { AssistantContentBlock, BlockReplay, ModelCompletion, ModelConfig, ModelHistory, ModelMessage, ModelStreamEvent, UnifiedModelRequest, UnifiedToolDefinition } from "../../types.ts"

/** DeepSeek Responses 的客户端搜索声明。 */
const TOOL_SEARCH: OpenAI.Responses.ToolSearchTool = {
  type: "tool_search",
  execution: "client",
  description: "Search for tools that can help with the user's request.",
  parameters: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
  },
}

/** 发回 DeepSeek 的原生搜索调用，只保留协议要求的输入字段。 */
type ToolSearchCall = {
  type: "tool_search_call"
  call_id: string
  execution: "client"
  arguments: Record<string, unknown> & { query: string }
}

/** 可回放调用及其唯一输出，输出优先落在持久化载入事件处。 */
interface SearchReplay {
  call: ToolSearchCall
  messageSeq: number
  addedSeq?: number
  resultSeq?: number
  tools: OpenAI.Responses.FunctionTool[]
}

/**
 * 解码本转换器保存的回放 JSON。
 * @param replay 调用块或载入事件的可选回放数据。
 * @returns 来源一致且 JSON 为对象时的负载，否则为空。
 */
function replayRecord(replay: BlockReplay | undefined): Record<string, unknown> | undefined {
  if (replay?.name !== "DeepSeek" || replay.protocol !== "responses") return undefined
  const payload = parseToolCallArguments(replay.payloadJson)
  return payload !== null && typeof payload === "object" && !Array.isArray(payload)
    ? payload as Record<string, unknown> : undefined
}

/**
 * 校验已完成的客户端搜索并保留原调用 ID 和原生参数。
 * @param item 来自 SDK 完成事件或历史回放的原生对象。
 * @returns 可发送的搜索输入项，无效时返回 undefined。
 */
function toolSearchCall(item: Record<string, unknown> | OpenAI.Responses.ResponseToolSearchCall | undefined): ToolSearchCall | undefined {
  if (item?.type !== "tool_search_call" || item.execution !== "client" || item.status !== "completed" ||
    typeof item.call_id !== "string" || item.call_id.trim().length === 0) return undefined
  const args = item.arguments
  if (args === null || typeof args !== "object" || Array.isArray(args) ||
    !("query" in args) || typeof args.query !== "string" || args.query.trim().length === 0) return undefined
  return { type: item.type, call_id: item.call_id, execution: item.execution, arguments: { ...args, query: args.query } }
}

/**
 * 将统一工具定义转换为 DeepSeek Responses function。
 * @param tool 本轮声明或载入事件中的工具定义。
 * @returns 保留原 Schema 的 function 声明。
 */
function functionTool(tool: UnifiedToolDefinition): OpenAI.Responses.FunctionTool {
  return { type: "function", name: tool.name, description: tool.description, parameters: tool.inputSchema, strict: false }
}

/**
 * 将历史消息追加到 Responses 输入。
 * @param input 正在构造的协议输入。
 * @param message 当前历史消息。
 * @param includeThinking 是否回放 assistant 思考。
 * @param searches 启用延迟载入时已校验的搜索块，未通过校验的搜索块会跳过。
 */
function appendMessage(input: OpenAI.Responses.ResponseInput, message: ModelMessage, includeThinking: boolean,
  searches?: ReadonlyMap<AssistantContentBlock, SearchReplay>): void {
  if (message.role === "user") {
    const content = typeof message.content === "string" ? message.content : joinTextBlocks(message.content)
    if (content.length > 0) input.push({ role: "user", content })
  } else if (message.role === "assistant") {
    if (includeThinking) {
      const content = message.content.flatMap((block) => block.type === "thinking" && block.text.length > 0
        ? [{ type: "reasoning_text" as const, text: block.text }] : [])
      if (content.length > 0) {
        /** DeepSeek 的 reasoning 输入允许省略 SDK 输出类型要求的 id 和 summary。 */
        input.push({ type: "reasoning", content } as OpenAI.Responses.ResponseReasoningItem)
      }
    }
    const text = message.content.filter((block) => block.type === "text").map((block) => block.text).join("")
    if (text.length > 0) input.push({ role: "assistant", content: text })

    for (const block of message.content) {
      if (block.type !== "tool_call") continue
      if (searches && block.name === "tool_search") {
        const search = searches.get(block)
        if (search) input.push(search.call)
      } else {
        input.push({ type: "function_call", call_id: block.toolCallId, name: block.name,
          arguments: serializeToolCallArguments(block.arguments) })
      }
    }
  } else if (message.role === "tool") {
    input.push({ type: "function_call_output", call_id: message.toolCallId, output: joinTextBlocks(message.content) })
  }
}

/**
 * 先配对搜索与载入，再按历史顺序生成输入项和顶层工具表。
 * @param history 从最近成功 Summary 起的会话历史及 MCP 基线。
 * @param allowedTools 本 Step 允许声明的系统工具。
 * @returns 协议输入和顶层工具，已配对的 Schema 仅在搜索输出中出现。
 */
function buildDeferredInput(history: ModelHistory, allowedTools: UnifiedToolDefinition[]): {
  input: OpenAI.Responses.ResponseInput
  tools: OpenAI.Responses.Tool[]
} {
  const topLevel = new Map([...allowedTools, ...history.mcpBaseline].map((tool) => [tool.name, tool]))
  const searches = new Map<AssistantContentBlock, SearchReplay>()
  const searchesByEventId = new Map<string, SearchReplay | undefined>()

  for (const event of history.events) {
    if (event.type === "assistant/message") {
      for (const [index, block] of event.content.entries()) {
        if (block.type !== "tool_call" || block.name !== "tool_search") continue
        const call = toolSearchCall(replayRecord(block.replay))
        const search = call?.call_id === block.toolCallId ? { call, messageSeq: event.seq, tools: [] } : undefined
        if (search) searches.set(block, search)
        const id = event.toolCallEventIds?.[index]
        if (id !== undefined) searchesByEventId.set(id, search)
      }
    } else if (event.type === "mcp/tools_added") {
      const source = replayRecord(event.extension)
      const search = typeof source?.toolCallEventId === "string" ? searchesByEventId.get(source.toolCallEventId) : undefined
      if (search && search.call.call_id === source?.toolCallId && search.addedSeq === undefined) {
        search.addedSeq = event.seq
        search.tools = event.definitions.map(functionTool)
      } else {
        for (const definition of event.definitions) topLevel.set(definition.name, definition)
      }
    } else if (event.type === "tool/result") {
      const search = searchesByEventId.get(event.toolCallEventId)
      if (search?.call.call_id === event.toolCallId) search.resultSeq = event.seq
    }
  }

  const outputs = new Map<number, OpenAI.Responses.ResponseToolSearchOutputItemParam[]>()
  for (const search of searches.values()) {
    const seq = search.addedSeq ?? search.resultSeq ?? search.messageSeq
    const output: OpenAI.Responses.ResponseToolSearchOutputItemParam = {
      type: "tool_search_output", call_id: search.call.call_id, execution: "client", tools: search.tools,
    }
    const atEvent = outputs.get(seq)
    if (atEvent) atEvent.push(output)
    else outputs.set(seq, [output])
  }

  const input: OpenAI.Responses.ResponseInput = []
  for (const event of history.events) {
    if (event.type !== "tool/result" || !searchesByEventId.has(event.toolCallEventId)) {
      const message = historyMessage(event)
      if (message) appendMessage(input, message, true, searches)
    }
    const atEvent = outputs.get(event.seq)
    if (atEvent) input.push(...atEvent)
  }

  topLevel.delete("mcp_list_tools")
  topLevel.delete("mcp_load_tools")
  return { input, tools: [...topLevel.values()].map((tool) => tool.name === "tool_search" ? TOOL_SEARCH : functionTool(tool)) }
}

/**
 * 构造 DeepSeek 无状态 Responses 请求，将普通历史的明文思考归入相邻 assistant。
 * @param request 本次模型引用、上下文与工具定义。
 * @param config 本轮模型输出上限与推理配置。
 * @param disableThinking 为 true 时显式发送 `reasoning.effort: none`。
 * @param deferredHistory Flash 正常 Step 的有序历史；其他路径沿用通用消息转换。
 * @returns 可由 OpenAI SDK 发送的请求体。
 * @throws AppError 当上下文或推理配置无效时抛出。
 */
export function buildResponsesRequest(
  request: UnifiedModelRequest,
  config: ModelConfig,
  disableThinking: boolean,
  deferredHistory: ModelHistory | undefined,
): OpenAI.Responses.ResponseCreateParamsStreaming {
  const { system, input, tools } = deferredHistory
    ? { system: deferredHistory.system, ...buildDeferredInput(deferredHistory, request.tools) }
    : buildMessageInput(request)

  const params: OpenAI.Responses.ResponseCreateParamsStreaming = {
    model: request.model.name,
    instructions: system,
    input,
    stream: true,
    ...(tools.length > 0 ? { tools } : {}),
    ...(request.toolChoice === "none" ? { tool_choice: "none" as const } : {}),
  }
  Object.assign(params, reasoningRequestFragment(request, config), { max_output_tokens: config.maxOutputTokens })
  if (disableThinking) params.reasoning = { ...params.reasoning, effort: "none" }
  return params
}

/**
 * 将普通 Responses 路径的平铺消息和已折叠工具表转换为协议输入。
 * @param request 本轮未启用延迟载入的请求。
 * @returns 系统文本、协议输入和普通 function 声明。
 * @throws AppError 当显式消息缺少合法的系统提示时抛出。
 */
function buildMessageInput(request: UnifiedModelRequest): {
  system: string
  input: OpenAI.Responses.ResponseInput
  tools: OpenAI.Responses.FunctionTool[]
} {
  const { system, rest, tools } = splitSystemMessage(request)
  const input: OpenAI.Responses.ResponseInput = []
  for (const message of rest) appendMessage(input, message, request.context.purpose !== "summary")
  return { system, input, tools: tools.map(functionTool) }
}

/** 与原生 output item 对应的 Runtime 块，由 item id 或客户端工具的 call_id 定位。 */
type PendingItem =
  | { index: number; type: "thinking" | "text"; text: string }
  | { index: number; type: "tool_call"; toolCallId: string; name: string; argumentsJson: string }

/**
 * 解析 DeepSeek Responses 事件。正文和思考按 item 增量聚合，工具须收到 item 完成事件才交付。
 * @param events 本次尝试的 OpenAI Responses SDK 流。
 * @param deferredTools 是否接收 Flash 正常 Step 的客户端搜索调用。
 * @returns 统一块事件及终态携带的完成原因和用量。
 * @throws 当响应报告错误、在终态前断流或返回无效的已完成工具调用时抛出。
 */
export async function* mapResponsesStream(
  events: AsyncIterable<OpenAI.Responses.ResponseStreamEvent>,
  deferredTools: boolean,
): AsyncGenerator<ModelStreamEvent> {
  const pending = new Map<string, PendingItem>()
  let nextIndex = 0
  let completedCalls = 0

  /**
   * 查找参数事件对应的工具块，兼容事件用 call_id 标识工具块的情况。
   * @param id 参数事件提供的 item_id 或 call_id。
   * @returns 对应工具块，无法配对时返回 undefined。
   */
  function findCall(id: string): Extract<PendingItem, { type: "tool_call" }> | undefined {
    const item = pending.get(id)
    if (item?.type === "tool_call") return item
    for (const candidate of pending.values()) {
      if (candidate.type === "tool_call" && candidate.toolCallId === id) return candidate
    }
    return undefined
  }

  for await (const event of events) {
    switch (event.type) {
      case "response.output_item.added": {
        const { item } = event
        if (item.type === "function_call") {
          const index = nextIndex++
          pending.set(item.id ?? item.call_id, { index, type: "tool_call", toolCallId: item.call_id,
            name: item.name, argumentsJson: item.arguments ?? "" })
          yield { type: "block_start", index, blockType: "tool_call" }
          yield { type: "block_delta", index, delta: { type: "tool_call", toolCallId: item.call_id, nameDelta: item.name } }
        } else if (item.type === "reasoning" || item.type === "message") {
          const blockType = item.type === "reasoning" ? "thinking" : "text"
          const index = nextIndex++
          pending.set(item.id, { index, type: blockType, text: "" })
          yield { type: "block_start", index, blockType }
        }
        break
      }
      case "response.output_text.delta":
      case "response.reasoning_text.delta":
      case "response.reasoning_summary_text.delta": {
        const block = pending.get(event.item_id)
        const type = event.type === "response.output_text.delta" ? "text" : "thinking"
        if (block?.type !== type || event.delta.length === 0) break
        block.text += event.delta
        yield { type: "block_delta", index: block.index, delta: { type, text: event.delta } }
        break
      }
      case "response.function_call_arguments.delta": {
        const call = findCall(event.item_id)
        if (!call || event.delta.length === 0) break
        call.argumentsJson += event.delta
        yield { type: "block_delta", index: call.index, delta: {
          type: "tool_call", toolCallId: call.toolCallId, argumentsDelta: event.delta,
        } }
        break
      }
      case "response.function_call_arguments.done": {
        const call = findCall(event.item_id)
        if (call) call.argumentsJson = event.arguments
        break
      }
      case "response.output_item.done": {
        const { item } = event
        if (item.type === "function_call") {
          const key = item.id ?? item.call_id
          const call = pending.get(key)
          if (call?.type !== "tool_call") break
          pending.delete(key)
          if (item.status === "incomplete") break
          if (!call.toolCallId || !call.name) throw new Error("DeepSeek Responses 返回了缺少 ID 或名称的工具调用")
          completedCalls += 1
          yield { type: "block_end", index: call.index, block: {
            type: "tool_call", toolCallId: call.toolCallId, name: call.name,
            arguments: parseToolCallArguments(item.arguments || call.argumentsJson),
          } }
        } else if (deferredTools && item.type === "tool_search_call" && item.execution === "client" && item.status === "completed") {
          const call = toolSearchCall(item)
          if (!call) throw new Error("DeepSeek Responses 返回了缺少有效 call_id 或 query 的工具搜索调用")
          const index = nextIndex++
          const args = { query: call.arguments.query }
          completedCalls += 1
          yield { type: "block_start", index, blockType: "tool_call" }
          yield { type: "block_delta", index, delta: {
            type: "tool_call", toolCallId: call.call_id, nameDelta: "tool_search", argumentsDelta: JSON.stringify(args),
          } }
          yield { type: "block_end", index, block: {
            type: "tool_call", toolCallId: call.call_id, name: "tool_search", arguments: args,
            replay: { name: "DeepSeek", protocol: "responses", payloadJson: JSON.stringify(item) },
          } }
        } else if (item.type === "reasoning" || item.type === "message") {
          const block = pending.get(item.id)
          if (!block || block.type === "tool_call") break
          pending.delete(item.id)
          if (block.text.length === 0 && item.type === "reasoning") {
            const parts = item.content?.length ? item.content : item.summary
            block.text = parts?.map((part) => part.text).join("") ?? ""
            if (block.text.length > 0) yield { type: "block_delta", index: block.index, delta: { type: "thinking", text: block.text } }
          }
          yield { type: "block_end", index: block.index, block: { type: block.type, text: block.text } }
        }
        break
      }
      case "response.completed":
      case "response.incomplete": {
        const { response } = event
        for (const block of pending.values()) {
          if (block.type !== "tool_call") yield { type: "block_end", index: block.index, block: { type: block.type, text: block.text } }
        }
        let completion: ModelCompletion = "unknown"
        if (event.type === "response.incomplete" || response.status === "incomplete") {
          completion = "incomplete"
        } else if (response.status === "completed") {
          const hasCall = completedCalls > 0 || response.output.some((item) => item.type === "function_call")
          completion = hasCall ? "tool_calls" : "finished"
        }
        const finishReason = response.incomplete_details?.reason ?? response.status
        yield {
          type: "stream_end",
          completion,
          ...(finishReason !== undefined ? { finishReason } : {}),
          ...(response.usage ? { usage: convertResponsesUsage(response.usage) } : {}),
        }
        return
      }
      case "response.failed": {
        const error = event.response.error
        throw new Error(error ? `${error.code}: ${error.message}` : "DeepSeek Responses 请求失败")
      }
      case "error":
        throw new Error(event.message)
    }
  }
  throw streamInterruptedError("responses")
}
