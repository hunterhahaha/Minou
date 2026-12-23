/** 五个文件工具、权限与 render 的本机离线测试。 */
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TurnFileChangeTracker } from "../../session/src/file-changes.ts"
import { initializeMemoryDirectory, MemorySessionTracker, resolveMemoryCanonicalPath } from "../../memory/src/index.ts"
import type { SandboxMode } from "../../session/src/session-state.ts"
import { bundledRipgrepPath, runRipgrep } from "../src/filesystem/index.ts"
import { registerFileTools, type FileAccessState } from "../src/file/index.ts"
import { BINARY_FILE_NOT_SUPPORTED, TEXT_SNIFF_BYTES } from "../src/file/text-guard.ts"
import type { ReadResult } from "../src/file/types.ts"
import { createExecuteToolCall } from "../src/tool-executor.ts"
import { RenderRegistry, ToolRegistry } from "../src/tool-registry.ts"
import type { ToolCallContext, ToolResult } from "../src/types.ts"

/**
 * 断言首个结果块为文本，并读取其模型可见内容。
 * @param result 工具结果。
 * @returns 首个模型可见文本。
 */
function content(result: ToolResult): string {
  const first = result.content[0]
  assert.equal(first.type, "text")
  return first.text
}

/**
 * 读取失败结果的错误码，成功结果返回 undefined。
 * @param result 工具结果。
 * @returns 错误码或 undefined。
 */
function code(result: ToolResult): string | undefined {
  return result.status === "error" ? result.error.code : undefined
}

/**
 * 按顺序执行当前文件的断言和已有资源清理流程。
 * @returns 当前场景全部断言及异步操作完成后解析。
 * @throws Error 断言或场景执行失败时传播，由测试入口报告失败。
 */
