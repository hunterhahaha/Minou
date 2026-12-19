/** 项目级文件系统记忆核心模块的单元测试：YAML 校验、索引上限、30% Diff、锁与并发、归档。 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"
import {
  computeMemoryUpdate,
  extractMemoryIndexFilenames,
  formatMemoryBaselineSection,
  isValidLeafFilename,
  parseMemoryIndexStrict,
  validateMemoryLeaf,
} from "../src/format.ts"
import { resolveMemoryCanonicalPath, withMemoryReadLock, withMemoryWriteLock } from "../src/lock.ts"
import {
  archiveUnreferencedLeaves,
  initializeMemoryDirectory,
  memoryDirectoryForProject,
  MemorySessionTracker,
  readMemoryBaseline,
  writeOrEditMemoryFile,
} from "../src/store.ts"
import { INITIAL_MEMORY_INDEX, MAX_MEMORY_INDEX_ENTRIES, MEMORY_LOCK_FILE } from "../src/types.ts"

const PROJECT_ID = "00000000-0000-4000-8000-000000000021"

/** 构造合法的叶子文件 Markdown 原文。 */
function leafDoc(name: string, description: string, type: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${description}\ntype: ${type}\n---\n\n${body}\n`
}

/** 验证文件名规则、YAML frontmatter 校验与索引格式校验。 */
function testValidationAndFormatting(): void {
  assert.equal(isValidLeafFilename("auth-gotcha.md"), true)
  for (const invalid of ["", ".", "..", ".hidden.md", "_archive.md", "_draft.md", "MEMORY.md", "memory.md", "sub/a.md", "sub\\a.md", "plain.txt", " .md", "a.md "]) {
    assert.equal(isValidLeafFilename(invalid), false, `expected invalid filename: ${invalid}`)
  }

  const parsed = validateMemoryLeaf(leafDoc("Auth Gotcha", "Token refresh rules", "feedback", "Always rotate token before retry."))
  assert.deepEqual(parsed.meta, { name: "Auth Gotcha", description: "Token refresh rules", type: "feedback" })
  assert.match(parsed.body, /Always rotate token/)

  for (const badLeaf of [
    "No frontmatter",
    "---\nname: a\ndescription: b\n---\n\nBody",
    "---\nname: a\ndescription: b\ntype: invalid_type\n---\n\nBody",
    "---\nname: a\ndescription: b\ntype: user\nextra: 1\n---\n\nBody",
    "---\nname: line1\\nline2\ndescription: \"\"\ntype: project\n---\n\nBody",
    "---\nname: \"line1\nline2\"\ndescription: b\ntype: project\n---\n\nBody",
    "---\nname: a\ndescription: b\ntype: reference\n---\n\n   \n",
  ]) {
    assert.throws(() => validateMemoryLeaf(badLeaf), { code: "MEMORY_LEAF_INVALID" })
  }

  const validIndex = "# Memory\n\n## Decisions\n\n- [auth.md](auth.md) - token/auth: keep single refresh path\n- [prefs.md](prefs.md) - UI prefs: concise replies\n"
  const entries = parseMemoryIndexStrict(validIndex)
  assert.deepEqual(entries.map((entry) => entry.filename), ["auth.md", "prefs.md"])
  assert.deepEqual([...extractMemoryIndexFilenames(validIndex)], ["auth.md", "prefs.md"])

  for (const badIndex of [
    "- plain bullet without link",
    "- [a.md](b.md) - mismatch link",
    "- [sub/a.md](sub/a.md) - nested path",
    "- [a.md](a.md) -   ",
    "- [a.md](a.md) - first\n- [A.md](A.md) - duplicate case",
  ]) {
    assert.throws(() => parseMemoryIndexStrict(badIndex), { code: "MEMORY_INDEX_INVALID" })
  }

  assert.equal(formatMemoryBaselineSection(""), "")
  assert.equal(formatMemoryBaselineSection("# Memory\n"), "<memory_md>\n# Memory\n</memory_md>")
}

/** 验证 30% Diff 阈值、大改动与空/非空切换退回完整版。 */
function testMemoryDiffThreshold(): void {
  const makeLines = (count: number) => [
    "# Memory",
    ...Array.from({ length: count }, (_, i) => `- [item-${i}.md](item-${i}.md) - trigger-${i}: conclusion-${i}`),
  ].join("\n") + "\n"

  const tenLines = makeLines(9)
  assert.equal(computeMemoryUpdate(tenLines, tenLines), null)

  const smallChange = tenLines.replace("conclusion-3", "updated-3")
  const diffUpdate = computeMemoryUpdate(tenLines, smallChange)
  assert.ok(diffUpdate !== null)
  assert.equal(diffUpdate.mode, "diff")
  assert.match(diffUpdate.content, /<memory_md_update mode="diff">/)
  assert.match(diffUpdate.content, /```diff/)
  assert.match(diffUpdate.content, /\+.*updated-3/)

  let largeChange = tenLines
  for (const idx of [0, 2, 4, 6]) {
    largeChange = largeChange.replace(`conclusion-${idx}`, `rewritten-${idx}`)
  }
  const fullUpdate = computeMemoryUpdate(tenLines, largeChange)
  assert.ok(fullUpdate !== null)
  assert.equal(fullUpdate.mode, "full")
  assert.match(fullUpdate.content, /<memory_md_update mode="full">/)
  assert.match(fullUpdate.content, /rewritten-6/)

  assert.equal(computeMemoryUpdate("", tenLines)?.mode, "full")
  const emptied = computeMemoryUpdate(tenLines, "")
  assert.equal(emptied?.mode, "full")
  assert.match(emptied!.content, /deleted or is empty/)
}

