/** 编译后 CLI 的供应商命令、共享 SQLite 事务与并发测试。 */

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import type { ModelAppend, ProviderSummary } from "../../src/preload/session-api.ts"
import { listCompatibleProviders } from "../../src/main/compatible-providers.ts"
import { listProviders, PROVIDER_DATABASE_FILE } from "../../src/main/provider-store.ts"

const CLI = resolve("dist/src/cli/main.js")
const KEY = "provider-test-private-value"
const AUTH = ["--api-key-env", "MINOU_PROVIDER_TEST_KEY"]
const COMPATIBLE = ["create", "compatible", "--name", "DeepSeek", "--protocol", "chat_completions", ...AUTH]
const CUSTOM = ["create", "custom", "--name", "Gateway", "--protocol", "responses",
  "--url", "https://gateway.example.com/v1", ...AUTH]

/**
 * 启动真实 CLI 子进程，并为锁测试或中断测试接入临时 SQLite 探针。
 * @param profile 隔离的用户目录。
 * @param args 去掉 provider 后的 CLI 参数。
 * @param fixture 可选的子进程预加载探针。
 * @returns 可终止的子进程与退出结果。
 */
function start(profile: string, args: string[], fixture?: { path: string; signal: string; mode: string }) {
  const child = spawn(process.execPath, [...(fixture ? ["--require", fixture.path] : []), CLI, "provider", ...args], {
    env: {
      ...process.env,
      USERPROFILE: profile,
      MINOU_PROVIDER_TEST_KEY: KEY,
      MINOU_PROVIDER_TEST_EMPTY: " ",
      MINOU_PROVIDER_PROBE: fixture?.signal,
      MINOU_PROVIDER_PROBE_MODE: fixture?.mode,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  })
  let stdout = "", stderr = ""
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk })
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk })
  const result = new Promise<{ code: number | null; stdout: string; stderr: string }>((done, reject) => {
    const timer = setTimeout(() => child.kill(), 15000)
    child.once("error", (error) => { clearTimeout(timer); reject(error) })
    child.once("close", (code) => { clearTimeout(timer); done({ code, stdout, stderr }) })
  })
  return { child, result }
}

/**
 * 断言命令成功且输出单行、无凭据的 JSON。
 * @param result 子进程结果。
 * @returns 反序列化的命令结果。
 */
function success<T>(result: Awaited<ReturnType<typeof start>["result"]>): T {
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stdout.trimEnd().split("\n").length, 1)
  assert.ok(!result.stdout.includes(KEY) && !result.stderr.includes(KEY))
  return JSON.parse(result.stdout) as T
}

/**
 * 断言命令报告失败并且没有输出成功结果。
 * @param result 子进程结果。
 * @param diagnostic 预期诊断。
 */
function failure(result: Awaited<ReturnType<typeof start>["result"]>, diagnostic: RegExp): void {
  assert.equal(result.code, 1, result.stderr)
  assert.equal(result.stdout, "")
  assert.match(result.stderr, diagnostic)
  assert.ok(!result.stderr.includes(KEY))
}

/**
 * 等待测试子进程到达实际 SQLite 操作边界。
 * @param path 子进程写入的探针文件。
 */
async function waitForProbe(path: string): Promise<void> {
  for (let attempt = 0; attempt < 160; attempt++) {
    if (existsSync(path)) return
    await delay(50)
  }
  assert.fail(`未收到 SQLite 探针信号：${path}`)
}

/**
 * 验证目录、写入契约、并发、失败与恢复。
 * @returns 所有断言和临时文件清理完成。
 */
