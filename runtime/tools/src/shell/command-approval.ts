import { lstat, realpath } from "node:fs/promises"
import { isAbsolute, relative, resolve } from "node:path"
import { isWithinRoot } from "../filesystem/index.ts"
import { pathPermission, type ToolPermissions } from "../security/permissions.ts"
import type { ResolvedShell } from "../process/pwsh.ts"

/** 轻量解析识别的操作符和参数。保留词和操作符的区别，例如被引号包裹的管道。 */
type Token = { kind: "word"; value: string } | { kind: "operator"; value: string }

const protectedPath = /(?:^|[\\/])(?:\.[^\\/]+|credentials?(?:\.[^\\/]*)?|secrets?(?:\.[^\\/]*)?|id_(?:rsa|dsa|ecdsa|ed25519)|[^\\/]+\.(?:pem|key|pfx|p12|kdbx))(?:[\\/]|$)/i
const reservedWindowsName = /(?:^|[\\/])(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[.\\/]|$)/i

/**
 * 识别字面参数、简单分隔符及受支持的管道和重定向。
 * @param command 原始 Shell 命令。
 * @param bash 是否采用 Bash 的引用和转义规则。
 * @returns 有序标记；遇到展开、未知结构或未闭合引号时返回空。
 */
function tokenize(command: string, bash: boolean): Token[] | undefined {
  const tokens: Token[] = []
  const escape = bash ? "\\" : String.fromCharCode(96)
  let word = ""
  let active = false
  let quote = ""
  const flush = () => {
    if (active) tokens.push({ kind: "word", value: word })
    word = ""
    active = false
  }
  for (let index = 0; index < command.length; index++) {
    const char = command[index]
    const next = command[index + 1]
    if (quote) {
      if (char === quote) {
        if (!bash && next === quote) { word += quote; index++ }
        else quote = ""
      } else if (quote === '"' && char === escape) {
        if (!next || ![quote, escape, "$"].includes(next)) return
        word += next
        index++
      } else {
        if (quote === '"' && (char === "$" || (bash && (char === String.fromCharCode(96) || char === "!")))) return
        if (/[\r\n\0]/.test(char)) return
        word += char
      }
      continue
    }
    if (char === "'" || char === '"') {
      if (!bash && active) return
      quote = char
      active = true
    } else if (char === escape) {
      if (!next || !/[ '"\\;$|&<>]/.test(next)) return
      word += next
      active = true
      index++
    } else if (char === " " || char === "\t") {
      flush()
    } else if ("\r\n;&|<>".includes(char)) {
      if (char === "\r" && next !== "\n") return
      if (char === "\r") continue
      const doubled = next === char && "&|>".includes(char)
      const operator = doubled ? char + next : char
      if (operator === "&" || operator === "<" || (char === ">" && (next === "&" || /\d$/.test(word)))) return
      flush()
      tokens.push({ kind: "operator", value: operator })
      if (doubled) index++
    } else {
      if (!/^[\p{L}\p{N}_./:\\+-]$/u.test(char)) return
      word += char
      active = true
    }
  }
  if (quote) return
  flush()
  return tokens
}

/** 调用的静态文件操作。 */
type FileAccess = { target: string; kind: "file" | "directory" | "item" | "write" }

/**
 * 校验窄白名单的参数，产生需要检查的文件目标。
 * @param words 本子命令的字面参数。
 * @param bash 是否为 Bash。
 * @param pipeline 是否在沙箱内以管道或重定向执行。
 * @returns 需核对的目标。未知命令、选项或参数组合返回空。
 */
function commandFiles(words: readonly string[], bash: boolean, pipeline: boolean): FileAccess[] | undefined {
  const [command, ...args] = words
  if (!command) return
  if (bash) {
    if (command === "pwd") return args.length === 0 ? [] : undefined
    if (command === "echo") return args.every(arg => !arg.startsWith("-") && !arg.includes("\\")) ? [] : undefined
    if (command === "test") {
      return args.length === 2 && ["-e", "-f", "-d", "-s"].includes(args[0]) ? [{ target: args[1], kind: "item" }] : undefined
    }
    if (pipeline && (command === "sort" || command === "uniq")) return args.length === 0 ? [] : undefined
    if (pipeline && command === "grep") {
      return args.length === 2 && args[0] === "-F" && /^[\p{L}\p{N}_ ][\p{L}\p{N}_ -]*$/u.test(args[1]) ? [] : undefined
    }
    const allowed: Record<string, readonly string[]> = {
      ls: ["-n", "-1", "-d"], cat: ["-n"], head: ["-n"], tail: ["-n"], stat: [], wc: ["-l", "-w", "-c", "-m"],
    }
    if (!Object.hasOwn(allowed, command)) return
    const options = allowed[command]
    const files: FileAccess[] = []
    for (let index = 0; index < args.length; index++) {
      const arg = args[index]
      if (!arg.startsWith("-")) files.push({ target: arg, kind: command === "ls" || command === "stat" ? "item" : "file" })
      else if (!options.includes(arg)) return
      else if ((command === "head" || command === "tail") && !/^[0-9]{1,7}$/.test(args[++index] ?? "")) return
    }
    if (files.length) return files
    if (command === "ls") return [{ target: ".", kind: "directory" }]
    if (pipeline && ["wc", "head", "tail", "cat"].includes(command)) return []
    return
  }
  const name = command.toLowerCase()
  if (name === "get-location") return args.length === 0 ? [] : undefined
  if (name === "write-output") return args.length === 1 && !args[0].startsWith("-") ? [] : undefined
  if (pipeline && (name === "sort-object" || name === "measure-object")) return args.length === 0 ? [] : undefined
  const allowed = ["get-childitem", "get-content", "get-item", "get-filehash", "test-path", "select-string"]
  if (!allowed.includes(name)) return
  const flags = new Map<string, string>()
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index].toLowerCase()
    const value = args[index + 1]
    if (!value || value.startsWith("-") || flags.has(flag)) return
    if (flag !== "-literalpath" &&
        !(name === "get-content" && ["-totalcount", "-tail"].includes(flag) && /^[0-9]{1,7}$/.test(value)) &&
        !(name === "select-string" && flag === "-pattern" && /^[\p{L}\p{N}_ -]+$/u.test(value))) return
    flags.set(flag, value)
  }
  const target = flags.get("-literalpath")
  if (name === "select-string" && !flags.has("-pattern")) return
  if (!target) return name === "select-string" && pipeline ? [] : undefined
  return [{ target, kind: ["get-childitem", "get-item", "test-path"].includes(name) ? "item" : "file" }]
}

