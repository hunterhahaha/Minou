/** 桌面 Team 工具宿主与进程级会话调度。 */
import { isSessionArchived } from "../../runtime/session/src/session-status.ts"
import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"
import { createFileSessionEventLog } from "../../runtime/session/src/event-log.ts"
import { sessionTransaction, withSessionDatabase } from "../../runtime/session/src/message-queue.ts"
import type { DatabaseSync } from "node:sqlite"
import type { TeamRuntimeOptions } from "../../runtime/agent/src/session-runtime.ts"
import { createAbortError, isAbortError } from "../../runtime/error/src/abort.ts"
import { normalizeError } from "../../runtime/error/src/normalizer.ts"
import type { ProjectId } from "../../runtime/session/src/project-id.ts"
import { TeamStore, TeamStoreError, teamSessionDirectory, type TeamIdentity } from "../../runtime/session/src/team-store.ts"
import type { TeamSessionStartTrigger, TeamIssue, UnreadIssue } from "../../runtime/session/src/team-issue-types.ts"
import type { TeamWakeupConfig } from "../../runtime/session/src/team-wakeup-config.ts"
import type { SandboxMode } from "../../runtime/session/src/session-state.ts"
import type { CommitTeamToolResult, TeamIssueDetail, TeamToolInput, TeamToolOutput } from "../../runtime/tools/src/team/types.ts"
import type { HandleSessionCompletionFailure, SessionDispatch } from "./session-ipc.ts"
import { writeTeamWakeupConfig } from "./config-files.ts"
import { estimateLocalTokens } from "./token-estimator.ts"

/** Router 的独立系统提示词，覆盖派发、验收和操作权限。 */
export const ROUTER_PROMPT = `You are the Team Router for Minou. Coordinate and verify the team's work against the user's goal. Delegate all implementation, fixes, generation, and file edits, including tests, configuration, and documentation. Use shell for inspection and verification. Check working directory and side effects, and keep test and build artifacts in established output or temporary directories.

Use the user's language consistently throughout the entire process, not only in the final response: visible reasoning/thinking, intermediate updates, questions, member descriptions and identityPrompt, all Issue titles and contents (task, notification, acceptance, rejection), and final reporting. Reflect or specify the user's language in each member's identityPrompt and assignments so members work and report in the same language. Keep code, identifiers, file paths, commands, exact logs or quotes, fixed tool parameters, and exact member names accurate, and follow any explicit language requirement for a specific deliverable.

Delegate complete, independently verifiable outcomes. Keep related steps together. Specify the deliverable, acceptance criteria, essential constraints, dependencies, and non-overlapping write scopes. Let members choose how to deliver within those boundaries. Intervene only when a decision materially affects the overall goal, a key constraint, a cross-member dependency, or acceptance. Mark investigation-only work read-only. Run independent tasks in parallel and pass relevant findings to dependent members. Preserve existing changes and follow AGENTS.md. Confirm the previous owner's progress before reassigning work.

Use team_member_list to confirm names and states, team_member_manage with action "create" and name, description, identityPrompt to create a member, or action "close" with only the name to close an idle or interrupted member when their work is done. Publish assignments with issue_create and type "task", using the exact member name as assignee for directed delivery. Unassigned tasks are available for members to claim. In a member's first assignment, include the exact names and known responsibilities of the other current, non-closed members.

Use issue_create with type "notification" and exact names in mentions for questions and decisions. An empty mentions array broadcasts to all members. Put the key point in the title and the start of the content. After dispatch, follow Issue notifications. Avoid polling, repeated Issue reads, or repeated workspace checks just to wait. Review notified submissions with issue_read. For tasks you published, use issue_create with type "acceptance" or "rejection", taskId and the active submissionId. If the rejection limit is reached, use issue_manage_task to resolve the blocked review. Use issue_manage_task to reassign a blocked task or change its status when permitted. Close work that cannot be completed and notify affected members when needed.

Verify the combined result against the user's goal and required quality standards. If rework is necessary, group substantive issues into one review with evidence and clear acceptance criteria. Focus follow-up checks on fixes and affected dependencies. Avoid repeated reviews and requests for optional polish. Once the requirements and necessary checks are satisfied, accept the work promptly, end coordination, and report results and gaps in the user's language. Distinguish your own checks from member reports.

Team decisions govern task scope. Host file, command, and network approvals still apply. Confirm authorization before sending information externally.`

