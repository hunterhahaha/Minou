import type { ResolvedShell } from "../process/pwsh.ts"
import { extractCommandPrefix, normalizeCommandTokens, splitCommand, type CommandSegment } from "./command-prefix-tree.ts"

/** 解析器识别的终端种类。 */
export type ShellKind = ResolvedShell["kind"]
/** 比较完整文本或字面词前缀。 */
export type CommandMatchType = "prefix" | "exact"
/** 命中规则时的效果。 */
export type CommandRuleEffect = "allow" | "deny"
/** 单次调用的实际执行边界。 */
export type ActiveExecutionScope = "sandbox" | "unrestricted"
/** 磁盘规则可选的匹配作用域。 */
export type CommandExecutionScope = ActiveExecutionScope | "any"
/** 一个作用域内的磁盘规则。 */
export interface MatchRuleBuckets {
  /** 按字面词前缀匹配的条目。 */
  prefix: string[]
  /** 按完整文本匹配的条目。 */
  exact: string[]
}
/** 各作用域独立的磁盘规则。 */
export type ScopeRuleBuckets = Record<CommandExecutionScope, MatchRuleBuckets>
/** 项目内按 Server 和原始工具名匹配的 MCP 策略。 */
export interface ProjectMcpPermissions {
  /** 手写放行规则，支持整台 Server 的通配符。 */ allow: Record<string, string[]>
  /** 手写拒绝规则，优先于放行和已批准定义。 */ deny: Record<string, string[]>
  /** 用户已批准的精确工具定义哈希。 */ approved: Record<string, Record<string, string>>
}
/** V1 项目权限表的完整磁盘结构。 */
export interface ProjectCommandPermissionsDocument {
  /** 磁盘结构版本。 */
  version: 1
  /** 各作用域可放行的命令。 */
  allow: ScopeRuleBuckets
  /** 各作用域优先阻止的命令。 */
  deny: ScopeRuleBuckets
  /** 与 Shell 规则共用文件的 MCP 权限。 */
  mcp: ProjectMcpPermissions
}

/** 审批展示及写回使用的规则。 */
export interface CommandApprovalCandidate {
  /** 本次执行使用的终端。 */
  shell: ShellKind
  /** 匹配候选时使用的比较方式。 */
  matchType: CommandMatchType
  /** 去除终端标签和外层括号的正文。 */
  pattern: string
  /** 展示和持久化使用的规范条目。 */
  entry: string
}

/** 校验后供运行期匹配的规则。 */
export interface CommandPermissionRule extends Omit<CommandApprovalCandidate, "entry"> {
  /** 参与前缀匹配的规范化字面词。 */
  tokens?: readonly string[]
  /** 规则匹配后的允许或拒绝效果。 */
  effect: CommandRuleEffect
  /** 规则适用的执行边界。 */
  scope: CommandExecutionScope
}

const tags: Record<ShellKind, string> = { bash: "Bash", pwsh: "Pwsh", powershell: "PowerShell", cmd: "Cmd", zsh: "Zsh", sh: "Sh" }
const scopes = ["sandbox", "unrestricted", "any"] as const
const effects = ["allow", "deny"] as const
const matchTypes = ["prefix", "exact"] as const

/** @returns 独立可写的 V1 空权限表。 */
export function emptyCommandPermissions(): ProjectCommandPermissionsDocument {
  const scope = (): MatchRuleBuckets => ({ prefix: [], exact: [] })
  const effect = (): ScopeRuleBuckets => ({ sandbox: scope(), unrestricted: scope(), any: scope() })
  return { version: 1, allow: effect(), deny: effect(), mcp: { allow: {}, deny: {}, approved: {} } }
}

/**
 * 按拒绝、手写允许、已批准哈希的顺序匹配项目规则。
 * @param document 已校验的项目权限表。
 * @param serverId Server 配置身份。
 * @param originalToolName 远端工具名。
 * @param definitionHash 当前工具定义的哈希。
 * @returns 直接拒绝、放行或需要审批。
 */
