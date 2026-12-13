/** 供应商 CLI 子命令的参数映射与本地数据库装配。 */

import { lstat, mkdir } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { parseArgs, stripVTControlCharacters } from "node:util"
import { listCompatibleProviders } from "../main/compatible-providers.ts"
import { createCompatibleProvider, createCustomProvider, createProviderModel, isNonEmptyString } from "../main/provider-create.ts"
import { initializeProviderDatabase, listProviders, PROVIDER_DATABASE_FILE } from "../main/provider-store.ts"

/** 供应商子命令的独立帮助。 */
const HELP = `Minou provider commands
  minou provider list-compatible [--json]
  minou provider list-models [--json]
  minou provider create compatible --name <name> --protocol <protocol> --api-key-env <variable>
  minou provider create custom --name <name> --protocol <protocol> --url <url> --api-key-env <variable>
  minou provider add-model --provider-id <id> --name <name> --supports-reasoning <true|false>
    [--context-window <tokens>] [--max-output-tokens <tokens>]
    [--reasoning-level <level>]... [--reasoning-field <dot.separated.path>]

Protocols: anthropic_messages, chat_completions, responses
`

/**
 * 要求提供一个非空命令行参数，保留值供共享函数执行规范化。
 * @param value 已解析的参数值。
 * @param flag 参数名，用于生成诊断。
 * @returns 参数原值。
 * @throws TypeError 参数缺失或仅包含空白时抛出。
 */
function required(value: string | undefined, flag: string): string {
  if (!isNonEmptyString(value)) throw new TypeError(`必须提供非空参数 --${flag}。`)
  return value
}

/**
 * 解析显式指定的 Token 限制。
 * @param value 用户提供的十进制字符串。
 * @param flag 参数名，用于生成诊断。
 * @returns 正安全整数，省略时返回 undefined。
 * @throws TypeError 数值格式或范围无效时抛出。
 */
function tokenCount(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined
  const count = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(count) || count <= 0) {
    throw new TypeError(`--${flag} 必须是十进制正安全整数。`)
  }
  return count
}

/**
 * 渲染终端表格，移除单元格内的终端控制序列并保持每行只显示一条记录。
 * @param headers 表头。
 * @param rows 按表头顺序排列的数据行。
 * @returns 以换行结尾的表格文本。
 */
function renderTable(headers: string[], rows: string[][]): string {
  const data = rows.map((row) => row.map((value) =>
    stripVTControlCharacters(value).replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]+/gu, " ").replaceAll("|", "\\|")))
  const lines = [headers, ...data].map((row) => `| ${row.join(" | ")} |`)
  lines.splice(1, 0, `| ${headers.map(() => "---").join(" | ")} |`)
  return `${lines.join("\n")}\n`
}

/**
 * 从用户的 Provider 库读取模型列表，只把尚未建库视为空列表。
 * @param databasePath Provider 数据库的绝对路径。
 * @returns 已保存的模型，按供应商及模型的保存顺序排列。
 * @throws Error 数据库路径异常或读取失败时抛出。
 */
async function readConfiguredModels(databasePath: string) {
  try {
    await lstat(databasePath)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return []
    throw error
  }
  return listProviders(databasePath).flatMap((provider) => provider.models.map((model) => ({
    provider: provider.name,
    name: model.name,
    modelId: model.modelId,
  })))
}

/**
 * 执行一条供应商命令，目录查询和帮助无需访问用户配置。
 * @param argv 去掉 provider 后的完整命令参数。
 * @param userProfile 与正常 CLI 命令一致的用户主目录。
 * @returns 待写入 stdout 的帮助、列表或一行 JSON。
 * @throws Error 参数、环境变量、配置目录或数据库操作失败时抛出。
 */
