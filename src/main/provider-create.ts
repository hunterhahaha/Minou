/** 桌面 IPC 与 CLI 共用的 Provider 和单模型创建逻辑。 */

import { randomUUID } from "node:crypto"
import type { Protocol } from "../../runtime/model/src/types.ts"
import { completeReasoningConfig } from "../../runtime/model/src/reasoning.ts"
import type { ModelAppend, ProviderModelInput, ProviderSummary } from "../preload/session-api.ts"
import { resolveCompatibleProvider } from "./compatible-providers.ts"
import type { CompatibleProviderCatalog } from "./compatible-providers.ts"
import { insertProviderWithModels, listProviders, saveModel } from "./provider-store.ts"

/** 新建模型未提供上下文窗口时使用的 Token 数。 */
const DEFAULT_MODEL_CONTEXT_WINDOW = 256_000

/** 新建模型未提供最大输出 Token 数时使用的 Token 数。 */
const DEFAULT_MODEL_MAX_OUTPUT_TOKENS = 32_000

/** 已补齐创建默认值、可写入 Provider 数据库的模型配置。 */
type PersistableModelInput = Omit<ProviderModelInput, "contextWindow" | "maxOutputTokens" | "reasoningLevels" | "reasoningField"> & {
  contextWindow: number
  maxOutputTokens: number
  reasoningLevels: string[]
  reasoningField: { path: string[] }
}

/**
 * 验证模型协议是否属于 Runtime 支持的协议。
 * @param value 调用方传入的未知协议值。
 * @returns value 是受支持协议时为 true。
 */
function isProtocol(value: unknown): value is Protocol {
  return value === "anthropic_messages" || value === "chat_completions" || value === "responses"
}

/**
 * 检查模型创建输入、可选数值字段的范围及允许的字段集合。
 * @param value 调用方传入的未知模型对象。
 * @param protocol 模型所属 Provider 的协议，用于校验字段路径。
 * @returns value 符合创建输入约束、可在写库前补入默认值时为 true。
 */
function isModelInput(value: unknown, protocol: Protocol): value is ProviderModelInput {
  if (!isRecord(value) || typeof value.name !== "string" || value.name.trim() === "") return false
  if (typeof value.supportsReasoning !== "boolean") return false
  if (!isOptionalPositiveInteger(value.contextWindow) || !isOptionalPositiveInteger(value.maxOutputTokens)) return false
  try { completeReasoningConfig(value, protocol) } catch { return false }
  return Object.keys(value).every((key) => ["name", "contextWindow", "maxOutputTokens", "supportsReasoning", "reasoningLevels", "reasoningField"].includes(key))
}

/**
 * 在模型写入数据库前为缺失的限制字段补入创建默认值。
 * @param model 已通过校验的模型创建配置。
 * @param protocol 模型所属 Provider 的协议，用于补入默认推理路径。
 * @returns 包含限制值和推理配置的完整模型配置。
 */
function completeModelInput(model: ProviderModelInput, protocol: Protocol): PersistableModelInput {
  return {
    name: model.name,
    contextWindow: model.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW,
    maxOutputTokens: model.maxOutputTokens ?? DEFAULT_MODEL_MAX_OUTPUT_TOKENS,
    supportsReasoning: model.supportsReasoning,
    ...completeReasoningConfig(model, protocol),
  }
}

/**
 * 检查新 Provider 提交的模型列表。
 * @param value 调用方传入的未知模型列表。
 * @param protocol Provider 的协议，用于校验每个模型的字段路径。
 * @returns 每条记录都符合模型创建契约时为 true。
 */
function isModels(value: unknown, protocol: Protocol): value is ProviderModelInput[] {
  return Array.isArray(value) && value.every((model) => isModelInput(model, protocol))
}

/**
 * 补齐模型配置，生成稳定 ID，并在单一事务中保存整组记录。
 * @param databasePath 已初始化的 Provider 数据库路径。
 * @param input 已校验的供应商及模型数据。
 * @returns 不含凭据的 Provider 摘要，默认模型来自本次写事务。
 * @throws Error 数据库写入或摘要数据读取失败时抛出。
 */
function createProviderRecords(databasePath: string, input: {
  type: "compatible" | "custom"
  name: string
  protocol: Protocol
  apiKey: string
  url: string
  models: ProviderModelInput[]
}): ProviderSummary {
  const providerId = randomUUID()
  const models = input.models.map((model) => ({
    ...completeModelInput(model, input.protocol),
    providerId,
    name: model.name.trim(),
    modelId: randomUUID(),
  }))
  const { type, name, protocol, url: baseURL } = input
  const defaultModel = insertProviderWithModels(databasePath, { id: providerId, type, name, protocol, baseURL }, models, input.apiKey)
  return {
    providerId, type, name, protocol, baseURL,
    models: models.map(({ providerId: id, ...model }) => ({
      ...model,
      isDefault: defaultModel?.providerId === id && defaultModel.modelId === model.modelId,
    })),
  }
}

/**
 * 按名称与协议匹配内置模板，并原子保存供应商、模型和凭据。
 * @param databasePath 已初始化的 Provider 数据库路径。
 * @param rawInput 兼容供应商创建输入。
 * @param compatibleProviders 可选的模板目录，测试可传入样例。
 * @returns 不含凭据的 Provider 摘要。
 * @throws Error 输入、模板或数据库写入无效时抛出。
 */