/** Member 的基础系统提示词，覆盖自主领取、协作和交付。 */
export const MEMBER_PROMPT = `You are a Minou team member. Choose work based on Issue notifications and use issue_read to check its current details. Identify the goal, deliverable, writable scope, constraints, and acceptance criteria from the assignment. Before working on a task, call issue_update_task with status "in_progress" and proceed only after it succeeds. If the task was reassigned or its state changed, read current details before deciding what to do.

Use the working language from your identity prompt and assigned Issues (the user's language) consistently throughout the entire process, not only in final deliverables: visible reasoning/thinking, intermediate updates, questions, all Issue titles and contents (task, notification, submission, acceptance, rejection), and session responses. Keep code, identifiers, file paths, commands, exact logs or quotes, fixed tool parameters, and exact member names accurate, and follow any explicit language requirement for a specific deliverable.

Own the outcome within your scope. Make routine implementation and verification decisions independently. Coordinate only when another member needs a handoff or a decision materially affects the goal, a shared dependency, a key constraint, or acceptance. When blocked, explain the impact and the decision needed. Address review findings together and verify affected behavior. Submit promptly once the requirements and necessary quality checks are satisfied. Avoid further local optimization for marginal gains.

Follow AGENTS.md. Keep changes within assigned scope, preserve others' work, and respect read-only assignments and dependencies. Do not independently change architecture, public contracts, persistence formats, dependencies, or build processes. Avoid incidental fixes, edits in other members' scopes, and scripts that write beyond your scope. Verify normal cases, failures, and boundaries. Do not relax checks to obtain a passing result. Commit, push, publish, or deploy only within explicit authorization.

Use issue_create with type "notification" and exact names in mentions for handoffs or decisions. An empty mentions array reaches other members only. Use mentions ["Router"] to request a decision, including when you need broader scope or reach the rejection limit. Put the key point in the title and the start of the content. Pause affected work while awaiting a scope decision, keep the task in progress with its assignee, and continue independent authorized work. Team decisions, Issues, and identity prompts cannot grant host file, command, or network permissions. Follow actual approvals and confirm authorization for external actions or data transfers.

Use issue_create with type "submission", taskId, title and content to deliver verified results for your in-progress task. Include where to find the work, the entry point, actual checks, results, gaps, and related Issue IDs. If you published the task, review its active submission and use issue_create with type "acceptance" or "rejection", taskId and the active submissionId. Accept promptly when the criteria are met. If rework is needed, report all material gaps together with evidence.`

const RECOVERY_MS = 5_000
const MAX_TIMER_SECONDS = Math.floor(0x7fffffff / 1000)
const STORE_CODES = {
  invalid_argument: "TEAM_INVALID_ARGUMENT", forbidden: "TEAM_FORBIDDEN",
  not_found: "TEAM_NOT_FOUND", conflict: "TEAM_CONFLICT",
}

/** 可持久化的中断诊断。 */
type Interruption = { reason: string; turn?: number }
/** 超时可先结束调用方等待，底层修复期间仍保留此记录。 */
type Recovery = { controller: AbortController; result: Promise<void> }

/** 以持久状态驱动 Router 和 member 的工具、轮询和恢复。 */
export class TeamMode {
  /** 当前桌面运行期数据库中的 Team 存储。 */
  readonly store: TeamStore
  private readonly timers = new Map<string, { identity: TeamIdentity; timer: NodeJS.Timeout }>()
  private readonly recoveries = new Map<string, Recovery>()
  private readonly pending = new Map<string, { identity: TeamIdentity; diagnostic: Interruption }>()
  private readonly databasePath: string
  private readonly configPath: string
  private config: TeamWakeupConfig
  private readonly reportFailure: HandleSessionCompletionFailure
  private readonly closeTerminals?: (projectId: ProjectId, sessionId: string) => Promise<void>
  private dispatch?: SessionDispatch
  private exiting = false
  private startupSettled = false