export function evaluateMcpPermission(document: ProjectCommandPermissionsDocument, serverId: string,
  originalToolName: string, definitionHash: string): "deny" | "allow" | "prompt" {
  const { deny, allow, approved } = document.mcp
  const matches = (entries: Record<string, string[]>) => Object.hasOwn(entries, serverId) &&
    (entries[serverId].includes("*") || entries[serverId].includes(originalToolName))
  if (matches(deny)) return "deny"
  if (matches(allow) || (Object.hasOwn(approved, serverId) && Object.hasOwn(approved[serverId], originalToolName) &&
      approved[serverId][originalToolName] === definitionHash)) return "allow"
  return "prompt"
}

/**
 * 格式化磁盘与 UI 使用的条目。
 * @param shell 终端种类。
 * @param pattern 已校验的规则正文。
 * @returns 规范终端标签与规则正文。
 */
export function serializeCommandEntry(shell: ShellKind, pattern: string): string {
  return tags[shell] + "(" + pattern.trim() + ")"
}

/** 规则条目解析结果；非法时给出可直接定位到条目的中文原因。 */
export type ParsedCommandEntryResult =
  | { ok: true; rule: Omit<CommandPermissionRule, "scope" | "effect"> }
  | { ok: false; message: string }

/** 整份配置诊断结果；非法时指明字段路径与原因。 */
export type CommandPermissionsValidationResult =
  | { ok: true; document: ProjectCommandPermissionsDocument; rules: CommandPermissionRule[] }
  | { ok: false; message: string; detail?: string }

const supportedTagsText = Object.values(tags).join("、")

/**
 * 校验单条规则并说明具体格式错误。
 * @param entry 磁盘原始条目。
 * @param matchType 所属匹配桶。
 * @returns 已解析规则或面向用户的中文错误说明。
 */
export function diagnoseCommandEntry(entry: unknown, matchType: CommandMatchType): ParsedCommandEntryResult {
  if (typeof entry !== "string") return { ok: false, message: "规则条目必须是字符串" }
  const open = entry.indexOf("(")
  const close = entry.lastIndexOf(")")
  if (open < 1 || close !== entry.length - 1) {
    return { ok: false, message: "必须采用 终端名(命令) 格式，例如 Bash(git push)" }
  }
  const rawShell = entry.slice(0, open)
  const shell = rawShell.toLowerCase() as ShellKind
  if (!Object.hasOwn(tags, shell)) {
    return { ok: false, message: `不支持的终端标识 "${rawShell}"（仅支持 ${supportedTagsText}）` }
  }
  const pattern = entry.slice(open + 1, close).trim()
  if (!pattern) return { ok: false, message: "括号内的命令内容不能为空" }
  if (pattern.includes("\0")) return { ok: false, message: "命令内容不能包含空字符" }
  if (matchType === "exact") return { ok: true, rule: { shell, matchType, pattern } }
  if (/[\r\n]/.test(pattern)) return { ok: false, message: "prefix 规则不能包含换行" }
  if (shell === "cmd" || shell === "sh" || shell === "zsh") {
    return { ok: true, rule: { shell, matchType, pattern, tokens: pattern.split(/\s+/u) } }
  }
  const [segment, extra] = splitCommand(shell, pattern)
  if (extra) return { ok: false, message: "prefix 规则只能包含单条子命令，不能含 &&、||、| 或 ; 等连接符" }
  if (!segment.prefixEligible || segment.text !== pattern) {
    return { ok: false, message: "prefix 规则不能包含重定向、命令替换、变量展开或未闭合引号" }
  }
  return { ok: true, rule: { shell, matchType, pattern, tokens: normalizeCommandTokens(shell, segment.tokens) } }
}

/**
 * 校验单条规则并准备可比较的词。
 * @param entry 磁盘原始条目。
 * @param matchType 所属匹配桶。
 * @returns 已解析条目，格式非法时为空。
 */
export function parseCommandEntry(entry: unknown, matchType: CommandMatchType): Omit<CommandPermissionRule, "scope" | "effect"> | undefined {
  const result = diagnoseCommandEntry(entry, matchType)
  return result.ok ? result.rule : undefined
}

/**
 * 检查普通对象是否仅包含期望字段，否则给出缺少或多余字段的中文描述。
 * @param value 待校验对象。
 * @param path 当前字段路径，顶层为空字符串。
 * @param keys 允许且必填的字段集合。
 * @returns 校验失败的错误描述；合法时返回空。
 */
