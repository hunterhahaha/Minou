import { accessSync, closeSync, constants, openSync, readSync, statSync } from "node:fs"
import { userInfo } from "node:os"
import { basename, delimiter, dirname, isAbsolute, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { getCallSites } from "node:util"

/**
 * 从当前模块定位源码或 dist 共用的资源目录。未来 Electron ASAR 构建将可执行文件放在归档外。
 * @returns 不依赖会话工作目录的资源根路径。
 */
export function processResources(): string {
  // Node 直接运行 TypeScript 测试时以 ESM 加载源码，tsc 产物以 CommonJS 加载。
  const moduleFile = typeof __filename === "string" ? __filename : fileURLToPath(getCallSites(1)[0].scriptName)
  const root = moduleFile.endsWith(".ts") ? "../../../.." : "../../../../.."
  if (process.resourcesPath && moduleFile.startsWith(resolve(process.resourcesPath, "app.asar") + sep)) return process.resourcesPath
  return resolve(dirname(moduleFile), root, "resources")
}

/**
 * 定位 Windows 原生 Shell 和 PTY 共用的 Go runner。
 * @returns 当前资源目录下的 runner 绝对路径。
 * @throws Error 尚未构建 runner 时提示开发者先编译。
 */
export function resolveShellRunner(): string {
  const path = resolve(processResources(), "shell-runner", "minou-shell-runner.exe")
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error("缺少 Windows runner，请运行 npm run build:shell-runner：" + path)
  return path
}

/** 可按当前平台启动的系统 Shell。保留所选路径中的名称，例如 Unix 上指向 Dash 的 /bin/sh。 */
export interface ResolvedShell {
  /** 可执行文件的绝对路径。 */
  path: string
  /** 用于选择进程参数和模型命令语法的解释器种类。 */
  kind: "pwsh" | "powershell" | "cmd" | "bash" | "zsh" | "sh"
}

/**
 * 检查 Windows 文件是否具有可执行 PE 映像的签名和标志。
 * @param path 已确认是普通文件的绝对路径。
 * @returns 文件具有 PE 签名且标记为可执行映像，同时未标记为 DLL。
 * @throws 文件无法打开或读取。
 */
function isWindowsExecutable(path: string): boolean {
  const fd = openSync(path, "r")
  try {
    const dos = Buffer.alloc(64)
    if (readSync(fd, dos, 0, dos.length, 0) !== dos.length || dos.readUInt16LE(0) !== 0x5a4d) return false
    const pe = Buffer.alloc(24)
    if (readSync(fd, pe, 0, pe.length, dos.readUInt32LE(60)) !== pe.length || pe.readUInt32LE(0) !== 0x4550) return false
    const flags = pe.readUInt16LE(22)
    return (flags & 0x0002) !== 0 && (flags & 0x2000) === 0
  } finally { closeSync(fd) }
}

/**
 * 校验解释器名称、文件类型和执行权限，保留链接的调用名称。
 * @param path 要校验的解释器路径。
 * @returns 通过校验的解释器。
 * @throws 路径无效、文件不可执行或解释器不受支持。
 */
function validateShell(path: string): ResolvedShell {
  const windows = process.platform === "win32"
  if (!isAbsolute(path) || (windows && !/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(path))) {
    throw new Error("Shell 可执行文件必须使用绝对路径：" + path)
  }
  const name = basename(path)
  const kind = windows ? name.toLowerCase().replace(/\.exe$/, "") : name
  if (windows
    ? !/\.exe$/i.test(name) || (kind !== "pwsh" && kind !== "powershell" && kind !== "cmd")
    : kind !== "bash" && kind !== "zsh" && kind !== "sh") {
    throw new Error("不受支持的 Shell 可执行文件：" + path)
  }
  let file: ReturnType<typeof statSync>
  try {
    file = statSync(path)
    accessSync(path, constants.X_OK)
  } catch (error) {
    throw new Error("无法使用 Shell 可执行文件：" + path, { cause: error })
  }
  if (!file.isFile()) throw new Error("Shell 可执行文件不是普通文件：" + path)
  if (windows && !isWindowsExecutable(path)) throw new Error("无法使用 Shell 可执行文件，文件不是 Windows 可执行程序：" + path)
  return { path: resolve(path), kind: kind as ResolvedShell["kind"] }
}

/**
 * 优先验证显式配置，否则按平台名单发现系统解释器。Windows 的 PATH 搜索仅使用绝对目录。
 * @param executable 用户指定的可执行文件绝对路径，缺省时自动发现。
 * @returns 本次启动与模型提示共用的解释器路径及种类。
 * @throws 指定路径无效，或自动发现没有可用候选。
 */
export function resolveShell(executable?: string): ResolvedShell {
  if (executable !== undefined) return validateShell(executable)
  let candidates: Array<string | null | undefined>
  if (process.platform === "win32") {
    const paths = (process.env.PATH ?? "").split(delimiter)
      .map((directory) => directory.replace(/^"([^"]+)"$/, "$1"))
      .filter((directory) => /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(directory))
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows"
    candidates = [
      ...paths.map((directory) => resolve(directory, "pwsh.exe")),
      ...paths.map((directory) => resolve(directory, "powershell.exe")),
      resolve(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ...paths.map((directory) => resolve(directory, "cmd.exe")),
      resolve(systemRoot, "System32", "cmd.exe"),
    ]
  } else {
    let loginShell: string | null = null
    try { loginShell = userInfo().shell } catch { /* 无法查询系统账户时继续检查 /bin/sh。 */ }
    candidates = [process.env.SHELL, loginShell, "/bin/sh"]
  }
  for (const candidate of candidates) {
    if (!candidate) continue
    try { return validateShell(candidate) } catch { /* 自动发现继续检查下一优先项。 */ }
  }
  throw new Error("Shell 不可用：未找到受支持且可执行的系统 Shell")
}
