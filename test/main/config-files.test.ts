/** 启动配置 V2、Provider 数据库初始化与既有文件保留测试。 */

import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"
import { DatabaseSync } from "node:sqlite"

import { initializeConfigFiles } from "../../src/main/index.ts"
import { initializeConfigFilesSnapshot, readConfigFile, writeMcpServers, writeMxcEnvironmentConfig, writeTeamWakeupConfig } from "../../src/main/config-files.ts"
import { DEFAULT_MXC_ENVIRONMENT_CONFIG } from "../../runtime/tools/src/security/mxc-environment-config.ts"
import type { ConfigFilePaths } from "../../src/main/index.ts"
import { listProviders, saveProvider } from "../../src/main/provider-store.ts"
import { readDefaultWorkspace, saveDefaultWorkspace } from "../../src/main/workspace-store.ts"
import { listWebSearchProviders, WEB_SEARCH_DATABASE_FILE } from "../../runtime/tools/src/web-search/store.ts"
import { emptyCommandPermissions } from "../../runtime/tools/src/shell/command-permissions.ts"

/** 在独立用户目录运行断言并删除测试数据。 */
async function withTempProfile(test: (profile: string) => Promise<void>): Promise<void> {
  const profile = await mkdtemp(join(tmpdir(), "minou-config-"))
  try {
    await test(profile)
  } finally {
    assert.ok(resolve(profile).startsWith(`${resolve(tmpdir())}${sep}`))
    await rm(profile, { recursive: true, force: true })
  }
}

/** 验证损坏的 config.json 报错并保留原内容。 */
async function assertInvalidConfig(content: string, errorPart: string): Promise<void> {
  await withTempProfile(async (profile) => {
    const paths = await initializeConfigFiles(profile)
    await writeFile(paths.configPath, content)
    await assert.rejects(initializeConfigFiles(profile), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.ok(error.message.includes(paths.configPath))
      assert.ok(error.message.includes(errorPart), error.message)
      return true
    })
    assert.equal(await readFile(paths.configPath, "utf8"), content)
  })
}

const validConfig = {
  version: 2,
  mcpServers: [
    { name: "local", enabled: true, transport: "stdio", command: "server", args: ["--mode", ""] },
    { name: "remote", enabled: false, transport: "streamable-http", url: "https://example.com/mcp" },
  ],
  runtime: { userMessageMode: "insert" },
}

/** 文件读取和设置提交共用的非法 Team 配置用例。 */
const invalidTeamWakeupConfigs = [
  null,
  {},
  { pollingInterval: "30" },
  { pollingInterval: 29 },
  { pollingInterval: 30.5 },
  { pollingInterval: Number.MAX_SAFE_INTEGER + 1 },
  { pollingInterval: 60, unreadThreshold: 3 },
  { pollingInterval: 60, wakeupCooldown: 60 },
  { pollingInterval: 60, unconsumedWakeupAlertThreshold: 2 },
  { pollingInterval: 60, extra: 1 },
]

