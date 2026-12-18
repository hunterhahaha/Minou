import type { ResolvedShell } from "../process/pwsh.ts"

/** 命令树节点。星号子节点匹配单个安全字面词。 */
export interface PrefixRuleNode {
  /** 此节点可作为持久化前缀的结尾。 */
  accept: boolean
  /** 下一层字面子命令。 */
  children?: Readonly<Record<string, PrefixRuleNode>>
}

/** 保留原始文本与可用的字面词，用于精确和前缀过滤。 */
export interface CommandSegment {
  text: string
  tokens: readonly string[]
  prefixEligible: boolean
  /** 该片段通过管道接收前一条命令的输出。 */
  piped: boolean
  /** PowerShell 中相邻的条件连接符需要离线沙箱才可静态免审。 */
  conditional?: boolean
}

const leaf = { accept: true }
const branch = (names: string, children: Record<string, PrefixRuleNode> = {}, accept = false): PrefixRuleNode => ({
  accept, children: { ...Object.fromEntries(names.split(" ").filter(Boolean).map(name => [name, leaf])), ...children },
})
const dynamic = branch("*")
const trees = branch("tsc vitest jest eslint prettier pytest", {
  git: branch("status diff log show branch checkout switch add commit push pull fetch merge rebase tag rev-parse ls-files blame cherry-pick", {
    stash: branch("list show push pop apply drop", {}, true), remote: branch("add remove show get-url set-url"),
  }),
  npm: branch("install ci test build lint start add uninstall update audit outdated list ls view info pack", { run: dynamic }),
  pnpm: branch("install add remove update test build lint dev start audit outdated list ls why pack", { run: dynamic }),
  yarn: branch("install add remove upgrade test build lint dev start audit info list why", { run: dynamic }),
  cargo: branch("build check test run clippy fmt doc bench add remove update fetch metadata tree"),
  go: branch("build test vet fmt run get list doc env version", { mod: branch("tidy download verify graph init") }),
  docker: branch("ps images logs inspect build run exec start stop restart pull push", { compose: branch("up down build ps logs restart stop start pull config") }),
  gh: branch("", {
    pr: branch("list view status checks diff create checkout"), issue: branch("list view status create"),
    repo: branch("view clone list"), run: branch("list view watch"),
  }),
  kubectl: branch("get describe logs top explain apply", { config: branch("get-contexts current-context use-context"), rollout: branch("status history restart") }),
  uv: branch("sync add remove lock venv", { run: dynamic, pip: branch("install list freeze compile"), python: branch("list install") }),
  pip: branch("install uninstall list show freeze check"),
  pip3: branch("install uninstall list show freeze check"),
  dotnet: branch("build test run restore clean publish pack format add remove list"),
  make: dynamic,
}).children!
const psTrees = branch("get-process get-service get-command get-module resolve-path select-object where-object format-table format-list convertfrom-json convertto-json").children!
const control = /^(?:if|then|else|elif|fi|for|foreach|while|until|do|done|case|esac|switch|function|filter|class|enum|try|catch|finally|trap|begin|process|end|clean|using|param|data|dynamicparam|workflow|time|coproc|select|!)$/i
const backtick = String.fromCharCode(96)

/**
 * 定位 Bash 反引号替换的结尾，跳过转义字符。
 * @param text 完整命令文本。
 * @param start 开始反引号的位置。
 * @returns 结束反引号的位置，缺失时为 -1。
 */
function endOfBacktick(text: string, start: number): number {
  for (let index = start + 1; index < text.length; index++) {
    if (text[index] === "\\") index++
    else if (text[index] === backtick) return index
  }
  return -1
}

/**
 * 将可安全定位边界的命令按引号外连接符拆分。复杂语法仅保留精确匹配。
 * @param kind 本次使用的终端。
 * @param command 原始命令文本。
 * @returns 有序子命令。无法定位边界时保留原命令。
 */
