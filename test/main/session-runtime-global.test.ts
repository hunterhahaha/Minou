/** 进程级 Session Runtime 能力的工具定义和启动输入测试。 */

import assert from "node:assert/strict"
import fs, { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { DEFAULT_TEAM_WAKEUP_CONFIG } from "../../runtime/session/src/team-wakeup-config.ts"
import { DEFAULT_MXC_ENVIRONMENT_CONFIG, type MxcEnvironmentConfig } from "../../runtime/tools/src/security/mxc-environment-config.ts"
import { RenderRegistry, ToolRegistry } from "../../runtime/tools/src/index.ts"
import { initializeConfigFilesSnapshot, readConfigFile, writeMcpServers, writeTeamWakeupConfig, type ConfigFilePaths } from "../../src/main/config-files.ts"
import { SessionRuntimeGlobal } from "../../src/main/session-runtime-global.ts"

const rootDir = join(process.cwd(), ".minou")
const paths: ConfigFilePaths = {
  rootDir,
  configPath: join(rootDir, "config.json"),
  providerDatabasePath: join(rootDir, "providers.sqlite"),
  workspaceDatabasePath: join(rootDir, "workspace.sqlite"),
  metaDatabasePath: join(rootDir, "meta.sqlite"),
}

/** 确认模型可见 Schema 仅包含业务参数，且返回副本不影响注册表原定义。 */
function testToolDefinitions(): void {
  const tools = new ToolRegistry()
  tools.register({
    kind: "builtin",
    definition: {
      name: "read",
      description: "Read a file",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
    validateArguments: () => ({ success: true, data: { path: "a.txt" } }),
    execute: async () => ({ text: "content" }),
  })

  const global = new SessionRuntimeGlobal(paths, tools, new RenderRegistry())
  const [definition] = global.listToolDefinitions()
  assert.deepEqual(definition.inputSchema, {
    type: "object",
    properties: {
      path: { type: "string" },
    },
    required: ["path"],
  })
  ;(definition.inputSchema.properties as Record<string, unknown>).path = { type: "number" }
  assert.deepEqual(tools.listDefinitions()[0].inputSchema.properties, {
    path: { type: "string" },
  })
}

/** 进程级对象必须在启动时拒绝相对配置根目录。 */
function testRelativeRootDirectory(): void {
  assert.throws(
    () => new SessionRuntimeGlobal(
      { ...paths, rootDir: "relative" },
      new ToolRegistry(),
      new RenderRegistry(),
    ),
    /Project Context 根目录必须是绝对路径/,
  )
}

/**
 * 覆盖同一队列中的设置写入、落盘失败时的生效值和重新启动的配置快照。
 * @returns 配置文件和运行状态断言通过后解析。
 */
async function testMxcEnvironment(): Promise<void> {
  const profile = await mkdtemp(join(tmpdir(), "minou-mxc-config-"))
  try {
    const startup = await initializeConfigFilesSnapshot(profile)
    const { configPath, rootDir } = startup.paths
    const runtime = new SessionRuntimeGlobal(startup.paths, new ToolRegistry(), new RenderRegistry(), undefined, startup.config.mxcEnvironment)
    assert.deepEqual(runtime.getMxcEnvironmentConfig(), DEFAULT_MXC_ENVIRONMENT_CONFIG)
    const first: MxcEnvironmentConfig = { mode: "inherit-filtered", excludedVariables: ["PROGRAMFILES(X86)", "TEMP", "TEMP"] }
    const final: MxcEnvironmentConfig = { mode: "sdk-default", excludedVariables: ["PROGRAMFILES(X86)", "TEMP"] }
    const teamWakeup = { ...DEFAULT_TEAM_WAKEUP_CONFIG, pollingInterval: 30 }
    const mcpServers = [{ name: "example", transport: "stdio" as const, enabled: false, command: "placeholder" }]
    const [savedFirst, , savedFinal] = await Promise.all([
      runtime.setMxcEnvironmentConfig(first),
      writeTeamWakeupConfig(configPath, teamWakeup),
      runtime.setMxcEnvironmentConfig(final),
      writeMcpServers(configPath, mcpServers),
    ])
    assert.deepEqual(savedFirst, { mode: first.mode, excludedVariables: final.excludedVariables })
    assert.deepEqual(savedFinal, final)
    savedFinal.excludedVariables.length = 0
    assert.deepEqual(runtime.getMxcEnvironmentConfig(), final)
    const disk = await readConfigFile(configPath)
    assert.deepEqual(disk.mxcEnvironment, final)
    assert.deepEqual(disk.teamWakeup, teamWakeup)
    assert.deepEqual(disk.mcpServers, mcpServers)

    const savedText = await readFile(configPath, "utf8")
    for (const invalid of ["", "GH_TOKEN=fake", "GH_*", "GH_?", "lowercase", "T WO", "T\u0000WO", "T\nWO"]) {
      await assert.rejects(runtime.setMxcEnvironmentConfig({ ...first, excludedVariables: [invalid] }), /MXC 环境配置无效/)
    }
    const originalRename = fs.rename
    let beforeReplacement: MxcEnvironmentConfig | undefined
    try {
      fs.rename = async (source, target) => {
        if (target === configPath) {
          beforeReplacement = runtime.getMxcEnvironmentConfig()
          throw new Error("simulated configuration replacement failure")
        }
        return originalRename(source, target)
      }
      syncBuiltinESMExports()
      await assert.rejects(runtime.setMxcEnvironmentConfig(first), /无法保存配置文件/)
    } finally {
      fs.rename = originalRename
      syncBuiltinESMExports()
    }
    assert.deepEqual(beforeReplacement, final)
    assert.deepEqual(runtime.getMxcEnvironmentConfig(), final)
    assert.equal(await readFile(configPath, "utf8"), savedText)
    assert.equal((await readdir(rootDir)).some((name) => name.endsWith(".tmp")), false)

    await runtime.setMxcEnvironmentConfig(first)
    const restarted = await initializeConfigFilesSnapshot(profile)
    const newRuntime = new SessionRuntimeGlobal(restarted.paths, new ToolRegistry(), new RenderRegistry(), undefined, restarted.config.mxcEnvironment)
    assert.deepEqual(newRuntime.getMxcEnvironmentConfig(), { mode: first.mode, excludedVariables: final.excludedVariables })
  } finally {
    await rm(profile, { recursive: true, force: true })
  }
}

/** 运行共享 Runtime 的工具定义和 MXC 配置测试。 */
async function main(): Promise<void> {
  testToolDefinitions()
  testRelativeRootDirectory()
  const runtime = new SessionRuntimeGlobal(paths, new ToolRegistry(), new RenderRegistry())
  const context = { turn: 1, step: 1, blockId: "block", toolCallId: "call", signal: new AbortController().signal }
  const activeStep = { step: "Review implementation", status: "in_progress" }
  const update = (plan: unknown) => runtime.executeTool("update_plan", { plan }, context)
  assert.equal((await update([activeStep, { step: "Verify", status: "pending" }])).status, "success")
  assert.equal((await update([])).status, "success")
  for (const input of [[activeStep, activeStep], [{ ...activeStep, step: " " }], [{ ...activeStep, status: "done" }], null]) {
    const result = await update(input)
    assert.equal(result.status === "error" && result.error.code, "INVALID_TOOL_ARGUMENTS")
  }
  const cancelled = await runtime.executeTool("update_plan", { plan: [] }, { ...context, signal: AbortSignal.abort() })
  assert.equal(cancelled.status, "error")
  await testMxcEnvironment()
  console.log("SessionRuntimeGlobal tests passed")
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