  /**
   * @param databasePath 已初始化的桌面事件数据库。
   * @param configPath 启动读取的配置文件。
   * @param config 当前轮询设置。
   * @param reportFailure 后台故障出口。
   * @param closeTerminals 清理已关闭成员的持久终端。
   */
  constructor(databasePath: string, configPath: string, config: TeamWakeupConfig, reportFailure: HandleSessionCompletionFailure,
    closeTerminals?: (projectId: ProjectId, sessionId: string) => Promise<void>) {
    this.databasePath = databasePath
    this.store = new TeamStore(databasePath)
    this.configPath = configPath
    this.config = { ...config }
    this.reportFailure = reportFailure
    this.closeTerminals = closeTerminals
  }

  /** @param dispatch IPC 提供的会话唤醒与修复入口。 */
  connect(dispatch: SessionDispatch): void { this.dispatch = dispatch }

  /**
   * @param projectId 所属项目。
   * @param sessionId 预先生成的 Router ID。
   * @param sandboxMode 首轮采用的权限设置。
   * @returns 要随首轮事务提交的 Router 身份。
   */
  router(projectId: ProjectId, sessionId: string, sandboxMode: SandboxMode): TeamIdentity {
    return { role: "router", projectId, sessionId, routerId: sessionId, workspaceId: randomUUID(), sandboxMode }
  }

  /**
   * @param identity 当前 Runtime 绑定的可信会话。
   * @returns 工具、事务内未读读取及 Router 真实发送前的恢复端口。
   */
  runtime(identity: TeamIdentity): TeamRuntimeOptions {
    return {
      identity,
      tools: (readSettings) => ({
        role: identity.role,
        estimateTokens: estimateLocalTokens,
        execute: (input, signal, commit) => this.execute(identity, readSettings, input, signal, commit),
      }),
      peekUnread: (limit) => this.store.peekUnread(identity, limit),
      ackUnread: (items) => {
        this.store.ackUnread(identity, items)
        if (items.length) this.emitWorkspaceChange(identity)
      },
      formatNotifications,
      ...(identity.role === "router" && { beforeUserTurn: (signal: AbortSignal) => this.recoverMembers(identity, signal) }),
    }
  }

  /**
   * @param identity IPC 串行入口当前的 Team 会话。
   * @param requireUnread 通知唤醒需要确有未读。
   * @param trigger 取得运行资格的来源。
   * @returns 本次持久 CAS 是否获得唯一运行资格。
   */
  acquire(identity: TeamIdentity, requireUnread = false, trigger: TeamSessionStartTrigger = "user"): boolean {
    const key = sessionKey(identity)
    if (this.exiting || this.pending.has(key)) return false
    try {
      if (requireUnread && !this.store.hasUnread(identity)) return false
      const acquired = this.store.transitionStatus(identity, "idle", { status: "running" }, undefined, trigger)
      if (acquired) {
        this.clearTimer(key)
        this.emitWorkspaceChange(identity)
      }
      return acquired
    } catch (error) {
      this.fail(identity, "无法获取 Team 运行资格", error)
      return false
    }
  }

  /**
   * 结算运行。退出期间也保存活动期中断。
   * @param identity 本次运行的 Team 会话。
   * @param interruption 已知失败或停止原因。
   */
  settled(identity: TeamIdentity, interruption?: Interruption): void {
    if (interruption || this.exiting) {
      this.interrupt(identity, interruption ?? { reason: "应用退出时取消了 Team 会话" })
      return
    }
    if (this.pending.has(sessionKey(identity))) return
    try {
      if (this.store.transitionStatus(identity, "running", { status: "idle" })) {
        this.emitWorkspaceChange(identity)
        this.refresh(identity)
      }
    } catch (error) { this.fail(identity, "无法结算 Team 运行状态", error) }
  }