export async function executeProviderCommand(argv: readonly string[], userProfile: string): Promise<string> {
  if (argv.length === 1 && argv[0] === "--help") return HELP

  const [command, kind] = argv
  if (command === "list-compatible" || command === "list-models") {
    const json = argv.length === 2 && kind === "--json"
    if (!json && argv.length !== 1) throw new TypeError("列表命令只接受 --json 参数。")
    if (command === "list-compatible") {
      const providers = listCompatibleProviders()
      return json ? `${JSON.stringify(providers)}\n` : renderTable(
        ["供应商", "支持的协议"],
        providers.map(({ name, protocol }) => [name, protocol.join(", ")]),
      )
    }

    if (!isAbsolute(userProfile)) throw new TypeError("USERPROFILE 必须是非空的绝对路径。")
    const models = await readConfiguredModels(join(userProfile, ".minou", PROVIDER_DATABASE_FILE))
    if (json) return `${JSON.stringify(models)}\n`
    if (models.length === 0) return "暂无已配置的模型。\n"
    return renderTable(["供应商", "模型名称", "modelId"], models.map(({ provider, name, modelId }) => [provider, name, modelId]))
  }

  const addModel = command === "add-model"
  const custom = command === "create" && kind === "custom"
  if (!addModel && !custom && !(command === "create" && kind === "compatible")) {
    throw new TypeError("无效的供应商子命令。请运行 minou provider --help。")
  }
  const flags = addModel
    ? ["provider-id", "supports-reasoning", "context-window", "max-output-tokens", "reasoning-level", "reasoning-field"]
    : ["protocol", "api-key-env", ...(custom ? ["url"] : [])]
  const options = Object.fromEntries(["name", ...flags].map((flag) => [flag, { type: "string" } as const]))
  let parsed
  try {
    parsed = parseArgs({ args: argv.slice(addModel ? 1 : 2), options, tokens: true })
  } catch {
    throw new TypeError("供应商参数无效或缺少参数值。请运行 minou provider --help。")
  }
  const values = new Map<string, string>()
  const reasoningLevels: string[] = []
  for (const token of parsed.tokens) {
    if (token.kind !== "option" || token.value === undefined) continue
    if (token.name === "reasoning-level") {
      reasoningLevels.push(token.value)
      continue
    }
    if (values.has(token.name)) throw new TypeError(`--${token.name} 只能指定一次。`)
    values.set(token.name, token.value)
  }
  const name = required(values.get("name"), "name")
  if (!isAbsolute(userProfile)) throw new TypeError("USERPROFILE 必须是非空的绝对路径。")
  const root = join(userProfile, ".minou")
  const databasePath = join(root, PROVIDER_DATABASE_FILE)

  if (addModel) {
    const providerId = required(values.get("provider-id"), "provider-id")
    const supportsReasoning = values.get("supports-reasoning")
    if (supportsReasoning !== "true" && supportsReasoning !== "false") {
      throw new TypeError("--supports-reasoning 必须是 true 或 false。")
    }
    const path = values.get("reasoning-field")
    const model = {
      name,
      supportsReasoning: supportsReasoning === "true",
      contextWindow: tokenCount(values.get("context-window"), "context-window"),
      maxOutputTokens: tokenCount(values.get("max-output-tokens"), "max-output-tokens"),
      reasoningLevels,
      reasoningField: path === undefined ? undefined : { path: path.split(".") },
    }
    await mkdir(root, { recursive: true })
    initializeProviderDatabase(databasePath)
    return `${JSON.stringify(createProviderModel(databasePath, providerId, model))}\n`
  }

  const protocol = required(values.get("protocol"), "protocol")
  const keyVariable = required(values.get("api-key-env"), "api-key-env")
  const apiKey = process.env[keyVariable]
  if (!isNonEmptyString(apiKey)) throw new TypeError("--api-key-env 指定的环境变量缺失或为空。")
  const url = custom ? required(values.get("url"), "url") : undefined
  await mkdir(root, { recursive: true })
  initializeProviderDatabase(databasePath)
  const created = custom
    ? createCustomProvider(databasePath, { type: "custom", name, protocol, apiKey, url, models: [] })
    : createCompatibleProvider(databasePath, { type: "compatible", name, protocol, apiKey })
  return `${JSON.stringify(created)}\n`
}
