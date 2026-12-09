/** 百炼真实预设经 IPC 创建、SQLite 重开及 Turn 解析的数据流验证；不调用远端 API。 */
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MODEL_ADAPTER_REGISTRY, resolveModelConverter } from "../../runtime/model/src/gateway/adapter-router.ts"
import { BailianAdapter } from "../../runtime/model/src/gateway/bailian-adapter.ts"
import { PROTOCOLS } from "../../runtime/model/src/types.ts"
import type { ModelRef, Protocol } from "../../runtime/model/src/types.ts"
import { collect, sseData, sseEvent, startFakeProvider } from "../../runtime/model/test/helpers.ts"
import type { FakeProvider, ResponsePlan } from "../../runtime/model/test/helpers.ts"
import { registerModelIpcHandlers } from "../../src/main/provider-ipc.ts"
import { initializeProviderDatabase, listProviders, saveProvider } from "../../src/main/provider-store.ts"
import { createTurnModelAdapter, resolveTurnModelAdapterSpecification } from "../../src/main/model-adapters.ts"
import { resolveCompatibleProvider } from "../../src/main/compatible-providers.ts"
import { PROVIDER_IPC_CHANNELS as channels } from "../../src/preload/session-api.ts"
import type { ProviderSummary } from "../../src/preload/session-api.ts"

/** 百炼兼容协议的 SDK Base URL 路径及其实际请求后缀。 */
const ROUTES: Record<Protocol, { base: string; suffix: string }> = {
  anthropic_messages: { base: "/apps/anthropic", suffix: "/v1/messages" },
  chat_completions: { base: "/compatible-mode/v1", suffix: "/chat/completions" },
  responses: { base: "/compatible-mode/v1", suffix: "/responses" },
}

/**
 * 按 SDK 的实际 URL 返回各协议的正常终态。
 * @param request 本轮捕获的 SDK 请求。
 * @returns 可结束本轮流的 SSE 或错误 HTTP 状态。
 */
const respond: ResponsePlan = (request) => {
  if (request.path.endsWith("/v1/messages")) return { events: [
    sseEvent("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" } }),
    sseEvent("message_stop", { type: "message_stop" }),
  ] }
  if (request.path.endsWith("/chat/completions")) return { events: [
    { choices: [{ delta: {}, finish_reason: "stop" }] }, sseData("[DONE]"),
  ] }
  if (request.path.endsWith("/responses")) return { events: [
    { type: "response.completed", response: { status: "completed", output: [] } },
  ] }
  return { status: 404 }
}

/**
 * 创建四个预设和两个自定义地域，核对规格并通过本地 SDK 请求检查连接隔离。
 * @returns 所有持久化与 Turn 配置断言完成；始终删除隔离的临时目录。
 * @throws Error 当 IPC 创建、重开或配置断言失败时向入口传播测试失败。
 */
