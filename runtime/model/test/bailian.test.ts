import assert from "node:assert/strict"

import { CANCELLED, MODEL_REQUEST_FAILED } from "../../error/src/normalizer.ts"
import { createModelAdapter } from "../src/gateway/adapter.ts"
import { BailianAdapter } from "../src/gateway/bailian-adapter.ts"
import { PROTOCOLS } from "../src/types.ts"
import type { ModelConfig, ModelMessage, ModelStreamEvent, Protocol, UnifiedModelRequest } from "../src/types.ts"
import { collect, sseData, sseEvent, startFakeProvider } from "./helpers.ts"

const TOOL = { name: "lookup", inputSchema: { type: "object" } }
const USAGE = { inputTokens: 6, outputTokens: 8, cacheReadTokens: 4, totalTokens: 18 }
const CALL = { type: "tool_call", toolCallId: "call-1", name: TOOL.name, arguments: { city: "北京" } } as const

/**
 * 构造含历史思考、正文及逆序返回工具结果的模型请求。
 * @param config 本轮模型引用及推理配置。
 * @returns 可用于请求体和 SDK 流测试的独立请求。
 */
function requestFor(config: ModelConfig): UnifiedModelRequest {
  return {
    model: { providerId: config.providerId, modelId: config.modelId, protocol: config.protocol, name: config.name,
      reasoningLevel: config.reasoningLevels[0]! },
    context: { messages: [
      { role: "system", content: "查询城市信息" },
      { role: "user", content: [{ type: "text", text: "请对比两个城市。" }] },
      { role: "assistant", content: [
        { type: "thinking", text: "查第一个。", replay: { name: "Bailian", protocol: config.protocol, payloadJson: "invalid JSON" } },
        { type: "thinking", text: "", replay: { name: "other", protocol: "responses", payloadJson: "{}" } },
        { type: "text", text: "我来核对。" },
        { type: "thinking", text: " 再查第二个。" },
        CALL,
        { ...CALL, toolCallId: "call-2", arguments: { city: "东京" } },
      ] },
      { role: "tool", toolCallId: "call-2", isError: true, content: [{ type: "text", text: "第二个结果" }] },
      { role: "tool", toolCallId: "call-1", isError: false, content: [{ type: "text", text: "第一个结果" }] },
      { role: "user", content: "请继续。" },
    ] },
    tools: [TOOL],
  }
}

/**
 * 验证请求历史、协议推理参数和输出上限，并给真实 SDK 测试提供预期请求体。
 * @param config 本轮测试所用的协议配置。
 * @param request 含历史工具交互的统一请求。
 * @returns 百炼应发送的协议请求体。
 * @throws Error 当历史投影、协议参数或回放独立性与预期不符时抛出断言。
 */