/** 验证初始化、仅允许 edit、引用完整性、200 条上限与乐观并发冲突。 */
async function testStoreGuardsAndConcurrency(root: string): Promise<void> {
  const projectDir = join(root, "sessions", PROJECT_ID)
  await mkdir(projectDir, { recursive: true })
  await initializeMemoryDirectory(projectDir)
  const memDir = memoryDirectoryForProject(root, PROJECT_ID)
  const canonicalDir = await resolveMemoryCanonicalPath(memDir)
  const indexPath = join(canonicalDir, "MEMORY.md")
  assert.equal(await readFile(indexPath, "utf8"), INITIAL_MEMORY_INDEX)

  const baseline = await readMemoryBaseline(memDir)
  assert.equal(baseline.content, INITIAL_MEMORY_INDEX)
  assert.equal(baseline.hash, createHash("sha256").update(INITIAL_MEMORY_INDEX).digest("hex"))

  const sessionA = new MemorySessionTracker()
  const sessionB = new MemorySessionTracker()
  sessionA.recordSeen(indexPath, baseline.hash, true)
  sessionB.recordSeen(indexPath, baseline.hash, true)

  await assert.rejects(
    writeOrEditMemoryFile({
      operation: "write", canonicalTarget: indexPath, canonicalMemoryDir: canonicalDir,
      tracker: sessionA, content: "# Memory\n- [x.md](x.md) - x: y\n",
    }),
    { code: "MEMORY_INDEX_EDIT_ONLY" },
  )

  await assert.rejects(
    writeOrEditMemoryFile({
      operation: "edit", canonicalTarget: indexPath, canonicalMemoryDir: canonicalDir,
      tracker: sessionA, oldText: "# Memory\n", newText: "# Memory\n- [missing.md](missing.md) - trigger: fact\n",
    }),
    { code: "MEMORY_LEAF_MISSING" },
  )

  const leafAPath = join(canonicalDir, "alpha.md")
  await writeOrEditMemoryFile({
    operation: "write", canonicalTarget: leafAPath, canonicalMemoryDir: canonicalDir,
    tracker: sessionA, content: leafDoc("Alpha", "When checking alpha", "project", "Alpha detail."),
  })
  await writeOrEditMemoryFile({
    operation: "edit", canonicalTarget: indexPath, canonicalMemoryDir: canonicalDir,
    tracker: sessionA, oldText: "# Memory\n", newText: "# Memory\n- [alpha.md](alpha.md) - alpha: detail\n",
  })

  await assert.rejects(
    writeOrEditMemoryFile({
      operation: "edit", canonicalTarget: indexPath, canonicalMemoryDir: canonicalDir,
      tracker: sessionB, oldText: "# Memory\n", newText: "# Memory\n- [beta.md](beta.md) - beta: fact\n",
    }),
    { code: "MEMORY_CONFLICT" },
  )
  await assert.rejects(
    writeOrEditMemoryFile({
      operation: "write", canonicalTarget: leafAPath, canonicalMemoryDir: canonicalDir,
      tracker: sessionB, content: leafDoc("Alpha B", "Overwrite", "project", "Overwrite attempt."),
    }),
    { code: "MEMORY_CONFLICT" },
  )

  await assert.rejects(
    writeOrEditMemoryFile({
      operation: "write", canonicalTarget: join(canonicalDir, "_archive", "old.md"), canonicalMemoryDir: canonicalDir,
      tracker: sessionA, content: leafDoc("Old", "Desc", "project", "Body"),
    }),
    { code: "MEMORY_ARCHIVE_FORBIDDEN" },
  )
  await assert.rejects(
    writeOrEditMemoryFile({
      operation: "write", canonicalTarget: join(canonicalDir, "nested", "leaf.md"), canonicalMemoryDir: canonicalDir,
      tracker: sessionA, content: leafDoc("Nested", "Desc", "project", "Body"),
    }),
    { code: "MEMORY_INVALID_PATH" },
  )

  const bulkIndexLines = ["# Memory"]
  for (let i = 1; i <= MAX_MEMORY_INDEX_ENTRIES; i += 1) {
    const fname = `leaf-${i}.md`
    await writeFile(join(canonicalDir, fname), leafDoc(`Leaf ${i}`, `Trigger ${i}`, "project", `Body ${i}.`))
    bulkIndexLines.push(`- [${fname}](${fname}) - t${i}: c${i}`)
  }
  const full200 = `${bulkIndexLines.join("\n")}\n`
  await writeFile(indexPath, full200)
  sessionA.recordSeen(indexPath, full200)

  await writeOrEditMemoryFile({
    operation: "write", canonicalTarget: join(canonicalDir, "leaf-201.md"), canonicalMemoryDir: canonicalDir,
    tracker: sessionA, content: leafDoc("Leaf 201", "Trigger 201", "project", "Body 201."),
  })
  await assert.rejects(
    writeOrEditMemoryFile({
      operation: "edit", canonicalTarget: indexPath, canonicalMemoryDir: canonicalDir,
      tracker: sessionA,
      oldText: "- [leaf-200.md](leaf-200.md) - t200: c200",
      newText: "- [leaf-200.md](leaf-200.md) - t200: c200\n- [leaf-201.md](leaf-201.md) - t201: c201",
    }),
    { code: "MEMORY_INDEX_LIMIT_EXCEEDED" },
  )
}

