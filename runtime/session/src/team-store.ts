/** Team 身份、Issue 和未读存放在桌面运行期 SQLite。 */
import { registerSessionStatus } from "./session-status.ts"
import { isTeamMemberName, requireTeamConsoleEventsQuery } from "./team-issue-types.ts"
import { randomUUID } from "node:crypto"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { requireProjectId } from "./project-id.ts"
import type { DatabaseSync } from "node:sqlite"
import type { ModelRef } from "../../model/src/types.ts"
import { sessionTransaction, withSessionDatabase } from "./message-queue.ts"
import type { ProjectId } from "./project-id.ts"
import type { SandboxMode } from "./session-state.ts"
import type {
  TeamConsoleSnapshot, TeamConsoleEventsQuery, TeamConsoleEventPage, TeamEventRecord, TeamEventPayload, TeamSessionStartTrigger,
  CreateIssueResultInput, IssuePage, IssuePreview, IssueWriteResult, ListedIssue, ListIssueFilters, ManageTaskInput,
  PublishIssueInput, ReadIssueResult, TaskPriority, TaskStatus, TeamIdentity, TeamInterruption, TeamIssue, TeamMemberInput,
  TeamMemberSettings, TeamMemberSummary, TeamStatus, TeamStatusChange, TeamStoreErrorCode, UnreadIssue,
} from "./team-issue-types.ts"

export type * from "./team-issue-types.ts"

/**
 * Resolves Router and member artifacts under the owning Router directory.
 * @param sessionsDirectory Desktop sessions root.
 * @param identity Persisted Team identity.
 * @returns Absolute directory assigned to the session.
 */
