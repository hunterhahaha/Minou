/**
 * 对话级内存 ReadFileState、SessionReadFileStateStore 与文件工具读写守卫测试。
 */
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { initializeMemoryDirectory, MemorySessionTracker, resolveMemoryCanonicalPath } from "../../memory/src/index.ts"
import { TurnFileChangeTracker } from "../../session/src/file-changes.ts"
import { bundledRipgrepPath, canonicalPath } from "../src/filesystem/index.ts"
import {
  FILE_MODIFIED_SINCE_READ,
  FILE_NOT_READ,
  ReadFileState,
  registerFileTools,
  SessionReadFileStateStore,
} from "../src/file/index.ts"
import { createExecuteToolCall } from "../src/tool-executor.ts"
import { RenderRegistry, ToolRegistry } from "../src/tool-registry.ts"
import type { ToolCallContext, ToolResult } from "../src/types.ts"

/**
 * 读取失败结果的错误码，成功时返回 undefined。
 * @param result 工具执行结果。
 * @returns 稳定错误码或 undefined。
 */
function errorCode(result: ToolResult): string | undefined {
  return result.status === "error" ? result.error.code : undefined
}

/**
 * 验证 ReadFileState 缓存行为、懒加载容器以及 read/write/edit 在普通文件与记忆目录中的守卫逻辑。
 * @returns 所有断言和临时目录清理完成后解析。
 */