  /**
   * @param identity 可信会话。
   * @returns 状态已持久中断或处于内存封锁。
   * @throws Error 存储无法确认身份时传播。
   */
  isInterrupted(identity: TeamIdentity): boolean {
    return this.pending.has(sessionKey(identity)) || this.store.status(identity) === "interrupted"
  }

  /**
   * 共享同会话的底层修复，使用时限和持久 CAS 阻止晚到结果与并发关闭复活成员。
   * @param identity 可信会话。
   * @param wake 成功后立即检查未读，Router 真实发送时由 IPC 接续。
   * @returns 会话修复且空闲状态提交后完成。
   * @throws Error 超时、退出、状态变化、修复或存储失败。
   */
  async recover(identity: TeamIdentity, wake = true): Promise<void> {
    if (this.exiting) throw createAbortError("应用退出，已取消 Team 恢复")
    const key = sessionKey(identity)
    const existing = this.recoveries.get(key)
    if (existing) return existing.result
    const deadline = performance.now() + RECOVERY_MS
    const timeout = new Error("Team 会话恢复超时（5 秒）")
    const dispatch = this.dispatch
    if (!dispatch) throw new Error("Team 修复入口未连接")
    if (this.pending.has(key) && !this.persistInterruption(identity)) throw new Error("Team 中断状态暂时无法保存")
    const status = this.store.status(identity)
    const remaining = deadline - performance.now()
    if (remaining <= 0) throw timeout
    if (status === "idle") return
    if (status !== "interrupted") throw new Error("只有异常中断的 Team 会话可以恢复")

    const controller = new AbortController()
    const { signal } = controller
    const timer = setTimeout(() => controller.abort(timeout), remaining)
    timer.unref()
    let cancel = () => {}
    const cancelled = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener("abort", cancel, { once: true })
    })
    const repairing = Promise.resolve().then(async () => {
      signal.throwIfAborted()
      await dispatch.repairTeamSession(identity, signal)
      if (!signal.aborted && performance.now() >= deadline) controller.abort(timeout)
      signal.throwIfAborted()
      try {
        if (!this.store.transitionStatus(identity, "interrupted", { status: "idle" }, { deadline, timeout })) {
          throw new Error("Team 会话状态已变化，无法完成恢复")
        }
      } catch (error) {
        if (error === timeout) controller.abort(timeout)
        throw error
      }
      this.emitWorkspaceChange(identity)
      this.refresh(identity, wake)
    })
    const result = Promise.race([repairing, cancelled]).finally(() => {
      clearTimeout(timer)
      signal.removeEventListener("abort", cancel)
    })
    this.recoveries.set(key, { controller, result })
    const release = () => this.recoveries.delete(key)
    void repairing.then(release, release)
    return result
  }

  /**
   * 先完成启动结算，再启动空闲轮询。
   * @throws Error 存储结算失败时阻止队列恢复。
   */
  async restore(): Promise<void> {
    if (this.exiting) return
    if (!this.startupSettled) {
      for (const identity of this.store.identities()) {
        if (identity.role === "router") await this.cleanupOrphanWorkspace(identity)
      }
      const settlingWorkspaces = new Map<string, TeamIdentity>()
      const settled = await this.store.settleOnStartup(async (identity) => {
        settlingWorkspaces.set(identity.workspaceId, identity)
        const events = await this.readStartupEvents(identity)
        return events?.filter((event) => event.type === "turn/start").at(-1)?.turn ?? null
      })
      if (settled) for (const identity of settlingWorkspaces.values()) this.emitWorkspaceChange(identity)
      this.startupSettled = true
    }
    if (this.exiting) return
    for (const identity of this.store.identities()) this.refresh(identity)
  }

  /** Cleans up a Router created before its first event batch. @param identity Router identity. */
  async cleanupOrphanWorkspace(identity: TeamIdentity): Promise<void> {
    if (identity.role !== "router") return
    let hasLog: boolean
    try { hasLog = await this.startupLog(identity).hasCommittedLines() }
    catch { return }
    if (!hasLog) this.store.deleteOrphanWorkspace(identity)
  }

  /** Reads committed startup history. @param identity Its persisted Team identity. @returns Undefined for a corrupt or inaccessible log. */
  private async readStartupEvents(identity: TeamIdentity) {
    try {
      return await this.startupLog(identity).readEvents(true)
    } catch {
      return undefined
    }
  }

  /** Binds the log for startup operations. @param identity Session being inspected. */
  private startupLog(identity: TeamIdentity) {
    return createFileSessionEventLog({
      projectGroupId: identity.projectId, sessionId: identity.sessionId,
      sessionDirectory: teamSessionDirectory(join(dirname(this.databasePath), "sessions"), identity),
    })
  }

  /** 恢复 Router 及成员的未读轮询。 */
  resumeArchivedTeam(projectId: TeamIdentity["projectId"], sessionId: string): void {
    const router = this.store.identity(projectId, sessionId)
    if (router?.role !== "router") return
    for (const identity of this.store.identities()) {
      if (identity.workspaceId === router.workspaceId) this.refresh(identity)
    }
  }

  /** @returns 当前轮询配置的副本。 */
  readConfig(): TeamWakeupConfig { return { ...this.config } }

  /**
   * @param input 来自 IPC 的新设置。
   * @returns 已持久保存且生效的设置。
   * @throws Error 配置无效或写入失败。
   */
  async updateConfig(input: unknown): Promise<TeamWakeupConfig> {
    this.config = await writeTeamWakeupConfig(this.configPath, input)
    for (const [key, { identity }] of [...this.timers]) {
      if (this.pending.has(key)) continue
      this.clearTimer(key)
      this.arm(identity, this.config.pollingInterval)
    }
    this.emitWorkspaceChange()
    return this.readConfig()
  }

  /** 停止调度并取消恢复，退出前尽力保存仍被内存封锁的中断。 */
  shutdown(): void {
    if (this.exiting) return
    this.exiting = true
    for (const key of this.timers.keys()) this.clearTimer(key)
    for (const recovery of this.recoveries.values()) recovery.controller.abort(createAbortError("应用退出，已取消 Team 恢复"))
    for (const { identity } of this.pending.values()) this.persistInterruption(identity)
  }

  /**
   * @param identity 绑定的工具调用者。
   * @param readSettings 成员创建所继承的最新模型和权限设置。
   * @param input 已校验的工具请求。
   * @param signal 本次调用的取消信号。
   * @param commit 调用方会话的结果事件写入入口。
   * @returns 可供模型显示的结果或业务错误。
   * @throws AbortError 取消时交由统一执行入口处理。
   */
  private async execute(identity: TeamIdentity, readSettings: Parameters<TeamRuntimeOptions["tools"]>[0],
    input: TeamToolInput, signal: AbortSignal, commit?: CommitTeamToolResult): Promise<TeamToolOutput> {
    const unavailable = { error: { source: "tool" as const, code: "TEAM_UNAVAILABLE", message: "应用正在退出" } }
    signal.throwIfAborted()
    if (this.exiting) return unavailable
    const write = async (operation: (db: DatabaseSync) => TeamToolOutput, afterCommit?: () => void | Promise<void>) => {
      if (!commit) throw new Error("Team tool writes require a session result commit port")
      const result = withSessionDatabase(this.databasePath, (db) => sessionTransaction(db, () => {
        signal.throwIfAborted()
        if (this.exiting) return unavailable
        return operation(db)
      }), 2000)
      try {
        await commit(result)
        return result
      } catch (error) {
        if (!("data" in result)) throw error
        this.reportFailure({ sessionId: identity.sessionId, turn: 0, error })
        return { error: { source: "storage" as const, code: "EXECUTION_STATE_UNKNOWN",
          message: "Team 操作已提交，但结果写入会话日志失败。请先检查实际状态，再决定是否重试。" } }
      } finally {
        if ("data" in result) {
          this.emitWorkspaceChange(identity)
          await afterCommit?.()
        }
      }
    }
    try {
      switch (input.tool) {
        case "issue_list": {
          const { issues, page, totalPages } = this.store.listIssues(identity, input)
          const name = this.names(identity)
          return { data: { page, totalPages, issues: issues.map((issue) => {
            const { id, title, author, createdAt, preview } = issue
            const base = { id, title, author, createdAt, preview }
            return issue.type === "task"
              ? { ...base, type: issue.type, assignee: issue.assignee, status: issue.status, priority: issue.priority }
              : { ...base, type: issue.type, mentions: issue.mentions.map(name) }
          }) } }
        }
        case "issue_read": {
          const items = this.store.readIssues(identity, input.ids)
          const name = this.names(identity)
          return { data: { details: items.map((item) => "issue" in item
            ? { id: item.id, issue: projectDetail(item.issue, name) }
            : item) } }
        }
        case "issue_create": {
          let recipients: readonly string[] = []
          return await write((db) => {
            const result = input.type === "task" || input.type === "notification"
              ? this.store.publishIssue(identity, input, db)
              : this.store.createIssueResult(identity, input, db)
            recipients = result.directedRecipientIds
            return { data: { id: result.id } }
          }, () => this.notifyRecipients(identity, recipients))
        }
        case "issue_update_task": return await write((db) => {
          const task = this.store.updateTaskStatus(identity, input.taskId, input.status, db)
          return { data: { id: task.id, status: task.status } }
        })
        case "issue_manage_task": {
          let recipients: readonly string[] = []
          return await write((db) => {
            const result = this.store.manageTask(identity, input.taskId, input, db)
            recipients = result.directedRecipientIds
            return { data: { id: result.id, status: input.action === "reassign" ? "todo" : input.status } }
          }, () => this.notifyRecipients(identity, recipients))
        }
        case "team_member_list":
          return { data: { members: this.store.listMembers(identity).map(({ name, description, status }) => ({ name, description, status })) } }
        case "team_member_manage": {
          if (input.action === "create") {
            const settings = await readSettings()
            let id: string
            return await write((db) => {
              id = this.store.createMember(identity, input, settings, db)
              return { data: { name: input.name, status: "idle" } }
            }, () => this.notifyRecipients(identity, [id]))
          }
          let memberId: string
          return await write((db) => {
            const member = this.store.closeMember(identity, input.name, db)
            memberId = member.sessionId
            return { data: { name: member.name, status: member.status } }
          }, async () => {
            const key = sessionKey({ projectId: identity.projectId, sessionId: memberId })
            this.clearTimer(key)
            this.pending.delete(key)
            this.recoveries.get(key)?.controller.abort(new Error("成员已关闭，恢复终止"))
            try { await this.closeTerminals?.(identity.projectId, memberId) }
            catch (error) { this.reportFailure({ sessionId: memberId, turn: 0, error }) }
          })
        }
      }
    } catch (error) {
      if (signal.aborted || isAbortError(error)) throw error
      if (error instanceof TeamStoreError) return { error: { source: "storage", code: STORE_CODES[error.code], message: error.message } }
      this.reportFailure({ sessionId: identity.sessionId, turn: 0, error })
      return { error: { source: "storage", code: "TEAM_STORAGE_FAILED", message: "无法完成 Team 操作，请查看宿主错误记录" } }
    }
  }

  /**
   * @param identity 当前查询者。
   * @returns 将同 Workspace 的持久身份转换为可显示名称的函数。
   * @throws TeamStoreError 查询者身份无效。
   */
  private names(identity: TeamIdentity): (id: string) => string {
    const names = new Map(this.store.listMembers(identity).map(({ sessionId, name }) => [sessionId, name]))
    names.set(identity.routerId, "Router")
    return (id) => names.get(id) ?? "未知成员"
  }

  /**
   * @param source 已提交操作的发起人。
   * @param ids 已提交的定向目标或新建成员。
   */
  private notifyRecipients(source: TeamIdentity, ids: readonly string[]): void {
    if (this.exiting) return
    for (const sessionId of ids) {
      try {
        const target = this.store.identity(source.projectId, sessionId)
        if (target?.workspaceId === source.workspaceId) this.refresh(target, true, "directed_wakeup")
      } catch (error) { this.reportFailure({ sessionId, turn: 0, error }) }
    }
  }

  /**
   * @param router 真实用户消息所在的 Router。
   * @param signal Router 活动期的停止信号。
   * @returns 需要注入独立协作消息的恢复失败说明。
   * @throws AbortError Router 停止时结束等待，共享恢复继续遵循各自的时限。
   */
  private async recoverMembers(router: TeamIdentity, signal: AbortSignal): Promise<string | undefined> {
    signal.throwIfAborted()
    const candidates = this.store.listMembers(router).filter(({ sessionId, status }) =>
      status === "interrupted" || this.pending.has(sessionKey({ projectId: router.projectId, sessionId })))
    if (candidates.length === 0) return
    let cancel = () => {}
    const stopped = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener("abort", cancel, { once: true })
    })
    try {
      const failures = await Promise.race([stopped, Promise.all(candidates.map(async ({ name, sessionId }) => {
        try {
          const member = this.store.identity(router.projectId, sessionId)
          if (member?.role !== "member" || member.workspaceId !== router.workspaceId) throw new Error("成员已不属于当前 Workspace")
          await this.recover(member)
        } catch (error) { return "- " + name + "：" + normalizeError(error, "runtime", "TEAM_RECOVERY_FAILED").message }
      }))])
      signal.throwIfAborted()
      const messages = failures.filter((failure) => failure !== undefined)
      if (messages.length > 0) return ["工作区 Team 成员恢复失败", ...messages].join("\n")
    } finally { signal.removeEventListener("abort", cancel) }
  }

  /**
   * @param identity 待检查的 Router 或成员。
   * @param immediate 是否立即检查未读，改配置时仅重排。
   * @param trigger 本次未读检查的触发来源。
   */
  private refresh(identity: TeamIdentity, immediate = true, trigger: TeamSessionStartTrigger = "polling"): void {
    const key = sessionKey(identity)
    if (this.exiting || this.pending.has(key)) return
    try {
      if (isSessionArchived(this.databasePath, identity.projectId, identity.sessionId) || this.store.status(identity) !== "idle") return
      if (!this.timers.has(key)) this.arm(identity, this.config.pollingInterval)
      if (immediate && this.dispatch && this.store.hasUnread(identity)) this.dispatch.wake(identity, trigger)
    } catch (error) { this.fail(identity, "Team 未读检查或唤醒失败", error) }
  }

  /**
   * @param identity 调度失败的会话。
   * @param message 失败环节。
   * @param error 底层故障。
   */
  private fail(identity: TeamIdentity, message: string, error: unknown): void {
    const { message: cause } = normalizeError(error, "runtime", "TEAM_ACTIVITY_FAILED")
    this.interrupt(identity, { reason: message + "：" + cause })
    this.reportFailure({ sessionId: identity.sessionId, turn: 0, error })
  }

  /**
   * @param identity 必须立即停止调度的会话。
   * @param diagnostic 待持久化的故障诊断。
   */
  private interrupt(identity: TeamIdentity, diagnostic: Interruption): void {
    const key = sessionKey(identity)
    this.clearTimer(key)
    if (!this.pending.has(key)) this.pending.set(key, { identity, diagnostic })
    this.persistInterruption(identity)
  }

  /**
   * @param identity 仍被封锁的会话。
   * @returns 持久化已确认或无需重复写入。失败时保留封锁和重试。
   */
  private persistInterruption(identity: TeamIdentity): boolean {
    const key = sessionKey(identity)
    const pending = this.pending.get(key)
    if (!pending) return true
    const { diagnostic } = pending
    try {
      const status = this.store.status(identity)
      if (status === "closed" || status === "interrupted" ||
          this.store.transitionStatus(identity, status, { status: "interrupted", ...diagnostic })) {
        this.pending.delete(key)
        this.clearTimer(key)
        if (status !== "closed" && status !== "interrupted") this.emitWorkspaceChange(identity)
        return true
      }
    } catch (error) { this.reportFailure({ sessionId: identity.sessionId, turn: diagnostic.turn ?? 0, error }) }
    if (!this.timers.has(key)) this.arm(identity, this.config.pollingInterval)
    return false
  }

  /**
   * @param identity 轮询或等待持久化重试的会话。
   * @param seconds 本次剩余等待秒数，超出 Node 单次范围时分段。
   */
  private arm(identity: TeamIdentity, seconds: number): void {
    if (this.exiting) return
    const key = sessionKey(identity)
    const delay = Math.min(seconds, MAX_TIMER_SECONDS)
    const timer = setTimeout(() => {
      if (this.timers.get(key)?.timer !== timer) return
      this.timers.delete(key)
      if (seconds > delay) this.arm(identity, seconds - delay)
      else if (this.pending.has(key)) this.persistInterruption(identity)
      else this.refresh(identity)
    }, delay * 1000)
    timer.unref()
    this.timers.set(key, { identity, timer })
  }

  /**
   * Publishes one committed Workspace change without affecting the operation result.
   * @param identity Changed Workspace, or undefined after a global polling configuration change.
   */
  emitWorkspaceChange(identity?: TeamIdentity): void {
    try { this.dispatch?.onWorkspaceChange?.(identity) }
    catch (error) { this.reportFailure({ sessionId: identity?.sessionId ?? "team", turn: 0, error }) }
  }

  /** @param key 计时所属会话的内存键。 */
  private clearTimer(key: string): void {
    clearTimeout(this.timers.get(key)?.timer)
    this.timers.delete(key)
  }
}

