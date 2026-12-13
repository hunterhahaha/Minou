/** Provider 管理 IPC 与 Provider SQLite 写入之间的主进程边界。 */

import type { ConfigFilePaths } from "./config-files.ts"
import { listCompatibleProviders } from "./compatible-providers.ts"
import type { CompatibleProviderCatalog } from "./compatible-providers.ts"
import {
  deleteModel,
  deleteProvider,
  listProviders,
  saveProvider,
  setDefaultModel,
  setProviderApiKey,
  updateModel as updateProviderModel,
} from "./provider-store.ts"
import { PROVIDER_IPC_CHANNELS } from "../preload/session-api.ts"
import type {
  CompatibleProviderOption,
  ProviderModelReference,
  ProviderModelUpdate,
} from "../preload/session-api.ts"
import type { Protocol } from "../../runtime/model/src/types.ts"
import { completeReasoningConfig } from "../../runtime/model/src/reasoning.ts"
import {
  createCompatibleProvider, createCustomProvider, createProviderModel,
  isNonEmptyString, isPositiveInteger, isRecord, requireNonEmptyString, requireProviderURL,
} from "./provider-create.ts"

/**
 * 检查模型补丁；省略名称时保持原值，数值限制必须为正整数。
 * @param value Renderer 传入的未知补丁。
 * @param protocol 模型所属 Provider 的协议，用于校验字段路径。
 * @returns 补丁字段合法且至少有一个可更新字段时为 true。
 */
function isModelUpdate(value: unknown, protocol: Protocol): value is ProviderModelUpdate {
  if (!isRecord(value)) return false
  const fields = ["name", "contextWindow", "maxOutputTokens", "supportsReasoning", "reasoningLevels", "reasoningField"] as const
  if (Object.keys(value).length === 0 || !Object.keys(value).every((key) => fields.includes(key as typeof fields[number]))) {
    return false
  }
  if ("name" in value) {
    const name = value.name
    if (typeof name !== "string" || name.trim() === "") return false
  }
  for (const field of ["contextWindow", "maxOutputTokens"] as const) {
    if (field in value && !isPositiveInteger(value[field])) return false
  }
  if ("supportsReasoning" in value && typeof value.supportsReasoning !== "boolean") return false
  try { completeReasoningConfig(value, protocol) } catch { return false }
  return true
}

/**
 * 检查 Provider 与模型组合引用。
 * @param value Renderer 传入的未知引用。
 * @returns value 含有非空 Provider 与 Model ID 时为 true。
 */
function isProviderModelReference(value: unknown): value is ProviderModelReference {
  return isRecord(value) && isNonEmptyString(value.providerId) && isNonEmptyString(value.modelId)
}

/**
 * 注册 Provider 管理 IPC，委托共享创建函数和 Provider Store。
 * @param ipcMain Electron 主进程 IPC 注册端口。
 * @param paths 启动阶段已初始化的 Provider 数据库路径。
 * @param compatibleProviders 已确认的内置供应商资料；测试可传入样例目录。
 * @throws Error 当 channel 重复注册、请求无效或 Provider 数据库操作失败时抛出。
 */
export function registerModelIpcHandlers(
  ipcMain: import("./session-ipc.ts").IpcMainHandlePort,
  paths: Pick<ConfigFilePaths, "providerDatabasePath">,
  compatibleProviders?: CompatibleProviderCatalog,
): void {
  const databasePath = paths.providerDatabasePath

  ipcMain.handle(PROVIDER_IPC_CHANNELS.listCompatibleProviders, (): CompatibleProviderOption[] =>
    listCompatibleProviders(compatibleProviders))

  ipcMain.handle(PROVIDER_IPC_CHANNELS.createCompatibleProvider, (_event, input: unknown) =>
    createCompatibleProvider(databasePath, input, compatibleProviders))

  ipcMain.handle(PROVIDER_IPC_CHANNELS.createCustomProvider, (_event, input: unknown) =>
    createCustomProvider(databasePath, input))

  /**
   * 更新已有 Provider 的名称与可选 URL，并保留其协议、默认请求头、模型和凭据。
   */
  ipcMain.handle(
    PROVIDER_IPC_CHANNELS.updateProvider,
    (_event, providerId: unknown, name: unknown, url: unknown): void => {
      const normalizedProviderId = requireNonEmptyString(providerId, "Provider ID")
      const providerName = requireNonEmptyString(name, "供应商名称")
      if (typeof url !== "string") throw new TypeError("URL 必须是字符串")
      const normalizedURL = url.trim() === "" ? "" : requireProviderURL(url)

      const existing = listProviders(databasePath).find((provider) => provider.id === normalizedProviderId)
      if (existing === undefined) throw new Error("Provider 不存在：" + normalizedProviderId)
      saveProvider(databasePath, {
        id: normalizedProviderId,
        name: providerName,
        type: existing.type,
        protocol: existing.protocol,
        ...(normalizedURL === "" ? {} : { baseURL: normalizedURL }),
        ...(existing.defaultHeaders === undefined ? {} : { defaultHeaders: existing.defaultHeaders }),
      })
    },
  )

  ipcMain.handle(PROVIDER_IPC_CHANNELS.deleteProvider, (_event, providerId: unknown): void => {
    deleteProvider(databasePath, requireNonEmptyString(providerId, "Provider ID"))
  })

  ipcMain.handle(PROVIDER_IPC_CHANNELS.updateApiKey, (_event, providerId: unknown, apiKey: unknown): void => {
    const normalizedProviderId = requireNonEmptyString(providerId, "Provider ID")
    if (apiKey !== null && !isNonEmptyString(apiKey)) throw new TypeError("API key 必须是非空字符串或 null")
    setProviderApiKey(databasePath, normalizedProviderId, apiKey)
  })

  ipcMain.handle(PROVIDER_IPC_CHANNELS.createModel, (_event, providerId: unknown, model: unknown) =>
    createProviderModel(databasePath, providerId, model))

  ipcMain.handle(
    PROVIDER_IPC_CHANNELS.updateModel,
    (_event, reference: unknown, update: unknown): void => {
      if (!isProviderModelReference(reference)) throw new TypeError("模型引用错误")
      const provider = listProviders(databasePath).find((entry) => entry.id === reference.providerId.trim())
      if (provider === undefined) throw new Error(`Provider ${reference.providerId} 不存在。`)
      if (!isModelUpdate(update, provider.protocol)) throw new TypeError("模型更新内容错误")
      const normalizedUpdate = update.name === undefined
        ? update
        : { ...update, name: update.name.trim() }
      updateProviderModel(databasePath, normalizeReference(reference), normalizedUpdate)
    },
  )

  ipcMain.handle(PROVIDER_IPC_CHANNELS.deleteModel, (_event, reference: unknown): void => {
    if (!isProviderModelReference(reference)) throw new TypeError("模型引用错误")
    const normalized = normalizeReference(reference)
    deleteModel(databasePath, normalized.providerId, normalized.modelId)
  })

  ipcMain.handle(PROVIDER_IPC_CHANNELS.setDefaultModel, (_event, reference: unknown): void => {
    if (reference !== null && !isProviderModelReference(reference)) throw new TypeError("默认模型引用错误")
    setDefaultModel(
      databasePath,
      reference === null ? null : normalizeReference(reference),
    )
  })
}

/**
 * 规范化 Provider 与模型引用中的字符串。
 * @param reference 已验证的 Provider 与模型引用。
 * @returns 去除首尾空格后的引用对象。
 */
function normalizeReference(reference: ProviderModelReference): ProviderModelReference {
  return { providerId: reference.providerId.trim(), modelId: reference.modelId.trim() }
}
