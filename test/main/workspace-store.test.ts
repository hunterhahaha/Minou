/** V1 工作区数据库的 UUID Project 与 default 读写测试。 */

import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { createFileSessionEventLog, initializeSessionRuntimeDatabase } from "../../runtime/session/src/event-log.ts"
import { initializeSessionMetaDatabase } from "../../runtime/session/src/meta-store.ts"
import { isSessionArchived, updateSessionStatus } from "../../runtime/session/src/session-status.ts"

import {
  initializeWorkspaceDatabase, listProjectWorkspaces, readDefaultWorkspace, reconcileWorkspaceSessions,
  readProjectWorkspace, saveDefaultWorkspace, saveProjectWorkspace, insertProjectWorkspace,
} from "../../src/main/workspace-store.ts"

const FIRST_ID = "00000000-0000-4000-8000-000000000017"
const SECOND_ID = "00000000-0000-4000-8000-000000000018"

/** 验证初始化等待另一连接的写锁，超时后报错，释放后可重试。
 * @param path 已初始化的工作区数据库绝对路径。
 */
function assertInitializationWaitsForWriteLock(path: string): void {
  const writer = new DatabaseSync(path)
  try {
    writer.exec("BEGIN IMMEDIATE")
    const startedAt = performance.now()
    assert.throws(() => initializeWorkspaceDatabase(path), /无法初始化工作区数据库/)
    assert.ok(performance.now() - startedAt >= 1_900, "初始化应等待写锁，而不是立即失败")
  } finally {
    writer.close()
  }
  initializeWorkspaceDatabase(path)
}

async function main(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "minou-workspace-store-"))
  try {
    const path = join(directory, "workspace.sqlite")
    initializeWorkspaceDatabase(path)
    assertInitializationWaitsForWriteLock(path)
    assert.deepEqual(readDefaultWorkspace(path), { version: 1, sessions: [] })
    assert.deepEqual(listProjectWorkspaces(path), [])
    assert.throws(() => readProjectWorkspace(path, FIRST_ID), /项目损坏/)

    const session = {
      id: "session-1", name: "新对话", createdAt: "2026-09-24T00:00:00Z",
      updatedAt: "2026-09-24T00:00:00Z",
    }
    const first = {
      version: 1 as const, id: FIRST_ID, name: "First", updatedAt: "2026-09-24T01:00:00Z",
      directories: ["G:\\code\\Minou"], sessions: [session],
    }
    const second = {
      version: 1 as const, id: SECOND_ID, name: "Second", updatedAt: "2026-09-24T02:00:00Z",
      directories: [], sessions: [],
    }
    saveProjectWorkspace(path, first)
    saveProjectWorkspace(path, second)
    assert.throws(() => insertProjectWorkspace(path, { ...first, name: "Conflict" }), /工作区数据库操作失败/)
    assert.equal(readProjectWorkspace(path, FIRST_ID).name, "First")
    saveDefaultWorkspace(path, { version: 1, sessions: [session] })
    assert.deepEqual(readProjectWorkspace(path, FIRST_ID), first)
    assert.deepEqual(readDefaultWorkspace(path), { version: 1, sessions: [session] })
    assert.deepEqual(listProjectWorkspaces(path), [second, first])

    const renamed = { ...first, name: "Renamed", updatedAt: "2026-09-24T03:00:00Z" }
    saveProjectWorkspace(path, renamed)
    assert.deepEqual(listProjectWorkspaces(path), [renamed, second])
    saveProjectWorkspace(path, {
      ...renamed, updatedAt: "2026-09-24T11:00:00+08:00",
      sessions: [{ ...session, createdAt: "2026-09-24T08:00:00+08:00",
        updatedAt: "2026-09-24T08:00:00+08:00" }],
    })
    const utc = readProjectWorkspace(path, FIRST_ID)
    assert.equal(utc.updatedAt, "2026-09-24T03:00:00.000Z")
    assert.equal(utc.sessions[0].createdAt, "2026-09-24T00:00:00.000Z")
    assert.equal(utc.sessions[0].updatedAt, "2026-09-24T00:00:00.000Z")
    assert.throws(() => saveProjectWorkspace(path, { ...first, updatedAt: "2026-09-24T01:00:00" }), /带时区/)
    saveDefaultWorkspace(path, { version: 1, sessions: [{
      ...session, createdAt: "2026-09-24T08:00:00+08:00", updatedAt: "2026-09-24T08:00:00+08:00",
    }] })
    assert.equal(readDefaultWorkspace(path).sessions[0].createdAt, "2026-09-24T00:00:00.000Z")
    assert.throws(() => saveProjectWorkspace(path, { ...first, id: "default" }), /不能是 default/)
    assert.throws(() => saveProjectWorkspace(path, { ...first, id: "17" }), /projectId 无效/)
    assert.throws(() => readProjectWorkspace(path, "../other"), /projectId 无效/)

    const runtimePath = join(directory, "session-runtime.sqlite")
    const metaPath = join(directory, "meta.sqlite")
    await initializeSessionRuntimeDatabase(runtimePath)
    initializeSessionMetaDatabase(metaPath)
    const projectRoot = join(directory, "sessions", SECOND_ID)
    const model = { providerId: "p", modelId: "m", name: "Test", protocol: "responses", reasoningLevel: "medium" } as const
    const seed = async (sessionId: string, folder: string) => {
      await mkdir(folder, { recursive: true })
      const log = createFileSessionEventLog({ projectGroupId: SECOND_ID, sessionId, sessionDirectory: folder })
      await log.appendTurnStartAndUserMessage([
        { type: "turn/start", turn: 1, model },
        { type: "user/message", turn: 1, message: { role: "user", id: "first", content: [{ type: "text", text: "test" }] } },
      ])
      return log
    }
    await seed("chat", join(projectRoot, "chat"))
    await seed("router", join(projectRoot, "router"))
    await seed("member", join(projectRoot, "router", "members", "member_A"))
    const badPath = join(projectRoot, "broken")
    const bad = await seed("broken", badPath)
    await writeFile(join(badPath, "events.jsonl"), "{\n")
    await reconcileWorkspaceSessions({ rootDir: directory, workspaceDatabasePath: path, metaDatabasePath: metaPath }, SECOND_ID)
    assert.deepEqual(readProjectWorkspace(path, SECOND_ID).sessions.map(({ id }) => id).sort(), ["chat", "router"])
    await assert.rejects(bad.readEvents(), /events\.jsonl:1/)
    updateSessionStatus(runtimePath, SECOND_ID, "chat", "archived")
    assert.equal(isSessionArchived(runtimePath, SECOND_ID, "chat"), true)
    updateSessionStatus(runtimePath, SECOND_ID, "chat", "normal")
    assert.equal(isSessionArchived(runtimePath, SECOND_ID, "chat"), false)

    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const columns = db.prepare("PRAGMA table_info(workspace_groups)").all() as Array<{ name: string }>
      assert.equal(columns.some((column) => column.name === "project_id"), false)
      assert.ok(columns.some((column) => column.name === "group_id"))
    } finally {
      db.close()
    }
  } finally {
    assert.ok(resolve(directory).startsWith(`${resolve(tmpdir())}${sep}`))
    await rm(directory, { recursive: true, force: true })
  }
  console.log("workspace-store.test.ts: UUID Project 工作区断言通过")
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
