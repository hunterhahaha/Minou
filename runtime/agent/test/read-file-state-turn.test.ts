/**
 * 通过真实 SessionRuntime、SessionRuntimeGlobal 和文件工具验证 ReadFileState 的会话生命周期：
 * - 懒加载：仅查看历史（readSnapshot）不创建，对话被运行时才创建并预置 MEMORY.md；
 * - 跨 Turn 内存复用：同一应用运行期内重建 SessionRuntime 继续下一轮仍保留已读缓存；
 * - 多对话并发修改 MEMORY.md 触发过期拦截，重读后恢复；
 * - Summary 压缩成功后清空 ReadFileState 并重新写入最新 MEMORY.md；
 * - 关闭会话资源时释放对应 ReadFileState。
 */
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ModelAdapter, ModelRef } from "../../model/src/types.ts"
import type { SessionEvent } from "../../session/src/events.ts"
import { resolveMemoryCanonicalPath } from "../../memory/src/index.ts"
import {
  bundledRipgrepPath,
  canonicalPath,
  FILE_MODIFIED_SINCE_READ,
  FILE_NOT_READ,
  registerFileTools,
  RenderRegistry,
  ToolRegistry,
} from "../../tools/src/index.ts"
import { SessionRuntime } from "../src/session-runtime.ts"
import { initializeConfigFiles } from "../../../src/main/config-files.ts"
import { loadFileAccessState } from "../../../src/main/file-access.ts"
import { SessionRuntimeGlobal } from "../../../src/main/session-runtime-global.ts"

const MODEL: ModelRef = {
  providerId: "offline",
  protocol: "responses",
  modelId: "offline",
  name: "Offline",
  reasoningLevel: "medium",
}

/**
 * 验证 ReadFileState 在桌面 SessionRuntime 完整生命周期中的行为。
 * @returns 全部断言和临时目录清理完成后解析。
 */