export function createCompatibleProvider(
  databasePath: string,
  rawInput: unknown,
  compatibleProviders?: CompatibleProviderCatalog,
): ProviderSummary {
  if (!isRecord(rawInput) || rawInput.type !== "compatible" || !isProtocol(rawInput.protocol) ||
      !isNonEmptyString(rawInput.name) || !isNonEmptyString(rawInput.apiKey) ||
      Object.keys(rawInput).length !== 4) throw new TypeError("已兼容供应商创建输入无效")
  const name = rawInput.name.trim()
  const definition = resolveCompatibleProvider(name, rawInput.protocol, compatibleProviders)
  if (definition === undefined) throw new TypeError(`供应商 ${name} 不在已兼容目录中，或不支持 ${rawInput.protocol} 协议。`)
  if (!isModels(definition.models, rawInput.protocol)) throw new Error(`已兼容供应商 ${name} 的模型资料无效。`)
  return createProviderRecords(databasePath, {
    type: "compatible", name, protocol: rawInput.protocol, apiKey: rawInput.apiKey,
    url: requireProviderURL(definition.url), models: definition.models,
  })
}
/**
 * 使用提交的地址和模型创建自定义供应商。
 * @param databasePath 已初始化的 Provider 数据库路径。
 * @param rawInput 自定义供应商创建输入，可包含空模型数组。
 * @returns 不含凭据的 Provider 摘要。
 * @throws Error 输入无效或数据库写入失败时抛出。
 */
export function createCustomProvider(databasePath: string, rawInput: unknown): ProviderSummary {
  if (!isRecord(rawInput) || rawInput.type !== "custom" || !isProtocol(rawInput.protocol) ||
      !isNonEmptyString(rawInput.name) || !isNonEmptyString(rawInput.apiKey) ||
      !isModels(rawInput.models, rawInput.protocol) || Object.keys(rawInput).length !== 6) {
    throw new TypeError("自定义供应商创建输入无效")
  }
  return createProviderRecords(databasePath, {
    type: "custom", name: rawInput.name.trim(), protocol: rawInput.protocol, apiKey: rawInput.apiKey,
    url: requireProviderURL(rawInput.url), models: rawInput.models,
  })
}

/**
 * 按供应商的协议校验并追加一个模型。
 * @param databasePath 已初始化的 Provider 数据库路径。
 * @param providerId 已保存的供应商 ID。
 * @param model 单个模型的创建配置。
 * @returns 包含新模型 ID 的已保存配置。
 * @throws Error 供应商不存在、模型无效或数据库写入失败时抛出。
 */
export function createProviderModel(databasePath: string, providerId: unknown, model: unknown): ModelAppend {
  const normalizedProviderId = requireNonEmptyString(providerId, "Provider ID")
  const provider = listProviders(databasePath).find((entry) => entry.id === normalizedProviderId)
  if (provider === undefined) throw new Error(`Provider ${normalizedProviderId} 不存在。`)
  if (!isModelInput(model, provider.protocol)) throw new TypeError("模型配置错误")
  const completedModel = completeModelInput(model, provider.protocol)
  const created = {
    ...completedModel,
    providerId: normalizedProviderId,
    modelId: randomUUID(),
    name: completedModel.name.trim(),
  }
  saveModel(databasePath, created)
  return created
}

/**
 * 检查正安全整数。
 * @param value 待检查的未知值。
 * @returns value 为正安全整数时为 true。
 */
export function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

/**
 * 检查可省略或置空的正安全整数。
 * @param value 待检查的未知值。
 * @returns value 缺失、为 null 或为正安全整数时为 true。
 */
function isOptionalPositiveInteger(value: unknown): value is number | null | undefined {
  return value === undefined || value === null || isPositiveInteger(value)
}

/**
 * 检查非空字符串。
 * @param value 待检查的未知值。
 * @returns value 是去除首尾空格后仍非空的字符串时为 true。
 */
export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== ""
}

/**
 * 验证并规范化必填字符串。
 * @param value 待检查的未知值。
 * @param field 字段的错误提示名称。
 * @returns 去除首尾空格后的字符串。
 * @throws TypeError 当 value 不是非空字符串时抛出。
 */
export function requireNonEmptyString(value: unknown, field: string): string {
  if (!isNonEmptyString(value)) throw new TypeError(`${field}必须是非空字符串`)
  return value.trim()
}

/**
 * 校验 Provider 服务地址后返回去除首尾空格的输入，不重写路径或查询参数。
 * @param value 调用方提交的必填服务地址。
 * @returns 可解析且包含主机的 HTTP 或 HTTPS 绝对地址。
 * @throws TypeError 当地址为空、格式无效或使用其他协议时抛出。
 */
export function requireProviderURL(value: unknown): string {
  const normalized = requireNonEmptyString(value, "URL")
  try {
    const parsed = new URL(normalized)
    if (/^https?:\/\//i.test(normalized) &&
      (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname !== "") {
      return normalized
    }
  } catch {
    /** 地址解析失败统一转换为 URL 输入错误。 */
  }
  throw new TypeError("URL 必须是有效的 HTTP 或 HTTPS 绝对地址")
}

/**
 * 把未知值缩窄为非数组对象。
 * @param value 待检查的值。
 * @returns value 是普通对象时为 true。
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