async function main(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "minou-bailian-"))
  const providers: FakeProvider[] = []
  try {
    const database = join(directory, "providers.sqlite")
    const paths = { providerDatabasePath: database }
    initializeProviderDatabase(database)
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
    registerModelIpcHandlers({ handle: (channel, handler) => { handlers.set(channel, handler) } }, paths)
    const converter = resolveModelConverter(MODEL_ADAPTER_REGISTRY, { protocol: "responses", name: "qwen-max" })
    assert.ok(converter instanceof BailianAdapter)
    const turns: { reference: ModelRef; apiKey: string }[] = []
    for (const region of ["北京", "新加坡", "弗吉尼亚", "中国香港"]) {
      for (const protocol of ["chat_completions", "anthropic_messages"] as const) {
        const name = `阿里云百炼（${region}）`
        const apiKey = `test-only-${turns.length}-${protocol}`
        const created = handlers.get(channels.createCompatibleProvider)!({}, {
          type: "compatible", name, protocol, apiKey,
        }) as ProviderSummary
        const definition = resolveCompatibleProvider(name, protocol)!
        initializeProviderDatabase(database)
        const reopened = listProviders(database).find((provider) => provider.id === created.providerId)!
        assert.equal(reopened.baseURL, definition.url)
        assert.deepEqual(reopened.models.map((model) => model.name), definition.models.map((model) => model.name))
        for (const model of reopened.models) {
          const template = definition.models.find((entry) => entry.name === model.name)!
          const reference = { providerId: created.providerId, modelId: model.modelId, protocol, name: model.name, reasoningLevel: model.reasoningLevels[0] }
          const spec = await resolveTurnModelAdapterSpecification(paths, reference)
          assert.equal(resolveModelConverter(MODEL_ADAPTER_REGISTRY, spec.modelConfig, spec.providerName), converter)
          assert.equal(spec.clientOptions.apiKey, apiKey)
          assert.equal(spec.clientOptions.baseURL, definition.url)
          assert.equal(spec.modelConfig.contextWindow, template.contextWindow)
          assert.equal(spec.modelConfig.maxOutputTokens, template.maxOutputTokens)
          assert.equal(spec.modelConfig.supportsReasoning, template.supportsReasoning)
          if (template.supportsReasoning) {
            assert.deepEqual(spec.modelConfig.reasoningLevels, template.reasoningLevels)
            assert.deepEqual(spec.modelConfig.reasoningField, template.reasoningField)
            await assert.rejects(resolveTurnModelAdapterSpecification(paths, {
              ...reference, reasoningLevel: "unsupported-test-level",
            }), /推理等级/)
          }
        }
        const [model] = reopened.models
        assert.ok(model)
        turns.push({ apiKey, reference: { providerId: created.providerId, modelId: model.modelId, protocol,
          name: model.name, reasoningLevel: model.reasoningLevels[0]! } })
      }
    }
    assert.equal(listProviders(database).length, 8)

    for (const [region, regionId] of [["法兰克福", "eu-central-1"], ["东京", "ap-northeast-1"]]) {
      for (const protocol of PROTOCOLS) {
        const name = `阿里云百炼（${region}）`
        const apiKey = `test-only-${turns.length}-${protocol}`
        const url = `https://llm-test.${regionId}.maas.aliyuncs.com${ROUTES[protocol].base}`
        const created = handlers.get(channels.createCustomProvider)!({}, {
          type: "custom", name, protocol, apiKey, url, models: [{ name: "qwen4-max", supportsReasoning: false }],
        }) as ProviderSummary
        const [model] = created.models
        assert.ok(model)
        const reference = { providerId: created.providerId, modelId: model.modelId, protocol, name: model.name,
          reasoningLevel: model.reasoningLevels[0]! }
        const spec = await resolveTurnModelAdapterSpecification(paths, reference)
        assert.equal(spec.clientOptions.baseURL, url)
        assert.equal(spec.clientOptions.apiKey, apiKey)
        assert.equal(resolveModelConverter(MODEL_ADAPTER_REGISTRY, spec.modelConfig, spec.providerName), converter)
        turns.push({ reference, apiKey })
      }
    }

    providers.push(await startFakeProvider(respond))
    providers.push(await startFakeProvider(respond))
    const saved = listProviders(database)
    assert.equal(saved.length, 14)
    for (const [index, { reference }] of turns.entries()) {
      const stored = saved.find((provider) => provider.id === reference.providerId)!
      const { base } = ROUTES[reference.protocol]
      saveProvider(database, { ...stored,
        baseURL: `${providers[index % providers.length]!.origin}/workspace-${index}${base}`,
        defaultHeaders: { "x-test-workspace": `workspace-${index}` },
      })
    }
    for (const [index, { reference, apiKey }] of turns.entries()) {
      const adapter = await createTurnModelAdapter(paths, reference)
      const events = await collect(adapter.stream({ model: reference, tools: [], context: { messages: [
        { role: "system", content: "system" }, { role: "user", content: "hello" },
      ] } }, new AbortController().signal, { retry: false }))
      assert.equal(events.at(-1)?.type, "stream_end")
      const local = providers[index % providers.length]!
      const { base, suffix } = ROUTES[reference.protocol]
      const sent = local.requests.at(-1)
      assert.equal(sent?.path, `/workspace-${index}${base}${suffix}`)
      assert.equal(sent?.headers["x-test-workspace"], `workspace-${index}`)
      assert.equal(sent?.body.model, reference.name)
      if (index < 8) {
        if (reference.protocol === "anthropic_messages") {
          assert.deepEqual(sent?.body.output_config, { effort: reference.reasoningLevel })
        } else {
          assert.equal(sent?.body.reasoning_effort, reference.reasoningLevel)
        }
      }
      if (reference.protocol === "anthropic_messages") assert.equal(sent?.headers["x-api-key"], apiKey)
      else assert.equal(sent?.headers.authorization, `Bearer ${apiKey}`)
    }
    assert.deepEqual(providers.map((provider) => provider.requests.length), [7, 7])
    console.log("bailian-providers.test.ts: 六地域、十四个协议组合的 Turn 路由和真实 SDK 连接隔离通过")
  } finally {
    await Promise.all(providers.map((provider) => provider.close()))
    await rm(directory, { recursive: true, force: true })
  }
}
main().catch((error: unknown) => { console.error(error); process.exitCode = 1 })