/** 验证目录读写锁、跨进程写锁过期回收与取消信号。 */
async function testLocksAndCrossProcessRecovery(root: string): Promise<void> {
  const memDir = join(root, "lock-project", "memory")
  await mkdir(memDir, { recursive: true })
  const events: string[] = []
  let activeReaders = 0
  let maxConcurrentReaders = 0
  let releaseReaders!: () => void
  const readersHold = new Promise<void>((resolveHold) => { releaseReaders = resolveHold })
  let bothReadersInside!: () => void
  const bothInside = new Promise<void>((resolveInside) => { bothReadersInside = resolveInside })

  const r1 = withMemoryReadLock(memDir, async () => {
    activeReaders += 1
    maxConcurrentReaders = Math.max(maxConcurrentReaders, activeReaders)
    events.push("r1-start")
    if (activeReaders === 2) bothReadersInside()
    await readersHold
    events.push("r1-end")
    activeReaders -= 1
  })
  const r2 = withMemoryReadLock(memDir, async () => {
    activeReaders += 1
    maxConcurrentReaders = Math.max(maxConcurrentReaders, activeReaders)
    events.push("r2-start")
    if (activeReaders === 2) bothReadersInside()
    await readersHold
    events.push("r2-end")
    activeReaders -= 1
  })

  await bothInside
  const w = withMemoryWriteLock(memDir, async () => {
    assert.equal(activeReaders, 0)
    events.push("w-start")
    await new Promise((r) => setTimeout(r, 20))
    events.push("w-end")
  })
  await new Promise((r) => setTimeout(r, 15))
  const r3 = withMemoryReadLock(memDir, async () => {
    events.push("r3-after-write")
  })
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(events.includes("r3-after-write"), false, "写者排队时新读者不得插队")
  releaseReaders()

  await Promise.all([r1, r2, w, r3])
  assert.equal(maxConcurrentReaders, 2)
  assert.ok(events.indexOf("w-start") > events.indexOf("r1-end"))
  assert.ok(events.indexOf("w-start") > events.indexOf("r2-end"))
  assert.ok(events.indexOf("r3-after-write") > events.indexOf("w-end"))
  assert.equal((await readdir(memDir)).includes(MEMORY_LOCK_FILE), false, "锁文件不得位于 memory/ 目录内")

  const lockPath = join(root, "lock-project", MEMORY_LOCK_FILE)
  await writeFile(lockPath, JSON.stringify({ pid: 999999999, createdAt: Date.now() - 1000, token: "dead" }))
  let enteredAfterReclaim = false
  await withMemoryWriteLock(memDir, async () => { enteredAfterReclaim = true }, { lockTimeoutMs: 500 })
  assert.equal(enteredAfterReclaim, true)

  await writeFile(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: "live" }))
  await assert.rejects(
    withMemoryWriteLock(memDir, async () => {}, { lockTimeoutMs: 80, staleLockMs: 60_000 }),
    { code: "MEMORY_LOCK_TIMEOUT" },
  )
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 30)
  await assert.rejects(
    withMemoryWriteLock(memDir, async () => {}, { signal: controller.signal, lockTimeoutMs: 5000, staleLockMs: 60_000 }),
    { code: "CANCELLED" },
  )
  await rm(lockPath, { force: true })
}

