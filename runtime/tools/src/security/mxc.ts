import { basename, dirname, join, parse, win32 } from "node:path"
import { randomUUID } from "node:crypto"
import { homedir, release } from "node:os"
import { stat } from "node:fs/promises"
import { finished } from "node:stream/promises"
import { canonicalPath, isWithinRoot } from "../filesystem/index.ts"
import { pathPermission, permissionError, type ToolPermissions } from "./permissions.ts"
import type { ContainerRequest } from "@microsoft/mxc-sdk/v1"
import type { MxcEnvironmentConfig } from "./mxc-environment-config.ts"

/** 探测后选定的具体 MXC 后端。 */
export type MxcBackend = "processcontainer" | "bubblewrap"

/** 进程启动时确定的隔离范围，PTY 会在进程存续期间保持该范围。 */
export interface MxcProcessAccess {
  /** 经过启动检测的 MXC 后端。 */
  backend: MxcBackend
  /** 当前目录与网络权限；Linux 完全访问时使用用户主目录读写及开放网络。 */
  policy: ToolPermissions
}

/** Windows 的 PowerShell 和控制台进程需要 Win32k；剪贴板与全局输入保持禁用。 */
const windowsUi = { disable: false, clipboard: "none", allowInputInjection: false } as const

/** 除用户追加名单外，每次继承宿主环境时都移除的变量。 */
const builtInExcludedVariables = [
  "NODE_REPL_AUTH_TOKEN",
  "CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN",
  "CODEX_GUARDIAN_DECISIONS_API_KEY",
  "OPENAI_IDENTITY_TOKEN_FILE",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
]

/**
 * 确认预期后端可用，再运行一条无副作用的启动探测。
 * @returns 当前平台可启动的后端；不受支持或探测失败时进入受阻模式。
 */
export async function detectMxcBackend(): Promise<MxcBackend | null> {
  const backend = process.platform === "win32" ? "processcontainer" : process.platform === "linux" ? "bubblewrap" : null
  if (!backend || (backend === "processcontainer" && Number(release().split(".")[2]) < 26100)) return null
  try {
    const sdk = await import("@microsoft/mxc-sdk/v1")
    const support = sdk.getPlatformSupport()
    if (!support.isSupported || !support.availableMethods.includes(backend)) return null
    const command = backend === "processcontainer"
      ? `"${join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe")}" /D /C echo MinouMXC`
      : "/bin/echo MinouMXC"
    const child = await sdk.spawn({
      containment: backend === "processcontainer" ? { type: backend, config: {} } : { type: backend },
      command,
      ...(backend === "processcontainer" && { ui: windowsUi }),
      timeoutMs: 5000,
      network: { egress: { default: "deny" }, ingress: { default: "deny", hostLoopback: "deny" } },
    })
    const output = child.standardOutput
    let stdout = ""
    output?.setEncoding("utf8").on("data", (text: string) => { stdout += text })
    const waiting = child.wait()
    try {
      const [{ exitCode }] = await Promise.all([waiting, output && finished(output, { cleanup: true })])
      return exitCode === 0 && stdout.trim() === "MinouMXC" ? backend : null
    } finally {
      try {
        child.kill()
        await waiting.catch(() => {})
      } finally { child.dispose() }
    }
  } catch (error) {
    console.warn("MXC 启动探测失败，启用受阻模式。", error)
    return null
  }
}

/**
 * 将启动时的路径权限、网络和命令转换成 SDK 请求。
 * @param access 当前调用最终采用的隔离范围。
 * @param executable 系统 Shell 的绝对路径。
 * @param args 所选解释器的启动选项及脚本参数。
 * @param cwd 启动目录。
 * @param terminal 是否创建可交互终端。
 * @param readMxcEnvironment 用于在请求构造末尾读取最新生效的环境设置。
 * @returns 可交给 MXC 的一次启动配置。
 * @throws Error 规则无法安全传递给后端或必要路径不可解析。
 */
