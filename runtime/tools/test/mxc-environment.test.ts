/** MXC 请求的离线环境测试，以及使用 --real 开启的真实进程验证。 */
import assert from "node:assert/strict"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { detectMxcBackend, mxcRequest, type MxcProcessAccess } from "../src/security/mxc.ts"
import type { MxcEnvironmentConfig } from "../src/security/mxc-environment-config.ts"
import { ShellRouter } from "../src/shell/backend.ts"
import { PwshPtyBackend } from "../src/terminal/backend.ts"
import { TerminalRouter } from "../src/terminal/router.ts"

const fakeExcluded = {
  NoDe_RePl_AuTh_ToKeN: "fake",
  CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN: "fake",
  CODEX_GUARDIAN_DECISIONS_API_KEY: "fake",
  OPENAI_IDENTITY_TOKEN_FILE: "fake",
  OpenAI_API_Key: "fake",
  ANTHROPIC_API_KEY: "fake",
  GITHUB_TOKEN: "fake",
  Gh_Token: "fake",
  "pROGRAMfILES(x86)": "fake",
}

/**
 * 验证两种模式的请求形状和完成平台设置后的完整名称匹配。
 * @param directory 用作工作目录和假 PowerShell 所在目录。
 * @returns 请求与宿主环境的断言通过后解析。
 */
async function testRequest(directory: string): Promise<void> {
  const original = process.env
  const fakeEnv = { ...fakeExcluded, Gh_Token_Extra: "similar", KEEP_EMPTY: "", UNDEFINED_VALUE: undefined, Path: "fake-path" }
  try {
    process.env = { ...fakeEnv }
    const executable = join(directory, "pwsh")
    for (const backend of ["processcontainer", "bubblewrap"] as const) {
      const access: MxcProcessAccess = { backend, policy: { paths: [{ path: directory, access: "WRITE" }], network: false } }
      let config: MxcEnvironmentConfig = { mode: "inherit-filtered", excludedVariables: ["PROGRAMFILES(X86)", "TERM", "SYSTEMROOT", "LOCALAPPDATA"] }
      const assembling = mxcRequest(access, executable, [], directory, true, () => config)
      config = { ...config, excludedVariables: [...config.excludedVariables, "MINOU_LATE_EXCLUSION"] }
      process.env.MINOU_LATE_EXCLUSION = "fake"
      const request = await assembling
      assert.deepEqual(request.environment, { Gh_Token_Extra: "similar", KEEP_EMPTY: "", Path: "fake-path" })
      assert.equal(request.inheritDefaultEnvironment, false)

      delete process.env.MINOU_LATE_EXCLUSION
      const termKey = backend === "processcontainer" ? "Term" : "TERM"
      process.env[termKey] = "host-terminal"
      config = { ...config, excludedVariables: ["PROGRAMFILES(X86)"] }
      const shell = await mxcRequest(access, executable, [], directory, false, () => config)
      const terminal = await mxcRequest(access, executable, [], directory, true, () => config)
      assert.equal(shell.environment?.[termKey], "host-terminal")
      assert.equal(terminal.environment?.[termKey], "xterm-256color")
      assert.equal(Object.keys(terminal.environment ?? {}).filter((key) => key.toUpperCase() === "PATH").length, 1)
      assert.equal(Object.keys(terminal.environment ?? {}).filter((key) => key.toUpperCase() === "TERM").length, 1)
      delete process.env[termKey]

      config = { ...config, mode: "sdk-default" }
      for (const pty of [false, true]) {
        const defaults = await mxcRequest(access, executable, [], directory, pty, () => config)
        assert.equal(Object.hasOwn(defaults, "environment"), false)
        assert.equal(Object.hasOwn(defaults, "inheritDefaultEnvironment"), false)
      }
      assert.deepEqual(process.env, fakeEnv)
    }
  } finally {
    process.env = original
  }
}

/**
 * 在当前目标后端启动实际 PowerShell，检查两种模式及配置变化后的旧终端。
 * @param directory 本测试独占的工作目录和输出目录。
 * @returns Shell 和 PTY 的离线假值断言通过后解析。
 */