function verifyRequest(config: ModelConfig, request: UnifiedModelRequest): object {
  const adapter = new BailianAdapter()
  const outbound = adapter.buildRequest(request, { modelConfig: config })
  assert.equal(outbound.protocol, config.protocol)
  const { params } = outbound
  assert.equal(params.model, config.name)
  assert.equal(params.stream, true)

  const messages = request.context.messages!.map((message): ModelMessage => message.role === "assistant"
    ? { ...message, content: message.content.map(({ replay: _replay, ...block }) => block) } : message)
  const withoutReplay = { ...request, context: { messages } }
  assert.deepEqual(adapter.buildRequest(withoutReplay, { modelConfig: config }), outbound)
  const differentReplay = { ...request, context: { messages: messages.map((message): ModelMessage => message.role === "assistant"
    ? { ...message, content: message.content.map((block) => ({ ...block,
      replay: { name: "other-vendor", protocol: "anthropic_messages" as const, payloadJson: "{}" },
    })) } : message) } }
  assert.deepEqual(adapter.buildRequest(differentReplay, { modelConfig: config }), outbound)

  if (outbound.protocol === "chat_completions") {
    assert.equal(outbound.params.max_completion_tokens, config.maxOutputTokens)
    assert.equal(outbound.params.max_tokens, undefined)
    assert.equal(outbound.params.reasoning_effort, "xhigh")
    assert.deepEqual(outbound.params.stream_options, { include_usage: true })
    assert.deepEqual(outbound.params.messages, [
      { role: "system", content: "查询城市信息" }, { role: "user", content: "请对比两个城市。" },
      { role: "assistant", content: "我来核对。", reasoning_content: "查第一个。 再查第二个。", tool_calls: [
        { type: "function", id: "call-1", function: { name: "lookup", arguments: '{"city":"北京"}' } },
        { type: "function", id: "call-2", function: { name: "lookup", arguments: '{"city":"东京"}' } },
      ] },
      { role: "tool", tool_call_id: "call-2", content: "第二个结果" },
      { role: "tool", tool_call_id: "call-1", content: "第一个结果" }, { role: "user", content: "请继续。" },
    ])
    for (const [name, newLimit] of [["qwen-max", false], ["qwen-plus", false], ["qwen3.5-plus", true],
      ["qwen3.6-flash-2026-04-16", true], ["qwen3.7-max-preview", true], ["qwen3.8-max", true], ["qwen4-max", true],
      ["qwen3.5-397b-a17b", false], ["qwen3-coder-flash", false], ["kimi-k2.5", true],
      ["MiniMax-M2.7", true], ["ZHIPU/GLM-5.3-FlashX", true], ["deepseek-v4.1-flash", true], ["deepseek-v3.2", false]] as const) {
      const limitRequest = adapter.buildRequest({ ...request, model: { ...request.model, name } },
        { modelConfig: { ...config, name, supportsReasoning: false } })
      assert.equal(limitRequest.protocol, "chat_completions")
      assert.equal(limitRequest.params[newLimit ? "max_completion_tokens" : "max_tokens"], config.maxOutputTokens)
      assert.equal(limitRequest.params[newLimit ? "max_tokens" : "max_completion_tokens"], undefined)
      assert.ok(!("reasoning_effort" in limitRequest.params) && !("enable_thinking" in limitRequest.params))
    }
    const historyRequest = adapter.buildRequest({ ...request, context: { history: {
      system: "system", mcpBaseline: [], events: [
        { seq: 1, type: "assistant/message", content: [{ type: "thinking", text: "" }, { type: "text", text: "正文" }] },
        { seq: 2, type: "assistant/message", content: [CALL] },
        { seq: 3, type: "assistant/message", content: [{ type: "thinking", text: "中断前的思考" }] },
      ],
    } } }, { modelConfig: config })
    assert.equal(historyRequest.protocol, "chat_completions")
    assert.deepEqual(historyRequest.params.messages, [
      { role: "system", content: "system" },
      { role: "assistant", content: "正文" },
      { role: "assistant", content: null, tool_calls: [
        { type: "function", id: "call-1", function: { name: "lookup", arguments: '{"city":"北京"}' } },
      ] },
      { role: "assistant", content: "null", reasoning_content: "中断前的思考" },
    ])
  } else if (outbound.protocol === "responses") {
    assert.equal(outbound.params.instructions, "查询城市信息")
    assert.equal(outbound.params.store, false)
    assert.equal(outbound.params.previous_response_id, undefined)
    assert.equal(outbound.params.include, undefined)
    assert.equal(outbound.params.max_output_tokens, config.maxOutputTokens)
    assert.deepEqual(outbound.params.reasoning, { effort: "xhigh" })
    assert.deepEqual(outbound.params.input, [
      { role: "user", content: "请对比两个城市。" }, { role: "assistant", content: "我来核对。" },
      { type: "function_call", call_id: "call-1", name: "lookup", arguments: '{"city":"北京"}' },
      { type: "function_call_output", call_id: "call-1", output: "第一个结果" },
      { type: "function_call", call_id: "call-2", name: "lookup", arguments: '{"city":"东京"}' },
      { type: "function_call_output", call_id: "call-2", output: "第二个结果" },
      { role: "user", content: "请继续。" },
    ])
  } else {
    assert.equal(outbound.useBeta, false)
    assert.equal(outbound.params.max_tokens, config.maxOutputTokens)
    assert.deepEqual(outbound.params.thinking, { type: "enabled" })
    const disabled = adapter.buildRequest({ ...request, model: { ...request.model, reasoningLevel: "disabled" } }, { modelConfig: config })
    assert.equal(disabled.protocol, "anthropic_messages")
    assert.deepEqual(disabled.params.thinking, { type: "disabled" })
    assert.deepEqual(outbound.params.messages, [
      { role: "user", content: "请对比两个城市。" },
      { role: "assistant", content: [{ type: "text", text: "我来核对。" },
        { type: "tool_use", id: "call-1", name: "lookup", input: { city: "北京" } },
        { type: "tool_use", id: "call-2", name: "lookup", input: { city: "东京" } }] },
      { role: "user", content: [
        { type: "tool_result", tool_use_id: "call-2", content: "第二个结果", is_error: true },
        { type: "tool_result", tool_use_id: "call-1", content: "第一个结果" },
      ] }, { role: "user", content: "请继续。" },
    ])
  }
  return JSON.parse(JSON.stringify(params)) as object
}