async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "minou-read-state-turn-"))
  try {
    const paths = await initializeConfigFiles(root)
    const workspace = join(paths.rootDir, "sessions", "default", "workspace")
    const memDir = join(paths.rootDir, "sessions", "default", "memory")
    const indexPath = await resolveMemoryCanonicalPath(join(memDir, "MEMORY.md"))
    const notePath = join(workspace, "note.txt")
    await writeFile(notePath, "alpha\nbeta\n")
    const canonicalNote = await canonicalPath(notePath)

    const tools = new ToolRegistry()
    const renders = new RenderRegistry()
    registerFileTools(tools, renders, {
      rgPath: bundledRipgrepPath(process.cwd()),
      sandbox: null,
      loadAccess: (pid, sid) => loadFileAccessState(paths, pid, sid),
    })
    const global = new SessionRuntimeGlobal(paths, tools, renders, null)
    const createRuntime = (sessionId: string) => new SessionRuntime({
      projectGroupId: "default",
      sessionId,
      sessionDirectory: join(paths.rootDir, "sessions", "default", sessionId),
      databasePath: join(paths.rootDir, "session-runtime.sqlite"),
      metaDatabasePath: paths.metaDatabasePath,
      systemPrompt: "read-file-state test",
      global,
    })

    // 1. 懒加载：构造实例或只读快照不创建 ReadFileState
    const idleSessionId = "lazy-session"
    const idleRuntime = createRuntime(idleSessionId)
    assert.equal(global.readFileStates.has("default", idleSessionId), false)
    idleRuntime.close()
    assert.equal(global.readFileStates.has("default", idleSessionId), false)

    // 2. 对话首次运行：懒创建 ReadFileState，预填 MEMORY.md，并读取 note.txt
    const sessionId = "active-session"
    let turnScript = 0
    let contextWindow = 128000
    global.createTurnModelAdapter = async (): Promise<ModelAdapter> => {
      const currentTurn = ++turnScript
      let step = 0
      return {
        contextWindow,
        maxOutputTokens: 4096,
        stream: async function* (request) {
          if (request.toolChoice === "none") {
            yield { type: "block_start", index: 0, blockType: "text" }
            yield { type: "block_end", index: 0, block: { type: "text", text: "compressed summary" } }
            yield { type: "stream_end", completion: "finished" }
            return
          }
          step += 1
          if (currentTurn === 1) {
            if (step === 1) {
              // 读取 note.txt，同时直接编辑 MEMORY.md（靠启动预填通过）
              yield { type: "block_start", index: 0, blockType: "tool_call" }
              yield { type: "block_end", index: 0, block: {
                type: "tool_call", toolCallId: "t1-read-note", name: "read", arguments: { path: notePath },
              } }
              yield { type: "block_start", index: 1, blockType: "tool_call" }
              yield { type: "block_end", index: 1, block: {
                type: "tool_call", toolCallId: "t1-write-leaf", name: "write",
                arguments: {
                  path: join(memDir, "k1.md"),
                  content: "---\nname: K1\ndescription: Test\ntype: project\n---\n\nDetail.\n",
                },
              } }
              yield { type: "block_start", index: 2, blockType: "tool_call" }
              yield { type: "block_end", index: 2, block: {
                type: "tool_call", toolCallId: "t1-edit-mem", name: "edit",
                arguments: {
                  path: indexPath,
                  oldText: "# Memory",
                  newText: "# Memory\n- [k1.md](k1.md) - test: detail",
                },
              } }
              yield { type: "stream_end", completion: "tool_calls" }
              return
            }
            yield { type: "block_start", index: 0, blockType: "text" }
            yield { type: "block_end", index: 0, block: { type: "text", text: "t1-done" } }
            yield { type: "stream_end", completion: "finished", usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 } }
            return
          }

          if (currentTurn === 2) {
            if (step === 1) {
              // 跨 Turn（新 SessionRuntime 实例）直接 edit note.txt 应成功
              yield { type: "block_start", index: 0, blockType: "tool_call" }
              yield { type: "block_end", index: 0, block: {
                type: "tool_call", toolCallId: "t2-edit-note", name: "edit",
                arguments: { path: notePath, oldText: "alpha", newText: "ALPHA" },
              } }
              yield { type: "stream_end", completion: "tool_calls" }
              return
            }
            yield { type: "block_start", index: 0, blockType: "text" }
            yield { type: "block_end", index: 0, block: { type: "text", text: "t2-done" } }
            yield { type: "stream_end", completion: "finished", usage: { inputTokens: 6000, outputTokens: 500, totalTokens: 6500 } }
            return
          }

          if (currentTurn === 3) {
            // Turn 3 在 Step 1 前已触发 Summary：清空 readFileState 并重新写入 MEMORY.md
            if (step === 1) {
              yield { type: "block_start", index: 0, blockType: "tool_call" }
              yield { type: "block_end", index: 0, block: {
                type: "tool_call", toolCallId: "t3-edit-note-after-summary", name: "edit",
                arguments: { path: notePath, oldText: "ALPHA", newText: "SHOULD_FAIL" },
              } }
              yield { type: "block_start", index: 1, blockType: "tool_call" }
              yield { type: "block_end", index: 1, block: {
                type: "tool_call", toolCallId: "t3-edit-mem-after-summary", name: "edit",
                arguments: { path: indexPath, oldText: "test: detail", newText: "test: detail-v2" },
              } }
              yield { type: "stream_end", completion: "tool_calls" }
              return
            }
            yield { type: "block_start", index: 0, blockType: "text" }
            yield { type: "block_end", index: 0, block: { type: "text", text: "t3-done" } }
            yield { type: "stream_end", completion: "finished" }
          }
        },
      }
    }

    const rt1 = createRuntime(sessionId)
    try {
      assert.equal(global.readFileStates.has("default", sessionId), false, "启动前不应创建 ReadFileState")
      const t1 = await rt1.startNewSession({
        content: [{ type: "text", text: "turn 1" }],
        model: MODEL,
        sandboxMode: "sandbox-full-access",
      })
      await t1.completion
      assert.equal(global.readFileStates.has("default", sessionId), true)
      const state = global.readFileStates.get("default", sessionId)!
      assert.equal(state.has(canonicalNote), true)
      assert.equal(state.has(indexPath), true)
      const t1Events = await rt1.readEvents() as SessionEvent[]
      const t1Results = t1Events.filter((e) => e.type === "tool/result")
      assert.ok(t1Results.every((e) => e.result.status === "success"))
    } finally {
      rt1.close()
    }

    // 模拟桌面端：仅通过临时 Runtime 查看快照，不影响已有状态也不创建新会话状态
    const viewer = createRuntime(sessionId)
    try {
      await viewer.readSnapshot()
    } finally {
      viewer.close()
    }

    // Turn 2：新建 SessionRuntime 实例继续对话，应复用同一内存 ReadFileState
    const rt2 = createRuntime(sessionId)
    try {
      const t2 = await rt2.continueSession({ content: [{ type: "text", text: "turn 2" }] })
      await t2.completion
      assert.equal(await readFile(notePath, "utf8"), "ALPHA\nbeta\n")
    } finally {
      rt2.close()
    }

    // Turn 3：缩小 contextWindow 触发 Summary，清空 readFileState 并重新写入 MEMORY.md
    contextWindow = 10000
    const rt3 = createRuntime(sessionId)
    try {
      const t3 = await rt3.continueSession({ content: [{ type: "text", text: "turn 3" }] })
      await t3.completion
      const events = await rt3.readEvents() as SessionEvent[]
      assert.ok(events.some((e) => e.type === "summary/end"))
      const noteResult = events.find((e) => e.type === "tool/result" && e.toolCallId === "t3-edit-note-after-summary")
      assert.ok(noteResult?.type === "tool/result" && noteResult.result.status === "error")
      assert.equal(noteResult.result.error.code, FILE_NOT_READ, "Summary 后编辑之前读过的普通文件必须报 FILE_NOT_READ")

      const memResult = events.find((e) => e.type === "tool/result" && e.toolCallId === "t3-edit-mem-after-summary")
      assert.ok(memResult?.type === "tool/result" && memResult.result.status === "success", "Summary 后应重新写入 MEMORY.md 允许直接编辑")
      assert.match(await readFile(indexPath, "utf8"), /detail-v2/)
    } finally {
      rt3.close()
    }

    // 3. 多对话并发修改 MEMORY.md：外部修改使 mtime 变化时，另一对话编辑触发 FILE_MODIFIED_SINCE_READ
    global.createTurnModelAdapter = async () => ({
      contextWindow: 128000,
      maxOutputTokens: 4096,
      stream: async function* () {
        yield { type: "block_start", index: 0, blockType: "text" }
        yield { type: "block_end", index: 0, block: { type: "text", text: "ok" } }
        yield { type: "stream_end", completion: "finished" }
      },
    })
    const rtA = createRuntime("multi-a")
    const rtB = createRuntime("multi-b")
    try {
      await (await rtA.startNewSession({ content: [{ type: "text", text: "a" }], model: MODEL, sandboxMode: "sandbox-full-access" })).completion
      await (await rtB.startNewSession({ content: [{ type: "text", text: "b" }], model: MODEL, sandboxMode: "sandbox-full-access" })).completion
      const loopA = await rtA.createLoopOptions(MODEL)
      const loopB = await rtB.createLoopOptions(MODEL)
      const ctx = { turn: 1, step: 1, blockId: "b", toolCallId: "c", signal: new AbortController().signal }

      const editA = await loopA.executeTool("edit", {
        path: indexPath,
        oldText: "detail-v2",
        newText: "detail-v3",
      }, ctx)
      assert.equal(editA.status, "success")
      // 显式推进 mtime 避免同一时钟滴答导致 mtime 相等
      const updatedSec = (await stat(indexPath)).mtimeMs / 1000 + 5
      await utimes(indexPath, updatedSec, updatedSec)

      const editB = await loopB.executeTool("edit", {
        path: indexPath,
        oldText: "detail-v3",
        newText: "detail-v4",
      }, ctx)
      assert.equal(editB.status, "error")
      assert.equal(editB.error.code, FILE_MODIFIED_SINCE_READ)

      // Session B 重新 read MEMORY.md 后可正常编辑
      assert.equal((await loopB.executeTool("read", { path: indexPath }, ctx)).status, "success")
      assert.equal((await loopB.executeTool("edit", {
        path: indexPath,
        oldText: "detail-v3",
        newText: "detail-v4",
      }, ctx)).status, "success")
    } finally {
      rtA.close()
      rtB.close()
    }

    // 4. 释放指定会话资源时应同步清理 ReadFileState
    await global.closeSessionTerminals("default", sessionId)
    assert.equal(global.readFileStates.has("default", sessionId), false)
    assert.equal(global.readFileStates.has("default", "multi-a"), true)
    await global.disposeProcessTools()
    assert.equal(global.readFileStates.size, 0)

    console.log("read-file-state-turn.test.ts: 懒加载、跨Turn、Summary清空重填与并发守卫通过")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