/** 验证后台归档：显式移除立即归档、并发新叶子保留、超时孤儿归档与重名时间戳后缀。 */
async function testArchiving(root: string): Promise<void> {
  const fixedNow = Date.UTC(2026, 11, 19, 1, 2, 3)
  const memDir = join(root, "archive-project", "memory")
  await mkdir(join(root, "archive-project"), { recursive: true })
  await initializeMemoryDirectory(join(root, "archive-project"))
  const indexPath = join(memDir, "MEMORY.md")
  await writeFile(join(memDir, "keep.md"), leafDoc("Keep", "Keep", "project", "Keep body."))
  await writeFile(join(memDir, "removed.md"), leafDoc("Removed", "Removed", "project", "Removed body."))
  await writeFile(join(memDir, "fresh-orphan.md"), leafDoc("Fresh", "Fresh", "project", "Just written by another session."))
  await writeFile(join(memDir, "stale-orphan.md"), leafDoc("Stale", "Stale", "project", "Old unreferenced leaf."))
  const freshTime = new Date(fixedNow - 10_000)
  await utimes(join(memDir, "fresh-orphan.md"), freshTime, freshTime)
  const staleTime = new Date(fixedNow - 120_000)
  await utimes(join(memDir, "stale-orphan.md"), staleTime, staleTime)
  await writeFile(indexPath, "# Memory\n- [keep.md](keep.md) - keep: body\n")

  await mkdir(join(memDir, "_archive"), { recursive: true })
  await writeFile(join(memDir, "_archive", "removed.md"), "earlier archive")

  const first = await archiveUnreferencedLeaves(memDir, ["removed.md"], {
    graceMs: 60_000,
    now: () => fixedNow,
  })
  assert.deepEqual(first.archived.map((item) => item.filename).sort(), ["removed.md", "stale-orphan.md"])
  assert.equal((await lstat(join(memDir, "keep.md"))).isFile(), true)
  assert.equal((await lstat(join(memDir, "fresh-orphan.md"))).isFile(), true, "60 秒宽限期内的新建孤儿叶子不得被误归档")
  const archivedFiles = await readdir(join(memDir, "_archive"))
  assert.ok(archivedFiles.includes("removed.md"))
  assert.ok(archivedFiles.includes("removed.20261219T010203Z.md"))
  assert.ok(archivedFiles.includes("stale-orphan.md"))
}

/** 验证损坏索引时读取基线不抛错且后台归档安全跳过。 */
async function testMalformedIndexSafety(root: string): Promise<void> {
  const projectDir = join(root, "malformed-project")
  await mkdir(projectDir, { recursive: true })
  await initializeMemoryDirectory(projectDir)
  const memDir = join(projectDir, "memory")
  await writeFile(join(memDir, "MEMORY.md"), "manual broken content without valid link format\n")
  await writeFile(join(memDir, "leaf.md"), leafDoc("Leaf", "Desc", "project", "Body"))

  const baseline = await readMemoryBaseline(memDir)
  assert.match(baseline.content, /manual broken content/)
  const archived = await archiveUnreferencedLeaves(memDir, ["leaf.md"])
  assert.deepEqual(archived.archived, [])
  assert.equal((await lstat(join(memDir, "leaf.md"))).isFile(), true)
}

/** 测试入口。 */
async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "minou-memory-"))
  try {
    testValidationAndFormatting()
    testMemoryDiffThreshold()
    await testStoreGuardsAndConcurrency(root)
    await testLocksAndCrossProcessRecovery(root)
    await testArchiving(root)
    await testMalformedIndexSafety(root)
    console.log("memory.test.ts: YAML校验、30% Diff、200上限、双层并发锁与后台归档通过")
  } finally {
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep))
    await rm(root, { recursive: true, force: true })
  }
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
