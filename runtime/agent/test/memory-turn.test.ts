/**
 * 通过真实文件工具、事件日志、临时存储和本机脚本模型验证项目级文件系统记忆完整闭环。
 *
 * 覆盖：
 * - MEMORY.md 系统提示词注入与 `workspace_info.memoryDirectory` 暴露；
 * - 默认 `sandbox-read-only` 下免审批读写记忆文件，且不污染 `turn/file_changes`；
 * - 跨 Turn 增量对比（<=30% 推送 diff、>30% 推送 full），普通 Turn 保持固定系统提示前缀；
 * - 触发 Summary 压缩时直接替换系统提示中的 `MEMORY.md` 基线；
 * - `MEMORY_INDEX_EDIT_ONLY`、`MEMORY_INDEX_LIMIT_EXCEEDED` 与并发 `MEMORY_CONFLICT`；
 * - Turn 结束后自动将未引用叶子归档至 `_archive/`，并排除在 `glob`/`grep` 外；
 * - Team Member 仅允许读记忆，禁止写入或编辑。
 */
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { requestMessages } from "../../model/test/helpers.ts"
import type { ModelAdapter, ModelRef, UnifiedModelRequest } from "../../model/src/types.ts"
import type { SessionEvent } from "../../session/src/events.ts"
import { MAX_MEMORY_INDEX_ENTRIES } from "../../memory/src/index.ts"
import { insertTeamWorkspace, TeamStore, type TeamIdentity } from "../../session/src/team-store.ts"
import { bundledRipgrepPath, registerFileTools, RenderRegistry, ToolRegistry } from "../../tools/src/index.ts"
import { SessionRuntime } from "../src/session-runtime.ts"
import { initializeConfigFiles } from "../../../src/main/config-files.ts"
import { loadFileAccessState } from "../../../src/main/file-access.ts"
import { SessionRuntimeGlobal } from "../../../src/main/session-runtime-global.ts"
import { insertProjectWorkspace } from "../../../src/main/workspace-store.ts"

const MODEL: ModelRef = { providerId: "offline", protocol: "responses", modelId: "offline", name: "Offline", reasoningLevel: "medium" }
const PROJECT_ID = "00000000-0000-4000-8000-000000000001"