async function main(): Promise<void> {
  // 1. SessionReadFileStateStore 懒加载与隔离
  const store = new SessionReadFileStateStore()
  assert.equal(store.size, 0)
  assert.equal(store.has("default", "s1"), false)
  assert.equal(store.get("default", "s1"), undefined)
  assert.equal(store.size, 0, "仅查询不应触发懒创建")

  const state1 = store.getOrCreate("default", "s1")
  assert.equal(store.size, 1)
  assert.equal(store.getOrCreate("default", "s1"), state1)
  const state2 = store.getOrCreate("proj-a", "s1")
  assert.notEqual(state1, state2, "相同 sessionId 不同 projectId 必须隔离")
  assert.equal(store.delete("default", "s1"), true)
  assert.equal(store.has("default", "s1"), false)
  store.clear()
  assert.equal(store.size, 0)

  const root = await mkdtemp(join(tmpdir(), "minou-read-file-state-"))
  try {
    const workspace = join(root, "workspace")
    await mkdir(workspace)
    const existing = join(workspace, "existing.txt")
    await writeFile(existing, "line1\nline2\n")
    const canonicalExisting = await canonicalPath(existing)

    const tools = new ToolRegistry()
    const renders = new RenderRegistry()
    registerFileTools(tools, renders, {
      rgPath: bundledRipgrepPath(process.cwd()),
      loadAccess: () => ({ sandboxMode: "sandbox-full-access", roots: [workspace] }),
    })
    const execute = createExecuteToolCall(tools, renders)
    const readFileState = new ReadFileState()
    const context: ToolCallContext = {
      turn: 1,
      step: 1,
      blockId: "b",
      toolCallId: "c",
      toolCallEventId: "e",
      signal: new AbortController().signal,
      fileRuntime: {
        projectId: "default",
        sessionId: "s1",
        tracker: new TurnFileChangeTracker(),
        readFileState,
        requestApproval: async () => "approved",
      },
    }

    // 2. glob / grep 不应把文件写入 readFileState
    assert.equal((await execute("glob", { path: workspace, pattern: "*.txt" }, context)).status, "success")
    assert.equal((await execute("grep", { path: workspace, pattern: "line1" }, context)).status, "success")
    assert.equal(readFileState.has(canonicalExisting), false)

    // 3. 未读取过已有文件时，edit 与 write 均应报错 FILE_NOT_READ
    assert.equal(
      errorCode(await execute("edit", { path: existing, oldText: "line1", newText: "L1" }, context)),
      FILE_NOT_READ,
    )
    assert.equal(
      errorCode(await execute("write", { path: existing, content: "overwrite\n" }, context)),
      FILE_NOT_READ,
    )
    assert.equal(await readFile(existing, "utf8"), "line1\nline2\n")

    // 4. 失败的 read 不应污染缓存
    assert.equal(
      errorCode(await execute("read", { path: existing, offset: 1, column: 999 }, context)),
      "INVALID_COLUMN",
    )
    assert.equal(readFileState.has(canonicalExisting), false)

    // 5. 成功 read 后记录 mtime，允许连续 edit 与 write，且每次写入成功后刷新缓存
    assert.equal((await execute("read", { path: existing, offset: 1, limit: 1 }, context)).status, "success")
    assert.equal(readFileState.get(canonicalExisting), (await stat(canonicalExisting)).mtimeMs)
    if (process.platform === "win32") {
      assert.equal(readFileState.has(canonicalExisting.toUpperCase()), true, "Windows 路径比较应忽略大小写")
    }

    // 失败的 edit（oldText 不匹配）不应破坏已有记录
    assert.equal(
      errorCode(await execute("edit", { path: existing, oldText: "not-found", newText: "x" }, context)),
      "MATCH_NOT_FOUND",
    )
    assert.equal(readFileState.get(canonicalExisting), (await stat(canonicalExisting)).mtimeMs)

    assert.equal((await execute("edit", { path: existing, oldText: "line1", newText: "first" }, context)).status, "success")
    assert.equal(readFileState.get(canonicalExisting), (await stat(canonicalExisting)).mtimeMs)
    assert.equal((await execute("edit", { path: existing, oldText: "line2", newText: "second" }, context)).status, "success")
    assert.equal((await execute("write", { path: existing, content: "rewritten\n" }, context)).status, "success")
    assert.equal(readFileState.get(canonicalExisting), (await stat(canonicalExisting)).mtimeMs)
    assert.equal(await readFile(existing, "utf8"), "rewritten\n")

    // 6. 外部修改使 mtime 变晚 -> 报 FILE_MODIFIED_SINCE_READ
    const currentMtimeSec = (await stat(canonicalExisting)).mtimeMs / 1000
    await utimes(canonicalExisting, currentMtimeSec + 10, currentMtimeSec + 10)
    assert.equal(
      errorCode(await execute("edit", { path: existing, oldText: "rewritten", newText: "later" }, context)),
      FILE_MODIFIED_SINCE_READ,
    )
    assert.equal(
      errorCode(await execute("write", { path: existing, content: "later\n" }, context)),
      FILE_MODIFIED_SINCE_READ,
    )

    // 7. 外部回滚使 mtime 变早（不等于记录值）-> 同样报 FILE_MODIFIED_SINCE_READ
    await utimes(canonicalExisting, currentMtimeSec - 10, currentMtimeSec - 10)
    assert.equal(
      errorCode(await execute("edit", { path: existing, oldText: "rewritten", newText: "earlier" }, context)),
      FILE_MODIFIED_SINCE_READ,
    )

    // 8. 重新 read 刷新缓存后可恢复编辑
    assert.equal((await execute("read", { path: existing }, context)).status, "success")
    assert.equal((await execute("edit", { path: existing, oldText: "rewritten", newText: "recovered" }, context)).status, "success")
    assert.equal(await readFile(existing, "utf8"), "recovered\n")

    // 9. 文件不存在时允许 write 直接创建，并自动写入 readFileState，随后可直接 edit
    const created = join(workspace, "sub", "brand-new.txt")
    assert.equal((await execute("write", { path: created, content: "hello\n" }, context)).status, "success")
    const canonicalCreated = await canonicalPath(created)
    assert.equal(readFileState.get(canonicalCreated), (await stat(canonicalCreated)).mtimeMs)
    assert.equal((await execute("edit", { path: created, oldText: "hello", newText: "world" }, context)).status, "success")
    assert.equal(await readFile(created, "utf8"), "world\n")

    // 10. memory/ 目录下的读写同样受 readFileState 守卫
    const projectDir = join(root, "memory-project")
    await mkdir(projectDir)
    await initializeMemoryDirectory(projectDir)
    const memoryDir = join(projectDir, "memory")
    const canonicalMemDir = await resolveMemoryCanonicalPath(memoryDir)
    const indexPath = join(canonicalMemDir, "MEMORY.md")
    const leafPath = join(canonicalMemDir, "rule.md")

    const memReadState = new ReadFileState()
    const memContext: ToolCallContext = {
      ...context,
      fileRuntime: {
        ...context.fileRuntime!,
        readFileState: memReadState,
        memory: { directory: memoryDir, access: "read-write", tracker: new MemorySessionTracker() },
      },
    }

    // 未读取已有 MEMORY.md 直接 edit -> FILE_NOT_READ
    assert.equal(
      errorCode(await execute("edit", { path: indexPath, oldText: "# Memory", newText: "# Memory\n" }, memContext)),
      FILE_NOT_READ,
    )
    // 不存在的记忆叶子可直接 write 创建并刷新缓存
    assert.equal((await execute("write", {
      path: leafPath,
      content: "---\nname: Rule\ndescription: D\ntype: project\n---\n\nBody A.\n",
    }, memContext)).status, "success")
    assert.equal(memReadState.get(leafPath), (await stat(leafPath)).mtimeMs)
    // 刚创建的叶子可直接 edit
    assert.equal((await execute("edit", { path: leafPath, oldText: "Body A.", newText: "Body B." }, memContext)).status, "success")
    // 外部修改叶子 mtime -> FILE_MODIFIED_SINCE_READ
    const leafMtimeSec = (await stat(leafPath)).mtimeMs / 1000
    await utimes(leafPath, leafMtimeSec + 5, leafMtimeSec + 5)
    assert.equal(
      errorCode(await execute("edit", { path: leafPath, oldText: "Body B.", newText: "Body C." }, memContext)),
      FILE_MODIFIED_SINCE_READ,
    )
    // 重读后恢复
    assert.equal((await execute("read", { path: leafPath }, memContext)).status, "success")
    assert.equal((await execute("edit", { path: leafPath, oldText: "Body B.", newText: "Body C." }, memContext)).status, "success")

    console.log("read-file-state.test.ts: ReadFileState 与文件工具读写守卫断言通过")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
