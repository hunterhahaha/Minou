/** Gemini / NVIDIA 预设的目录边界与真实请求构造回归断言。 */

import assert from "node:assert/strict"
import {listCompatibleProviders, resolveCompatibleProvider} from "../../src/main/compatible-providers.ts"
import {MODEL_ADAPTER_REGISTRY, resolveModelConverter} from "../../runtime/model/src/gateway/adapter-router.ts"
import {completeReasoningConfig} from "../../runtime/model/src/reasoning.ts"
import type {ModelConfig, UnifiedModelRequest} from "../../runtime/model/src/types.ts"

for (const [name, url, names] of [
    ["Gemini", "https://generativelanguage.googleapis.com/v1beta/openai/", ["gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen", "gemini-3.8-flash"]],
    ["NVIDIA", "https://integrate.api.nvidia.com/v1", ["openai/gpt-oss-120b", "meta/llama-3.3-70b-instruct"]],
] as const) {
    assert.deepEqual(listCompatibleProviders().find((entry) => entry.name === name), {name, protocol: ["chat_completions"]})
    const definition = resolveCompatibleProvider(name, "chat_completions")!
    assert.equal(definition.url, url)
    assert.deepEqual(definition.models.map((model) => model.name), names)
    assert.equal(resolveCompatibleProvider(name, "responses"), undefined)
    assert.equal(resolveCompatibleProvider(name, "anthropic_messages"), undefined)
    for (const model of definition.models) {
        assert.equal(model.contextWindow, name === "Gemini" ? 1048576 : 131072)
        assert.equal(model.maxOutputTokens, name === "Gemini" ? 65536 : 4096)
        assert.equal(model.supportsReasoning, !model.name.startsWith("meta/"))
        const config: ModelConfig = {
            ...model, ...completeReasoningConfig(model, "chat_completions"),
            providerId: name, modelId: model.name, protocol: "chat_completions",
        }
        const converter = resolveModelConverter(MODEL_ADAPTER_REGISTRY, config, name)
        const context = {modelConfig: config, providerName: name}
        for (const level of config.reasoningLevels) {
            const request: UnifiedModelRequest = {
                model: {providerId: name, modelId: model.name, protocol: "chat_completions", name: model.name, reasoningLevel: level},
                context: {messages: [{role: "system", content: "You are a coding agent."}, {role: "user", content: "Hello"}]},
                tools: [{name: "read", description: "Read a file", inputSchema: {type: "object", properties: {}}}],
            }
            const outbound = converter.buildRequest(request, context)
            assert.equal(outbound.protocol, "chat_completions")
            const body = outbound.params
            assert.equal(body.model, model.name)
            assert.equal(body.stream, true)
            assert.deepEqual(body.stream_options, {include_usage: true})
            assert.equal(body.tools?.[0]?.type, "function")
            assert.equal(body.reasoning_effort, model.supportsReasoning ? level : undefined)
            if (name === "NVIDIA") assert.equal(body.max_tokens, 4096)
        }
        if (model.supportsReasoning) {
            assert.deepEqual(config.reasoningLevels, model.name === "gemini-4-neon" || model.name === "gemini-4-hydrogen"
                ? ["low", "medium", "high", "xhigh"] : ["low", "medium", "high"])
            const invalid: UnifiedModelRequest = {
                model: {providerId: name, modelId: model.name, protocol: "chat_completions", name: model.name, reasoningLevel: "none"},
                context: {messages: [{role: "system", content: "System"}, {role: "user", content: "Hello"}]}, tools: [],
            }
            assert.throws(() => converter.buildRequest(invalid, context))
        }
    }
}

console.log("gemini-nvidia-providers.test.ts: 目录、协议边界、规格、推理开关与请求构造通过")