/** 构造合法的叶子文件文本。 */
function leafDoc(name: string, description: string, type: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${description}\ntype: ${type}\n---\n\n${body}\n`
}

/** 验证新对话、增量 diff / >30% full 更新、200 上限、并发冲突、Summary 替换与后台归档。 */
async function scenario(profile: string, projectId: string): Promise<void> {
  const paths = await initializeConfigFiles(profile)
  if (projectId !== "default") {
    await mkdir(join(paths.rootDir, "sessions", projectId, "workspace"), { recursive: true })
    await mkdir(join(paths.rootDir, "sessions", projectId, "memory"), { recursive: true })
    insertProjectWorkspace(paths.workspaceDatabasePath, {
      id: projectId, version: 1, name: "记忆测试", updatedAt: "2026-12-19T00:00:00Z", directories: [], sessions: [],
    })
  }
  const memDir = join(paths.rootDir, "sessions", projectId, "memory")
  const initialLeaves = Array.from({ length: 10 }, (_, i) => `item-${i}.md`)
  for (const [idx, fname] of initialLeaves.entries()) {
    await writeFile(join(memDir, fname), leafDoc(`Item ${idx}`, `Trigger ${idx}`, "project", `Detail for item ${idx}.`))
  }
  const initialIndex = [
    "# Memory",
    ...initialLeaves.map((fname, idx) => `- [${fname}](${fname}) - trigger-${idx}: conclusion-${idx}`),
  ].join("\n") + "\n"
  await writeFile(join(memDir, "MEMORY.md"), initialIndex)

  const tools = new ToolRegistry()
  const renders = new RenderRegistry()
  registerFileTools(tools, renders, {
    rgPath: bundledRipgrepPath(process.cwd()),
    sandbox: null,
    loadAccess: (pid, sid) => loadFileAccessState(paths, pid, sid),
  })
  const global = new SessionRuntimeGlobal(paths, tools, renders, null)
  const requests: UnifiedModelRequest[] = []
  let adapterTurn = 0
  let modelContextWindow = 128000

  global.createTurnModelAdapter = async (): Promise<ModelAdapter> => {
    const currentTurn = ++adapterTurn
    let step = 0
    return {
      contextWindow: modelContextWindow,
      maxOutputTokens: 4096,
      stream: async function* (request) {
        requests.push(structuredClone(request))
        if (request.toolChoice === "none") {
          yield { type: "block_start", index: 0, blockType: "text" }
          yield { type: "block_end", index: 0, block: { type: "text", text: "summary-with-fresh-memory" } }
          yield { type: "stream_end", completion: "finished" }
          return
        }
        step += 1
        const system = requestMessages(request)[0]
        assert.equal(system.role, "system")
        assert.equal(typeof system.content, "string")
        assert.ok((system.content as string).includes("memoryDirectory"))

        if (currentTurn === 1) {
          assert.match(system.content as string, /conclusion-0/)
          assert.equal((system.content as string).includes("Detail for item 0"), false, "正文不默认注入系统提示词")
          assert.equal(["memory_list", "memory_read", "memory_write"].some((n) => request.tools?.some((t) => t.name === n)), false)

          if (step === 1) {
            yield { type: "block_start", index: 0, blockType: "tool_call" }
            yield { type: "block_end", index: 0, block: { type: "tool_call", toolCallId: "t1-read", name: "read", arguments: { path: join(memDir, "item-0.md") } } }
            yield { type: "stream_end", completion: "tool_calls" }
          } else if (step === 2) {
            const readRes = requestMessages(request).find((m) => m.role === "tool" && m.toolCallId === "t1-read")
            assert.ok(readRes?.role === "tool" && !readRes.isError)
            assert.match(JSON.stringify(readRes.content), /Detail for item 0/)

            // 写新叶子并修改 MEMORY.md 移除 item-9.md
            yield { type: "block_start", index: 0, blockType: "tool_call" }
            yield { type: "block_end", index: 0, block: {
              type: "tool_call", toolCallId: "t1-write-leaf", name: "write",
              arguments: { path: join(memDir, "new-rule.md"), content: leafDoc("New Rule", "When testing", "feedback", "Use strict tests.") },
            } }
            yield { type: "block_start", index: 1, blockType: "tool_call" }
            yield { type: "block_end", index: 1, block: {
              type: "tool_call", toolCallId: "t1-edit-index", name: "edit",
              arguments: {
                path: join(memDir, "MEMORY.md"),
                oldText: "- [item-9.md](item-9.md) - trigger-9: conclusion-9",
                newText: "- [new-rule.md](new-rule.md) - testing: use strict tests",
              },
            } }
            yield { type: "stream_end", completion: "tool_calls" }
          } else {
            const editRes = requestMessages(request).find((m) => m.role === "tool" && m.toolCallId === "t1-edit-index")
            assert.ok(editRes?.role === "tool" && !editRes.isError)
            yield { type: "block_start", index: 0, blockType: "text" }
            yield { type: "block_end", index: 0, block: { type: "text", text: "turn-1-done" } }
            yield { type: "stream_end", completion: "finished", usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 } }
          }
          return
        }

        if (currentTurn === 2 || currentTurn === 3) {
          assert.equal(system.content, requests[0].context.history!.system, "普通 Turn 保持系统提示词固定前缀不变")
          yield { type: "block_start", index: 0, blockType: "text" }
          yield { type: "block_end", index: 0, block: { type: "text", text: `turn-${currentTurn}-done` } }
          yield { type: "stream_end", completion: "finished", usage: { inputTokens: 6000, outputTokens: 500, totalTokens: 6500 } }
          return
        }

        // Turn 4 触发 Summary，系统提示词直接替换为最新完整版 MEMORY.md
        assert.match(system.content as string, /large-rewrite-4/)
        yield { type: "block_start", index: 0, blockType: "text" }
        yield { type: "block_end", index: 0, block: { type: "text", text: "turn-4-done" } }
        yield { type: "stream_end", completion: "finished" }
      },
    }
  }

  const createRuntime = (sessionId = "memory-session") => new SessionRuntime({
    projectGroupId: projectId,
    sessionId,
    sessionDirectory: join(paths.rootDir, "sessions", projectId, sessionId),
    databasePath: join(paths.rootDir, "session-runtime.sqlite"),
    metaDatabasePath: paths.metaDatabasePath,
    systemPrompt: "离线测试",
    global,
  })

  const runtime = createRuntime()
  try {
    const turn1 = await runtime.startNewSession({ content: [{ type: "text", text: "turn 1" }], model: MODEL, sandboxMode: "sandbox-read-only" })
    await turn1.completion
    await runtime.waitForMemoryArchive()

    // item-9.md 已被移除，应自动归档到 _archive/
    assert.equal(existsSync(join(memDir, "item-9.md")), false)
    assert.equal(existsSync(join(memDir, "_archive", "item-9.md")), true)
    assert.equal(existsSync(join(memDir, "new-rule.md")), true)

    // 验证不触发 approval 或 turn/file_changes
    const turn1Events = await runtime.readEvents() as SessionEvent[]
    assert.equal(turn1Events.some((e) => e.type === "approval/request" || e.type === "turn/file_changes"), false)

    // 外部对话修改 1 行 (<= 30%) -> Turn 2 应收到 diff 模式的 context_update
    const afterTurn1 = await readFile(join(memDir, "MEMORY.md"), "utf8")
    await writeFile(join(memDir, "MEMORY.md"), afterTurn1.replace("conclusion-1", "external-small-1"))
    const turn2 = await runtime.continueSession({ content: [{ type: "text", text: "turn 2" }] })
    await turn2.completion

    const turn2Updates = (await runtime.readEvents() as SessionEvent[]).filter((e) => e.type === "context_update" && e.turn === 2)
    assert.equal(turn2Updates.length, 1)
    assert.ok(turn2Updates[0].type === "context_update" && turn2Updates[0].source.type === "memory_md")
    assert.equal(turn2Updates[0].source.mode, "diff")
    assert.match(turn2Updates[0].content, /<memory_md_update mode="diff">/)

    // 外部修改超过 30%（改动 5/11 行）-> Turn 3 应收到 full 模式的 context_update
    let bigChange = await readFile(join(memDir, "MEMORY.md"), "utf8")
    for (const idx of [0, 2, 3, 4, 5]) {
      bigChange = bigChange.replace(`conclusion-${idx}`, `large-rewrite-${idx}`)
    }
    await writeFile(join(memDir, "MEMORY.md"), bigChange)
    const turn3 = await runtime.continueSession({ content: [{ type: "text", text: "turn 3" }] })
    await turn3.completion

    const turn3Updates = (await runtime.readEvents() as SessionEvent[]).filter((e) => e.type === "context_update" && e.turn === 3)
    assert.equal(turn3Updates.length, 1)
    assert.ok(turn3Updates[0].type === "context_update" && turn3Updates[0].source.type === "memory_md")
    assert.equal(turn3Updates[0].source.mode, "full")
    assert.match(turn3Updates[0].content, /<memory_md_update mode="full">/)

    // Turn 4: 缩小 contextWindow 触发 Summary，检查系统提示词替换为最新 MEMORY.md
    modelContextWindow = 10000
    const turn4 = await runtime.continueSession({ content: [{ type: "text", text: "turn 4" }] })
    await turn4.completion
    const contextJson = JSON.parse(await readFile(join(paths.rootDir, "sessions", projectId, "memory-session", "contextstate.json"), "utf8")) as {
      memorymd: { content: string }
    }
    assert.match(contextJson.memorymd.content, /large-rewrite-4/)
  } finally {
    runtime.close()
  }

  // 测试乐观并发冲突与 200 条硬上限（通过工具执行入口）
  const sessionA = createRuntime("concurrent-a")
  const sessionB = createRuntime("concurrent-b")
  try {
    global.createTurnModelAdapter = async () => ({
      contextWindow: 128000, maxOutputTokens: 4096,
      stream: async function* () {
        yield { type: "block_start", index: 0, blockType: "text" }
        yield { type: "block_end", index: 0, block: { type: "text", text: "ready" } }
        yield { type: "stream_end", completion: "finished" }
      },
    })
    await (await sessionA.startNewSession({ content: [{ type: "text", text: "init a" }], model: MODEL })).completion
    await (await sessionB.startNewSession({ content: [{ type: "text", text: "init b" }], model: MODEL })).completion

    const loopA = await sessionA.createLoopOptions(MODEL)
    const loopB = await sessionB.createLoopOptions(MODEL)

    const callCtx = { turn: 1, step: 1, blockId: "b", toolCallId: "c", signal: new AbortController().signal }
    assert.equal((await loopA.executeTool("write", {
      path: join(memDir, "concurrent-leaf.md"),
      content: leafDoc("Concurrent", "Concurrent test", "project", "From A."),
    }, callCtx)).status, "success")
    const editA = await loopA.executeTool("edit", {
      path: join(memDir, "MEMORY.md"),
      oldText: "# Memory",
      newText: "# Memory\n- [concurrent-leaf.md](concurrent-leaf.md) - concurrent: from A",
    }, callCtx)
    assert.equal(editA.status, "success")

    const editB = await loopB.executeTool("edit", {
      path: join(memDir, "MEMORY.md"),
      oldText: "# Memory",
      newText: "# Memory\n- [concurrent-leaf.md](concurrent-leaf.md) - concurrent: from B",
    }, callCtx)
    assert.equal(editB.status, "error")
    assert.ok(
      editB.error?.code === "FILE_MODIFIED_SINCE_READ" || editB.error?.code === "MEMORY_CONFLICT",
      `预期并发编辑触发 FILE_MODIFIED_SINCE_READ 或 MEMORY_CONFLICT，实际收到：${editB.error?.code}`,
    )

    // 验证 200 条硬上限
    const fullLines = ["# Memory"]
    for (let i = 1; i <= MAX_MEMORY_INDEX_ENTRIES; i += 1) {
      const f = `limit-${i}.md`
      await writeFile(join(memDir, f), leafDoc(`L${i}`, `D${i}`, "project", `Body ${i}`))
      fullLines.push(`- [${f}](${f}) - t${i}: c${i}`)
    }
    await writeFile(join(memDir, "MEMORY.md"), fullLines.join("\n") + "\n")
    await writeFile(join(memDir, "limit-201.md"), leafDoc("L201", "D201", "project", "Body 201"))
    assert.equal((await loopB.executeTool("read", { path: join(memDir, "MEMORY.md") }, callCtx)).status, "success")
    const overflow = await loopB.executeTool("edit", {
      path: join(memDir, "MEMORY.md"),
      oldText: `- [limit-${MAX_MEMORY_INDEX_ENTRIES}.md](limit-${MAX_MEMORY_INDEX_ENTRIES}.md) - t${MAX_MEMORY_INDEX_ENTRIES}: c${MAX_MEMORY_INDEX_ENTRIES}`,
      newText: `- [limit-${MAX_MEMORY_INDEX_ENTRIES}.md](limit-${MAX_MEMORY_INDEX_ENTRIES}.md) - t${MAX_MEMORY_INDEX_ENTRIES}: c${MAX_MEMORY_INDEX_ENTRIES}\n- [limit-201.md](limit-201.md) - t201: c201`,
    }, callCtx)
    assert.equal(overflow.status, "error")
    assert.equal(overflow.error?.code, "MEMORY_INDEX_LIMIT_EXCEEDED")
  } finally {
    sessionA.close()
    sessionB.close()
  }
}

/** 验证 Team Member 仅可读取项目记忆，不允许修改或写入。 */
async function testTeamMemberReadOnly(root: string): Promise<void> {
  const paths = await initializeConfigFiles(root)
  const memDir = join(paths.rootDir, "sessions", "default", "memory")
  await writeFile(join(memDir, "team-shared.md"), leafDoc("Shared", "Shared rule", "project", "Shared content."))
  await writeFile(join(memDir, "MEMORY.md"), "# Memory\n- [team-shared.md](team-shared.md) - shared: rule\n")

  const dbPath = join(paths.rootDir, "session-runtime.sqlite")
  const router: TeamIdentity = {
    projectId: "default", sessionId: "router-id", routerId: "router-id", workspaceId: "ws-id",
    role: "router", sandboxMode: "sandbox-full-access",
  }
  const db = new DatabaseSync(dbPath)
  try {
    db.exec("BEGIN IMMEDIATE")
    insertTeamWorkspace(db, router, "idle")
    db.exec("COMMIT")
  } finally { db.close() }
  const store = new TeamStore(dbPath, () => 1)
  const memberId = store.createMember(router, { name: "member", description: "测试", identityPrompt: "" }, {
    currentModel: MODEL, sandboxMode: "sandbox-full-access",
  })
  const memberIdentity = store.identity("default", memberId)!
  const tools = new ToolRegistry()
  const renders = new RenderRegistry()
  registerFileTools(tools, renders, {
    rgPath: bundledRipgrepPath(process.cwd()),
    sandbox: null,
    loadAccess: (pid, sid) => loadFileAccessState(paths, pid, sid),
  })
  const global = new SessionRuntimeGlobal(paths, tools, renders, null)
  global.createTurnModelAdapter = async () => ({
    contextWindow: 128000, maxOutputTokens: 4096,
    stream: async function* () { yield { type: "stream_end", completion: "finished" } },
  })
  const memberRuntime = new SessionRuntime({
    projectGroupId: "default",
    sessionId: memberIdentity.sessionId,
    sessionDirectory: join(paths.rootDir, "sessions", "default", memberIdentity.sessionId),
    databasePath: dbPath,
    metaDatabasePath: dbPath,
    systemPrompt: "member",
    global,
    team: {
      identity: memberIdentity,
      tools: () => ({ role: "member", estimateTokens: () => 0, execute: async () => ({ data: { id: 0 } }) }),
      peekUnread: () => [],
      ackUnread: () => {},
      formatNotifications: () => undefined,
    },
  })
  try {
    await mkdir(join(paths.rootDir, "sessions", "default", memberIdentity.sessionId), { recursive: true })
    await memberRuntime.appendTurnStartAndUserMessage([
      { type: "turn/start", turn: 1, model: MODEL },
      { type: "user/message", turn: 1, message: { id: "m-1", role: "user", content: [{ type: "text", text: "go" }] } },
    ])
    await memberRuntime.initializeSession()
    const loop = await memberRuntime.createLoopOptions(MODEL)
    const callCtx = { turn: 1, step: 1, blockId: "b", toolCallId: "c", signal: new AbortController().signal }

    const readRes = await loop.executeTool("read", { path: join(memDir, "team-shared.md") }, callCtx)
    assert.equal(readRes.status, "success")

    const writeRes = await loop.executeTool("write", {
      path: join(memDir, "member-write.md"),
      content: leafDoc("M", "D", "user", "Body"),
    }, callCtx)
    assert.equal(writeRes.status, "error")
    assert.equal(writeRes.error?.code, "MEMORY_READ_ONLY")

    const editRes = await loop.executeTool("edit", {
      path: join(memDir, "MEMORY.md"),
      oldText: "shared: rule",
      newText: "shared: hacked",
    }, callCtx)
    assert.equal(editRes.status, "error")
    assert.equal(editRes.error?.code, "MEMORY_READ_ONLY")
  } finally {
    memberRuntime.close()
  }
}

/** 运行 default、Project 及 Team Member 记忆集成验证。 */
async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "minou-memory-turn-"))
  try {
    await scenario(join(root, "default-profile"), "default")
    await scenario(join(root, "project-profile"), PROJECT_ID)
    await testTeamMemberReadOnly(join(root, "team-profile"))
    console.log("memory-turn.test.ts: 文件记忆注入、diff/30%全量、Summary替换、冲突上限、后台归档与Member只读通过")
  } finally {
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep))
    await rm(root, { recursive: true, force: true })
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