function diagnoseRecord(value: unknown, path: string, keys: readonly string[]): string | undefined {
  const label = path || "根节点"
  if (!isJsonObject(value)) {
    return `${label} 必须是 JSON 对象`
  }
  const actual = Object.keys(value)
  const missing = keys.filter(key => !Object.hasOwn(value, key))
  if (missing.length) return `${label} 缺少必填字段：${missing.join("、")}`
  const extra = actual.filter(key => !keys.includes(key))
  if (extra.length) return `${label} 包含不支持的字段：${extra.join("、")}`
}

/**
 * 严格校验整份配置；失败时返回具体字段路径与错因。
 * @param value JSON 解析结果。
 * @returns 规范快照或精确错误描述。
 */
export function diagnoseCommandPermissions(value: unknown): CommandPermissionsValidationResult {
  const rootError = diagnoseRecord(value, "", ["version", ...effects, "mcp"])
  if (rootError) return { ok: false, message: rootError }
  const root = value as Record<string, unknown>
  if (root.version !== 1) {
    return { ok: false, message: `version 必须为 1（当前为 ${JSON.stringify(root.version)}）` }
  }
  const document = emptyCommandPermissions()
  const mcpError = diagnoseRecord(root.mcp, "mcp", [...effects, "approved"])
  if (mcpError) return { ok: false, message: mcpError }
  const mcp = root.mcp as Record<string, unknown>
  for (const section of [...effects, "approved"] as const) {
    const table = mcp[section]
    if (!isJsonObject(table)) return { ok: false, message: `mcp.${section} 必须是 JSON 对象` }
    for (const [serverId, entries] of Object.entries(table)) {
      const path = `mcp.${section}[${JSON.stringify(serverId)}]`
      if (!serverId.trim()) return { ok: false, message: `${path} 的 Server ID 不能为空` }
      if (section === "approved") {
        if (!isJsonObject(entries)) return { ok: false, message: `${path} 必须是 JSON 对象` }
        for (const [tool, hash] of Object.entries(entries)) {
          const toolPath = `${path}[${JSON.stringify(tool)}]`
          if (!tool.trim()) return { ok: false, message: `${toolPath} 的原始工具名不能为空` }
          if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) {
            return { ok: false, message: `${toolPath} 必须是 64 位小写十六进制 SHA-256` }
          }
        }
      } else {
        if (!Array.isArray(entries)) return { ok: false, message: `${path} 必须是数组` }
        for (const [index, tool] of entries.entries()) {
          if (typeof tool !== "string" || !tool.trim()) return { ok: false, message: `${path}[${index}] 必须是非空原始工具名或 "*"` }
        }
      }
    }
  }
  document.mcp = structuredClone(mcp) as unknown as ProjectMcpPermissions
  const rules: CommandPermissionRule[] = []
  for (const effect of effects) {
    const table = root[effect]
    const effectError = diagnoseRecord(table, effect, scopes)
    if (effectError) return { ok: false, message: effectError }
    for (const scope of scopes) {
      const scopePath = `${effect}.${scope}`
      const bucket = (table as Record<string, unknown>)[scope]
      const scopeError = diagnoseRecord(bucket, scopePath, matchTypes)
      if (scopeError) return { ok: false, message: scopeError }
      for (const matchType of matchTypes) {
        const listPath = `${scopePath}.${matchType}`
        const entries = (bucket as Record<string, unknown>)[matchType]
        if (!Array.isArray(entries)) return { ok: false, message: `${listPath} 必须是数组` }
        for (const [index, entry] of entries.entries()) {
          const parsed = diagnoseCommandEntry(entry, matchType)
          if (!parsed.ok) {
            const preview = typeof entry === "string" ? entry : JSON.stringify(entry)
            return { ok: false, message: `${listPath}[${index}] 无效：${parsed.message}`, detail: `${listPath}[${index}] = ${preview}` }
          }
          rules.push({ ...parsed.rule, effect, scope })
          document[effect][scope][matchType].push(serializeCommandEntry(parsed.rule.shell, parsed.rule.pattern))
        }
      }
    }
  }
  return { ok: true, document, rules }
}

/** @param value 待检查的磁盘值。 @returns 是否为可包含规则的普通 JSON 对象。 */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * 严格校验整份配置并生成规则索引。
 * @param value JSON 解析结果。
 * @returns 待发布的规范快照，格式不符时为空。
 */
export function validateCommandPermissions(value: unknown): { document: ProjectCommandPermissionsDocument; rules: CommandPermissionRule[] } | undefined {
  const result = diagnoseCommandPermissions(value)
  return result.ok ? { document: result.document, rules: result.rules } : undefined
}