async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "minou-provider-cli-"))
  const profile = join(root, "profile")
  const databasePath = join(profile, ".minou", PROVIDER_DATABASE_FILE)
  const fixturePath = join(root, "probe.cjs")
  try {
    const catalog = await start(profile, ["list-compatible"]).result
    assert.equal(catalog.code, 0, catalog.stderr)
    assert.match(catalog.stdout, /\| 供应商 \| 支持的协议 \|/)
    assert.match(catalog.stdout, /\| DeepSeek \| chat_completions, responses, anthropic_messages \|/)
    assert.deepEqual(success(await start(profile, ["list-compatible", "--json"]).result), listCompatibleProviders())
    const empty = await start(profile, ["list-models"]).result
    assert.equal(empty.code, 0, empty.stderr)
    assert.match(empty.stdout, /暂无已配置的模型/)
    assert.deepEqual(success(await start(profile, ["list-models", "--json"]).result), [])
    assert.equal(existsSync(profile), false)
    const [compatibleResult, customResult] = await Promise.all([
      start(profile, COMPATIBLE).result, start(profile, CUSTOM).result,
    ])
    const compatible = success<ProviderSummary>(compatibleResult)
    const custom = success<ProviderSummary>(customResult)
    assert.equal(compatible.name, "DeepSeek")
    assert.ok(compatible.baseURL && compatible.models.length > 0)
    assert.deepEqual(custom.models, [])
    assert.equal(listProviders(databasePath).length, 2)
    const otherProtocol = success<ProviderSummary>(await start(profile,
      COMPATIBLE.map((value) => value === "chat_completions" ? "anthropic_messages" : value)).result)
    assert.notEqual(otherProtocol.baseURL, compatible.baseURL)
    assert.deepEqual(otherProtocol.models[0]?.reasoningField.path, ["output_config", "effort"])

    const add = ["add-model", "--provider-id", custom.providerId, "--name", "my-model", "--supports-reasoning", "false"]
    const [defaults, explicit] = await Promise.all([
      start(profile, add).result,
      start(profile, [...add, "--context-window", "99999", "--max-output-tokens", "900",
        "--reasoning-level", "fast", "--reasoning-level", "deep", "--reasoning-field", "custom.effort"]).result,
    ]).then((results) => results.map((result) => success<ModelAppend>(result)))
    assert.notEqual(defaults.modelId, explicit.modelId)
    assert.equal(defaults.contextWindow, 256000)
    assert.equal(defaults.maxOutputTokens, 32000)
    assert.deepEqual(defaults.reasoningField.path, ["reasoning", "effort"])
    assert.equal(explicit.contextWindow, 99999)
    assert.equal(explicit.maxOutputTokens, 900)
    assert.deepEqual(explicit.reasoningLevels, ["fast", "deep"])
    assert.deepEqual(explicit.reasoningField.path, ["custom", "effort"])
    const modelList = await start(profile, ["list-models"]).result
    assert.equal(modelList.code, 0, modelList.stderr)
    assert.match(modelList.stdout, /\| 供应商 \| 模型名称 \| modelId \|/)
    assert.ok(modelList.stdout.includes(`| Gateway | my-model | ${defaults.modelId} |`))
    assert.ok(modelList.stdout.includes(`| DeepSeek | ${compatible.models[0].name} | ${compatible.models[0].modelId} |`))
    assert.ok(!modelList.stdout.includes(KEY))
    const modelRows = listProviders(databasePath).flatMap((provider) => provider.models.map((model) => ({
      provider: provider.name, name: model.name, modelId: model.modelId,
    })))
    assert.deepEqual(success(await start(profile, ["list-models", "--json"]).result), modelRows)

    const invalid = [
      { args: [...CUSTOM, "--models-file", "models.json"], diagnostic: /参数无效/ },
      { args: [...CUSTOM, "--url", "https://example.test"], diagnostic: /只能指定一次/ },
      { args: [...CUSTOM.slice(0, -1), "MINOU_PROVIDER_TEST_EMPTY"], diagnostic: /环境变量缺失或为空/ },
      { args: CUSTOM.map((value) => value === "https://gateway.example.com/v1" ? "file:///tmp/config" : value), diagnostic: /URL/ },
      { args: COMPATIBLE.map((value) => value === "DeepSeek" ? "Unknown template" : value), diagnostic: /不支持/ },
      { args: [...add, "--name", "another"], diagnostic: /只能指定一次/ },
      { args: add.map((value) => value === custom.providerId ? "missing" : value), diagnostic: /不存在/ },
      { args: [...add, "--reasoning-field", "input.effort"], diagnostic: /模型配置错误/ },
      { args: [...add, "--reasoning-level", "fast", "--reasoning-level", "fast"], diagnostic: /模型配置错误/ },
      ...["0", "-1", "1.5", "9007199254740992"].map((value) => ({
        args: [...add, `--context-window=${value}`],
        diagnostic: /正安全整数/,
      })),
    ]
    const before = listProviders(databasePath)
    await Promise.all(invalid.map(async ({ args, diagnostic }) => failure(await start(profile, args).result, diagnostic)))
    assert.deepEqual(listProviders(databasePath), before)
    const repeated = success<ProviderSummary>(await start(profile, CUSTOM).result)
    assert.notEqual(repeated.providerId, custom.providerId)

    await writeFile(fixturePath, `
      const { DatabaseSync } = require("node:sqlite")
      const { appendFileSync } = require("node:fs")
      const exec = DatabaseSync.prototype.exec
      const probe = process.env.MINOU_PROVIDER_PROBE
      DatabaseSync.prototype.exec = function (sql) {
        if (sql === "COMMIT" && process.env.MINOU_PROVIDER_PROBE_MODE === "crash") {
          appendFileSync(probe, "precommit\\n")
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000)
        }
        try { return exec.call(this, sql) } catch (error) {
          if (sql === "BEGIN IMMEDIATE" && error.errcode === 5) appendFileSync(probe, "busy\\n")
          throw error
        }
      }
    `)
    const db = new DatabaseSync(databasePath)
    try {
      const counts = () => ["providers", "models", "provider_credentials"]
        .map((table) => db.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count)
      const saved = counts()
      db.exec("CREATE TRIGGER reject_key BEFORE INSERT ON provider_credentials BEGIN SELECT RAISE(ABORT, 'fixture failure'); END")
      failure(await start(profile, COMPATIBLE).result, /fixture failure/)
      assert.deepEqual(counts(), saved)
      db.exec("DROP TRIGGER reject_key")

      const crashPath = join(root, "precommit")
      const crash = start(profile, COMPATIBLE, { path: fixturePath, signal: crashPath, mode: "crash" })
      try {
        await waitForProbe(crashPath)
        assert.deepEqual(counts(), saved)
      } finally {
        crash.child.kill("SIGKILL")
        await crash.result
      }
      assert.deepEqual(counts(), saved)

      const busyPath = join(root, "retry")
      db.exec("BEGIN IMMEDIATE")
      const retry = start(profile, add, { path: fixturePath, signal: busyPath, mode: "busy" })
      try { await waitForProbe(busyPath) }
      finally { db.exec("ROLLBACK") }
      success<ModelAppend>(await retry.result)
      assert.equal(await readFile(busyPath, "utf8"), "busy\n")

      const exhaustedPath = join(root, "exhausted")
      const savedAfterRetry = counts()
      db.exec("BEGIN IMMEDIATE")
      try {
        failure(await start(profile, add, { path: fixturePath, signal: exhaustedPath, mode: "busy" }).result, /locked|busy/i)
      } finally {
        db.exec("ROLLBACK")
      }
      assert.equal(await readFile(exhaustedPath, "utf8"), "busy\nbusy\n")
      assert.deepEqual(counts(), savedAfterRetry)
    } finally {
      db.close()
    }
    console.log("CLI provider integration: passed")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

void main().catch((error: unknown) => { console.error(error); process.exitCode = 1 })
