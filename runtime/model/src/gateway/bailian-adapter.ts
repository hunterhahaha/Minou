import { invalidRequest } from "../shared.ts"
import type { ModelStreamEvent, UnifiedModelRequest } from "../types.ts"
import type { ModelConversionContext, ModelConverter, ProtocolRequest, ProtocolResponseStream } from "./adapter.ts"
import { buildMessagesRequest, mapMessagesStream } from "./bailian/anthropic-messages-adapter.ts"
import { buildChatRequest, mapChatStream } from "./bailian/openai-chat-completions-adapter.ts"
import { buildResponsesRequest, mapResponsesStream } from "./bailian/openai-responses-adapter.ts"

/** 跨地域复用的百炼转换器，连接参数和 SDK Client 由共享网关按 Turn 绑定。 */
export class BailianAdapter implements ModelConverter {
  /**
   * 将统一历史和本轮模型参数投影为百炼兼容协议请求。
   * @param request 本轮统一模型请求。
   * @param context 本轮模型的协议、输出上限和推理配置。
   * @returns 共享网关可发送的流式请求参数。
   * @throws AppError 当统一上下文或推理配置无效时抛出。
   */
  buildRequest(request: UnifiedModelRequest, { modelConfig }: ModelConversionContext): ProtocolRequest {
    switch (modelConfig.protocol) {
      case "chat_completions":
        return { protocol: "chat_completions", params: buildChatRequest(request, modelConfig) }
      case "responses":
        return { protocol: "responses", params: buildResponsesRequest(request, modelConfig) }
      case "anthropic_messages":
        return { protocol: "anthropic_messages", params: buildMessagesRequest(request, modelConfig), useBeta: false }
    }
  }

  /**
   * 从本次 SDK 流生成统一块事件和用量，状态仅属于本次尝试。
   * @param raw 原始 SDK 事件流及协议标记。
   * @param _request 发起该流的统一请求，百炼三个协议的流转换均与历史来源无关。
   * @param context 本轮绑定的模型及协议。
   * @returns 本次网络尝试独立的统一事件流。
   * @throws 协议不匹配时抛出 AppError；流中断或端点失败时由共享网关处理流错误。
   */
  mapResponseStream(
    raw: ProtocolResponseStream, _request: UnifiedModelRequest, { modelConfig }: ModelConversionContext,
  ): AsyncIterable<ModelStreamEvent> {
    if (raw.protocol !== modelConfig.protocol) throw invalidRequest("Bailian Adapter 收到了不匹配的协议事件")
    switch (raw.protocol) {
      case "chat_completions": return mapChatStream(raw.events, raw.signal)
      case "responses": return mapResponsesStream(raw.events)
      case "anthropic_messages": return mapMessagesStream(raw.events)
    }
  }
}