export function teamSessionDirectory(sessionsDirectory: string, identity: TeamIdentity): string {
  requireProjectId(identity.projectId)
  const routerId = identity.routerId
  if (!routerId.trim() || routerId.endsWith(".") || routerId !== routerId.trim() ||
      /[\\/:*?"<>|\u0000-\u001f\u007f]/u.test(routerId)) throw new Error("Invalid Team Router directory ID")
  const router = resolve(sessionsDirectory, identity.projectId, routerId)
  if (identity.role === "router") return router
  if (!isTeamMemberName(identity.name) || identity.name !== identity.name.trim()) throw new Error("Invalid Team member directory name")
  const parent = resolve(router, "members")
  const child = resolve(parent, "member_" + identity.name)
  const fromParent = relative(parent, child)
  if (!fromParent || fromParent === ".." || fromParent.startsWith(".." + sep) || isAbsolute(fromParent)) {
    throw new Error("Team member directory escaped its Router")
  }
  return child
}

/** 新库的 Team Workspace、成员、Issue 及接收人未读表。 */
export const TEAM_SCHEMA = `
CREATE TABLE IF NOT EXISTS team_workspaces (
  workspace_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  router_id TEXT NOT NULL,
  sandbox_mode TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('idle', 'running', 'interrupted')),
  interruption_reason TEXT,
  interrupted_at INTEGER,
  interrupted_turn INTEGER,
  UNIQUE(project_id, router_id)
) STRICT;
CREATE TABLE IF NOT EXISTS team_members (
  session_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES team_workspaces(workspace_id),
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  identity_prompt TEXT NOT NULL,
  initial_model TEXT NOT NULL,
  sandbox_mode TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('idle', 'running', 'closed', 'interrupted')),
  interruption_reason TEXT,
  interrupted_at INTEGER,
  interrupted_turn INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS team_members_workspace ON team_members(workspace_id, status);
CREATE TABLE IF NOT EXISTS team_member_names (
  workspace_id TEXT NOT NULL REFERENCES team_workspaces(workspace_id),
  name TEXT NOT NULL COLLATE NOCASE CHECK(name <> 'Router'),
  session_id TEXT NOT NULL REFERENCES team_members(session_id) DEFERRABLE INITIALLY DEFERRED,
  PRIMARY KEY(workspace_id, name)
) STRICT;
CREATE TABLE IF NOT EXISTS team_issues (
  workspace_id TEXT NOT NULL REFERENCES team_workspaces(workspace_id),
  issue_id INTEGER NOT NULL CHECK(issue_id BETWEEN 0 AND 9007199254740991),
  type TEXT NOT NULL CHECK(type IN ('task', 'notification', 'submission', 'rejection', 'acceptance')),
  author_id TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  assignee_id TEXT REFERENCES team_members(session_id),
  task_status TEXT CHECK(task_status IN ('todo', 'in_progress', 'pending_review', 'closed')),
  priority TEXT CHECK(priority IN ('low', 'normal', 'high')),
  updated_at INTEGER,
  rejection_count INTEGER CHECK(rejection_count BETWEEN 0 AND 2),
  mentions TEXT,
  recipient_id TEXT,
  task_id INTEGER,
  submission_id INTEGER,
  PRIMARY KEY(workspace_id, issue_id),
  FOREIGN KEY(workspace_id, task_id) REFERENCES team_issues(workspace_id, issue_id),
  FOREIGN KEY(workspace_id, submission_id) REFERENCES team_issues(workspace_id, issue_id),
  CHECK(type <> 'task' OR (
    task_status IS NOT NULL AND priority IS NOT NULL AND updated_at IS NOT NULL AND rejection_count IS NOT NULL
    AND (task_status NOT IN ('in_progress', 'pending_review') OR assignee_id IS NOT NULL)
    AND (task_status <> 'pending_review' OR submission_id IS NOT NULL)
  )),
  CHECK(type <> 'notification' OR (mentions IS NOT NULL AND json_type(mentions) = 'array')),
  CHECK(type IN ('task', 'notification') OR (recipient_id IS NOT NULL AND task_id IS NOT NULL)),
  CHECK(type NOT IN ('rejection', 'acceptance') OR submission_id IS NOT NULL)
) STRICT;
CREATE INDEX IF NOT EXISTS team_issues_chronology ON team_issues(workspace_id, created_at, issue_id);
CREATE TABLE IF NOT EXISTS team_issue_unread (
  workspace_id TEXT NOT NULL,
  recipient_id TEXT NOT NULL,
  issue_id INTEGER NOT NULL,
  mentioned INTEGER NOT NULL CHECK(mentioned IN (0, 1)),
  enqueued_at INTEGER NOT NULL,
  delivery_id TEXT NOT NULL,
  PRIMARY KEY(workspace_id, recipient_id, issue_id),
  FOREIGN KEY(workspace_id, issue_id) REFERENCES team_issues(workspace_id, issue_id)
) STRICT;
CREATE INDEX IF NOT EXISTS team_issue_unread_fifo ON team_issue_unread(workspace_id, recipient_id, enqueued_at, issue_id);
CREATE TABLE IF NOT EXISTS team_events(
  workspace_id TEXT NOT NULL REFERENCES team_workspaces(workspace_id),
  seq INTEGER NOT NULL CHECK(seq BETWEEN 1 AND 9007199254740991),
  created_at INTEGER NOT NULL,
  type TEXT NOT NULL CHECK(type IN (
    'member_created',
    'member_closed',
    'task_created',
    'notification_created',
    'submission_created',
    'review_accepted',
    'review_rejected',
    'task_status_changed',
    'task_reassigned',
    'session_started',
    'session_idle',
    'session_interrupted',
    'session_recovered'
  )),
  actor_id TEXT,
  target_id TEXT,
  issue_id INTEGER,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json) AND json_type(payload_json) = 'object'),
  PRIMARY KEY(workspace_id, seq),
  FOREIGN KEY(workspace_id, issue_id) REFERENCES team_issues(workspace_id, issue_id)
) STRICT;

CREATE INDEX IF NOT EXISTS team_events_by_issue
  ON team_events(workspace_id, issue_id, seq) WHERE issue_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS team_events_by_actor
  ON team_events(workspace_id, actor_id, seq) WHERE actor_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS team_events_by_target
  ON team_events(workspace_id, target_id, seq) WHERE target_id IS NOT NULL;`

/** 用于列表和提示词查找的 Router 保留名。 */
const ROUTER_NAME = "Router"
const PAGE_SIZE = 20
const UNREAD_LIMIT = 10
const TASK_STATUSES = ["todo", "in_progress", "pending_review", "closed"] as const
const PRIORITIES = ["low", "normal", "high"] as const
const ISSUE_READ_ACCESS = "(i.type IN ('task', 'notification') OR i.author_id = ? OR i.recipient_id = ?)"
const UNREAD_JOIN = `FROM team_issue_unread u JOIN team_issues i
  ON i.workspace_id = u.workspace_id AND i.issue_id = u.issue_id
  WHERE u.workspace_id = ? AND u.recipient_id = ? AND ${ISSUE_READ_ACCESS}`

/** 供存储读写共享的 Router 和成员身份查询。 */
const TEAM_IDENTITIES = `
  SELECT project_id, router_id AS session_id, router_id, workspace_id, sandbox_mode,
    'router' AS role,
    status, interruption_reason, interrupted_at, interrupted_turn FROM team_workspaces
  UNION ALL
  SELECT w.project_id, m.session_id, w.router_id, m.workspace_id, m.sandbox_mode,
    'member' AS role,
    m.status, m.interruption_reason, m.interrupted_at, m.interrupted_turn
  FROM team_members m JOIN team_workspaces w ON w.workspace_id = m.workspace_id AND w.project_id = m.project_id`

/** 统一身份查询的内部行，保留持续运行与中断字段。 */
interface IdentityRow {
  project_id: ProjectId
  session_id: string
  router_id: string
  workspace_id: string
  sandbox_mode: SandboxMode
  role: TeamIdentity["role"]
  status: TeamStatus
  interruption_reason: string | null
  interrupted_at: number | null
  interrupted_turn: number | null
}

/** 只用于成员 Runtime 初始化的持久信息。 */
interface MemberRuntimeRow {
  name: string
  initial_model: string
  identity_prompt: string
}

/** 名称解析与成员列表共用的持久成员字段。 */
interface MemberRow {
  session_id: string
  name: string
  description: string
  status: TeamStatus
}

/** SQLite 行使用通用列，各类型的必填字段由建表约束保证。 */
type IssueRow = {
  workspace_id: string
  issue_id: number
  author_id: string
  title: string
  content: string
  created_at: number
} & (
  | { type: "task"; assignee_id: string | null; task_status: TaskStatus; priority: TaskPriority;
      updated_at: number; rejection_count: 0 | 1 | 2; submission_id: number | null }
  | { type: "notification"; mentions: string }
  | { type: "submission"; task_id: number; recipient_id: string }
  | { type: "rejection" | "acceptance"; task_id: number; recipient_id: string; submission_id: number }
)

/** 可区分权限、参数、资源与状态冲突的协作业务错误。 */
export class TeamStoreError extends Error {
  /** 供工具宿主区分的稳定错误类别。 */
  readonly code: TeamStoreErrorCode

  /**
   * 构造带业务类别的可读错误。
   * @param code 失败类别。
   * @param message 对应的失败原因。
   */
  constructor(code: TeamStoreErrorCode, message: string) {
    super(message)
    this.name = "TeamStoreError"
    this.code = code
  }
}

/**
 * 在首轮事件事务中保存 Router 的协作身份与运行状态。
 * @param db 已开始事务的共享事件数据库连接。
 * @param identity 待注册的 Router 与唯一 Workspace。
 * @param status 默认记录首轮已取得运行资格，测试或空闲初始化可显式传 idle。
 * @throws TeamStoreError 身份无效时抛出；冲突或数据库故障由 SQLite 抛出。
 */
export function insertTeamWorkspace(db: DatabaseSync, identity: TeamIdentity, status: "idle" | "running" = "running"): void {
  if (!db.isTransaction) throw new TeamStoreError("invalid_argument", "注册 Team Router 需要已开始的首轮事件事务")
  if (identity.role !== "router" || identity.sessionId !== identity.routerId ||
      !identity.projectId || !identity.sessionId || !identity.workspaceId) {
    throw new TeamStoreError("forbidden", "无效的 Team Router 身份")
  }
  if (findIdentity(db, identity.projectId, identity.sessionId)) {
    throw new TeamStoreError("conflict", "该会话已有 Team 身份")
  }
  db.prepare(`INSERT INTO team_workspaces (workspace_id, project_id, router_id, sandbox_mode, status)
    VALUES (?, ?, ?, ?, ?)`).run(identity.workspaceId, identity.projectId, identity.routerId, identity.sandboxMode, status)
  registerSessionStatus(db, identity.projectId, identity.sessionId)
  if (status === "running") appendEvent(db, identity.workspaceId, Date.now(), { type: "session_started", role: "router", trigger: "user" }, null, identity.sessionId)
}

/** 所有 Team 会话共享的持久化入口。 */
export class TeamStore {
  private readonly path: string
  private readonly now: () => number

  /**
   * 绑定现有桌面会话事件数据库。
   * @param path 已初始化的共享事件数据库。
   * @param now 返回毫秒时间戳的时钟。
   */
  constructor(path: string, now: () => number = Date.now) {
    this.path = path
    this.now = now
  }

  /**
   * 从持久化记录识别 Router 或 member，包括已关闭成员。
   * @param projectId 可信 Project。
   * @param sessionId 宿主所确定的会话 ID。
   * @returns 持久 Team 身份；普通会话返回 undefined。
   * @throws Error 数据库访问或成员运行设置解析失败。
   */
  identity(projectId: ProjectId, sessionId: string): TeamIdentity | undefined {
    return withSessionDatabase(this.path, (db) => {
      const row = findIdentity(db, projectId, sessionId)
      if (!row) return undefined
      const member = row.role === "member" ? db.prepare(`SELECT name, initial_model, identity_prompt FROM team_members
        WHERE workspace_id = ? AND session_id = ?`).get(row.workspace_id, row.session_id) as unknown as MemberRuntimeRow : undefined
      return toIdentity(row, member)
    })
  }

  /**
   * 枚举宿主调度和恢复可识别的 Router 与 member。
   * @returns 各 Workspace 的持久身份，包含已关闭成员。
   * @throws Error 数据库访问或成员运行设置解析失败。
   */
  identities(): TeamIdentity[] {
    return withSessionDatabase(this.path, (db) => {
      const rows = db.prepare(`SELECT i.*, m.name, m.initial_model, m.identity_prompt FROM (${TEAM_IDENTITIES}) i
        LEFT JOIN team_members m ON i.role = 'member' AND m.workspace_id = i.workspace_id AND m.session_id = i.session_id`)
        .all() as unknown as (IdentityRow & MemberRuntimeRow)[]
      return rows.map((row) => toIdentity(row, row.role === "member" ? row : undefined))
    })
  }

  /**
   * 读取已认证 Team 会话当前状态。
   * @param identity 可信会话身份。
   * @returns 当前持久调度状态。
   * @throws TeamStoreError 身份不存在或不一致时抛出。
   */
  status(identity: TeamIdentity): TeamStatus {
    return withSessionDatabase(this.path, (db) => requireIdentity(db, identity).status)
  }

  /**
   * 读取当前保存的中断原因、时间和可用的 Turn 编号。
   * @param identity 可信会话身份。
   * @returns 尚有持久中断诊断时返回诊断。
   * @throws TeamStoreError 身份不存在或不一致时抛出。
   */
  interruption(identity: TeamIdentity): TeamInterruption | undefined {
    return withSessionDatabase(this.path, (db) => {
      const row = requireIdentity(db, identity)
      if (row.interruption_reason === null || row.interrupted_at === null) return
      return { reason: row.interruption_reason, at: row.interrupted_at, ...(row.interrupted_turn === null ? {} : { turn: row.interrupted_turn }) }
    })
  }

  /**
   * 按期望状态取得运行资格、收尾、中断或完成恢复。
   * @param identity 可信会话身份。
   * @param expected 宿主开始本次操作时确认的状态。
   * @param change 合法目标状态和必要的中断诊断。
   * @param trigger 取得运行资格的来源。
   * @param recovery 最终恢复 CAS 的单调时钟截止时间及超时错误。
   * @returns 当前状态匹配且已提交时为 true。
   * @throws TeamStoreError 身份或状态转换无效时抛出。
   */
  transitionStatus(identity: TeamIdentity, expected: TeamStatus, change: TeamStatusChange,
    recovery?: { deadline: number; timeout: Error }, trigger: TeamSessionStartTrigger = "user"): boolean {
    return this.transaction((db) => {
      const row = requireIdentity(db, identity)
      if (row.status !== expected) return false
      if (change.status === "running" && db.prepare(
        "SELECT 1 FROM session_status WHERE project_id = ? AND session_id = ? AND status = 'archived'",
      ).get(identity.projectId, identity.sessionId)) return false
      const allowed = change.status === "running" ? expected === "idle"
        : change.status === "idle" ? expected === "running" || expected === "interrupted"
        : change.status === "interrupted" && (expected === "running" || expected === "idle")
      if (!allowed) throw new TeamStoreError("conflict", "不允许此 Team 会话状态转换")
      const reason = change.status === "interrupted" ? requireText(change.reason, "中断原因") : null
      const turn = change.status === "interrupted" ? change.turn ?? null : null
      if (turn !== null && (!Number.isSafeInteger(turn) || turn < 1)) {
        throw new TeamStoreError("invalid_argument", "中断 Turn 必须为正安全整数")
      }
      const [table, idColumn] = row.role === "router" ? ["team_workspaces", "router_id"] : ["team_members", "session_id"]
      if (recovery && performance.now() >= recovery.deadline) throw recovery.timeout
      const at = this.now()
      db.prepare(`UPDATE ${table} SET status = ?, interruption_reason = ?, interrupted_at = ?, interrupted_turn = ?
        WHERE workspace_id = ? AND ${idColumn} = ?`)
        .run(change.status, reason, reason === null ? null : at, turn, row.workspace_id, row.session_id)
      const role = row.role
      const payload: TeamEventPayload = change.status === "running" ? { type: "session_started", role, trigger }
        : reason !== null ? { type: "session_interrupted", role, reason, source: "runtime", ...(turn === null ? {} : { turn }) }
        : { type: expected === "interrupted" ? "session_recovered" : "session_idle", role }
      appendEvent(db, row.workspace_id, at, payload, null, row.session_id)
      return true
    }, recovery)
  }

  /**
   * Settles running Team sessions after reading their event logs.
   * @param readTurn Reads the last committed Turn, or null if the log cannot supply one.
   * @param reason Interruption reason saved with each session.
   * @returns Number of sessions transitioned.
   */
  async settleOnStartup(readTurn: (identity: TeamIdentity) => Promise<number | null>,
    reason = "应用在 Team 会话运行期间退出"): Promise<number> {
    requireText(reason, "中断原因")
    const running = this.identities().filter((identity) => this.status(identity) === "running")
    const results = await Promise.all(running.map(async (identity) => ({ identity, turn: await readTurn(identity) })))
    return this.transaction((db) => {
      const at = this.now()
      let updated = 0
      for (const { identity, turn } of results) {
        const table = identity.role === "router" ? "team_workspaces" : "team_members"
        const idColumn = identity.role === "router" ? "router_id" : "session_id"
        const result = db.prepare(`UPDATE ${table} SET status = 'interrupted', interruption_reason = ?,
          interrupted_at = ?, interrupted_turn = ? WHERE workspace_id = ? AND project_id = ?
          AND ${idColumn} = ? AND status = 'running'`).run(reason, at, turn, identity.workspaceId, identity.projectId, identity.sessionId)
        if (result.changes) appendEvent(db, identity.workspaceId, at, {
          type: "session_interrupted", role: identity.role, reason, source: "startup_settlement",
          ...(turn === null ? {} : { turn }),
        }, null, identity.sessionId)
        updated += Number(result.changes)
      }
      return updated
    })
  }

  /**
   * Removes a Router whose log was confirmed absent by the host and which has no dependants.
   * @param identity Router identity from the same store.
   * @returns Whether the identity and status were removed.
   */
  deleteOrphanWorkspace(identity: TeamIdentity): boolean {
    if (identity.role !== "router") return false
    return this.transaction((db) => {
      const removed = db.prepare(`DELETE FROM team_workspaces WHERE workspace_id = ? AND project_id = ? AND router_id = ?
        AND status IN ('idle', 'running')
        AND NOT EXISTS (SELECT 1 FROM team_members WHERE workspace_id = team_workspaces.workspace_id)
        AND NOT EXISTS (SELECT 1 FROM team_issues WHERE workspace_id = team_workspaces.workspace_id)
        AND NOT EXISTS (SELECT 1 FROM team_events WHERE workspace_id = team_workspaces.workspace_id)`)
        .run(identity.workspaceId, identity.projectId, identity.sessionId)
      if (!removed.changes) return false
      db.prepare("DELETE FROM session_status WHERE project_id = ? AND session_id = ?").run(identity.projectId, identity.sessionId)
      return true
    })
  }

  /**
   * 原子创建一名空闲 member 并回填当前归属匹配的历史未读。
   * @param identity 创建者的可信 Router 身份。
   * @param input 名称、描述和已校验 token 预算的身份提示词。
   * @param settings 创建时从 Router 读取的有效设置。
   * @param db 可选的事件事务连接，由调用方与工具结果一同提交。
   * @returns 新成员的持久会话 ID。
   * @throws TeamStoreError 身份、名称或描述无效时抛出，数据库错误回滚全部写入。
   */
  createMember(identity: TeamIdentity, input: TeamMemberInput, settings: TeamMemberSettings, db?: DatabaseSync): string {
    return this.transaction((db) => {
      const router = requireIdentity(db, identity, "router")
      const name = requireText(input.name, "成员名称").trim()
      if (!isTeamMemberName(name)) throw new TeamStoreError("invalid_argument", "成员名称含保留名或非法目录字符")
      const description = requireText(input.description, "成员描述")
      if (Array.from(description).length > 50) throw new TeamStoreError("invalid_argument", "成员描述最多 50 个 Unicode 码点")
      if (typeof input.identityPrompt !== "string") throw new TeamStoreError("invalid_argument", "成员身份提示词必须为文本")
      const existingNames = db.prepare("SELECT name FROM team_member_names WHERE workspace_id = ?").all(router.workspace_id)
      const foldedName = name.toUpperCase()
      if (existingNames.some((row) => (row.name as string).toUpperCase() === foldedName)) {
        throw new TeamStoreError("conflict", `当前 Workspace 已存在名为「${name}」的成员`)
      }
      const id = randomUUID()
      if (findIdentity(db, router.project_id, id)) throw new TeamStoreError("conflict", "该会话已有 Team 身份")
      db.prepare("INSERT INTO team_member_names (workspace_id, name, session_id) VALUES (?, ?, ?)").run(router.workspace_id, name, id)
      db.prepare(`INSERT INTO team_members
        (session_id, project_id, workspace_id, name, description, identity_prompt, initial_model, sandbox_mode, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'idle')`).run(
        id, router.project_id, router.workspace_id, name, description, input.identityPrompt,
        JSON.stringify(settings.currentModel), settings.sandboxMode,
      )
      const backfilled = db.prepare(`INSERT INTO team_issue_unread (workspace_id, recipient_id, issue_id, mentioned, enqueued_at, delivery_id)
        SELECT i.workspace_id, ?, i.issue_id,
          CASE WHEN i.assignee_id = ? OR EXISTS (SELECT 1 FROM json_each(i.mentions) WHERE value = ?) THEN 1 ELSE 0 END, ?, lower(hex(randomblob(16)))
        FROM team_issues i WHERE i.workspace_id = ? AND (
          (i.type = 'task' AND (i.assignee_id IS NULL OR i.assignee_id = ?)) OR
          (i.type = 'notification' AND (json_array_length(i.mentions) = 0 OR EXISTS (SELECT 1 FROM json_each(i.mentions) WHERE value = ?)))
        )`).run(id, id, id, this.now(), router.workspace_id, id, id)
      registerSessionStatus(db, router.project_id, id)
      appendEvent(db, router.workspace_id, this.now(), {
        type: "member_created", name, description, backfilledUnreadCount: Number(backfilled.changes),
      }, router.session_id, id)
      return id
    }, undefined, db)
  }

  /**
   * 查询本 Workspace 的全部成员及调度状态。
   * @param identity Router 或 member 的可信身份。
   * @returns 按创建顺序排列的成员摘要，包括已关闭成员。
   * @throws TeamStoreError 调用身份不存在或不一致时抛出。
   */
  listMembers(identity: TeamIdentity): TeamMemberSummary[] {
    return this.transaction((db) => {
      const actor = requireIdentity(db, identity)
      const rows = db.prepare(`SELECT session_id, name, description, status FROM team_members
        WHERE workspace_id = ? ORDER BY rowid`).all(actor.workspace_id) as unknown as MemberRow[]
      return rows.map(toMemberSummary)
    })
  }

  /**
   * 关闭一名空闲或中断成员，保留其持久身份及未读。
   * @param identity 可信 Router 身份。
   * @param name 同 Workspace 内的成员名称。
   * @param db 可选的事件事务连接，由调用方与工具结果一同提交。
   * @returns 已关闭成员的宿主摘要。
   * @throws TeamStoreError 身份不足、成员不存在或状态不允许关闭。
   */
  closeMember(identity: TeamIdentity, name: string, db?: DatabaseSync): TeamMemberSummary {
    return this.transaction((db) => {
      const router = requireIdentity(db, identity, "router")
      const member = requireMember(db, router.workspace_id, name)
      if (member.status !== "idle" && member.status !== "interrupted") {
        throw new TeamStoreError("conflict", "只有空闲或异常中断的成员可以关闭")
      }
      db.prepare("UPDATE team_members SET status = 'closed' WHERE session_id = ?").run(member.session_id)
      appendEvent(db, router.workspace_id, this.now(), {
        type: "member_closed", name: member.name, previousStatus: member.status,
      }, router.session_id, member.session_id)
      return toMemberSummary({ ...member, status: "closed" })
    }, undefined, db)
  }

  /**
   * 查询经名称和状态筛选的公开 Issue 摘要。
   * @param identity 可信 Router 或 member。
   * @param filters 类型、发布者、关联人、状态、顺序和页偏移。
   * @returns 稳定排序的摘要页和过滤后的页数。
   * @throws TeamStoreError 身份、筛选参数或页偏移无效时抛出。
   */
  listIssues(identity: TeamIdentity, filters: ListIssueFilters = {}): IssuePage {
    return this.transaction((db) => {
      const actor = requireIdentity(db, identity)
      const { type, status, publisher, related, direction = "desc", offset = 0 } = filters
      if ((type !== undefined && type !== "task" && type !== "notification") ||
          (status !== undefined && (!TASK_STATUSES.includes(status) || type === "notification")) ||
          (direction !== "asc" && direction !== "desc") || !Number.isSafeInteger(offset) || offset < 0) {
        throw new TeamStoreError("invalid_argument", "Issue 列表类型、任务状态、排序或页偏移不正确")
      }
      const where = ["i.workspace_id = ?", "i.type IN ('task', 'notification')"]
      const args: (string | number)[] = [actor.workspace_id]
      if (type !== undefined) {
        where.push("i.type = ?")
        args.push(type)
      }
      if (status === undefined) where.push("(i.type <> 'task' OR i.task_status <> 'closed')")
      else {
        where.push("(i.type <> 'task' OR i.task_status = ?)")
        args.push(status)
      }
      if (publisher !== undefined) {
        where.push("i.author_id = ?")
        args.push(resolveTarget(db, actor, publisher))
      }
      if (related !== undefined) {
        const target = resolveTarget(db, actor, related)
        where.push(`(i.author_id = ? OR i.assignee_id = ? OR
          EXISTS (SELECT 1 FROM json_each(i.mentions) WHERE value = ?))`)
        args.push(target, target, target)
      }
      const condition = where.join(" AND ")
      const { total } = db.prepare(`SELECT count(*) AS total FROM team_issues i WHERE ${condition}`).get(...args) as { total: number }
      const totalPages = Math.ceil(total / PAGE_SIZE)
      if (offset >= Math.max(totalPages, 1)) throw new TeamStoreError("invalid_argument", "Issue 页偏移超过末页")
      if (totalPages === 0) return { issues: [], page: 0, totalPages: 0 }
      const order = direction === "asc" ? "ASC" : "DESC"
      const rows = db.prepare(`SELECT i.*, COALESCE(a.name, 'Router') AS author_name, m.name AS assignee_name
        FROM team_issues i LEFT JOIN team_members a ON a.workspace_id = i.workspace_id AND a.session_id = i.author_id
        LEFT JOIN team_members m ON m.workspace_id = i.workspace_id AND m.session_id = i.assignee_id
        WHERE ${condition} ORDER BY i.created_at ${order}, i.issue_id ${order} LIMIT ? OFFSET ?`)
        .all(...args, PAGE_SIZE, offset * PAGE_SIZE) as unknown as (Extract<IssueRow, { type: "task" | "notification" }> & {
          author_name: string; assignee_name: string | null
        })[]
      const issues: ListedIssue[] = rows.map((row) => {
        const base = { ...toPreview(row), createdAt: row.created_at, authorId: row.author_id, author: row.author_name }
        if (row.type === "task") return {
          ...base, type: row.type, status: row.task_status, priority: row.priority,
          assigneeId: row.assignee_id, assignee: row.assignee_name,
        }
        return { ...base, type: row.type, mentions: JSON.parse(row.mentions) as string[] }
      })
      return { issues, page: offset + 1, totalPages }
    })
  }

  /**
   * 在单一快照内按顺序读取一个或最多五个 Issue。
   * @param identity 可信 Router 或 member。
   * @param idOrIds 单个编号或请求顺序中的编号列表。
   * @returns 每个编号的完整可读记录或统一的缺失、不可读错误。
   * @throws TeamStoreError 身份或整批编号无效时抛出。
   */
  readIssues(identity: TeamIdentity, idOrIds: number | readonly number[]): ReadIssueResult[] {
    return this.transaction((db) => {
      const actor = requireIdentity(db, identity)
      const ids = typeof idOrIds === "number" ? [idOrIds] : idOrIds
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > 5) {
        throw new TeamStoreError("invalid_argument", "Issue 详情必须提供 1 至 5 个编号")
      }
      for (const id of ids) requireIssueId(id)
      const read = db.prepare(`SELECT i.* FROM team_issues i WHERE i.workspace_id = ? AND i.issue_id = ? AND ${ISSUE_READ_ACCESS}`)
      return ids.map((id): ReadIssueResult => {
        const row = read.get(actor.workspace_id, id, actor.session_id, actor.session_id) as unknown as IssueRow | undefined
        return row ? { id, issue: toIssue(row) } : { id, error: "Issue 不可读取" }
      })
    })
  }

  /**
   * 原子发布任务或普通通知并按目标生成未读项。
   * @param identity 可信发布人。
   * @param input 宿主已校验 token 预算的标题、正文及发布参数。
   * @param db 可选的事件事务连接，由调用方与工具结果一同提交。
   * @returns 新编号与需在事务提交后唤醒的定向接收人。
   * @throws TeamStoreError 身份、文本、类型或目标无效时抛出。
   */
  publishIssue(identity: TeamIdentity, input: PublishIssueInput, db?: DatabaseSync): IssueWriteResult {
    return this.transaction((db) => {
      const author = requireIdentity(db, identity)
      requireIssueWriter(author)
      const title = requireText(input.title, "Issue 标题")
      const content = requireText(input.content, "Issue 正文")
      const id = nextIssueId(db, author.workspace_id)
      const now = this.now()
      let directedRecipientIds: string[]
      let event: TeamEventPayload
      if (input.type === "task") {
        const assignee = input.assignee == null ? null : requireMember(db, author.workspace_id, input.assignee).session_id
        const priority = input.priority ?? "normal"
        if (!PRIORITIES.includes(priority)) throw new TeamStoreError("invalid_argument", "任务优先级无效")
        db.prepare(`INSERT INTO team_issues (workspace_id, issue_id, type, author_id, title, content, created_at,
          assignee_id, task_status, priority, updated_at, rejection_count) VALUES (?, ?, 'task', ?, ?, ?, ?, ?, 'todo', ?, ?, 0)`)
          .run(author.workspace_id, id, author.session_id, title, content, now, assignee, priority, now)
        directedRecipientIds = assignee === null ? [] : [assignee]
        event = { type: "task_created", title, assigneeId: assignee, priority, directedRecipientIds }
      } else if (input.type === "notification") {
        if (!Array.isArray(input.mentions)) throw new TeamStoreError("invalid_argument", "通知接收人必须为名称列表")
        directedRecipientIds = [...new Set(input.mentions.map((name) => resolveTarget(db, author, name)))]
        db.prepare(`INSERT INTO team_issues (workspace_id, issue_id, type, author_id, title, content, created_at, mentions)
          VALUES (?, ?, 'notification', ?, ?, ?, ?, ?)`)
          .run(author.workspace_id, id, author.session_id, title, content, now, JSON.stringify(directedRecipientIds))
        const broadcast = directedRecipientIds.length === 0
        const count = db.prepare("SELECT COUNT(*) AS n FROM team_members WHERE workspace_id = ? AND session_id <> ?")
        event = { type: "notification_created", title, mentionIds: directedRecipientIds, broadcast,
          deliveredCount: broadcast ? Number(count.get(author.workspace_id, author.session_id)?.n) : directedRecipientIds.length }
      } else throw new TeamStoreError("invalid_argument", "发布仅支持任务和普通通知")
      deliverIssue(db, author.workspace_id, id, now, directedRecipientIds, author.session_id)
      appendEvent(db, author.workspace_id, now, event, author.session_id, event.type === "task_created" ? event.assigneeId : null, id)
      return { id, directedRecipientIds }
    }, undefined, db)
  }

  /**
   * 由 member 开始或暂缓一项任务，原子认领无负责人任务。
   * @param identity 可信 member 身份。
   * @param taskId 任务编号。
   * @param status 合法的成员可请求状态。
   * @param db 可选的事件事务连接，由调用方与工具结果一同提交。
   * @returns 写入后的任务详情。
   * @throws TeamStoreError 当前身份、任务类型、归属或状态不允许操作时抛出。
   */
  updateTaskStatus(identity: TeamIdentity, taskId: number, status: "todo" | "in_progress", db?: DatabaseSync): Extract<TeamIssue, { type: "task" }> {
    return this.transaction((db) => {
      const member = requireIdentity(db, identity, "member")
      requireIssueWriter(member)
      const task = requireTask(db, member.workspace_id, taskId)
      if (status !== "in_progress" && status !== "todo") throw new TeamStoreError("invalid_argument", "成员只能开始或暂缓任务")
      if (task.task_status !== (status === "in_progress" ? "todo" : "in_progress")) {
        throw new TeamStoreError("conflict", `当前任务状态 ${task.task_status} 不允许该转换`)
      }
      if (task.assignee_id !== null && task.assignee_id !== member.session_id) {
        throw new TeamStoreError("forbidden", "当前任务已分配给其他成员")
      }
      const updated = { ...task, task_status: status, assignee_id: member.session_id, updated_at: this.now() }
      db.prepare(`UPDATE team_issues SET task_status = ?, assignee_id = ?, updated_at = ?
        WHERE workspace_id = ? AND issue_id = ?`).run(status, member.session_id, updated.updated_at, member.workspace_id, taskId)
      appendEvent(db, member.workspace_id, updated.updated_at, {
        type: "task_status_changed", fromStatus: task.task_status, toStatus: status, assigneeId: member.session_id,
      }, member.session_id, member.session_id, taskId)
      return toTask(updated)
    }, undefined, db)
  }

  /**
   * 创建交付、打回或通过记录，原子更新父任务及对应未读。
   * @param identity 可信负责人或任务作者身份。
   * @param input 结果类型、父任务、验收关联编号及通过 token 预算校验的文本。
   * @param db 可选的事件事务连接，由调用方与工具结果一同提交。
   * @returns 新结果编号和需在事务提交后唤醒的定向接收人。
   * @throws TeamStoreError 身份、类型、当前归属、提交或打回次数不满足约束时抛出。
   */
  createIssueResult(identity: TeamIdentity, input: CreateIssueResultInput, db?: DatabaseSync): IssueWriteResult {
    return this.transaction((db) => {
      const actor = requireIdentity(db, identity)
      requireIssueWriter(actor)
      const task = requireTask(db, actor.workspace_id, input.taskId)
      const title = requireText(input.title, "Issue 标题")
      const content = requireText(input.content, "Issue 正文")
      let status: TaskStatus
      let recipientId: string
      let reviewedId: number | null = null
      let rejectionCount: number = task.rejection_count
      if (input.type === "submission") {
        if (task.task_status !== "in_progress") throw new TeamStoreError("conflict", "只有处理中任务才能提交交付")
        if (actor.role !== "member" || task.assignee_id !== actor.session_id) {
          throw new TeamStoreError("forbidden", "只有当前任务负责人才能提交交付")
        }
        status = "pending_review"
        recipientId = task.author_id
      } else if (input.type === "rejection" || input.type === "acceptance") {
        if (task.author_id !== actor.session_id) throw new TeamStoreError("forbidden", "只有任务发布者才能验收")
        requireIssueId(input.submissionId)
        if (task.task_status !== "pending_review" || task.submission_id !== input.submissionId) {
          throw new TeamStoreError("conflict", "指定提交已失效或任务不处于待验证状态")
        }
        const submission = db.prepare("SELECT * FROM team_issues WHERE workspace_id = ? AND issue_id = ?")
          .get(actor.workspace_id, input.submissionId) as unknown as IssueRow | undefined
        if (submission?.type !== "submission" || submission.task_id !== task.issue_id ||
            submission.author_id !== task.assignee_id || submission.recipient_id !== actor.session_id) {
          throw new TeamStoreError("conflict", "指定提交与本次验收的任务或负责人不匹配")
        }
        if (input.type === "rejection") {
          if (rejectionCount === 2) throw new TeamStoreError("conflict", "打回次数达到上限，请向router反馈异常")
          rejectionCount++
        }
        status = input.type === "rejection" ? "in_progress" : "closed"
        recipientId = submission.author_id
        reviewedId = input.submissionId
      } else throw new TeamStoreError("invalid_argument", "交付和验收类型无效")
      const id = nextIssueId(db, actor.workspace_id)
      const now = this.now()
      db.prepare(`INSERT INTO team_issues (workspace_id, issue_id, type, author_id, title, content, created_at,
        task_id, recipient_id, submission_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(actor.workspace_id, id, input.type, actor.session_id, title, content, now, task.issue_id, recipientId, reviewedId)
      db.prepare(`UPDATE team_issues SET task_status = ?, updated_at = ?, rejection_count = ?, submission_id = ?
        WHERE workspace_id = ? AND issue_id = ?`).run(
        status, now, rejectionCount, input.type === "submission" ? id : task.submission_id, actor.workspace_id, task.issue_id,
      )
      const directedRecipientIds = [recipientId]
      deliverIssue(db, actor.workspace_id, id, now, directedRecipientIds)
      const result = { taskId: task.issue_id, title, recipientId }
      const event: TeamEventPayload = input.type === "submission" ? { type: "submission_created", ...result }
        : input.type === "acceptance" ? { type: "review_accepted", ...result, submissionId: input.submissionId }
        : { type: "review_rejected", ...result, submissionId: input.submissionId, rejectionCount: rejectionCount === 1 ? 1 : 2 }
      appendEvent(db, actor.workspace_id, now, event, actor.session_id, recipientId, id)
      return { id, directedRecipientIds }
    }, undefined, db)
  }

  /**
   * 由 Router 改派，或直接设置待办或关闭状态。
   * @param identity 可信 Router 身份。
   * @param taskId 父任务编号。
   * @param input 指定改派目标或设置状态。
   * @param db 可选的事件事务连接，由调用方与工具结果一同提交。
   * @returns 任务编号与需在事务提交后唤醒的定向接收人。
   * @throws TeamStoreError 角色、任务状态、当前负责人或新目标不满足规则时抛出。
   */
  manageTask(identity: TeamIdentity, taskId: number, input: ManageTaskInput, db?: DatabaseSync): IssueWriteResult {
    return this.transaction((db) => {
      const router = requireIdentity(db, identity, "router")
      const workspaceId = router.workspace_id
      const task = requireTask(db, workspaceId, taskId)
      if (task.task_status === "closed") throw new TeamStoreError("conflict", "已关闭任务不可变更")
      if (task.task_status === "in_progress") {
        const owner = db.prepare("SELECT status FROM team_members WHERE workspace_id = ? AND session_id = ?")
          .get(workspaceId, task.assignee_id) as { status: TeamStatus } | undefined
        if (owner?.status !== "closed" && owner?.status !== "interrupted") {
          throw new TeamStoreError("conflict", "处理中任务只在原负责人关闭或异常中断时可以管理")
        }
      }
      const now = this.now()
      let directedRecipientIds: string[] = []
      if (input.action === "reassign") {
        const assignee = input.assignee === null ? null : requireMember(db, workspaceId, input.assignee)
        if (assignee !== null && assignee.status !== "idle" && assignee.status !== "running") {
          throw new TeamStoreError("conflict", "新负责人必须为空闲或忙中的成员")
        }
        if (task.assignee_id === null) {
          db.prepare(`DELETE FROM team_issue_unread WHERE workspace_id = ? AND issue_id = ?
            AND recipient_id IN (SELECT session_id FROM team_members WHERE workspace_id = ?)`).run(workspaceId, taskId, workspaceId)
        } else {
          db.prepare("DELETE FROM team_issue_unread WHERE workspace_id = ? AND issue_id = ? AND recipient_id = ?")
            .run(workspaceId, taskId, task.assignee_id)
        }
        db.prepare(`UPDATE team_issues SET task_status = 'todo', assignee_id = ?, updated_at = ?, rejection_count = 0
          WHERE workspace_id = ? AND issue_id = ?`).run(assignee?.session_id ?? null, now, workspaceId, taskId)
        if (assignee) directedRecipientIds = [assignee.session_id]
        deliverIssue(db, workspaceId, taskId, now, directedRecipientIds, task.assignee_id)
        appendEvent(db, workspaceId, now, {
          type: "task_reassigned", fromAssigneeId: task.assignee_id, toAssigneeId: assignee?.session_id ?? null,
        }, router.session_id, assignee?.session_id ?? null, taskId)
      } else if (input.action === "set_status" && (input.status === "todo" || input.status === "closed")) {
        db.prepare(`UPDATE team_issues SET task_status = ?, updated_at = ?, rejection_count = ?
          WHERE workspace_id = ? AND issue_id = ?`).run(
          input.status, now, input.status === "todo" ? 0 : task.rejection_count, workspaceId, taskId,
        )
        appendEvent(db, workspaceId, now, {
          type: "task_status_changed", fromStatus: task.task_status, toStatus: input.status, assigneeId: task.assignee_id,
        }, router.session_id, task.assignee_id, taskId)
      } else throw new TeamStoreError("invalid_argument", "任务管理操作或目标状态无效")
      return { id: taskId, directedRecipientIds }
    }, undefined, db)
  }

  /**
   * 检查接收者是否有可读未读，保留关闭和中断状态的积压。
   * @param identity 可信目标会话身份。
   * @returns 是否有未读；调用方按会话状态决定调度。
   * @throws TeamStoreError 身份不存在或不一致时抛出。
   */
  hasUnread(identity: TeamIdentity): boolean {
    return this.transaction((db) => {
      const row = requireIdentity(db, identity)
      return db.prepare(`SELECT 1 ${UNREAD_JOIN} LIMIT 1`)
        .get(row.workspace_id, row.session_id, row.session_id, row.session_id) !== undefined
    })
  }

  /**
   * 读取仍有权限访问的未读摘要，供日志提交后精确确认。
   * @param identity 可信目标会话身份。
   * @param limit 本次剩余配额，从 0 到 10。
   * @returns 按入队时间和 Issue 编号排列的可读摘要。
   * @throws TeamStoreError 身份不符或限额无效时抛出。
   */
  peekUnread(identity: TeamIdentity, limit: number): UnreadIssue[] {
    return withSessionDatabase(this.path, (db) => {
      const row = requireIdentity(db, identity)
      if (!Number.isSafeInteger(limit) || limit < 0 || limit > UNREAD_LIMIT) {
        throw new TeamStoreError("invalid_argument", "未读消费限额须为 0 至 10 的整数")
      }
      if (row.status === "closed" || row.status === "interrupted") return []
      const items = db.prepare(`SELECT i.*, u.mentioned, u.delivery_id ${UNREAD_JOIN} ORDER BY u.enqueued_at, u.issue_id LIMIT ?`)
        .all(row.workspace_id, row.session_id, row.session_id, row.session_id, limit) as unknown as (IssueRow & { mentioned: number; delivery_id: string })[]
      return items.map((item) => {
        const base = { ...toPreview(item), mentioned: item.mentioned === 1, deliveryId: item.delivery_id }
        return item.type === "task"
          ? { ...base, type: item.type, priority: item.priority, assigneeId: item.assignee_id, status: item.task_status }
          : { ...base, type: item.type }
      })
    })
  }

  /**
   * Removes the exact unread deliveries consumed by this session.
   * @param identity Recipient identity.
   * @param items Deliveries that are already in the event log.
   */
  ackUnread(identity: TeamIdentity, items: readonly Pick<UnreadIssue, "id" | "deliveryId">[]): void {
    if (!items.length) return
    this.transaction((db) => {
      const row = requireIdentity(db, identity)
      const remove = db.prepare(`DELETE FROM team_issue_unread
        WHERE workspace_id = ? AND recipient_id = ? AND issue_id = ? AND delivery_id = ?`)
      for (const item of items) remove.run(row.workspace_id, row.session_id, item.id, item.deliveryId)
    })
  }

  /**
   * Reads the current Workspace projection without consuming unread deliveries.
   * @param identity Trusted Router identity.
   * @param pollingInterval Current host configuration in seconds.
   * @returns Workspace snapshot with at most five events.
   * @throws TeamStoreError If the Router identity is invalid.
   */
  getConsoleSnapshot(identity: TeamIdentity, pollingInterval = 60): TeamConsoleSnapshot {
    return this.transaction((db) => {
      const router = requireIdentity(db, identity, "router")
      const workspaceId = router.workspace_id
      const members = db.prepare(`SELECT m.*,
        (SELECT COUNT(*) FROM team_issue_unread u WHERE u.workspace_id = m.workspace_id AND u.recipient_id = m.session_id) AS unread
        FROM team_members m WHERE m.workspace_id = ? ORDER BY m.name COLLATE NOCASE`).all(workspaceId) as unknown as
        (IdentityRow & MemberRow & MemberRuntimeRow & { unread: number })[]
      const names = new Map(members.map((member) => [member.session_id, member.name]))
      names.set(router.router_id, ROUTER_NAME)
      const inProgress = new Map<string, number[]>()
      const issues = (db.prepare("SELECT * FROM team_issues WHERE workspace_id = ? ORDER BY issue_id DESC")
        .all(workspaceId) as unknown as IssueRow[]).map((row) => {
        const issue = toIssue(row)
        const base = { ...issue, authorName: names.get(issue.authorId) ?? issue.authorId }
        if (issue.type === "task") {
          if (issue.status === "in_progress" && issue.assigneeId) {
            const ids = inProgress.get(issue.assigneeId) ?? []
            ids.push(issue.id)
            inProgress.set(issue.assigneeId, ids)
          }
          return { ...base, assigneeName: issue.assigneeId === null ? null : names.get(issue.assigneeId) ?? issue.assigneeId }
        }
        if (issue.type === "notification") return {
          ...base, mentionIds: issue.mentions, mentionNames: issue.mentions.map((id) => names.get(id) ?? id),
        }
        return { ...base, recipientName: names.get(issue.recipientId) ?? issue.recipientId }
      })
      const page = readConsoleEvents(db, router, { pageSize: 5 })
      return {
        workspaceId, projectId: router.project_id, routerId: router.router_id,
        routerStatus: router.status as TeamConsoleSnapshot["routerStatus"], routerSandboxMode: router.sandbox_mode,
        routerUnreadCount: Number(db.prepare(
          "SELECT COUNT(*) AS n FROM team_issue_unread WHERE workspace_id = ? AND recipient_id = ?",
        ).get(workspaceId, router.session_id)?.n),
        routerInterruption: consoleInterruption(router), pollingInterval,
        members: members.map((member) => ({
          ...toMemberSummary(member), identityPrompt: member.identity_prompt,
          initialModel: JSON.parse(member.initial_model) as ModelRef, sandboxMode: member.sandbox_mode,
          unreadCount: member.unread, inProgressTaskIds: inProgress.get(member.session_id) ?? [],
          interruption: consoleInterruption(member),
        })),
        issues, totalEventCount: page.totalCount, latestEventSeq: page.latestEventSeq, overviewEvents: page.events,
      }
    })
  }

  /**
   * Queries one server-filtered page for a trusted Router.
   * @param identity Trusted Router identity.
   * @param query Pagination and optional SQL filters.
   * @returns The page and the Workspace high-water sequence.
   * @throws Error If query parameters or the Router identity are invalid.
   */
  listConsoleEvents(identity: TeamIdentity, query?: TeamConsoleEventsQuery): TeamConsoleEventPage {
    const validated = requireTeamConsoleEventsQuery(query)
    return this.transaction((db) => readConsoleEvents(db, requireIdentity(db, identity, "router"), validated))
  }

  /**
   * @param identity Trusted Router or member identity.
   * @returns Latest committed Workspace sequence, or zero for an empty log.
   */
  latestConsoleEventSeq(identity: TeamIdentity): number {
    return withSessionDatabase(this.path, (db) => Number(db.prepare(
      "SELECT COALESCE(MAX(seq), 0) AS seq FROM team_events WHERE workspace_id = ?",
    ).get(requireIdentity(db, identity).workspace_id)?.seq))
  }

  /**
   * 以现有事务工具串行保存业务写入和读快照。
   * @param operation 使用本次打开的 SQLite 连接的同步命令。
   * @param recovery 最终恢复 CAS 的剩余锁等待预算和超时错误。
   * @param existingDb 已开启业务事务的连接，由调用方负责提交或回滚。
   * @returns 命令返回值；提供事务连接时，外层事务仍待提交。
   * @throws Error 命令或写入失败。使用外层事务时，由调用方回滚。
   */
  private transaction<T>(operation: (db: DatabaseSync) => T, recovery?: { deadline: number; timeout: Error }, existingDb?: DatabaseSync): T {
    if (existingDb) {
      if (!existingDb.isTransaction) throw new TeamStoreError("invalid_argument", "Team 写入需要已开始的业务事务")
      return operation(existingDb)
    }
    return withSessionDatabase(this.path, (db) => {
      if (!recovery) {
        db.exec("PRAGMA busy_timeout = 2000")
        return sessionTransaction(db, () => operation(db))
      }
      const { deadline, timeout } = recovery
      const remaining = deadline - performance.now()
      if (remaining <= 0) throw timeout
      db.exec("PRAGMA busy_timeout = " + Math.min(2000, Math.floor(remaining)))
      try {
        return sessionTransaction(db, () => {
          if (performance.now() >= deadline) throw timeout
          /** 取得写锁后禁止再次等待 SQLite 锁，失败由事务入口回滚。 */
          db.exec("PRAGMA busy_timeout = 0")
          const result = operation(db)
          if (performance.now() >= deadline) throw timeout
          return result
        })
      } catch (error) {
        /** SQLite 按整数毫秒等待，预算用尽时可能在期限前不足一毫秒返回。 */
        if (Math.floor(deadline - performance.now()) <= 0 && error instanceof Error &&
            "errcode" in error && error.errcode === 5) throw timeout
        throw error
      }
    })
  }
}

/**
 * 按外层 Project 和会话 ID 读取可信 Team 身份及状态。
 * @param db 当前事件数据库连接。
 * @param projectId 可信 Project。
 * @param sessionId 待查找会话。
 * @returns 持久身份行，普通会话不存在该行。
 */
function findIdentity(db: DatabaseSync, projectId: ProjectId, sessionId: string): IdentityRow | undefined {
  return db.prepare(`SELECT * FROM (${TEAM_IDENTITIES}) WHERE project_id = ? AND session_id = ?`)
    .get(projectId, sessionId) as unknown as IdentityRow | undefined
}

/**
 * 在当前连接校验会话的持久角色与 Workspace。
 * @param db 当前命令使用的事件数据库连接。
 * @param identity 由宿主传入的会话身份。
 * @param role 命令要求的角色，省略时允许两类会话。
 * @returns 经数据库确认的身份与状态。
 * @throws TeamStoreError 会话所属范围或角色不一致时抛出。
 */
function requireIdentity(db: DatabaseSync, identity: TeamIdentity, role?: TeamIdentity["role"]): IdentityRow {
  const row = findIdentity(db, identity.projectId, identity.sessionId)
  if (!row || row.workspace_id !== identity.workspaceId || row.router_id !== identity.routerId ||
      row.role !== identity.role || (role !== undefined && role !== row.role)) {
    throw new TeamStoreError("forbidden", "Team 会话身份或角色与当前 Workspace 不匹配")
  }
  return row
}

/**
 * 从可信行构建宿主可用的身份。
 * @param row 当前数据库中的会话行。
 * @param member 读取成员身份时取得的运行元数据。
 * @returns Router 或携带持久提示词和继承模型的 member 身份。
 * @throws Error 持久模型设置无法解析。
 */
function toIdentity(row: IdentityRow, member?: MemberRuntimeRow): TeamIdentity {
  const identity: TeamIdentity = {
    projectId: row.project_id, sessionId: row.session_id, workspaceId: row.workspace_id,
    routerId: row.router_id, role: row.role, sandboxMode: row.sandbox_mode,
  }
  if (member) {
    identity.name = member.name
    identity.identityPrompt = member.identity_prompt
    identity.initialModel = JSON.parse(member.initial_model) as ModelRef
  }
  return identity
}

/**
 * 按当前 Workspace 的精确名称索引查询成员。
 * @param db 当前事件数据库连接。
 * @param workspaceId 可信工作区。
 * @param name 已去除首尾空白的成员名称。
 * @returns 含持久 ID 的成员行，找不到时为 undefined。
 */
function findMember(db: DatabaseSync, workspaceId: string, name: string): MemberRow | undefined {
  return db.prepare(`SELECT m.session_id, m.name, m.description, m.status FROM team_member_names n
    JOIN team_members m ON m.session_id = n.session_id AND m.workspace_id = n.workspace_id
    WHERE n.workspace_id = ? AND n.name = ? AND m.name = ?`).get(workspaceId, name, name) as unknown as MemberRow | undefined
}

/**
 * 解析必须属于当前 Workspace 的 member 参数。
 * @param db 当前命令连接。
 * @param workspaceId 可信工作区。
 * @param name 模型传入的精确成员名称，可含首尾空白。
 * @returns 现存成员的持久身份及状态。
 * @throws TeamStoreError 名称无效或目标成员不存在。
 */
function requireMember(db: DatabaseSync, workspaceId: string, name: string): MemberRow {
  name = requireText(name, "成员目标名称").trim()
  const member = findMember(db, workspaceId, name)
  if (!member) throw new TeamStoreError("not_found", `当前 Workspace 中不存在名为「${name}」的成员`)
  return member
}

/**
 * 将模型名称或 Router 保留字解析成持久会话 ID。
 * @param db 当前命令连接。
 * @param actor 解析范围来自已校验的会话行。
 * @param name 模型传入的 Team 名称。
 * @returns 同一 Workspace 内的确切会话 ID。
 * @throws TeamStoreError 名称无效或目标不存在。
 */
function resolveTarget(db: DatabaseSync, actor: IdentityRow, name: string): string {
  return typeof name === "string" && name.trim() === ROUTER_NAME
    ? actor.router_id
    : requireMember(db, actor.workspace_id, name).session_id
}

/**
 * 从成员行选取可展示字段。
 * @param member 已按 Workspace 限定的成员行。
 * @returns 不含成员提示词或模型设置的宿主摘要。
 */
function toMemberSummary(member: MemberRow): TeamMemberSummary {
  return { sessionId: member.session_id, name: member.name, description: member.description, status: member.status }
}

/**
 * 确认发布、交付、验收或任务更新来自可执行协作命令的会话。
 * @param actor 经过持久身份校验的调用者。
 * @throws TeamStoreError 会话已永久关闭。
 */
function requireIssueWriter(actor: IdentityRow): void {
  if (actor.status === "closed") throw new TeamStoreError("forbidden", "已关闭的 Team 会话不可写入 Issue")
}

/**
 * 检查存储层所需的非空白文本。token 预算由宿主在调用前处理。
 * @param value 原始文本。
 * @param label 错误消息所用字段名。
 * @returns 保留原始正文或显示文字的文本。
 * @throws TeamStoreError 文本类型无效或只含空白时抛出。
 */
function requireText(value: string, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new TeamStoreError("invalid_argument", `${label}不能为空`)
  return value
}

/**
 * 验证编号落在 Workspace Issue 的安全整数范围内。
 * @param id 待检查的编号。
 * @throws TeamStoreError 编号无效时抛出。
 */
function requireIssueId(id: number): void {
  if (!Number.isSafeInteger(id) || id < 0) throw new TeamStoreError("invalid_argument", "Issue 编号必须为非负安全整数")
}

/**
 * 由同一写事务中的最大编号分配下一个编号，各类型共用编号空间。
 * @param db 当前写事务连接。
 * @param workspaceId 发号范围。
 * @returns 可分配的新编号。
 * @throws TeamStoreError 安全整数编号用尽时抛出。
 */
function nextIssueId(db: DatabaseSync, workspaceId: string): number {
  const { last } = db.prepare("SELECT COALESCE(MAX(issue_id), -1) AS last FROM team_issues WHERE workspace_id = ?")
    .get(workspaceId) as { last: number }
  if (last === Number.MAX_SAFE_INTEGER) throw new TeamStoreError("conflict", "当前 Workspace 的 Issue 编号已用尽")
  return last + 1
}

/**
 * 从调用者所属 Workspace 取得用于写入校验的父任务。
 * @param db 当前写事务连接。
 * @param workspaceId 可信工作区。
 * @param id 指定的任务编号。
 * @returns 确认为 task 的持久行。
 * @throws TeamStoreError 编号无效、记录缺失或类型不符时抛出。
 */
function requireTask(db: DatabaseSync, workspaceId: string, id: number): Extract<IssueRow, { type: "task" }> {
  requireIssueId(id)
  const row = db.prepare("SELECT * FROM team_issues WHERE workspace_id = ? AND issue_id = ?")
    .get(workspaceId, id) as unknown as IssueRow | undefined
  if (!row) throw new TeamStoreError("not_found", "当前 Workspace 中不存在该任务")
  if (row.type !== "task") throw new TeamStoreError("invalid_argument", "指定 Issue 不是任务")
  return row
}

/**
 * 在业务写入事务内覆盖接收人的同一未读项，广播只覆盖成员队列。
 * @param db 当前写事务连接。
 * @param workspaceId 可信工作区。
 * @param id 已持久化的 Issue 编号。
 * @param now 本次投递时间。
 * @param directed 已解析到同 Workspace 的定向目标会话 ID，空数组表示广播。
 * @param excluded 广播时应排除的发布者或原负责人。
 */
function deliverIssue(
  db: DatabaseSync, workspaceId: string, id: number, now: number, directed: readonly string[], excluded: string | null = null,
): void {
  const upsert = "ON CONFLICT(workspace_id, recipient_id, issue_id) DO UPDATE SET mentioned = excluded.mentioned, enqueued_at = excluded.enqueued_at, delivery_id = excluded.delivery_id"
  if (directed.length === 0) {
    db.prepare(`INSERT INTO team_issue_unread (workspace_id, recipient_id, issue_id, mentioned, enqueued_at, delivery_id)
      SELECT workspace_id, session_id, ?, 0, ?, lower(hex(randomblob(16))) FROM team_members WHERE workspace_id = ? AND session_id IS NOT ?
      ${upsert}`).run(id, now, workspaceId, excluded)
    return
  }
  const insert = db.prepare(`INSERT INTO team_issue_unread (workspace_id, recipient_id, issue_id, mentioned, enqueued_at, delivery_id)
    VALUES (?, ?, ?, 1, ?, ?) ${upsert}`)
  for (const sessionId of directed) insert.run(workspaceId, sessionId, id, now, randomUUID())
}

/**
 * 生成列表和未读共用的 50 码点正文开头。
 * @param row 已按可见性规则筛选的 Issue 行。
 * @returns 标题、编号及仅在截断时带省略号的正文预览。
 */
function toPreview(row: IssueRow): IssuePreview {
  const characters = Array.from(row.content)
  return {
    id: row.issue_id, title: row.title,
    preview: characters.length > 50 ? characters.slice(0, 50).join("") + "…" : row.content,
  }
}

/**
 * 生成公开任务详情，按状态标记最近提交是否仍可用于验收。
 * @param row 已验证为 task 的行。
 * @returns 无私有交付正文的任务详情。
 */
function toTask(row: Extract<IssueRow, { type: "task" }>): Extract<TeamIssue, { type: "task" }> {
  return {
    workspaceId: row.workspace_id, id: row.issue_id, type: "task", authorId: row.author_id, createdAt: row.created_at,
    title: row.title, content: row.content, assigneeId: row.assignee_id, status: row.task_status,
    priority: row.priority, updatedAt: row.updated_at, rejectionCount: row.rejection_count, latestSubmissionId: row.submission_id,
    activeSubmissionId: row.task_status === "pending_review" ? row.submission_id : null,
  }
}

/**
 * 生成通过详情访问控制的完整 Issue。
 * @param row 已由当前调用者可读性筛选的持久行。
 * @returns 类型对应的完整字段。
 */
function toIssue(row: IssueRow): TeamIssue {
  if (row.type === "task") return toTask(row)
  const base = {
    workspaceId: row.workspace_id, id: row.issue_id, authorId: row.author_id, createdAt: row.created_at,
    title: row.title, content: row.content,
  }
  if (row.type === "notification") return { ...base, type: row.type, mentions: JSON.parse(row.mentions) as string[] }
  const result = { ...base, taskId: row.task_id, recipientId: row.recipient_id }
  return row.type === "submission"
    ? { ...result, type: row.type }
    : { ...result, type: row.type, submissionId: row.submission_id }
}


/**
 * Appends a Workspace event within the caller's write transaction.
 * @param db Existing write connection.
 * @param workspaceId Event owner.
 * @param at Event timestamp.
 * @param payload Typed lightweight metadata.
 * @param actorId Initiator, if applicable.
 * @param targetId Target, if applicable.
 * @param issueId Issue written or updated by the operation.
 * @throws Error SQLite constraint failures abort the enclosing write.
 */
function appendEvent(db: DatabaseSync, workspaceId: string, at: number, payload: TeamEventPayload,
  actorId: string | null, targetId: string | null, issueId: number | null = null): void {
  db.prepare(`INSERT INTO team_events (workspace_id, seq, created_at, type, actor_id, target_id, issue_id, payload_json)
    SELECT ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?, ?, ?, ? FROM team_events WHERE workspace_id = ?`)
    .run(workspaceId, at, payload.type, actorId, targetId, issueId, JSON.stringify(payload), workspaceId)
}

/**
 * @param row Session status fields.
 * @returns The current interruption, when persisted.
 */
function consoleInterruption(row: IdentityRow): TeamInterruption | undefined {
  if (row.status !== "interrupted" || row.interruption_reason === null || row.interrupted_at === null) return
  return { reason: row.interruption_reason, at: row.interrupted_at,
    ...(row.interrupted_turn === null ? {} : { turn: row.interrupted_turn }) }
}

/** SQL category expression shared by count and page queries. */
const COLLABORATION = "('task_created','notification_created','submission_created','review_accepted','review_rejected','task_status_changed','task_reassigned')"

/**
 * @param db Snapshot transaction connection.
 * @param router Verified Workspace identity.
 * @param query Validated page selector.
 * @returns A single page with display names resolved from persistent identities.
 */
function readConsoleEvents(db: DatabaseSync, router: IdentityRow, query: TeamConsoleEventsQuery): TeamConsoleEventPage {
  const { page = 1, pageSize = PAGE_SIZE, category, participantId, issueId } = query
  const conditions = ["e.workspace_id = ?"]
  const args: (string | number)[] = [router.workspace_id]
  if (category && category !== "all") conditions.push(`e.type ${category === "dispatch" ? "NOT IN" : "IN"} ${COLLABORATION}`)
  if (participantId !== undefined) {
    conditions.push("(e.actor_id = ? OR e.target_id = ?)")
    args.push(participantId, participantId)
  }
  if (issueId !== undefined) {
    conditions.push(`(e.issue_id = ? OR EXISTS (
      SELECT 1 FROM team_issues child
      WHERE child.workspace_id = e.workspace_id AND child.issue_id = e.issue_id AND child.task_id = ?
    ))`)
    args.push(issueId, issueId)
  }
  const where = conditions.join(" AND ")
  const totalCount = Number(db.prepare(`SELECT COUNT(*) AS n FROM team_events e WHERE ${where}`).get(...args)?.n)
  const latestEventSeq = Number(db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM team_events WHERE workspace_id = ?")
    .get(router.workspace_id)?.seq)
  const totalPages = Math.ceil(totalCount / pageSize)
  const rows = page > totalPages ? [] : db.prepare(`SELECT e.*,
    CASE WHEN e.actor_id = ? THEN 'Router' ELSE a.name END AS actor_name,
    CASE WHEN e.target_id = ? THEN 'Router' ELSE t.name END AS target_name
    FROM team_events e
    LEFT JOIN team_members a ON a.workspace_id = e.workspace_id AND a.session_id = e.actor_id
    LEFT JOIN team_members t ON t.workspace_id = e.workspace_id AND t.session_id = e.target_id
    WHERE ${where} ORDER BY e.seq DESC LIMIT ? OFFSET ?`)
    .all(router.router_id, router.router_id, ...args, pageSize, (page - 1) * pageSize)
  const events = rows.map((row): TeamEventRecord => ({
    workspaceId: router.workspace_id, seq: Number(row.seq), createdAt: Number(row.created_at),
    type: row.type as TeamEventRecord["type"], actorId: row.actor_id as string | null,
    actorName: row.actor_name as string | null, targetId: row.target_id as string | null,
    targetName: row.target_name as string | null, issueId: row.issue_id as number | null,
    payload: JSON.parse(row.payload_json as string) as TeamEventPayload,
  }))
  return { events, page, pageSize, totalCount, totalPages, latestEventSeq }
}