async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "minou-file-tools-"))
  try {
    const workspace = join(root, "workspace")
    const outside = join(root, "outside")
    await mkdir(workspace)
    await mkdir(outside)
    const sample = join(workspace, "sample.ts")
    const other = join(outside, "other.ts")
    await writeFile(sample, "alpha\nbeta\nalpha\n")
    await writeFile(other, "outside\n")
    let mode: SandboxMode = "sandbox-full-access"
    let roots = [workspace]
    let reads = 0
    let tightenAfterLoad = false
    let approval: "approved" | "denied" | "cancelled" = "denied"
    let approvalCalls = 0
    const tracker = new TurnFileChangeTracker()
    const tools = new ToolRegistry()
    const renders = new RenderRegistry()
    const rgPath = bundledRipgrepPath(process.cwd())
    registerFileTools(tools, renders, { rgPath, loadAccess: () => {
      reads += 1
      const state = { sandboxMode: mode, roots: [...roots] } satisfies FileAccessState
      if (tightenAfterLoad) { mode = "sandbox-full-access"; tightenAfterLoad = false }
      return state
    } })
    const execute = createExecuteToolCall(tools, renders)
    const context: ToolCallContext = {
      turn: 1, step: 1, blockId: "block", toolCallId: "call", toolCallEventId: "event",
      signal: new AbortController().signal,
      fileRuntime: {
        workspaceRoot: workspace,
        projectId: "default", sessionId: "session", tracker,
        requestApproval: async () => { approvalCalls += 1; return approval },
      },
    }

    assert.equal(code(await execute("read", { path: "relative.ts" }, context)), "ABSOLUTE_PATH_REQUIRED")
    const firstRead = await execute("read", { path: sample, offset: 2, limit: 1 }, context)
    assert.equal(firstRead.status, "success")
    assert.match(content(firstRead), /2 \| beta/)
    assert.match(content(firstRead), /offset=3/)
    const longPath = join(workspace, "long.txt")
    const longLine = "a".repeat(1999) + "😀" + "z".repeat(2005) + "TAIL"
    await writeFile(longPath, `${longLine}\nlast\n`)
    const parts = new Map<number, string>()
    let offset = 1, column = 1
    for (let page = 0; ; page++) {
      assert.ok(page < 10, "续读位置必须向前推进")
      const input = { path: longPath, offset, column }
      const result = await tools.get("read")!.execute(input, { ...context, validatedArguments: input }) as ReadResult
      for (const line of result.lines) {
        assert.ok(!/[\uD800-\uDBFF]$/.test(line.text) && !/^[\uDC00-\uDFFF]/.test(line.text), "分页不能拆开代理对")
        parts.set(line.number, (parts.get(line.number) ?? "") + line.text)
      }
      if (!result.truncated) break
      assert.ok(result.nextOffset !== undefined)
      offset = result.nextOffset
      column = result.nextColumn ?? 1
    }
    assert.equal(parts.get(1), longLine)
    assert.equal(parts.get(2), "last")
    assert.match(content(await execute("read", { path: longPath }, context)), /offset=1, column=2000/)
    const invalidColumn = await execute("read", { path: longPath, column: 0 }, context)
    assert.equal(code(invalidColumn), "INVALID_TOOL_ARGUMENTS")
    if (invalidColumn.status === "error") assert.match(invalidColumn.error.message, /column must be >= 1/)
    assert.equal(code(await execute("read", { path: longPath, column: 2001 }, context)), "INVALID_COLUMN")
    assert.equal(code(await execute("read", { path: longPath, column: 99999 }, context)), "INVALID_COLUMN")
    await writeFile(longPath, "b".repeat(2000))
    assert.equal((await tools.get("read")!.execute({ path: longPath }, { ...context, validatedArguments: { path: longPath } }) as ReadResult).truncated, false)
    await writeFile(longPath, Array(12).fill("中".repeat(1900)).join("\n"))
    const limited = await tools.get("read")!.execute({ path: longPath }, { ...context, validatedArguments: { path: longPath } }) as ReadResult
    assert.equal(limited.nextOffset, limited.lines.length + 1)
    assert.equal(limited.nextColumn, undefined)
    assert.equal(code(await execute("read", { path: other }, context)), "APPROVAL_DENIED")
    assert.equal(approvalCalls, 1)
    mode = "full-access"
    tightenAfterLoad = true
    assert.equal(code(await execute("read", { path: other }, context)), "APPROVAL_DENIED")
    assert.equal(approvalCalls, 2, "权限在同一调用的第二次数据库读取变严时必须审批")
    roots = [workspace, outside]
    assert.equal((await execute("read", { path: other }, context)).status, "success")
    const beforeParallel = reads
    const parallel = await Promise.all([
      execute("read", { path: sample }, context),
      execute("read", { path: other }, context),
    ])
    assert.ok(parallel.every((result) => result.status === "success"))
    assert.equal(reads - beforeParallel, 4, "并发工具各自在执行函数内重读两次权限")
    assert.ok(reads >= 4)
    mode = "sandbox-read-only"
    assert.equal(code(await execute("write", { path: sample, content: "changed" }, context)), "APPROVAL_DENIED")
    assert.equal(await readFile(sample, "utf8"), "alpha\nbeta\nalpha\n")
    approval = "approved"
    const created = join(workspace, "nested", "created.ts")
    const createdResult = await execute("write", { path: created, content: "first\n" }, context)
    assert.equal(createdResult.status, "success")
    assert.deepEqual(createdResult.content.map((block) => block.type), ["text"])
    assert.equal(await readFile(created, "utf8"), "first\n")
    mode = "sandbox-full-access"
    assert.equal(code(await execute("edit", { path: sample, oldText: "alpha", newText: "x" }, context)), "AMBIGUOUS_MATCH")
    const missingEdit = await execute("edit", { path: sample, oldText: "missing", newText: "x" }, context)
    assert.equal(code(missingEdit), "MATCH_NOT_FOUND")
    assert.deepEqual(missingEdit.content.map((block) => block.type), ["text"])
    const firstEdit = await execute("edit", { path: created, oldText: "first", newText: "second" }, context)
    assert.equal(firstEdit.status, "success")
    assert.deepEqual(firstEdit.content.map((block) => block.type), ["text", "diff"])
    const firstDiff = firstEdit.content[1]
    assert.ok(firstDiff.type === "diff")
    assert.match(firstDiff.diff, /^-first\n\+second$/m)
    const secondEdit = await execute("edit", { path: created, oldText: "second", newText: "changed" }, context)
    assert.equal(secondEdit.status, "success")
    const secondDiff = secondEdit.content[1]
    assert.ok(secondDiff?.type === "diff")
    assert.match(secondDiff.diff, /^-second\n\+changed$/m)
    const unchanged = await execute("edit", { path: created, oldText: "changed", newText: "changed" }, context)
    assert.equal(unchanged.status, "success")
    assert.deepEqual(unchanged.content.map((block) => block.type), ["text"])
    assert.equal((await execute("write", { path: created, content: "third\n" }, context)).status, "success")
    assert.equal(tools.get("present"), undefined)
    assert.equal(renders.get("present"), undefined)
    assert.equal(code(await execute("present", {}, context)), "TOOL_NOT_FOUND")
    assert.ok(tools.listDefinitions().every((tool) => !tool.description?.includes("present")))
    const changes = tracker.summarize()
    assert.equal(changes.length, 1)
    assert.equal(changes[0].changeType, "created")
    assert.equal(changes[0].description, undefined)
    assert.equal(changes[0].stats.additions, 1)

    const glob = await execute("glob", { path: workspace, pattern: "*.ts", limit: 1 }, context)
    assert.equal(glob.status, "success", content(glob))
    assert.match(content(glob), /Results truncated/)
    const grep = await execute("grep", { path: workspace, pattern: "alpha", context: 1, limit: 1 }, context)
    assert.equal(grep.status, "success", content(grep))
    assert.match(content(grep), /sample\.ts/)
    assert.match(content(grep), /Results truncated/)
    assert.equal(content(await execute("grep", { path: workspace, pattern: "no-match" }, context)), "No matches found.")

    const defaultGrep = await execute("grep", { pattern: "alpha", context: 1, limit: 1 }, context)
    assert.equal(defaultGrep.status, "success", content(defaultGrep))
    assert.equal(content(defaultGrep), content(grep))
    const emptyPathGrep = await execute("grep", { path: "", pattern: "alpha", context: 1, limit: 1 }, context)
    assert.equal(emptyPathGrep.status, "success", content(emptyPathGrep))
    assert.equal(content(emptyPathGrep), content(grep))
    const previousRoots = roots
    roots = [outside]
    approval = "denied"
    assert.equal(code(await execute("grep", { pattern: "alpha" }, context)), "APPROVAL_DENIED")
    roots = previousRoots
    approval = "approved"

    const multilineGrep = await execute("grep", { pattern: "alpha\\nbeta", multiline: true, context: 1 }, context)
    assert.equal(multilineGrep.status, "success", content(multilineGrep))
    assert.match(content(multilineGrep), /> 1 \| alpha\nbeta\r?\n\s*3 \| alpha/)
    assert.equal(code(await execute("grep", { pattern: "alpha", multiline: "true" }, context)), "INVALID_TOOL_ARGUMENTS")
    assert.equal(code(await execute("grep", { pattern: "alpha", type: true }, context)), "INVALID_TOOL_ARGUMENTS")

    await writeFile(join(workspace, "fixture.py"), "grep_type_marker\n")
    await writeFile(join(workspace, "fixture.js"), "grep_type_marker\n")
    await writeFile(join(workspace, "other.js"), "grep_type_marker\n")
    const typedGrep = await execute("grep", { pattern: "grep_type_marker", type: "js" }, context)
    assert.equal(typedGrep.status, "success", content(typedGrep))
    assert.match(content(typedGrep), /fixture\.js/)
    assert.doesNotMatch(content(typedGrep), /fixture\.py/)
    const combinedGrep = await execute("grep", { pattern: "grep_type_marker", type: "js", include: "fixture.*", limit: 1 }, context)
    assert.equal(combinedGrep.status, "success", content(combinedGrep))
    assert.match(content(combinedGrep), /fixture\.js/)
    assert.doesNotMatch(content(combinedGrep), /fixture\.py|other\.js|Results truncated/)
    const disjointGrep = await execute("grep", { pattern: "grep_type_marker", type: "js", include: "*.py" }, context)
    assert.equal(disjointGrep.status, "success", content(disjointGrep))
    assert.equal(content(disjointGrep), "No matches found.")
    assert.equal((await execute("grep", { pattern: "grep_type_marker", type: "unknown-minou-test-type", include: "*.py" }, context)).status, "error")

    const cancelling = new AbortController()
    await assert.rejects(runRipgrep(rgPath, ["--files", "--", workspace], cancelling.signal, () => {
      cancelling.abort()
      return true
    }), { name: "AbortError" })

    try {
      await symlink(outside, join(workspace, "escape"), "junction")
      mode = "sandbox-full-access"
      roots = [workspace]
      approval = "denied"
      assert.equal(code(await execute("read", { path: join(workspace, "escape", "other.ts") }, context)), "APPROVAL_DENIED")
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EPERM")) throw error
    }

    mode = "sandbox-full-access"
    roots = [workspace]
    const guardTracker = new TurnFileChangeTracker()
    const guardContext: ToolCallContext = {
      ...context,
      fileRuntime: { ...context.fileRuntime!, tracker: guardTracker },
    }
    const assertMissing = async (target: string): Promise<void> => {
      await assert.rejects(stat(target), { code: "ENOENT" })
    }

    for (const name of ["new.png", "REPORT.PDF", "data.sqlite"]) {
      const target = join(workspace, name)
      assert.equal(code(await execute("write", { path: target, content: "not-binary\n" }, guardContext)), BINARY_FILE_NOT_SUPPORTED)
      await assertMissing(target)
    }

    const existingPng = join(workspace, "existing.png")
    const pngBytes = Buffer.from("plain-ascii-inside-png\n", "utf8")
    await writeFile(existingPng, pngBytes)
    assert.equal(code(await execute("write", { path: existingPng, content: "overwrite\n" }, guardContext)), BINARY_FILE_NOT_SUPPORTED)
    assert.equal(code(await execute("edit", { path: existingPng, oldText: "plain-ascii", newText: "changed" }, guardContext)), BINARY_FILE_NOT_SUPPORTED)
    assert.deepEqual(await readFile(existingPng), pngBytes)

    try {
      const pngLink = join(workspace, "png-link-noext")
      await symlink(existingPng, pngLink)
      assert.equal(code(await execute("write", { path: pngLink, content: "via-link\n" }, guardContext)), BINARY_FILE_NOT_SUPPORTED)
      assert.equal(code(await execute("edit", { path: pngLink, oldText: "plain-ascii", newText: "via-link" }, guardContext)), BINARY_FILE_NOT_SUPPORTED)
      assert.deepEqual(await readFile(existingPng), pngBytes)
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EPERM")) throw error
    }

    const binaryCases: Array<{ name: string; bytes: Buffer; oldText: string }> = [
      { name: "nul-noext", bytes: Buffer.from([0x61, 0x00, 0x62]), oldText: "a" },
      { name: "gbk.txt", bytes: Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), oldText: "中" },
      { name: "utf16le.dat", bytes: Buffer.from([0xff, 0xfe, 0x61, 0x00, 0x62, 0x00]), oldText: "a" },
      { name: "bel.log", bytes: Buffer.from("ok\x07line\n", "utf8"), oldText: "ok" },
      { name: "esc.log", bytes: Buffer.from("ok\x1b[31mred\n", "utf8"), oldText: "ok" },
      { name: "del.log", bytes: Buffer.from("ok\x7fline\n", "utf8"), oldText: "ok" },
      { name: "post-sniff-invalid.dat", bytes: Buffer.concat([Buffer.alloc(9000, 0x61), Buffer.from([0xff, 0xfe])]), oldText: "a" },
      { name: "post-sniff-nul.dat", bytes: Buffer.concat([Buffer.alloc(9000, 0x61), Buffer.from([0x00, 0x62])]), oldText: "a" },
    ]
    for (const item of binaryCases) {
      const target = join(workspace, item.name)
      await writeFile(target, item.bytes)
      assert.equal(code(await execute("edit", { path: target, oldText: item.oldText, newText: "replaced" }, guardContext)), BINARY_FILE_NOT_SUPPORTED, `edit should reject ${item.name}`)
      assert.equal(code(await execute("write", { path: target, content: "replaced\n" }, guardContext)), BINARY_FILE_NOT_SUPPORTED, `write should reject ${item.name}`)
      assert.deepEqual(await readFile(target), item.bytes)
    }

    const rejectedCreate = join(workspace, "bad-input.txt")
    for (const bad of ["a\0b", "a\x1bb", "a\x07b"]) {
      assert.equal(code(await execute("write", { path: rejectedCreate, content: bad }, guardContext)), BINARY_FILE_NOT_SUPPORTED)
      await assertMissing(rejectedCreate)
    }
    const cleanExisting = join(workspace, "clean.txt")
    await writeFile(cleanExisting, "hello\n", "utf8")
    for (const bad of ["a\0b", "a\x07b"]) {
      assert.equal(code(await execute("edit", { path: cleanExisting, oldText: "hello", newText: bad }, guardContext)), BINARY_FILE_NOT_SUPPORTED)
      assert.equal(await readFile(cleanExisting, "utf8"), "hello\n")
    }

    assert.equal(code(await execute("write", { path: workspace, content: "dir\n" }, guardContext)), "INVALID_FILE_TYPE")
    assert.equal(code(await execute("edit", { path: workspace, oldText: "a", newText: "b" }, guardContext)), "INVALID_FILE_TYPE")
    assert.equal(guardTracker.summarize().length, 0, "被拦截的调用不应记录文件变更")

    const emptyFile = join(workspace, "empty-noext")
    await writeFile(emptyFile, Buffer.alloc(0))
    assert.equal((await execute("write", { path: emptyFile, content: "filled\n" }, guardContext)).status, "success")
    assert.equal(await readFile(emptyFile, "utf8"), "filled\n")

    const whitespaceFile = join(workspace, "ws.txt")
    assert.equal((await execute("write", { path: whitespaceFile, content: "a\tb\nc\fd\r\n" }, guardContext)).status, "success")
    assert.equal((await execute("edit", { path: whitespaceFile, oldText: "a\tb", newText: "x\ty" }, guardContext)).status, "success")
    assert.equal(await readFile(whitespaceFile, "utf8"), "x\ty\nc\fd\r\n")

    const bomFile = join(workspace, "bom.txt")
    const bomPrefix = Buffer.from([0xef, 0xbb, 0xbf])
    await writeFile(bomFile, Buffer.concat([bomPrefix, Buffer.from("hello\n", "utf8")]))
    assert.equal((await execute("edit", { path: bomFile, oldText: "hello", newText: "world" }, guardContext)).status, "success")
    assert.deepEqual(await readFile(bomFile), Buffer.concat([bomPrefix, Buffer.from("world\n", "utf8")]))

    const svgFile = join(workspace, "icon.svg")
    assert.equal((await execute("write", { path: svgFile, content: "<svg>old</svg>\n" }, guardContext)).status, "success")
    assert.equal((await execute("edit", { path: svgFile, oldText: "old", newText: "new" }, guardContext)).status, "success")
    assert.equal(await readFile(svgFile, "utf8"), "<svg>new</svg>\n")

    const boundaryFile = join(workspace, "utf8-boundary.txt")
    const boundaryText = "a".repeat(TEXT_SNIFF_BYTES - 1) + "中文结尾\n"
    await writeFile(boundaryFile, boundaryText, "utf8")
    assert.equal((await execute("edit", { path: boundaryFile, oldText: "结尾", newText: "结束" }, guardContext)).status, "success")
    assert.equal(await readFile(boundaryFile, "utf8"), "a".repeat(TEXT_SNIFF_BYTES - 1) + "中文结束\n")
    assert.equal((await execute("write", { path: boundaryFile, content: "a".repeat(TEXT_SNIFF_BYTES - 1) + "中文重写\n" }, guardContext)).status, "success")
    assert.equal(await readFile(boundaryFile, "utf8"), "a".repeat(TEXT_SNIFF_BYTES - 1) + "中文重写\n")

    const unknownExtText = join(workspace, "Makefile")
    await writeFile(unknownExtText, "all:\n\techo ok\n", "utf8")
    const readUnknown = await execute("read", { path: unknownExtText }, guardContext)
    assert.equal(readUnknown.status, "success")
    assert.match(content(readUnknown), /1 \| all:/)

    // 项目记忆目录接入文件工具（桌面 sandbox 分支 + CLI 无 sandbox 分支）
    const projectDir = join(root, "memory-project")
    await mkdir(projectDir)
    await initializeMemoryDirectory(projectDir)
    const memoryDir = join(projectDir, "memory")
    const canonicalMemDir = await resolveMemoryCanonicalPath(memoryDir)
    const indexPath = join(canonicalMemDir, "MEMORY.md")
    const archiveDir = join(canonicalMemDir, "_archive")
    await mkdir(archiveDir)
    await writeFile(join(archiveDir, "old.md"), "---\nname: Old\ndescription: Archived\ntype: project\n---\n\nOld token.\n")

    const desktopTools = new ToolRegistry()
    const desktopRenders = new RenderRegistry()
    registerFileTools(desktopTools, desktopRenders, {
      rgPath, sandbox: null,
      loadAccess: () => ({ sandboxMode: "sandbox-read-only", roots: [workspace] }),
    })
    const executeDesktop = createExecuteToolCall(desktopTools, desktopRenders)

    const memTrackerA = new MemorySessionTracker()
    const memTrackerB = new MemorySessionTracker()
    const codeTracker = new TurnFileChangeTracker()
    const rwContext: ToolCallContext = {
      ...context,
      fileRuntime: {
        ...context.fileRuntime!,
        tracker: codeTracker,
        memory: { directory: memoryDir, access: "read-write", tracker: memTrackerA },
      },
    }
    const memberContext: ToolCallContext = {
      ...context,
      fileRuntime: {
        ...context.fileRuntime!,
        tracker: new TurnFileChangeTracker(),
        memory: { directory: memoryDir, access: "read-only", tracker: memTrackerB },
      },
    }

    // 即使在 sandbox-read-only 下也可直接读 MEMORY.md 并写记忆叶子，且不污染 TurnFileChangeTracker
    assert.equal((await executeDesktop("read", { path: indexPath }, rwContext)).status, "success")
    assert.equal((await execute("read", { path: indexPath }, memberContext)).status, "success")
    assert.equal(code(await executeDesktop("write", {
      path: join(memoryDir, "rule.md"),
      content: "---\nname: Rule\ndescription: Bad leaf without type\n---\n\nBody\n",
    }, rwContext)), "MEMORY_LEAF_INVALID")
    const leafPath = join(memoryDir, "rule.md")
    assert.equal((await executeDesktop("write", {
      path: leafPath,
      content: "---\nname: Rule\ndescription: Use pnpm\ntype: feedback\n---\n\nAlways run pnpm test.\n",
    }, rwContext)).status, "success")
    assert.equal(code(await executeDesktop("write", { path: indexPath, content: "# Memory\n" }, rwContext)), "MEMORY_INDEX_EDIT_ONLY")
    const indexEdit = await executeDesktop("edit", {
      path: indexPath, oldText: "# Memory\n", newText: "# Memory\n- [rule.md](rule.md) - pnpm: always run pnpm test\n",
    }, rwContext)
    assert.equal(indexEdit.status, "success")
    const indexDiff = indexEdit.content[1]
    assert.ok(indexDiff?.type === "diff")
    assert.match(indexDiff.diff, /^\+- \[rule\.md\]/m)
    assert.equal(codeTracker.summarize().length, 0, "记忆修改不得污染本轮代码变更 diff")

    // Team Member 只读拦截
    assert.equal(code(await executeDesktop("write", {
      path: join(memoryDir, "member-note.md"),
      content: "---\nname: N\ndescription: D\ntype: user\n---\n\nBody\n",
    }, memberContext)), "MEMORY_READ_ONLY")
    assert.equal(code(await execute("edit", {
      path: indexPath, oldText: "# Memory", newText: "# Memory X",
    }, memberContext)), "MEMORY_READ_ONLY")

    // glob / grep 自动排除 _archive/
    const memGlob = await executeDesktop("glob", { path: memoryDir, pattern: "*.md" }, rwContext)
    assert.equal(memGlob.status, "success")
    assert.doesNotMatch(content(memGlob), /_archive/)
    assert.match(content(memGlob), /rule\.md/)
    const archiveGlob = await execute("glob", { path: archiveDir, pattern: "*" }, memberContext)
    assert.equal(content(archiveGlob), "No files found.")
    const memGrep = await execute("grep", { path: memoryDir, pattern: "Old token" }, memberContext)
    assert.equal(content(memGrep), "No matches found.")

    // 另一会话持有旧哈希时触发 MEMORY_CONFLICT，read 刷新后即可恢复编辑
    const sessionBTracker = new MemorySessionTracker()
    const sessionBContext: ToolCallContext = {
      ...context,
      fileRuntime: {
        ...context.fileRuntime!,
        tracker: new TurnFileChangeTracker(),
        memory: { directory: memoryDir, access: "read-write", tracker: sessionBTracker },
      },
    }
    assert.equal(code(await execute("edit", {
      path: leafPath, oldText: "pnpm test", newText: "pnpm build",
    }, sessionBContext)), "MEMORY_CONFLICT")
    assert.equal((await execute("read", { path: leafPath }, sessionBContext)).status, "success")
    const leafEdit = await execute("edit", {
      path: leafPath, oldText: "pnpm test", newText: "pnpm build",
    }, sessionBContext)
    assert.equal(leafEdit.status, "success")
    const leafDiff = leafEdit.content[1]
    assert.ok(leafDiff?.type === "diff")
    assert.match(leafDiff.diff, /^-Always run pnpm test\.\n\+Always run pnpm build\.$/m)

    console.log("file-tools.test.ts: 文件工具、权限与 render 断言通过")
  } finally { await rm(root, { recursive: true, force: true }) }
}

main().catch((error: unknown) => { console.error(error); process.exitCode = 1 })
