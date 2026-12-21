/** 桌面会话归档状态，与 Team 身份共用运行期数据库。 */
import type { DatabaseSync } from "node:sqlite"
import { sessionTransaction, withSessionDatabase } from "./message-queue.ts"

/** 独立于 Team 运行状态的对话状态。 */
export type SessionStatus = "normal" | "archived"

/** 桌面事件库中的会话状态表。 */
export const SESSION_STATUS_SCHEMA = `CREATE TABLE IF NOT EXISTS session_status (
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'normal' CHECK(status IN ('normal', 'archived')),
  PRIMARY KEY (project_id, session_id)
) STRICT;`

/**
 * 注册新会话的默认正常状态，已存在的记录保留当前状态。
 * @param db 创建会话时使用的事务连接。
 * @param projectId 所属项目。
 * @param sessionId 会话身份。
 * @throws Error 数据库写入失败时由调用方的事务回滚。
 */
export function registerSessionStatus(db: DatabaseSync, projectId: string, sessionId: string): void {
  db.prepare("INSERT INTO session_status (project_id, session_id) VALUES (?, ?) ON CONFLICT DO NOTHING")
    .run(projectId, sessionId)
}

/** Records a default status. @param path Runtime database. @param projectId Project. @param sessionId Session. */
export function ensureSessionStatus(path: string, projectId: string, sessionId: string): void {
  withSessionDatabase(path, (db) => registerSessionStatus(db, projectId, sessionId), 2000)
}

/**
 * 查询指定会话是否已归档。
 * @param path 桌面事件数据库路径。
 * @param projectId 所属项目。
 * @param sessionId 会话身份。
 * @returns 已记录为归档时返回 true。
 * @throws Error 数据库不可读取时抛出。
 */
export function isSessionArchived(path: string, projectId: string, sessionId: string): boolean {
  return withSessionDatabase(path, (db) => db.prepare(
    "SELECT 1 FROM session_status WHERE project_id = ? AND session_id = ? AND status = 'archived'",
  ).get(projectId, sessionId) !== undefined)
}

/**
 * 查询当前归档的普通对话和 Router，供工作区与设置页使用。
 * @param path 桌面事件数据库路径。
 * @returns 以项目身份为键的归档会话 ID 集合。
 * @throws Error 数据库不可读取时抛出。
 */
export function listArchivedSessionIds(path: string): Map<string, Set<string>> {
  return withSessionDatabase(path, (db) => {
    const result = new Map<string, Set<string>>()
    const rows = db.prepare(`SELECT s.project_id, s.session_id FROM session_status s
      WHERE s.status = 'archived' AND NOT EXISTS (
        SELECT 1 FROM team_members m WHERE m.project_id = s.project_id AND m.session_id = s.session_id
      )`).all() as { project_id: string; session_id: string }[]
    for (const row of rows) {
      const ids = result.get(row.project_id) ?? new Set<string>()
      ids.add(row.session_id)
      result.set(row.project_id, ids)
    }
    return result
  })
}

/**
 * 原子更新普通会话或 Router 及其全部成员的归档状态。
 * @param path 桌面事件数据库路径。
 * @param projectId 所属项目。
 * @param sessionId 普通对话或 Router 身份。
 * @param status 目标状态。
 * @throws Error 目标为成员、状态记录缺失、归档时团队仍在运行或写入失败时回滚。
 */
export function updateSessionStatus(path: string, projectId: string, sessionId: string, status: SessionStatus): void {
  withSessionDatabase(path, (db) => sessionTransaction(db, () => {
    if (db.prepare("SELECT 1 FROM team_members WHERE project_id = ? AND session_id = ?").get(projectId, sessionId)) {
      throw new Error("请通过所属 Router 操作成员会话")
    }
    const router = db.prepare("SELECT workspace_id, status FROM team_workspaces WHERE project_id = ? AND router_id = ?")
      .get(projectId, sessionId) as { workspace_id: string; status: string } | undefined
    const members = router ? db.prepare("SELECT session_id, status FROM team_members WHERE workspace_id = ?")
      .all(router.workspace_id) as { session_id: string; status: string }[] : []
    if (status === "archived" && (router?.status === "running" || members.some((member) => member.status === "running"))) {
      throw new Error("团队仍有会话正在运行")
    }
    const update = db.prepare("UPDATE session_status SET status = ? WHERE project_id = ? AND session_id = ?")
    for (const id of [sessionId, ...members.map((member) => member.session_id)]) {
      if (update.run(status, projectId, id).changes !== 1) throw new Error("会话状态记录不存在")
    }
  }))
}