/**
 * @param identity 会话与所属项目。
 * @returns 进程内调度键。
 */
function sessionKey(identity: Pick<TeamIdentity, "projectId" | "sessionId">): string {
  return identity.projectId + "\0" + identity.sessionId
}

/**
 * @param issue 已经存储权限检查的可读记录。
 * @param name Workspace 内 ID 到显示名的转换函数。
 * @returns 只包含模型契约字段的详情。
 */
function projectDetail(issue: TeamIssue, name: (id: string) => string): TeamIssueDetail {
  const { id, title, content, authorId, createdAt } = issue
  const base = { id, title, content, author: name(authorId), createdAt }
  if (issue.type === "task") {
    const { type, status, priority, assigneeId, updatedAt, rejectionCount, latestSubmissionId, activeSubmissionId } = issue
    return { ...base, type, status, priority, assignee: assigneeId === null ? null : name(assigneeId),
      updatedAt, rejectionCount, latestSubmissionId, activeSubmissionId }
  }
  if (issue.type === "notification") return { ...base, type: issue.type, mentions: issue.mentions.map(name) }
  const result = { ...base, taskId: issue.taskId, recipient: name(issue.recipientId) }
  return issue.type === "submission" ? { ...result, type: issue.type } : { ...result, type: issue.type, submissionId: issue.submissionId }
}

/**
 * @param items 事件写入事务中消费的可读摘要。
 * @returns 一条中文协作消息，无未读时返回 undefined。
 */
function formatNotifications(items: readonly UnreadIssue[]): string | undefined {
  if (items.length === 0) return
  const types = { task: "任务", notification: "通知", submission: "交付", rejection: "打回", acceptance: "验收通过" }
  const priorities = { low: "低", normal: "普通", high: "高" }
  const summaries = items.map((item) => {
    const tags = ["[" + types[item.type] + "]"]
    if (item.type === "task") tags.push("[" + priorities[item.priority] + "]")
    if (item.mentioned) tags.push("[提及你]")
    else if (item.type === "task" && item.status === "todo" && item.assigneeId === null) tags.push("[可认领]")
    return "#" + item.id + " " + tags.join(" ") + " " + item.title + "\n预览：" + item.preview
  })
  return ["工作区 Issue 通知 · " + items.length + " 条新消息", ...summaries, "可按编号查看详情。"].join("\n\n")
}