/**
 * 识别需要沙箱约束且目标可静态核验的 Bash 写操作。
 * @param words 已拆出的命令及字面参数。
 * @returns 明确读写目标；未知选项、递归和目录目标留给审批。
 */
function sandboxFiles(words: readonly string[]): FileAccess[] | undefined {
  const [name, source, destination] = words
  if (words.length === 2 && (name === "touch" || name === "mkdir")) return [{ target: source, kind: "write" }]
  if (words.length === 3 && (name === "cp" || name === "mv")) {
    return [{ target: source, kind: name === "mv" ? "write" : "file" }, { target: destination, kind: "write" }]
  }
}

/**
 * 检查磁盘路径、真实目标、文件类型及会话授权。只接受无链接的常规文件和目录。
 * @param file 静态路径和访问种类。
 * @param cwd 启动目录。
 * @param policy 本次实际生效或用于静态放行的路径规则。
 * @returns 路径及其权限均能确认时为真。
 */
async function fileAllowed(file: FileAccess, cwd: string, policy: ToolPermissions): Promise<boolean> {
  const { target, kind } = file
  if (!target || target.startsWith("-") || /^[\\/]{2}/.test(target) ||
      !/^[\p{L}\p{N}_./\\: +()-]+$/u.test(target) ||
      target.split(/[\\/]/).includes("..") ||
      target.replace(/^[a-z]:[\\/]/i, "").includes(":") ||
      (process.platform === "win32" && (reservedWindowsName.test(target) || /(^|[\\/])(?!\.\.?(?:[\\/]|$))[^\\/]*[ .](?:[\\/]|$)/.test(target)))) return false
  const path = isAbsolute(target) ? resolve(target) : resolve(cwd, target)
  if (/^[\\/]{2}/.test(path) || protectedPath.test(path)) return false
  const access = pathPermission(policy.paths, path)
  if (access === "DENY" || (kind === "write" && access !== "WRITE")) return false
  try {
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (kind === "write" && error.code === "ENOENT") return undefined
      throw error
    })
    const existing = info ? path : resolve(path, "..")
    if (relative(existing, await realpath(existing)) !== "") return false
    if (!info) return true
    if (info.isFile() && info.nlink === 1) return kind !== "directory"
    return info.isDirectory() && kind !== "file" && kind !== "write" &&
      !policy.paths.some(rule => rule.access === "DENY" && isWithinRoot(rule.path, path))
  } catch {
    return false
  }
}