async function testRealMxc(directory: string): Promise<void> {
  const backend = await detectMxcBackend()
  assert.ok(backend, "The platform MXC backend is unavailable")
  const access: MxcProcessAccess = { backend, policy: { paths: [{ path: directory, access: "WRITE" }], network: false } }
  const original = process.env
  const host = Object.fromEntries(Object.entries(original)
    .filter(([key]) => ["SYSTEMROOT", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "USERPROFILE", "HOME", "PATH"].includes(key.toUpperCase())))
  let config: MxcEnvironmentConfig = { mode: "inherit-filtered", excludedVariables: ["MINOU_MXC_USER_REMOVED"] }
  const shell = new ShellRouter(undefined, () => config)
  const terminals = new TerminalRouter(new PwshPtyBackend(undefined, () => config))
  const signal = AbortSignal.timeout(40_000)
  /** @param inherit 当前进程启动时是否继承假环境。 @returns 只输出固定标记的 PowerShell 检查。 */
  const readProbe = (inherit: boolean) => {
    const expected = inherit ? "-ceq 'retained-fake'" : "-eq $null"
    return `if (([Environment]::GetEnvironmentVariable('MINOU_MXC_KEEP') ${expected}) -and ` +
      "($null -eq [Environment]::GetEnvironmentVariable('MINOU_MXC_USER_REMOVED')) -and " +
      (inherit ? "($null -eq [Environment]::GetEnvironmentVariable('OpenAI_API_Key')) -and ([Environment]::GetEnvironmentVariable('MINOU_MXC_EMPTY') -ceq '') -and " : "") +
      "$true) { [Console]::WriteLine(('MINOU_MXC_'+'OK')) }"
  }
  /**
   * 等待本次输入的固定成功标记，避免把交互式输入回显误作命令结果。
   * @param id 待检查的真实终端。
   * @param inherit 该终端创建时是否继承假环境。
   * @returns 成功标记抵达并验证后解析。
   */
  const verifyTerminal = async (id: string, inherit: boolean) => {
    const result = await terminals.input("default", "mxc", id, `${readProbe(inherit)}\r`, "verify", signal)
    let output = result.output
    for (let attempt = 0; attempt < 10 && !output.includes("MINOU_MXC_OK"); attempt++) {
      output += (await terminals.input("default", "mxc", id, "", `verify-${attempt}`, signal)).output
    }
    assert.ok(output.includes("MINOU_MXC_OK"), "MXC PTY environment probe did not succeed")
  }
  try {
    process.env = {
      ...host,
      OpenAI_API_Key: "removed-fake",
      MINOU_MXC_USER_REMOVED: "removed-fake",
      MINOU_MXC_KEEP: "retained-fake",
      MINOU_MXC_EMPTY: "",
    }
    const inheritedShell = await shell.execute(readProbe(true), directory, directory, "inherit", signal, access)
    assert.equal(inheritedShell.exitCode, 0)
    assert.ok(inheritedShell.output.includes("MINOU_MXC_OK"), "MXC inherited Shell environment probe did not succeed")
    const inherited = await terminals.open("default", "mxc", directory, directory, signal, access)
    await verifyTerminal(inherited.id, true)

    config = { ...config, mode: "sdk-default" }
    const defaultShell = await shell.execute(readProbe(false), directory, directory, "default", signal, access)
    assert.equal(defaultShell.exitCode, 0)
    assert.ok(defaultShell.output.includes("MINOU_MXC_OK"), "MXC default Shell environment probe did not succeed")
    const defaults = await terminals.open("default", "mxc", directory, directory, signal, access)
    await verifyTerminal(defaults.id, false)
    await verifyTerminal(inherited.id, true)
  } finally {
    process.env = original
    await Promise.all([shell.dispose(), terminals.dispose()])
  }
}

/** 在独占测试目录中验证请求，按测试命令选择是否启动实际后端。 */
async function main(): Promise<void> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "minou-mxc-env-")))
  try {
    await testRequest(directory)
    console.log("MXC environment request tests passed")
    if (process.argv.includes("--real")) {
      await testRealMxc(directory)
      console.log("MXC real Shell and PTY environment tests passed")
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