export function splitCommand(kind: ResolvedShell["kind"], command: string): CommandSegment[] {
  const fallback = [{ text: command.trim(), tokens: [], prefixEligible: false, piped: false }]
  const bash = kind === "bash"
  if ((!bash && kind !== "pwsh" && kind !== "powershell") || command.includes("\0")) return fallback
  const escape = bash ? "\\" : backtick
  const segments: CommandSegment[] = []
  let start = 0
  let word = ""
  let active = false
  let tokens: string[] = []
  let quote = ""
  let depth = 0
  let eligible = true
  let piped = false
  let conditional = false
  let needsCommand = false
  const flush = () => {
    if (active) tokens.push(word)
    word = ""
    active = false
  }
  for (let index = 0; index <= command.length; index++) {
    const char = command[index] ?? ""
    const next = command[index + 1] ?? ""
    if (char === escape && quote !== "'") {
      if (!next || /[\r\n]/.test(next)) return fallback
      if (bash && quote === '"' && ![quote, escape, "$", backtick].includes(next)) word += char
      word += next
      active = true
      index++
      continue
    }
    if (bash && char === backtick && quote !== "'") {
      const end = endOfBacktick(command, index)
      if (end < 0) return fallback
      index = end
      eligible = false
      continue
    }
    if (quote) {
      if (!char) return fallback
      if (char === quote) {
        if (!bash && next === quote) { word += char; index++ }
        else quote = ""
      } else {
        if (quote === '"' && char === "$") {
          // Quoted substitutions may themselves contain quotes and separators.
          if (next === "(") return fallback
          eligible = false
        }
        word += char
      }
      continue
    }
    if (!bash && /[‘’“”]/u.test(char)) return fallback
    if (char === "'" || char === '"') {
      if ((!bash && active) || (bash && word.endsWith("$"))) return fallback
      active = true
      quote = char
      continue
    }
    if (char === "{" || char === "}" || char === "#" || (char === "<" && next === "<") ||
        (bash && ((char === "[" && next === "[") || (char === "]" && next === "]"))) ||
        (!bash && char === "@" && /['"]/.test(next))) return fallback
    if (char === "(") { depth++; eligible = false; continue }
    if (char === ")") { if (--depth < 0) return fallback; continue }
    if (depth) { if (!char) return fallback; continue }
    if (char === "\r" && next === "\n") continue
    if (char === "\r") return fallback
    if (bash && char === "|" && command[index - 1] === ">") { eligible = false; continue }
    if (bash && char === "&" && next === ">") { eligible = false; continue }
    if (!char || /[;\n|&]/.test(char)) {
      if (char === "&" && next !== "&") {
        if (command[index - 1] !== ">" && command[index - 1] !== "<") return fallback
        eligible = false
        continue
      }
      flush()
      const text = command.slice(start, index).trim()
      const nextConditional = !bash && (char === "&" || char === "|") && next === char
      if (text) {
        if (control.test(tokens[0] ?? "") || (!bash && tokens.includes("--%"))) return fallback
        segments.push({ text, tokens, prefixEligible: eligible && Boolean(tokens[0]), piped, conditional: conditional || nextConditional })
        needsCommand = false
      } else if (char && char !== "\n") return fallback
      if (char === "|" || char === "&") {
        needsCommand = true
        piped = char === "|" && next !== "|"
        conditional = nextConditional
        if (next === char) index++
      } else if (text) {
        piped = false
        conditional = false
      }
      start = index + 1
      tokens = []
      eligible = true
      continue
    }
    if (char === " " || char === "\t") { flush(); continue }
    if (!/^[\p{L}\p{N}_.:/\\+@%=-]$/u.test(char)) eligible = false
    if (!bash && char === "@" && !active) eligible = false
    if (bash && char === "=" && !tokens.length) eligible = false
    word += char
    active = true
  }
  return segments.length && !needsCommand ? segments : fallback
}

/**
 * 规范化 PowerShell 字面词，以便比较规则和查树。
 * @param kind 终端类型。
 * @param tokens 字面词序列。
 * @returns 规范化词序列。
 */
export function normalizeCommandTokens(kind: ResolvedShell["kind"], tokens: readonly string[]): readonly string[] {
  if (kind !== "pwsh" && kind !== "powershell") return tokens
  return tokens.map((token, index) => index === 0 ? token.toLowerCase().replace(/\.exe$/, "") : token.toLowerCase())
}

/**
 * 沿树寻找最深的 accept 节点。
 * @param kind 终端类型。
 * @param segment 已解析子命令。
 * @returns 可安全作为规则正文的前缀，若无则为空。
 */
export function extractCommandPrefix(kind: ResolvedShell["kind"], segment: CommandSegment): string | undefined {
  if (!segment.prefixEligible) return
  const words = normalizeCommandTokens(kind, segment.tokens)
  const root = kind === "bash" || !Object.hasOwn(psTrees, words[0]) ? trees : psTrees
  let children: PrefixRuleNode["children"] = root
  let length = 0
  for (const [index, word] of words.entries()) {
    const node: PrefixRuleNode | undefined = children && (Object.hasOwn(children, word)
      ? children[word] : /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/.test(word) ? children["*"] : undefined)
    if (!node) break
    if (node.accept) length = index + 1
    children = node.children
  }
  if (length) return words.slice(0, length).join(" ")
}