/**
 * 判定整个 Bash 或 PowerShell 命令是否符合免审批条件。
 * @param kind 本次实际执行的解释器类型。
 * @param command 完整原始命令。
 * @param tty 是否创建后续可以输入的交互终端。
 * @param cwd 本次启动目录。
 * @param policy 已有路径规则。
 * @param sandboxed 是否使用实际覆盖启动的沙箱策略。
 * @param singleSegment 仅复用纯字面子命令白名单，操作符交给完整命令判定。
 * @param pipeInput 当前子命令是否接收管道输入。
 * @returns 免审批返回 false，否则返回整组命令需审批的原因。
 */
export async function commandApprovalReason(
  kind: ResolvedShell["kind"], command: string, tty: boolean, cwd: string, policy: ToolPermissions, sandboxed: boolean,
  singleSegment = false, pipeInput = false,
): Promise<string | false> {
  if (tty) return "启动交互终端，授权持续到终端退出"
  const bash = kind === "bash"
  const unknown = "无法确认 Bash / PowerShell 完整命令符合免审批规则"
  const tokens = tokenize(command, bash)
  if (!tokens?.length) return unknown
  if (singleSegment && tokens.some(token => token.kind === "operator")) return unknown
  let words: string[] = []
  const files: FileAccess[] = []
  let inputPipe = pipeInput
  let requiresCommand = false
  let redirect = false
  let needsSandbox = pipeInput
  let finished = false
  const match = () => {
    const targets = commandFiles(words, bash, inputPipe)
    if (targets) {
      if (bash && words[0] === "stat") needsSandbox = true
      return targets
    }
    const writes = bash && !inputPipe ? sandboxFiles(words) : undefined
    if (writes) needsSandbox = true
    return writes
  }
  for (const token of tokens) {
    if (token.kind === "word") {
      if (redirect) {
        files.push({ target: token.value, kind: "write" })
        redirect = false
      } else {
        if (finished) return unknown
        words.push(token.value)
      }
      continue
    }
    if (redirect) return unknown
    const operator = token.value
    if (operator === "\n" && !words.length && !finished) continue
    if (operator === "|" || operator === ">" || operator === ">>" ||
        (!bash && (operator === "&&" || operator === "||"))) needsSandbox = true
    if (!finished) {
      const targets = match()
      if (!targets) return unknown
      files.push(...targets)
    } else if (operator === "|" || operator.startsWith(">")) return unknown
    words = []
    inputPipe = operator === "|"
    requiresCommand = inputPipe || operator === "&&" || operator === "||"
    redirect = operator.startsWith(">")
    finished = redirect
  }
  if ((requiresCommand && !words.length) || redirect) return unknown
  if (words.length) {
    const targets = match()
    if (!targets) return unknown
    files.push(...targets)
  } else if (!finished && tokens.at(-1)?.value !== "\n" && tokens.at(-1)?.value !== ";") return unknown
  if (needsSandbox && (!sandboxed || policy.network)) return "完整命令需要具备路径限制且关闭网络的沙箱才能免审批"
  if (!(await Promise.all(files.map(file => fileAllowed(file, cwd, policy)))).every(Boolean)) return "无法确认完整命令的文件目标均处于允许范围"
  return false
}