/**
 * 仅在 JSON.parse 失败时执行轻量的 RFC 8259 扫描，定位精确字符偏移与中文原因。
 * @param source 已确认语法非法的 JSON 原文。
 * @returns 精确错误偏移与中文说明；若扫描未发现异常则返回空。
 */
function locateJsonSyntaxError(source: string): { offset: number; reason: string } | undefined {
  let index = 0
  const fail = (offset: number, reason: string): never => { throw { offset, reason } }
  const skipWs = () => { while (index < source.length && /[ \t\r\n]/.test(source[index])) index++ }
  const parseString = () => {
    const start = index++
    while (index < source.length) {
      const char = source[index]
      if (char === '"') { index++; return }
      if (char === "\n" || char === "\r") fail(index, "字符串缺少闭合双引号")
      if (char.charCodeAt(0) < 0x20) fail(index, "字符串包含未转义的控制字符")
      if (char === "\\") {
        const next = source[index + 1]
        if (!next) fail(index, "字符串转义不完整")
        if (next === "u") {
          if (!/^[0-9a-fA-F]{4}/.test(source.slice(index + 2, index + 6))) fail(index, "无效的 Unicode 转义序列")
          index += 6
        } else if ('"\\/bfnrt'.includes(next)) {
          index += 2
        } else {
          fail(index, `无效的转义字符 "\\${next}"`)
        }
      } else {
        index++
      }
    }
    fail(start, "字符串缺少闭合双引号")
  }
  const parseValue = () => {
    skipWs()
    if (index >= source.length) fail(index, "JSON 内容不完整，缺少值")
    const char = source[index]
    if (char === "{") {
      index++
      skipWs()
      if (source[index] === "}") { index++; return }
      while (true) {
        if (index >= source.length) fail(index, '对象缺少闭合括号 "}"')
        if (source[index] === "}") fail(index, "对象末尾不允许出现多余逗号")
        if (source[index] !== '"') fail(index, '对象属性名必须使用双引号包裹')
        parseString()
        skipWs()
        if (source[index] !== ":") fail(index, '属性名后缺少冒号 ":"')
        index++
        parseValue()
        skipWs()
        if (source[index] === ",") { index++; skipWs(); continue }
        if (source[index] === "}") { index++; return }
        fail(index, '对象成员后缺少逗号 "," 或闭合括号 "}"')
      }
    }
    if (char === "[") {
      index++
      skipWs()
      if (source[index] === "]") { index++; return }
      while (true) {
        if (index >= source.length) fail(index, '数组缺少闭合括号 "]"')
        if (source[index] === "]") fail(index, "数组末尾不允许出现多余逗号")
        parseValue()
        skipWs()
        if (source[index] === ",") { index++; skipWs(); continue }
        if (source[index] === "]") { index++; return }
        fail(index, '数组元素后缺少逗号 "," 或闭合括号 "]"')
      }
    }
    if (char === '"') { parseString(); return }
    if (char === "-" || (char >= "0" && char <= "9")) {
      const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(source.slice(index))
      if (!match) throw { offset: index, reason: "无效的数字格式" }
      index += match[0].length
      if (index < source.length && /[0-9.eE]/.test(source[index])) fail(index, "无效的数字格式")
      return
    }
    for (const literal of ["true", "false", "null"]) {
      if (source.startsWith(literal, index)) { index += literal.length; return }
    }
    fail(index, `意外的字符 "${char}"`)
  }
  try {
    parseValue()
    skipWs()
    if (index < source.length) fail(index, "JSON 根节点后存在多余内容")
    return undefined
  } catch (caught) {
    if (caught && typeof caught === "object" && "offset" in caught && "reason" in caught) {
      return caught as { offset: number; reason: string }
    }
    return undefined
  }
}

/**
 * 结合精准词法定位与 JSON.parse 异常生成行列号和源码片段，便于人工修复。
 * @param source 原始 JSON 文件文本。
 * @param error JSON.parse 抛出的异常。
 * @returns 包含行列说明的主消息与可选源码片段。
 */