/** 运行启动配置的正常与错误路径。 */
async function main(): Promise<void> {
  await withTempProfile(async profile => {
    const { paths } = await initializeConfigFilesSnapshot(profile, { skipCommandPermissions: true, skipMemory: true, skipSessionRuntime: true })
    const project = join(paths.rootDir, "sessions", "00000000-0000-4000-8000-000000000001")
    const defaultFile = join(paths.rootDir, "sessions", "default", "permissions.json")
    const defaultMemory = join(paths.rootDir, "sessions", "default", "memory", "MEMORY.md")
    await mkdir(project)
    await assert.rejects(stat(defaultFile), { code: "ENOENT" })
    await assert.rejects(stat(defaultMemory), { code: "ENOENT" })
    await assert.rejects(stat(join(paths.rootDir, "session-runtime.sqlite")), { code: "ENOENT" })
    await initializeConfigFilesSnapshot(profile)
    assert.deepEqual(JSON.parse(await readFile(defaultFile, "utf8")), emptyCommandPermissions())
    assert.equal(await readFile(defaultMemory, "utf8"), "# Memory\n")
    await writeFile(defaultMemory, "# Memory\n- [keep.md](keep.md) - keep: stay\n")
    await initializeConfigFilesSnapshot(profile)
    assert.equal(await readFile(defaultMemory, "utf8"), "# Memory\n- [keep.md](keep.md) - keep: stay\n")
    await assert.rejects(stat(join(project, "permissions.json")), { code: "ENOENT" })
    await writeFile(defaultFile, "{broken")
    await initializeConfigFilesSnapshot(profile)
    assert.equal(await readFile(defaultFile, "utf8"), "{broken")
  })
  await withTempProfile(async (profile) => {
    const paths: ConfigFilePaths = await initializeConfigFiles(profile)
    assert.deepEqual(paths, {
      rootDir: join(profile, ".minou"),
      configPath: join(profile, ".minou", "config.json"),
      providerDatabasePath: join(profile, ".minou", "providers.sqlite"),
      workspaceDatabasePath: join(profile, ".minou", "workspace.sqlite"),
      metaDatabasePath: join(profile, ".minou", "meta.sqlite"),
    })
    for (const directory of [
      paths.rootDir,
      join(paths.rootDir, "skills"),
      join(paths.rootDir, "sessions"),
      join(paths.rootDir, "logs"),
      join(paths.rootDir, "sessions", "default"),
      join(paths.rootDir, "sessions", "default", "workspace"),
      join(paths.rootDir, "sessions", "default", "memory"),
    ]) assert.equal((await stat(directory)).isDirectory(), true)
    assert.equal(await readFile(join(paths.rootDir, "sessions", "default", "memory", "MEMORY.md"), "utf8"), "# Memory\n")
    const runtimePath = join(paths.rootDir, "session-runtime.sqlite")
    assert.equal((await stat(runtimePath)).isFile(), true)
    await assert.rejects(stat(join(paths.rootDir, "events.sqlite")), { code: "ENOENT" })
    const runtime = new DatabaseSync(runtimePath, { readOnly: true })
    try {
      const tables = runtime.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(({ name }) => name)
      assert.ok(tables.includes("session_status") && tables.includes("team_issue_unread"))
      assert.ok(!tables.includes("session_events") && !tables.includes("team_session_events"))
    } finally { runtime.close() }
    assert.equal((await stat(paths.metaDatabasePath)).isFile(), true)
    const searchDatabasePath = join(paths.rootDir, WEB_SEARCH_DATABASE_FILE)
    assert.equal((await stat(searchDatabasePath)).isFile(), true)
    assert.deepEqual(listWebSearchProviders(searchDatabasePath), [])
    assert.deepEqual(JSON.parse(await readFile(paths.configPath, "utf8")), {
      version: 2, mcpServers: [], runtime: { userMessageMode: "queue", shellTimeoutMs: 120000 },
      teamWakeup: { pollingInterval: 60 },
      mxcEnvironment: DEFAULT_MXC_ENVIRONMENT_CONFIG,
    })
    assert.equal((await stat(paths.providerDatabasePath)).isFile(), true)
    assert.deepEqual(listProviders(paths.providerDatabasePath), [])
    assert.deepEqual(readDefaultWorkspace(paths.workspaceDatabasePath), { version: 1, sessions: [] })

    const credentialsPath = join(paths.rootDir, "credentials.json")
    const oldWorkspacePath = join(paths.rootDir, "sessions", "default", "workspace.json")
    await assert.rejects(stat(credentialsPath), { code: "ENOENT" })
    await assert.rejects(stat(oldWorkspacePath), { code: "ENOENT" })
    await writeFile(credentialsPath, "invalid legacy credentials")
    await writeFile(oldWorkspacePath, "legacy workspace content")

    const configContent = `${JSON.stringify(validConfig)}\n`
    await writeFile(paths.configPath, configContent)
    saveProvider(paths.providerDatabasePath, { id: "example", name: "Example", protocol: "responses", type: "custom" })
    const defaultWorkspace = { version: 1 as const, sessions: [{
      id: "session_1", name: "配置讨论",
      createdAt: "2026-09-18T01:00:00.000Z", updatedAt: "2026-09-18T10:00:00+08:00",
    }] }
    saveDefaultWorkspace(paths.workspaceDatabasePath, defaultWorkspace)

    assert.deepEqual(await initializeConfigFiles(profile), paths)
    const initialized = await readFile(paths.configPath, "utf8")
    assert.deepEqual(JSON.parse(initialized), { ...validConfig, teamWakeup: { pollingInterval: 60 } })
    const restarted = await initializeConfigFilesSnapshot(profile)
    assert.deepEqual(restarted.config.mxcEnvironment, DEFAULT_MXC_ENVIRONMENT_CONFIG)
    assert.equal(await readFile(paths.configPath, "utf8"), initialized)
    const nextMcp = [{ name: "another", enabled: false, transport: "stdio" as const, command: "server" }]
    const nextTeam = { pollingInterval: 30 }
    const [, savedTeam] = await Promise.all([writeMcpServers(paths.configPath, nextMcp), writeTeamWakeupConfig(paths.configPath, nextTeam)])
    assert.deepEqual(savedTeam, nextTeam)
    assert.deepEqual(await readConfigFile(paths.configPath), {
      ...validConfig, runtime: { ...validConfig.runtime, shellTimeoutMs: 120000 }, mcpServers: nextMcp, teamWakeup: nextTeam, mxcEnvironment: DEFAULT_MXC_ENVIRONMENT_CONFIG,
    })
    const savedConfig = await readFile(paths.configPath, "utf8")
    for (const teamWakeup of invalidTeamWakeupConfigs) {
      await assert.rejects(writeTeamWakeupConfig(paths.configPath, teamWakeup), /Team 唤醒配置/)
      assert.equal(await readFile(paths.configPath, "utf8"), savedConfig)
    }
    assert.equal(Object.hasOwn(JSON.parse(savedConfig), "mxcEnvironment"), false)
    const maxTeam = { pollingInterval: Number.MAX_SAFE_INTEGER }
    assert.deepEqual(await writeTeamWakeupConfig(paths.configPath, maxTeam), maxTeam)
    assert.deepEqual((await initializeConfigFilesSnapshot(profile)).config.teamWakeup, maxTeam)
    assert.deepEqual(await writeMxcEnvironmentConfig(paths.configPath, DEFAULT_MXC_ENVIRONMENT_CONFIG), DEFAULT_MXC_ENVIRONMENT_CONFIG)
    assert.deepEqual(JSON.parse(await readFile(paths.configPath, "utf8")).mxcEnvironment, DEFAULT_MXC_ENVIRONMENT_CONFIG)
    assert.equal(await readFile(credentialsPath, "utf8"), "invalid legacy credentials")
    assert.equal(await readFile(oldWorkspacePath, "utf8"), "legacy workspace content")
    assert.equal(listProviders(paths.providerDatabasePath)[0].id, "example")
    assert.deepEqual(readDefaultWorkspace(paths.workspaceDatabasePath), {
      ...defaultWorkspace,
      sessions: [{ ...defaultWorkspace.sessions[0], updatedAt: "2026-09-18T02:00:00.000Z" }],
    })
  })

  await assertInvalidConfig("", "不是有效的 JSON")
  await assertInvalidConfig("null", "顶层必须是对象")
  await assertInvalidConfig("{}", "config.version")
  await assertInvalidConfig('{"version":1,"providers":[],"mcpServers":[],"runtime":{"userMessageMode":"queue"}}', "旧版配置不会自动迁移")
  await assertInvalidConfig(JSON.stringify({ ...validConfig, providers: [] }), "config.providers 不是 V2 字段")
  await assertInvalidConfig(JSON.stringify({ ...validConfig, defaultModel: "old" }), "config.defaultModel 不是 V2 字段")
  await assertInvalidConfig(JSON.stringify({ ...validConfig, runtime: { userMessageMode: "other" } }), "userMessageMode")
  for (const shellTimeoutMs of [null, "123", 1.5, 0, 600001]) {
    await assertInvalidConfig(JSON.stringify({ ...validConfig, runtime: { ...validConfig.runtime, shellTimeoutMs } }), "shellTimeoutMs")
  }
  for (const shellPath of [null, "", " ", 42]) {
    await assertInvalidConfig(JSON.stringify({ ...validConfig, runtime: { ...validConfig.runtime, shellPath } }), "shellPath")
  }
  for (const teamWakeup of invalidTeamWakeupConfigs) {
    await assertInvalidConfig(JSON.stringify({ ...validConfig, teamWakeup }), "config.teamWakeup 只能包含 pollingInterval")
  }
  for (const mxcEnvironment of [
    null,
    { mode: "inherit-filtered" },
    { ...DEFAULT_MXC_ENVIRONMENT_CONFIG, mode: "other" },
    { ...DEFAULT_MXC_ENVIRONMENT_CONFIG, excludedVariables: [null] },
    { ...DEFAULT_MXC_ENVIRONMENT_CONFIG, excludedVariables: ["OPENAI_API_KEY=fake"] },
    { ...DEFAULT_MXC_ENVIRONMENT_CONFIG, environment: { FAKE_VALUE: "invalid-field" } },
  ]) {
    await assertInvalidConfig(JSON.stringify({ ...validConfig, mxcEnvironment }), "config.mxcEnvironment")
  }
  await assertInvalidConfig(JSON.stringify({ ...validConfig, mcpServers: [{ name: "x", enabled: true, transport: "stdio" }] }), ".command")
  await assertInvalidConfig(JSON.stringify({ ...validConfig, apiKey: "secret" }), "config.apiKey 不是 V2 字段")

  await withTempProfile(async (profile) => {
    const occupiedPath = join(profile, ".minou", "config.json")
    await mkdir(occupiedPath, { recursive: true })
    await assert.rejects(initializeConfigFiles(profile), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.ok(error.message.includes(occupiedPath))
      return true
    })
    assert.equal((await stat(occupiedPath)).isDirectory(), true)
  })
  await assert.rejects(initializeConfigFiles("relative-profile"), /USERPROFILE/)
  await withTempProfile(async (profile) => {
    const paths = await initializeConfigFiles(profile)
    await rm(paths.metaDatabasePath)
    await mkdir(paths.metaDatabasePath)
    await assert.rejects(initializeConfigFiles(profile), /Session Meta 数据库不是普通文件/)
  })
  await withTempProfile(async (profile) => {
    const paths = await initializeConfigFiles(profile)
    await rm(paths.metaDatabasePath)
    await writeFile(paths.metaDatabasePath, "not sqlite")
    await assert.rejects(initializeConfigFiles(profile))
    assert.equal(await readFile(paths.metaDatabasePath, "utf8"), "not sqlite")
  })
  await withTempProfile(async (profile) => {
    const paths = await initializeConfigFiles(profile)
    const db = new DatabaseSync(paths.metaDatabasePath)
    try {
      db.exec("DROP TABLE session_meta")
      db.exec("CREATE TABLE session_meta (project_id TEXT)")
    } finally {
      db.close()
    }
    await assert.rejects(initializeConfigFiles(profile), /表结构无效/)
  })
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