export async function mxcRequest(
  access: MxcProcessAccess, executable: string, args: string[], cwd: string, terminal = false,
  readMxcEnvironment?: () => MxcEnvironmentConfig,
): Promise<ContainerRequest> {
  const { backend, policy } = access
  const [runtimePath, runtimeExecutable, workingDirectory] = await Promise.all([
    canonicalPath(dirname(executable)), canonicalPath(executable), canonicalPath(cwd),
  ])
  const rules = policy.paths
  if (pathPermission(rules, workingDirectory) === "DENY") {
    throw permissionError("MXC_CWD_DENIED", "当前权限不允许访问进程工作目录")
  }
  /** Windows 能按绝对路径读取获准子目录，但解释器进入目录时还需访问祖先路径。 */
  if (backend === "processcontainer" && rules.some(({ path, access: level }) =>
      level === "DENY" && isWithinRoot(workingDirectory, path))) {
    throw permissionError("MXC_CWD_DENIED", "Windows MXC 无法进入上级路径被显式拒绝的工作目录")
  }
  const runtimeAccess = pathPermission(rules, runtimePath)
  if ((runtimeAccess === "DENY" && rules.some(({ path }) => isWithinRoot(runtimePath, path))) ||
      (pathPermission(rules, runtimeExecutable) === "DENY" && rules.some(({ path }) => isWithinRoot(runtimeExecutable, path)))) {
    throw permissionError("MXC_POLICY_UNSUPPORTED", "路径规则禁止读取 Shell 可执行文件或其目录")
  }
  if (backend === "processcontainer" && rules.some(({ path, access: level }) => level !== "DENY" && parse(path).root === path)) {
    throw permissionError("MXC_POLICY_UNSUPPORTED", "Windows MXC 不支持将卷根目录授权传递到子目录，请申请具体目录")
  }
  /** MXC 可能跳过不存在的挂载或规则，此时拒绝整个启动。 */
  for (const rule of rules) {
    const exists = await stat(rule.path).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false
      throw error
    })
    if (!exists) throw permissionError("MXC_PATH_MISSING", "MXC 授权路径不存在，请选择已有路径：" + rule.path)
    if (await canonicalPath(rule.path) !== rule.path) {
      throw permissionError("PATH_CHANGED", "MXC 启动前授权路径发生变化")
    }
  }
  const address = policy.network ? "allow" : "deny"
  const quote = backend === "processcontainer"
    ? (part: string) => `"${part}"`
    : (part: string) => "'" + part.replaceAll("'", "'\\''") + "'"
  const windows = backend === "processcontainer"
  const cmdVariable = windows && !terminal && basename(executable).toLowerCase() === "cmd.exe" && args.length === 4
    ? "MINOU_CMD_" + randomUUID().replaceAll("-", "") : undefined
  /** 外层 CMD 设置控制台代码页，延迟展开的脚本只由内层 CMD 解释。 */
  const command = cmdVariable
    ? `"${executable}" /D /V:ON /S /C ""${win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "chcp.com")}" 65001>nul && "${executable}" /D /V:OFF /S /C "!${cmdVariable}!""`
    : [executable, ...args].map(quote).join(" ")
  const request: ContainerRequest = {
    containment: windows ? { type: backend, config: {} } : { type: backend },
    ...(windows && { ui: windowsUi }),
    command,
    workingDirectory,
    filesystem: {
      readwritePaths: rules.filter((rule) => rule.access === "WRITE").map((rule) => rule.path),
      readonlyPaths: [
        ...rules.filter((rule) => rule.access === "READ").map((rule) => rule.path),
        ...(runtimeAccess === "DENY" ? [runtimePath] : []),
      ],
      deniedPaths: rules.filter((rule) => rule.access === "DENY").map((rule) => rule.path),
    },
    network: { egress: { default: address }, ingress: { default: address, hostLoopback: address } },
  }
  const config = readMxcEnvironment?.()
  if (config?.mode === "inherit-filtered") {
    const environment = { ...process.env }
    const windowsNames = new Map(windows ? Object.keys(environment).map((name) => [name.toUpperCase(), name]) : [])
    if (windows) {
      environment[windowsNames.get("SYSTEMROOT") ?? "SystemRoot"] ??= "C:\\Windows"
      environment[windowsNames.get("LOCALAPPDATA") ?? "LOCALAPPDATA"] ??= join(homedir(), "AppData", "Local")
    }
    if (terminal) environment[windowsNames.get("TERM") ?? "TERM"] = "xterm-256color"

    const excluded = new Set([...builtInExcludedVariables, ...config.excludedVariables])
    request.environment = Object.fromEntries(Object.entries(environment)
      .filter(([name, value]) => value !== undefined && !excluded.has(name.toUpperCase())))
    request.inheritDefaultEnvironment = false
  }
  if (cmdVariable) request.environment = { ...request.environment, [cmdVariable]: args[3] }
  return request
}