/**
 * 生成真实 SDK 消费的 SSE 样本，含完整工具内容以及独立的结束状态。
 * @param protocol 选择的百炼协议。
 * @param incomplete 是否以输出上限终止。
 * @returns 流式正文和工具事件，以及可独立控制的终态事件。
 */
function responseScript(protocol: Protocol, incomplete = false): { body: (object | string)[]; end: (object | string)[]; error: string } {
  if (protocol === "chat_completions") {
    return {
      body: [
        { choices: [{ delta: { reasoning_content: "第一段" } }] },
        { choices: [{ delta: { reasoning_content: "" } }] },
        { choices: [{ delta: { content: "正文" } }] },
        { choices: [{ delta: { tool_calls: [{ index: 8, id: CALL.toolCallId, function: { name: "look", arguments: '{"city":' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 8, function: { name: "up", arguments: '"北京"}' } }] } }] },
      ],
      end: [
        { choices: [{ delta: {}, finish_reason: incomplete ? "length" : "tool_calls" }] },
        { choices: [], usage: { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens: 8, total_tokens: 18 } },
        sseData("[DONE]"),
      ],
      error: sseData({ error: { message: "upstream stream failure" } }),
    }
  }
  if (protocol === "responses") {
    const first = { type: "reasoning", id: "r1" }
    const second = { type: "reasoning", id: "r2", summary: [{ type: "summary_text", text: "第二段" }] }
    const third = { type: "reasoning", id: "r3", summary: [{ type: "summary_text", text: "第三段" }] }
    const message = { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "正文" }] }
    const call = { type: "function_call", id: "fn1", call_id: CALL.toolCallId, name: CALL.name, arguments: JSON.stringify(CALL.arguments), status: "completed" }
    const body = [
      { type: "response.output_item.added", output_index: 0, item: { ...first, summary: [] } },
      { type: "response.reasoning_text.delta", output_index: 0, delta: "第" },
      { type: "response.reasoning_text.delta", item_id: first.id, output_index: 0, delta: "一" },
      { type: "response.reasoning_text.done", item_id: first.id, output_index: 7, text: "第一段" },
      { type: "response.output_item.done", output_index: 4, item: { ...first, summary: [{ type: "summary_text", text: "第一段" }] } },
      { type: "response.output_item.done", output_index: 0, item: second },
      { type: "response.reasoning_text.done", item_id: "r4", output_index: 8, text: "第四段" },
      { type: "response.output_item.done", output_index: 9, item: { type: "reasoning", id: "empty", summary: [] } },
      { type: "response.output_text.delta", item_id: message.id, output_index: 3, delta: "正" },
      { type: "response.output_text.delta", item_id: message.id, output_index: 3, delta: "文" },
      { type: "response.output_item.added", output_index: 5, item: { ...call, arguments: "", status: "in_progress" } },
      { type: "response.function_call_arguments.delta", item_id: call.id, output_index: 5, delta: '{"city":' },
      { type: "response.function_call_arguments.delta", item_id: call.id, output_index: 10, delta: '"北京"}' },
      { type: "response.function_call_arguments.done", item_id: call.id, output_index: 10, arguments: call.arguments },
      { type: "response.output_item.done", output_index: 10, item: call },
    ].map((event, sequence_number) => sseEvent(event.type, { ...event, sequence_number }))
    const status = incomplete ? "incomplete" : "completed"
    const type = `response.${status}`
    return {
      body,
      end: [sseEvent(type, { type, response: { status, output: [first, second, third, message, call],
        usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 4 }, output_tokens: 8, total_tokens: 18 },
        ...(incomplete ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
      } })],
      error: sseEvent("response.failed", { type: "response.failed", response: { status: "failed", error: { code: "failed", message: "upstream stream failure" } } }),
    }
  }
  const body = [
    { type: "message_start", message: { usage: { input_tokens: 6, output_tokens: 0 } } },
    { type: "content_block_start", index: 4, content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", index: 4, delta: { type: "thinking_delta", thinking: "第一段" } },
    { type: "content_block_stop", index: 4 },
    { type: "content_block_start", index: 7, content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", index: 7, delta: { type: "signature_delta", signature: "ignored-signature" } },
    { type: "content_block_stop", index: 7 },
    { type: "content_block_start", index: 8, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 8, delta: { type: "text_delta", text: "正文" } },
    { type: "content_block_stop", index: 8 },
    { type: "content_block_start", index: 9, content_block: { type: "tool_use", id: CALL.toolCallId, name: CALL.name, input: {} } },
    { type: "content_block_delta", index: 9, delta: { type: "input_json_delta", partial_json: '{"city":' } },
    { type: "content_block_delta", index: 9, delta: { type: "input_json_delta", partial_json: '"北京"}' } },
    { type: "content_block_stop", index: 9 },
  ].map((event) => sseEvent(event.type, event))
  return {
    body,
    end: [
      sseEvent("message_delta", { type: "message_delta", delta: { stop_reason: incomplete ? "max_tokens" : "tool_use" },
        usage: { output_tokens: 8, cache_read_input_tokens: 4 } }),
      sseEvent("message_stop", { type: "message_stop" }),
    ],
    error: sseEvent("error", { type: "error", error: { type: "api_error", message: "upstream stream failure" } }),
  }
}

/**
 * 验证真实 SDK 的请求与流终态，覆盖重试、取消、断流、截断和服务端错误。
 * @param protocol 本轮使用的协议。
 * @throws Error 当请求或统一事件不符时拒绝，并关闭本地服务。
 * @returns 本协议所有本地验证完成后兑现。
 */
async function verifySdk(protocol: Protocol): Promise<void> {
  const messages = protocol === "anthropic_messages"
  const name = { chat_completions: "QWEN4-max", responses: "Qwen3.8-max", anthropic_messages: "qwen-max" }[protocol]
  const path = { chat_completions: "/compatible-mode/v1/chat/completions", responses: "/compatible-mode/v1/responses",
    anthropic_messages: "/apps/anthropic/v1/messages" }[protocol]
  const config: ModelConfig = { protocol, name, providerId: `provider-${protocol}`, modelId: `model-${protocol}`,
    supportsReasoning: true, contextWindow: 32768, maxOutputTokens: 1024,
    reasoningLevels: messages ? ["enabled", "disabled"] : ["xhigh", "none"],
    reasoningField: { path: { chat_completions: ["reasoning_effort"], responses: ["reasoning", "effort"],
      anthropic_messages: ["thinking", "type"] }[protocol] },
  }
  const request = requestFor(config)
  const expected = verifyRequest(config, request)
  const script = responseScript(protocol)
  const limited = responseScript(protocol, true)
  const provider = await startFakeProvider((_request, attempt) => {
    switch (attempt) {
      case 0: return { status: 503 }
      case 2: return { events: [...limited.body, ...limited.end] }
      case 3: return { events: script.body }
      case 4: return { events: script.body.slice(0, 3), hang: true }
      case 5: return { events: [...script.body, script.error] }
      case 6: return { events: [...script.body, { choices: [{ delta: {}, finish_reason: "stop" }] }] }
      case 7: return { events: [
        { choices: [{ delta: { reasoning_content: "draft", tool_calls: [{ index: 0, function: { arguments: "{" } }] }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ] }
      default: return { events: [...script.body, ...script.end] }
    }
  })
  const apiKey = `mock-key-${protocol}`
  const adapter = createModelAdapter(config, { apiKey, baseURL: provider.origin + (messages ? "/apps/anthropic" : "/compatible-mode/v1"),
    defaultHeaders: { "x-test-workspace": protocol } }, "未登记的 Provider")
  const signal = new AbortController().signal

  try {
    const events = await collect(adapter.stream(request, signal))
    assert.equal(provider.requests.length, 2)
    const last = events.at(-1)
    assert.deepEqual(last, { type: "stream_end", completion: "tool_calls", usage: USAGE,
      finishReason: { chat_completions: "tool_calls", responses: "completed", anthropic_messages: "tool_use" }[protocol] })
    assert.equal(events.filter((event) => event.type === "stream_end").length, 1)
    const ends = events.filter((event) => event.type === "block_end")
    const starts = events.filter((event) => event.type === "block_start")
    assert.deepEqual(starts.map((event) => event.index), starts.map((_event, index) => index))
    assert.deepEqual(ends.map((event) => event.index).sort((a, b) => a - b), starts.map((event) => event.index))
    for (const { index, block } of ends) {
      assert.equal(starts[index]?.blockType, block.type)
      assert.ok(!block.replay)
      if (block.type === "tool_call") assert.deepEqual(block, CALL)
      else {
        const deltas = events.flatMap((event) => event.type === "block_delta" && event.index === index && event.delta.type === block.type
          ? [event.delta.text] : [])
        assert.equal(deltas.join(""), block.text)
      }
    }
    assert.deepEqual(ends.flatMap(({ block }) => block.type === "thinking" ? [block.text] : []),
      protocol === "responses" ? ["第一段", "第二段", "第四段", "第三段"] : ["第一段"])
    assert.deepEqual(ends.flatMap(({ block }) => block.type === "text" ? [block.text] : []), ["正文"])

    const incomplete = await collect(adapter.stream(request, signal, { retry: false }))
    assert.deepEqual(incomplete.at(-1), { type: "stream_end", completion: "incomplete", usage: USAGE,
      finishReason: { chat_completions: "length", responses: "max_output_tokens", anthropic_messages: "max_tokens" }[protocol] })
    assert.ok(!incomplete.some((event) => event.type === "block_end" && event.block.type === "tool_call"))

    const interrupted: ModelStreamEvent[] = []
    await assert.rejects(async () => {
      for await (const event of adapter.stream(request, signal, { retry: "caller" })) interrupted.push(event)
    }, { code: MODEL_REQUEST_FAILED, details: { retryable: true } })
    assert.ok(!interrupted.some((event) => event.type === "stream_end" || event.type === "block_end" && event.block.type === "tool_call"))
    const controller = new AbortController()
    await assert.rejects(async () => {
      for await (const event of adapter.stream(request, controller.signal)) {
        assert.notEqual(event.type, "stream_end")
        if (event.type === "block_delta") controller.abort()
      }
    }, { code: CANCELLED })
    await assert.rejects(collect(adapter.stream(request, signal)), { code: MODEL_REQUEST_FAILED, message: /upstream stream failure/ })
    if (protocol === "chat_completions") {
      for (let index = 0; index < 2; index++) {
        await assert.rejects(collect(adapter.stream(request, signal, { retry: "caller" })), {
          code: MODEL_REQUEST_FAILED, details: { retryable: true },
        })
      }
    }
    for (const sent of provider.requests) {
      assert.equal(sent.path, path)
      assert.equal(sent.headers["x-test-workspace"], protocol)
      assert.equal(sent.headers[messages ? "x-api-key" : "authorization"], messages ? apiKey : `Bearer ${apiKey}`)
      assert.deepEqual(sent.body, expected)
    }
    assert.equal(provider.requests.length, protocol === "chat_completions" ? 8 : 6)
  } finally {
    await provider.close()
  }
}

/**
 * 运行百炼三种兼容协议的定向验收。
 * @returns 所有本地请求转换和流式验收完成后兑现。
 * @throws Error 任一协议验证失败时拒绝。
 */
async function main(): Promise<void> {
  for (const protocol of PROTOCOLS) await verifySdk(protocol)
  console.log("bailian.test.ts: 三协议请求体、真实 SDK 流、用量与错误路径通过")
}

main().catch((error: unknown) => { console.error(error); process.exitCode = 1 })
