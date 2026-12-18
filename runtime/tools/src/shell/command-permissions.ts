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
/** V1 项目权限表的完整磁盘结构。 */
export interface ProjectCommandPermissionsDocument {
  /** 磁盘结构版本。 */
  version: 1
  /** 各作用域可放行的命令。 */
  allow: ScopeRuleBuckets
  /** 各作用域优先阻止的命令。 */
  deny: ScopeRuleBuckets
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
  return { version: 1, allow: effect(), deny: effect() }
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

/**
 * 校验单条规则并准备可比较的词。
 * @param entry 磁盘原始条目。
 * @param matchType 所属匹配桶。
 * @returns 已解析条目，格式非法时为空。
 */
export function parseCommandEntry(entry: unknown, matchType: CommandMatchType): Omit<CommandPermissionRule, "scope" | "effect"> | undefined {
  if (typeof entry !== "string") return
  const open = entry.indexOf("(")
  const close = entry.lastIndexOf(")")
  if (open < 1 || close !== entry.length - 1) return
  const shell = entry.slice(0, open).toLowerCase() as ShellKind
  const pattern = entry.slice(open + 1, close).trim()
  if (!Object.hasOwn(tags, shell) || !pattern || pattern.includes("\0")) return
  if (matchType === "exact") return { shell, matchType, pattern }
  if (/[\r\n]/.test(pattern)) return
  if (shell === "cmd" || shell === "sh" || shell === "zsh") return { shell, matchType, pattern, tokens: pattern.split(/\s+/u) }
  const [segment, extra] = splitCommand(shell, pattern)
  if (extra || !segment.prefixEligible || segment.text !== pattern) return
  return { shell, matchType, pattern, tokens: normalizeCommandTokens(shell, segment.tokens) }
}

/** 检查对象具有所有且仅有所需字段。 */
function record(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

/**
 * 严格校验整份配置并生成规则索引。
 * @param value JSON 解析结果。
 * @returns 待发布的规范快照，格式不符时为空。
 */
export function validateCommandPermissions(value: unknown): { document: ProjectCommandPermissionsDocument; rules: CommandPermissionRule[] } | undefined {
  if (!record(value, ["version", ...effects]) || value.version !== 1) return
  const document = emptyCommandPermissions()
  const rules: CommandPermissionRule[] = []
  for (const effect of effects) {
    const table = value[effect]
    if (!record(table, scopes)) return
    for (const scope of scopes) {
      const bucket = table[scope]
      if (!record(bucket, matchTypes)) return
      for (const matchType of matchTypes) {
        const entries = bucket[matchType]
        if (!Array.isArray(entries)) return
        for (const entry of entries) {
          const rule = parseCommandEntry(entry, matchType)
          if (!rule) return
          rules.push({ ...rule, effect, scope })
          document[effect][scope][matchType].push(serializeCommandEntry(rule.shell, rule.pattern))
        }
      }
    }
  }
  return { document, rules }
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