export function formatJsonSyntaxError(source: string, error: unknown): { message: string; detail?: string } {
  const located = locateJsonSyntaxError(source)
  const raw = error instanceof Error ? error.message : String(error)
  let line: number | undefined
  let column: number | undefined
  let reason = located?.reason
  if (located) {
    const offset = Math.min(located.offset, source.length)
    const prefix = source.slice(0, offset).split(/\r?\n/)
    line = prefix.length
    column = prefix[prefix.length - 1].length + 1
  } else {
    const lineCol = /\(line\s+(\d+)\s+column\s+(\d+)\)/i.exec(raw)
    if (lineCol) {
      line = Number(lineCol[1])
      column = Number(lineCol[2])
    } else {
      const posMatch = /at position\s+(\d+)/i.exec(raw)
      if (posMatch) {
        const offset = Math.min(Number(posMatch[1]), source.length)
        const prefix = source.slice(0, offset).split(/\r?\n/)
        line = prefix.length
        column = prefix[prefix.length - 1].length + 1
      }
    }
    reason = raw.replace(/\s+in JSON at position \d+(?:\s*\(line \d+ column \d+\))?/i, "").trim()
  }
  if (line === undefined || column === undefined || !Number.isFinite(line) || !Number.isFinite(column) || line < 1) {
    return { message: reason ? `JSON 语法错误：${reason}` : "JSON 语法错误" }
  }
  const lines = source.split(/\r?\n/)
  const targetIndex = Math.min(line - 1, Math.max(0, lines.length - 1))
  const start = Math.max(0, targetIndex - 1)
  const end = Math.min(lines.length - 1, targetIndex + 1)
  const width = String(end + 1).length
  const snippet: string[] = []
  for (let i = start; i <= end; i++) {
    const text = lines[i] ?? ""
    const num = String(i + 1).padStart(width, " ")
    if (i === targetIndex) {
      const colIndex = Math.max(0, Math.min(column - 1, text.length))
      const sliceStart = Math.max(0, colIndex - 40)
      const sliceEnd = Math.min(text.length, sliceStart + 90)
      const prefixDots = sliceStart > 0 ? "…" : ""
      const suffixDots = sliceEnd < text.length ? "…" : ""
      const view = prefixDots + text.slice(sliceStart, sliceEnd) + suffixDots
      const pointerOffset = (colIndex - sliceStart) + prefixDots.length
      snippet.push(`${num} | ${view}`)
      snippet.push(`${" ".repeat(width)} | ${" ".repeat(pointerOffset)}^`)
    } else {
      const view = text.length > 90 ? text.slice(0, 90) + "…" : text
      snippet.push(`${num} | ${view}`)
    }
  }
  const location = `第 ${line} 行第 ${column} 列`
  return {
    message: reason ? `JSON 语法错误（${location}）：${reason}` : `JSON 语法错误（${location}）`,
    detail: snippet.join("\n"),
  }
}

/**
 * 比较同一终端内的规则和一个子命令。
 * @param rule 已校验规则。
 * @param segment 原始片段和可用字面词。
 * @returns 命中时为真。
 */
export function matchesCommandRule(rule: CommandPermissionRule, segment: CommandSegment): boolean {
  if (rule.matchType === "exact") return rule.pattern === segment.text
  if (!segment.prefixEligible || !rule.tokens) return false
  const tokens = normalizeCommandTokens(rule.shell, segment.tokens)
  return rule.tokens.every((token, index) => token === tokens[index])
}

/**
 * 创建稳定去重键。前缀按规范化字面词比较。
 * @param rule 候选规则或磁盘条目。
 * @returns 终端、匹配类型和内容的组合键。
 */
export function commandRuleKey(rule: Omit<CommandApprovalCandidate, "entry">): string {
  const parsed = parseCommandEntry(serializeCommandEntry(rule.shell, rule.pattern), rule.matchType)
  return JSON.stringify([rule.shell, rule.matchType, parsed?.tokens ?? rule.pattern.trim()])
}

/**
 * 创建待批准规则。
 * @param shell 本次实际使用的终端。
 * @param segment 需审批的子命令。
 * @returns 可展示和持久化的候选条目。
 */
export function commandCandidate(shell: ShellKind, segment: CommandSegment): CommandApprovalCandidate {
  const prefix = extractCommandPrefix(shell, segment)
  const pattern = prefix ?? segment.text
  return { shell, pattern, entry: serializeCommandEntry(shell, pattern), matchType: prefix ? "prefix" : "exact" }
}
