/** Electron Session 命令、历史读取和活动事件推送；短操作按对话身份串行。 */
import type { IpcMainInvokeEvent, WebContents, WebContentsDidStartNavigationEventParams } from "electron"
import type { ModelRef } from "../../runtime/model/src/types.ts"
import { normalizeError } from "../../runtime/error/src/index.ts"
import { requireProjectId } from "../../runtime/session/src/project-id.ts"
import type { ProjectId } from "../../runtime/session/src/project-id.ts"
import type { AssistantContentBlock } from "../../runtime/model/src/types.ts"
import type { AssistantBlockStreamEvent, SessionEvent, UserMessageContent } from "../../runtime/session/src/events.ts"
import { indexAssistantBlocks, stepKey } from "../../runtime/session/src/events.ts"
import { DEFAULT_SESSION_SANDBOX_MODE, SANDBOX_MODES, type SandboxMode, type SessionSettingsPatch } from "../../runtime/session/src/session-state.ts"
import { SESSION_RUNTIME_DATABASE_FILE } from "../../runtime/session/src/event-log.ts"
import { listRunnableQueues, SessionMessageQueue } from "../../runtime/session/src/message-queue.ts"
import { insertTeamWorkspace, type TeamIdentity } from "../../runtime/session/src/team-store.ts"
import { requireTeamConsoleEventsQuery, type TeamConsoleUpdate, type TeamSessionStartTrigger } from "../../runtime/session/src/team-issue-types.ts"
import type { TeamMode } from "./team-mode.ts"
import { join } from "node:path"
import { SessionRuntime } from "../../runtime/agent/src/session-runtime.ts"
import type { SessionRuntimeProcessing, SessionRuntimeSnapshot, StartNewSessionInput } from "../../runtime/agent/src/session-runtime.ts"
import { INITIAL_SESSION_NAME, updateSessionMetaNameIfDefault } from "../../runtime/session/src/meta-store.ts"
import { SESSION_IPC_CHANNELS, START_TEAM_SESSION_CHANNEL, TEAM_SESSION_CHANNELS, TEAM_WAKEUP_CHANNELS, TEAM_CONSOLE_CHANNELS } from "../preload/session-api.ts"
import type { SessionControl, SessionData, SessionKind, SessionSummary, SessionUpdate } from "../preload/session-api.ts"
import type { ConfigFilePaths } from "./config-files.ts"
import { isSessionArchived, listArchivedSessionIds, updateSessionStatus } from "../../runtime/session/src/session-status.ts"
import { readDefaultWorkspace, readProjectWorkspace, reconcileWorkspaceSessions } from "./workspace-store.ts"
import { validateMessageFileReferences } from "./file-explorer-ipc.ts"

/** 首个待发片段开始的桌面推送窗口，单位为毫秒。 */
const STREAM_BATCH_INTERVAL_MS = 50

/**
 * 投影可向渲染进程公开的事件字段，保留日志序号和块索引。
 * @param event 已提交的会话事件。
 * @returns 剔除协议原生内容的同一事件投影。
 */
function publicSessionEvent(event: SessionEvent): SessionEvent {
  const project = ({ replay: _replay, ...block }: AssistantContentBlock): AssistantContentBlock => block
  if (event.type === "assistant/block_end") return { ...event, block: project(event.block) }
  return event
}

/** Electron 与无框架测试共用的最小 handler 注册边界。 */
export interface IpcMainHandlePort {
  /**
   * @param channel 固定通道。
   * @param listener 校验参数并返回可序列化结果的处理器。
   */
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void
}
/** 后台执行、索引或窗口发送错误；宿主负责记录。 */
export interface SessionCompletionFailure {
  /** 发生错误的对话身份。 */
  sessionId: string
  /** 当前或最近一轮编号；无法确定时为 0。 */
  turn: number
  /** 供宿主记录的原始错误。 */
  error: unknown
}
/**
 * @param failure 后台错误及所属对话。
 */
export type HandleSessionCompletionFailure = (failure: SessionCompletionFailure) => void
/**
 * @param projectId 所属分组。
 * @param sessionId 对话身份。
 * @param onStateChanged Queue、初始化或关闭通知。
 * @returns 完整绑定宿主能力的 Runtime。
 */
export type CreateSessionRuntime = (
  projectId: ProjectId, sessionId: string, onStateChanged?: () => void, teamIdentity?: TeamIdentity,
) => SessionRuntime

/** 主进程持有的桌面会话调度入口。 */
export interface SessionDispatch {
  /** 开始或继续某个可消费队列，已经有活动实例时交给该实例。 */
  kick(projectId: ProjectId, sessionId: string): void
  /** 尝试为 Team 会话的持久未读开启一个 Turn。 */
  wake(identity: TeamIdentity, trigger?: TeamSessionStartTrigger): void
  /** @param identity Origin of a Workspace change, or undefined for polling configuration. */
  onWorkspaceChange?(identity?: TeamIdentity): void
  /** 使用临时 Runtime 修复指定会话，不启动 Turn。 */
  repairTeamSession(identity: TeamIdentity, signal: AbortSignal): Promise<void>
  /** 恢复应用关闭前未暂停的队列。 */
  restore(): Promise<void>
  /** 停止接收新任务、取消活动 Turn，并等待日志收尾。 */
  shutdown(): Promise<void>
}
/** 流片段批次、已提交事件、控制快照与宿主错误共用的窗口出口。 */
export interface SessionEventForwardingPort {
  /**
   * @param update 可序列化更新。
   * @param recipients 成员更新只发给这些 WebContents；省略时广播。
   * @throws Error 发送失败，调用方只报告，不中断 Runtime。
   */
  sendSessionUpdateToRenderer(update: SessionUpdate, recipients?: ReadonlySet<number>): void | Promise<void>
}
/** 每个对话的短操作尾链与控制版本；不保存模型配置或凭据。 */
interface SessionIpcState {
  tail: Promise<void>
  revision: number
}

/** Control snapshots are held until their committed events have been forwarded. */
interface ActiveSessionDelivery {
  throughSeq: number
  pendingState?: Extract<SessionUpdate, { kind: "state" }>
}

/** 一个活动对话尚未发送的片段及其一次性定时器。 */
interface PendingSessionStream {
  events: AssistantBlockStreamEvent[]
  timer: ReturnType<typeof setTimeout>
}

/** IPC 形状校验后的正文与尚未验证的文件引用。 */
interface RawMessageContent {
  content: UserMessageContent["content"]
  fileReferences?: unknown
}

/**
 * 注册 Session IPC，管理活动实例，并在成功持久化后发送更新。
 * @param ipcMain 主进程注册端口。
 * @param createRuntime 按联合身份构造 Runtime 的工厂。
 * @param onCompletionFailure 宿主错误记录出口。
 * @param eventForwarding 存活窗口更新出口；测试可省略。
 * @param paths 索引核对需要的既有数据库路径；单元测试可省略。
 * @param team 负责 Team 工具与空闲唤醒的桌面调度器。
 * @returns 供启动、退出和 Team 工具唤醒使用的调度入口。
 * @throws Error 注册重复、请求参数无效或短操作失败时抛给 IPC 调用方。
 */
export function registerSessionIpcHandlers(
  ipcMain: IpcMainHandlePort,
  createRuntime: CreateSessionRuntime,
  onCompletionFailure: HandleSessionCompletionFailure,
  eventForwarding: SessionEventForwardingPort = { sendSessionUpdateToRenderer: () => {} },
  paths?: Pick<ConfigFilePaths, "rootDir" | "workspaceDatabasePath" | "metaDatabasePath">,
  team?: TeamMode,
): SessionDispatch {
  const activeSessions = new Map<string, SessionRuntime>()
  const teamStopReasons = new WeakMap<SessionRuntime, string | undefined>()
  const sessionIpcStates = new Map<string, SessionIpcState>()
  const activeDeliveries = new WeakMap<SessionRuntime, ActiveSessionDelivery>()
  const pendingStreams = new Map<string, PendingSessionStream>()
  const processing = new Set<Promise<void>>()
  const runtimeDatabasePath = paths && join(paths.rootDir, SESSION_RUNTIME_DATABASE_FILE)
  let exiting = false

  /**
   * 附加经主进程校验的文件引用；没有引用时沿用纯文本输入。
   * @param projectId 当前对话所属项目。
   * @param input 已通过请求形状校验的消息。
   * @returns 文本与可选引用，供 Runtime 原子提交或排队。
   * @throws Error 当引用缺少关联目录、文件或正确的正文位置时抛出。
   */
  async function messageContent(projectId: ProjectId, input: RawMessageContent): Promise<UserMessageContent> {
    const { content, fileReferences } = input
    if (fileReferences === undefined) return { content }
    if (!paths || content.length !== 1) throw new TypeError("文件引用需要单个项目消息文本块")
    return { content, fileReferences: await validateMessageFileReferences(paths.workspaceDatabasePath, projectId, content[0].text, fileReferences) }
  }

  /**
   * @param projectId 分组。
   * @param sessionId 对话。
   * @returns 不含拼接歧义的身份。
   */
  function keyOf(projectId: string, sessionId: string): string { return JSON.stringify([projectId, sessionId]) }
  /** 按成员联合身份索引订阅窗口。 */
  const memberSubscribers = new Map<string, Set<number>>()
  const consoleSubscribers = new Map<string, { recipients: Set<WebContents>; update: TeamConsoleUpdate }>()
  /** 每个文档只注册一次生命周期清理。 */
  const watchedSenders = new Set<number>()

  /**
   * 在主文档离开或进程退出时清空该窗口的订阅。
   * @param sender 已由可信 IPC 检查的主窗口。
   */
  function watchSender(sender: WebContents): void {
    if (watchedSenders.has(sender.id)) return
    const senderId = sender.id
    watchedSenders.add(senderId)
    /** 清理窗口的订阅和当前文档的监听。 */
    function clear(): void {
      watchedSenders.delete(senderId)
      for (const [key, recipients] of memberSubscribers) {
        recipients.delete(senderId)
        if (recipients.size === 0) memberSubscribers.delete(key)
      }
      for (const [key, { recipients }] of consoleSubscribers) {
        recipients.delete(sender)
        if (!recipients.size) consoleSubscribers.delete(key)
      }
      sender.removeListener("destroyed", clear)
      sender.removeListener("render-process-gone", clear)
      sender.removeListener("did-start-navigation", onNavigation)
    }
    /**
     * @param navigation 主进程提供的导航信息，hash 路由继续使用原文档。
     */
    function onNavigation(navigation: WebContentsDidStartNavigationEventParams): void {
      if (navigation.isMainFrame && !navigation.isSameDocument) clear()
    }
    sender.on("destroyed", clear)
    sender.on("render-process-gone", clear)
    sender.on("did-start-navigation", onNavigation)
  }

  /**
   * @param key 联合身份。
   * @returns 懒创建的版本与短操作状态。
   */
  function stateOf(key: string): SessionIpcState {
    let state = sessionIpcStates.get(key)
    if (!state) { state = { tail: Promise.resolve(), revision: 0 }; sessionIpcStates.set(key, state) }
    return state
  }
  /**
   * @param key 联合身份。
   * @param action 只覆盖短操作的异步任务。
   * @returns 独立传播本次失败的结果。
   */
  function serial<T>(key: string, action: () => Promise<T>): Promise<T> {
    const state = stateOf(key)
    const result = state.tail.then(action)
    state.tail = result.then(() => {}, () => {})
    return result
  }
  /**
   * 取走一个对话的待发批次，同时解除其定时器。
   * @param key 对话联合身份。
   * @returns 待发送的片段，或没有待发数据时的 undefined。
   */
  function takeStreamBatch(key: string): AssistantBlockStreamEvent[] | undefined {
    const batch = pendingStreams.get(key)
    if (!batch) return undefined
    pendingStreams.delete(key)
    clearTimeout(batch.timer)
    return batch.events
  }
  /**
   * 立即推送更新。已提交事件、控制状态和错误同时结清前面的流片段。
   * @param update 待发送的更新。
   * @param role 热路径已知的持久化角色；其他调用按联合身份查询。
   * @returns 发送尝试完成；传输失败交给宿主。
   */
  async function send(update: SessionUpdate, role?: SessionKind): Promise<void> {
    const key = keyOf(update.projectId, update.sessionId)
    const streamEvents = update.kind === "stream" ? undefined : takeStreamBatch(key)
    try {
      const member = (role ?? team?.store.identity(update.projectId, update.sessionId)?.role) === "member"
      const recipients = member ? memberSubscribers.get(key) : undefined
      if (member && !recipients?.size) return
      const outgoing = update.kind === "event" ? { ...update, event: publicSessionEvent(update.event) } : update
      await eventForwarding.sendSessionUpdateToRenderer(
        streamEvents ? { ...outgoing, streamEvents } : outgoing, recipients,
      )
    }
    catch (error) { onCompletionFailure({ sessionId: update.sessionId, turn: "event" in update ? update.event.turn ?? 0 : 0, error }) }
  }
  /**
   * @param projectId 分组。
   * @param runtime 实例。
   * @param stage 失败环节。
   * @param error 原错误。
   * @returns 报告完成。
   */
  async function report(projectId: string, runtime: SessionRuntime, stage: "runtime" | "index", error: unknown): Promise<void> {
    onCompletionFailure({ sessionId: runtime.sessionId, turn: runtime.currentTurn ?? 0, error })
    await send({ kind: "error", projectId, sessionId: runtime.sessionId, stage,
      error: normalizeError(error, "runtime", stage === "index" ? "SESSION_INDEX_FAILED" : "SESSION_RUNTIME_FAILED") })
  }
  /**
   * @param projectId 分组。
   * @param runtime 实例。
   * @returns 索引检查完成；错误不会撤销日志。
   */
  async function index(projectId: string, runtime: SessionRuntime): Promise<void> {
    if (!paths) return
    try { await reconcileWorkspaceSessions(paths, projectId) }
    catch (error) { await report(projectId, runtime, "index", error) }
  }
  /**
   * @param key 联合身份。
   * @param snapshot 已提交历史与控制状态。
   * @returns 新版本控制快照。
   */
  function controlOf(key: string, snapshot: SessionRuntimeSnapshot): SessionControl {
    const state = stateOf(key)
    const { events: _events, streamEvents: _streamEvents, settings, ...control } = snapshot
    return { ...control, revision: ++state.revision,
      currentModel: settings.currentModel, sandboxMode: settings.sandboxMode }
  }
  /**
   * @param projectId 分组。
   * @param runtime 实例。
   * @returns 当前快照发布完成。
   */
  async function publishState(projectId: string, runtime: SessionRuntime): Promise<void> {
    const key = keyOf(projectId, runtime.sessionId)
    const newer = activeSessions.get(key)
    if (newer && newer !== runtime) return
    const snapshot = await runtime.readSnapshot()
    if (snapshot.phase === "idle" && activeSessions.get(key) === runtime) return
    const control = controlOf(key, snapshot)
    await sendState(runtime, { kind: "state", projectId, sessionId: runtime.sessionId, control })
  }

  /**
   * Holds a control snapshot while the event stream is still forwarding the records it references.
   * @param runtime Source of the snapshot.
   * @param update Snapshot and optional sidebar summary.
   */
  async function sendState(runtime: SessionRuntime, update: Extract<SessionUpdate, { kind: "state" }>): Promise<void> {
    const delivery = activeDeliveries.get(runtime)
    if (delivery && (delivery.pendingState || update.control.throughSeq > delivery.throughSeq)) {
      const summary = update.summary ?? delivery.pendingState?.summary
      update = { ...update, ...(summary && { summary }) }
      if (update.control.throughSeq > delivery.throughSeq) {
        delivery.pendingState = update
        return
      }
      delivery.pendingState = undefined
    }
    await send(update)
  }
  /**
   * @param projectId 分组。
   * @param sessionId 对话。
   * @param teamIdentity 仅 Team 首发时显式传入待提交的身份。
   * @returns 身份匹配并能通知状态的实例。
   * @throws Error 工厂返回其他身份。
   */
  function createActive(projectId: ProjectId, sessionId: string, teamIdentity?: TeamIdentity): SessionRuntime {
    if (exiting) throw new Error("应用正在退出")
    const key = keyOf(projectId, sessionId)
    const runtime = createRuntime(projectId, sessionId, () => {
      void serial(key, () => publishState(projectId, runtime)).catch((error) => report(projectId, runtime, "runtime", error))
    }, teamIdentity)
    if (runtime.sessionId !== sessionId) { runtime.close(); throw new Error("SessionRuntime 工厂返回了错误实例") }
    if (teamIdentity) teamStopReasons.set(runtime, undefined)
    activeSessions.set(key, runtime)
    return runtime
  }
  /**
   * @param projectId 分组。
   * @param runtime 活动实例。
   * @param run 首轮提交和活动期完成任务。
   * @param identity Team 的持久化身份，用于窗口分流和结束状态结算。
   */
  function observe(
    projectId: ProjectId, runtime: SessionRuntime,
    run: Pick<SessionRuntimeProcessing, "completion"> & Partial<Pick<SessionRuntimeProcessing, "started">>,
    identity?: TeamIdentity,
  ): void {
    const { sessionId } = runtime
    const key = keyOf(projectId, sessionId)
    const sessionKind = identity?.role ?? "ordinary"
    const delivery: ActiveSessionDelivery = { throughSeq: 0 }
    activeDeliveries.set(runtime, delivery)
    let turn: number | undefined
    let interruption: string | undefined
    let indexing = Promise.resolve()
    /**
     * @returns 当前待发批次的发送结果；关键更新已结批时为 undefined。
     */
    function flushStream(): Promise<void> | undefined {
      const streamEvents = takeStreamBatch(key)
      if (streamEvents) return send({ kind: "stream", projectId, sessionId, streamEvents }, sessionKind)
    }
    const consuming = (async () => {
      for await (const event of runtime.events) {
        if ("streamSeq" in event) {
          const batch = pendingStreams.get(key)
          if (batch) batch.events.push(event)
          else pendingStreams.set(key, {
            events: [event], timer: setTimeout(() => { void flushStream() }, STREAM_BATCH_INTERVAL_MS),
          })
          continue
        }
        if (event.type === "turn/start") turn = event.turn
        if (event.type === "turn/end" && event.reason !== "completed") {
          interruption ??= event.reason === "stopped" ? "Team 会话已停止" : "Team 会话运行失败"
        }
        await send({ kind: "event", projectId, sessionId, event, ...(event.seq === 1 && { sessionKind }) }, sessionKind)
        delivery.throughSeq = event.seq
        const pending = delivery.pendingState
        if (pending && pending.control.throughSeq <= delivery.throughSeq) {
          delivery.pendingState = undefined
          await send(pending, sessionKind)
        }
        if (sessionKind !== "member" && (event.type === "user/message" || event.type === "turn/end")) {
          /** Directory I/O cannot delay upcoming events behind a snapshot that already references them. */
          indexing = indexing.then(() => index(projectId, runtime))
          void indexing.catch(() => {})
        }
      }
    })().catch((error: unknown) => {
      interruption ??= normalizeError(error, "runtime", "TEAM_EVENT_FAILED").message
      return report(projectId, runtime, "runtime", error)
    })
    void run.started?.catch(() => {})
    const completion = run.completion.catch((error: unknown) => {
      interruption = normalizeError(error, "runtime", "TEAM_TURN_FAILED").message
      return report(projectId, runtime, "runtime", error)
    })
      .then(async () => {
        await consuming
        const finalBatch = flushStream()
        if (finalBatch) await finalBatch
        await indexing
        activeDeliveries.delete(runtime)
        await serial(key, async () => {
          const active = activeSessions.get(key)
          if (active && active !== runtime) return
          activeSessions.delete(key)
          try { await publishState(projectId, runtime) }
          catch (error) {
            interruption ??= normalizeError(error, "runtime", "TEAM_SETTLE_FAILED").message
            throw error
          } finally {
            const reason = teamStopReasons.get(runtime) ?? interruption ?? (runtime.stopped ? "Team 会话已停止" : undefined)
            if (identity) team?.settled(identity, reason === undefined ? undefined : { reason, turn })
          }
        })
        kick(projectId, runtime.sessionId)
      }).catch((error) => report(projectId, runtime, "runtime", error))
      .finally(() => {
        if (activeSessions.get(key) === runtime) activeSessions.delete(key)
        processing.delete(completion)
      })
    processing.add(completion)
  }

  /**
   * 拒绝访问已归档的会话。
   * @param projectId 所属项目。
   * @param sessionId 会话身份。
   * @throws Error 会话已归档或数据库不可读取时抛出。
   */
  function requireNormalSession(projectId: ProjectId, sessionId: string): void {
    if (runtimeDatabasePath && isSessionArchived(runtimeDatabasePath, projectId, sessionId)) throw new Error("请先在设置中恢复已归档的对话")
  }

  /**
   * 激活已持久化的可消费队列，等待现有实例收尾时由其回调再次检查。
   * @param projectId 所属 Project。
   * @param sessionId 目标 Session。
   */
  function kick(projectId: ProjectId, sessionId: string): void {
    if (exiting || runtimeDatabasePath === undefined) return
    const key = keyOf(projectId, sessionId)
    void serial(key, async () => {
      if (exiting || activeSessions.has(key) || isSessionArchived(runtimeDatabasePath, projectId, sessionId) || new SessionMessageQueue(runtimeDatabasePath, projectId, sessionId).read(true).length === 0) return
      const identity = team?.store.identity(projectId, sessionId)
      if (identity?.role === "member" || (identity && !team?.acquire(identity))) return
      let runtime: SessionRuntime | undefined
      try {
        runtime = createActive(projectId, sessionId, identity)
        observe(projectId, runtime, runtime.processMessageQueue(), identity)
      } catch (error) {
        activeSessions.delete(key)
        runtime?.close()
        if (identity) team?.settled(identity, { reason: normalizeError(error, "runtime", "TEAM_START_FAILED").message })
        throw error
      }
    }).catch((error) => onCompletionFailure({ sessionId, turn: 0, error }))
  }

  /**
   * 将空闲通知唤醒送入同一会话串行入口，取得持久运行资格后再创建 Runtime。
   * @param identity 持久化的 Router 或成员会话身份。
   */
  function wake(identity: TeamIdentity, trigger: TeamSessionStartTrigger = "polling"): void {
    const { projectId, sessionId } = identity
    const key = keyOf(projectId, sessionId)
    void serial(key, async () => {
      if (exiting || activeSessions.has(key) || !team?.acquire(identity, true, trigger)) return
      let runtime: SessionRuntime | undefined
      try {
        runtime = createActive(projectId, sessionId, identity)
        observe(projectId, runtime, runtime.processTeamNotifications(), identity)
      } catch (error) {
        activeSessions.delete(key)
        runtime?.close()
        team.settled(identity, { reason: normalizeError(error, "runtime", "TEAM_WAKE_FAILED").message })
        throw error
      }
    }).catch((error) => onCompletionFailure({ sessionId, turn: 0, error }))
  }
  /**
   * @param projectId 分组。
   * @param sessionId 对话。
   * @param action 快照或设置短操作。
   * @returns 操作结果；临时实例始终关闭。
   */
  async function withRuntime<T>(projectId: ProjectId, sessionId: string, action: (runtime: SessionRuntime) => Promise<T>): Promise<T> {
    requireNormalSession(projectId, sessionId)
    const active = activeSessions.get(keyOf(projectId, sessionId))
    if (active) return action(active)
    const runtime = createRuntime(projectId, sessionId)
    if (runtime.sessionId !== sessionId) { runtime.close(); throw new Error("SessionRuntime 工厂返回了错误实例") }
    try {
      const identity = team?.store.identity(projectId, sessionId)
      if (!identity || !team?.isInterrupted(identity)) {
        const before = (await runtime.readEvents()).length
        await runtime.repairSession()
        const snapshot = await runtime.readSnapshot()
        for (const event of snapshot.events.slice(before)) await send({ kind: "event", projectId, sessionId, event })
        await index(projectId, runtime)
      }
      return await action(runtime)
    } finally { runtime.close() }
  }

  /**
   * 修复中断 Team 会话的持久事件并同步补写结果。
   * @param identity 等待恢复的持久会话身份。
   * @param signal 本次恢复的宿主时限和退出信号。
   * @throws Error 当会话仍活跃、检查失败、取消或日志修复失败时拒绝。
   */
  async function repairTeamSession(identity: TeamIdentity, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const { projectId, sessionId } = identity
    if (exiting || activeSessions.has(keyOf(projectId, sessionId))) throw new Error("Team 会话当前无法恢复")
    const runtime = createRuntime(projectId, sessionId, undefined, identity)
    if (runtime.sessionId !== sessionId) { runtime.close(); throw new Error("SessionRuntime 工厂返回了错误实例") }
    const cancel = () => runtime.close()
    signal.addEventListener("abort", cancel, { once: true })
    try {
      const before = (await runtime.readEvents()).length
      signal.throwIfAborted()
      await runtime.repairSession()
      signal.throwIfAborted()
      const snapshot = await runtime.readSnapshot()
      signal.throwIfAborted()
      for (const event of snapshot.events.slice(before)) {
        await send({ kind: "event", projectId, sessionId, event }, identity.role)
      }
      if (identity.role === "router") await index(projectId, runtime)
    } finally {
      signal.removeEventListener("abort", cancel)
      runtime.close()
    }
  }

  /**
   * 通过普通或 Team 首发入口提交首条用户消息。
   * @param rawProjectId IPC 所属 Project。
   * @param rawInput 首发输入。
   * @param mode Team 调度器，普通入口省略。
   * @returns 会话和首个 Turn 身份，Team 同时返回 Workspace ID。
   */
  async function start(rawProjectId: unknown, rawInput: unknown, mode?: TeamMode) {
    const projectId = requireProjectId(rawProjectId)
    const { model, sandboxMode, ...rawMessage } = requireUserMessageInput(rawInput)
    const sessionId = SessionRuntime.createSessionId()
    const key = keyOf(projectId, sessionId)
    return serial(key, async () => {
      const input = { ...await messageContent(projectId, rawMessage), model, ...(sandboxMode === undefined ? {} : { sandboxMode }) }
      const identity = mode?.router(projectId, sessionId, sandboxMode ?? DEFAULT_SESSION_SANDBOX_MODE)
      const runtime = createActive(projectId, sessionId, identity)
      let committed = false
      try {
        const started = await runtime.startNewSession(input, paths === undefined ? undefined : async (title, stopSignal) => {
          try {
            await serial(key, async () => {
              if (stopSignal.aborted || !updateSessionMetaNameIfDefault(paths.metaDatabasePath, projectId, sessionId, title)) return
              await reconcileWorkspaceSessions(paths, projectId)
              const source = activeSessions.get(key) ?? runtime
              const snapshot = await source.readSnapshot()
              const summary = { sessionId, name: snapshot.settings.name, updatedAt: snapshot.events.at(-1)?.createdAt ?? new Date().toISOString() }
              await sendState(source, { kind: "state", projectId, sessionId, control: controlOf(key, snapshot), summary })
            })
          } catch (error) {
            onCompletionFailure({ sessionId, turn: 1, error })
          }
        }, identity && ((db) => insertTeamWorkspace(db, identity)))
        committed = true
        observe(projectId, runtime, runtime.processMessageQueue(started), identity)
        await index(projectId, runtime)
        if (identity) mode?.emitWorkspaceChange(identity)
        return { sessionId, turn: started.turn, ...(identity && { workspaceId: identity.workspaceId }) }
      } catch (error) {
        activeSessions.delete(key)
        runtime.close()
        if (identity && committed) mode?.settled(identity, { reason: normalizeError(error, "runtime", "TEAM_START_FAILED").message, turn: 1 })
        if (identity && !committed) {
          try { await mode?.cleanupOrphanWorkspace(identity) }
          catch (cleanupError) { onCompletionFailure({ sessionId, turn: 1, error: cleanupError }) }
        }
        throw error
      }
    })
  }
  if (runtimeDatabasePath && paths) {
    for (const [channel, status] of [
      [SESSION_IPC_CHANNELS.archiveSession, "archived"],
      [SESSION_IPC_CHANNELS.restoreSession, "normal"],
    ] as const) {
      ipcMain.handle(channel, (_event, rawProjectId, rawSessionId) => {
        const projectId = requireProjectId(rawProjectId), sessionId = requireSessionId(rawSessionId)
        const key = keyOf(projectId, sessionId)
        return serial(key, async () => {
          if (status === "archived" && activeSessions.has(key)) throw new Error("请先等待对话运行结束")
          await reconcileWorkspaceSessions(paths, projectId)
          updateSessionStatus(runtimeDatabasePath, projectId, sessionId, status)
          if (status === "normal") {
            kick(projectId, sessionId)
            team?.resumeArchivedTeam(projectId, sessionId)
          }
        })
      })
    }
    ipcMain.handle(SESSION_IPC_CHANNELS.listArchivedSessions, async () => {
      const groups = await Promise.all([...listArchivedSessionIds(runtimeDatabasePath)].map(async ([projectId, ids]) => {
        await reconcileWorkspaceSessions(paths, projectId)
        const workspace = projectId === "default" ? readDefaultWorkspace(paths.workspaceDatabasePath)
          : readProjectWorkspace(paths.workspaceDatabasePath, projectId)
        return workspace.sessions.filter((session) => ids.has(session.id)).map((session) => ({
          projectId, sessionId: session.id, name: session.name, updatedAt: session.updatedAt,
          kind: team?.store.identity(projectId, session.id)?.role === "router" ? "router" : "ordinary",
        }))
      }))
      return groups.flat()
    })
  }

  ipcMain.handle(SESSION_IPC_CHANNELS.startNewSession, (_event, projectId, input) => start(projectId, input))
  if (team) {
    ipcMain.handle(START_TEAM_SESSION_CHANNEL, (_event, projectId, input) => start(projectId, input, team))
    /**
     * @param projectId 目标项目。
     * @param routerId 必须是同项目的 Router。
     * @returns 已验证的团队身份。
     * @throws Error 当会话不是 Router 时。
     */
    const requireRouter = (projectId: ProjectId, routerId: unknown): TeamIdentity => {
      requireNormalSession(projectId, requireSessionId(routerId))
      const identity = team.store.identity(projectId, requireSessionId(routerId))
      if (identity?.role !== "router") throw new Error("团队 Router 不存在")
      return identity
    }
    ipcMain.handle(TEAM_CONSOLE_CHANNELS.snapshot, (_event, projectId, routerId) =>
      team.store.getConsoleSnapshot(requireRouter(requireProjectId(projectId), routerId), team.readConfig().pollingInterval))
    ipcMain.handle(TEAM_CONSOLE_CHANNELS.events, (_event, projectId, routerId, query) => {
      const router = requireRouter(requireProjectId(projectId), routerId)
      return team.store.listConsoleEvents(router, requireTeamConsoleEventsQuery(query))
    })
    for (const channel of [TEAM_CONSOLE_CHANNELS.subscribe, TEAM_CONSOLE_CHANNELS.unsubscribe]) {
      ipcMain.handle(channel, (event, projectId, routerId) => {
        const router = requireRouter(requireProjectId(projectId), routerId)
        const sender = (event as IpcMainInvokeEvent | undefined)?.sender
        if (!sender || sender.isDestroyed()) throw new Error("订阅窗口不可用")
        const key = keyOf(router.projectId, router.routerId)
        const subscription = consoleSubscribers.get(key)
        if (channel === TEAM_CONSOLE_CHANNELS.subscribe) {
          const { projectId, routerId, workspaceId } = router
          const entry = subscription ?? { recipients: new Set<WebContents>(),
            update: { projectId, routerId, workspaceId, latestEventSeq: team.store.latestConsoleEventSeq(router) } }
          watchSender(sender)
          entry.recipients.add(sender)
          consoleSubscribers.set(key, entry)
        } else if (subscription) {
          subscription.recipients.delete(sender)
          if (!subscription.recipients.size) consoleSubscribers.delete(key)
        }
      })
    }
    ipcMain.handle(TEAM_SESSION_CHANNELS.list, (_event, rawProjectId, routerId) => {
      const router = requireRouter(requireProjectId(rawProjectId), routerId)
      return team.store.listMembers(router)
    })
    ipcMain.handle(TEAM_SESSION_CHANNELS.recover, async (event, rawProjectId, routerId, rawSessionId) => {
      const projectId = requireProjectId(rawProjectId)
      const router = requireRouter(projectId, routerId)
      requireRouterPage(event, router)
      const member = team.store.identity(projectId, requireSessionId(rawSessionId))
      if (member?.role !== "member" || member.workspaceId !== router.workspaceId) throw new Error("成员不属于当前团队")
      await team.recover(member)
    })
    for (const channel of [TEAM_SESSION_CHANNELS.subscribe, TEAM_SESSION_CHANNELS.unsubscribe]) {
      ipcMain.handle(channel, (event, rawProjectId, routerId, rawSessionId) => {
        const projectId = requireProjectId(rawProjectId)
        const router = requireRouter(projectId, routerId)
        const sessionId = requireSessionId(rawSessionId)
        const member = team.store.identity(projectId, sessionId)
        if (member?.role !== "member" || member.workspaceId !== router.workspaceId) throw new Error("成员不属于当前团队")
        const sender = (event as IpcMainInvokeEvent | undefined)?.sender
        if (!sender || sender.isDestroyed()) throw new Error("订阅窗口不可用")
        const key = keyOf(projectId, sessionId)
        if (channel === TEAM_SESSION_CHANNELS.subscribe) {
          watchSender(sender)
          const recipients = memberSubscribers.get(key) ?? new Set<number>()
          recipients.add(sender.id)
          memberSubscribers.set(key, recipients)
        } else {
          const recipients = memberSubscribers.get(key)
          recipients?.delete(sender.id)
          if (recipients?.size === 0) memberSubscribers.delete(key)
        }
      })
    }
    ipcMain.handle(TEAM_WAKEUP_CHANNELS.read, () => team.readConfig())
    ipcMain.handle(TEAM_WAKEUP_CHANNELS.update, (_event, input) => team.updateConfig(input))
  }
  ipcMain.handle(SESSION_IPC_CHANNELS.continueSession, async (event, rawProjectId, rawSessionId, rawInput) => {
    const projectId = requireProjectId(rawProjectId), sessionId = requireSessionId(rawSessionId)
    const rawMessage = requireContinueSessionInput(rawInput)
    const key = keyOf(projectId, sessionId)
    return serial(key, async () => {
      requireNormalSession(projectId, sessionId)
      const identity = team?.store.identity(projectId, sessionId)
      if (identity?.role === "member") throw new Error("Team Session 任务由所属 Router 派发")
      if (identity?.role === "router") requireRouterPage(event, identity)
      if (activeSessions.has(key)) throw new Error(`Session 正在运行，请使用 enqueueSessionMessage：${sessionId}`)
      const input = await messageContent(projectId, rawMessage)
      if (identity && team) {
        if (team.isInterrupted(identity)) await team.recover(identity, false)
        if (!team.acquire(identity)) throw new Error("Team 会话当前无法发送消息")
      }
      let runtime: SessionRuntime | undefined
      let observed = false
      try {
        runtime = createActive(projectId, sessionId, identity)
        await runtime.readEvents()
        runtime.enqueueSessionMessage(input, true)
        const run = runtime.processMessageQueue()
        observe(projectId, runtime, run, identity)
        observed = true
        const started = await run.started
        return { sessionId, turn: started.turn }
      } catch (error) {
        if (!observed) {
          activeSessions.delete(key)
          runtime?.close()
          if (identity) team?.settled(identity, { reason: normalizeError(error, "runtime", "TEAM_START_FAILED").message })
        }
        throw error
      }
    })
  })
  ipcMain.handle(SESSION_IPC_CHANNELS.enqueueSessionMessage, async (event, rawProjectId, rawSessionId, rawInput) => {
    const projectId = requireProjectId(rawProjectId), sessionId = requireSessionId(rawSessionId)
    const input = requireContinueSessionInput(rawInput, "enqueueSessionMessage 输入无效")
    return serial(keyOf(projectId, sessionId), async () => {
      const identity = team?.store.identity(projectId, sessionId)
      if (identity?.role === "member") throw new Error("Team Session 任务由所属 Router 派发")
      if (identity?.role === "router") requireRouterPage(event, identity)
      const runtime = activeSessions.get(keyOf(projectId, sessionId))
      if (!runtime) throw new Error(`Session 当前未运行，不能追加消息：${sessionId}`)
      const response = runtime.enqueueSessionMessage(await messageContent(projectId, input))
      try { await publishState(projectId, runtime) }
      catch (error) { await report(projectId, runtime, "runtime", error) }
      return response
    })
  })
  ipcMain.handle(SESSION_IPC_CHANNELS.stopSession, async (_event, rawProjectId, rawSessionId) => {
    const projectId = requireProjectId(rawProjectId), sessionId = requireSessionId(rawSessionId)
    return serial(keyOf(projectId, sessionId), async () => {
      const runtime = activeSessions.get(keyOf(projectId, sessionId))
      if (runtime) {
        const teamRun = teamStopReasons.has(runtime)
        if (teamRun) teamStopReasons.set(runtime, "用户停止了 Team 会话")
        try { runtime.stop() }
        catch (error) {
          if (!teamRun) throw error
          runtime.stop(false)
          await report(projectId, runtime, "runtime", error)
        }
        try { await publishState(projectId, runtime) }
        catch (error) { await report(projectId, runtime, "runtime", error) }
      } else if (runtimeDatabasePath) {
        const queue = new SessionMessageQueue(runtimeDatabasePath, projectId, sessionId)
        if (queue.read(true).length > 0) queue.pause()
      }
      return { sessionId }
    })
  })
  ipcMain.handle(SESSION_IPC_CHANNELS.getSessionData, async (_event, rawProjectId, rawSessionId): Promise<SessionData> => {
    const projectId = requireProjectId(rawProjectId), sessionId = requireSessionId(rawSessionId), key = keyOf(projectId, sessionId)
    return serial(key, () => withRuntime(projectId, sessionId, async (runtime) => {
      const snapshot = await runtime.readSnapshot()
      const last = snapshot.events.at(-1)
      const kind = team?.store.identity(projectId, sessionId)?.role ?? "ordinary"
      return { projectId, sessionId, kind, events: snapshot.events.map(publicSessionEvent),
        streamEvents: snapshot.streamEvents, latestSeq: last?.seq ?? 0,
        summary: { sessionId, name: snapshot.settings.name || INITIAL_SESSION_NAME, updatedAt: last?.createdAt ?? new Date().toISOString() },
        control: controlOf(key, snapshot) }
    }))
  })
  ipcMain.handle(SESSION_IPC_CHANNELS.renameSession, async (_event, rawProjectId, rawSessionId, name): Promise<SessionSummary> => {
    const projectId = requireProjectId(rawProjectId), sessionId = requireSessionId(rawSessionId)
    if (typeof name !== "string" || name.trim() === "") throw new TypeError("对话名称不能为空")
    const key = keyOf(projectId, sessionId)
    return serial(key, () => withRuntime(projectId, sessionId, async (runtime) => {
      await runtime.updateSettings({ name: name.trim() })
      const snapshot = await runtime.readSnapshot()
      if (paths) await reconcileWorkspaceSessions(paths, projectId)
      const summary = { sessionId, name: snapshot.settings.name, updatedAt: snapshot.events.at(-1)?.createdAt ?? new Date().toISOString() }
      await sendState(runtime, { kind: "state", projectId, sessionId, control: controlOf(key, snapshot), summary })
      return summary
    }))
  })
  ipcMain.handle(SESSION_IPC_CHANNELS.exportSessionMarkdown, async (_event, rawProjectId, rawSessionId): Promise<string> => {
    const projectId = requireProjectId(rawProjectId), sessionId = requireSessionId(rawSessionId)
    const key = keyOf(projectId, sessionId)
    return serial(key, async () => {
      requireNormalSession(projectId, sessionId)
      const active = activeSessions.get(key)
      const runtime = active ?? createRuntime(projectId, sessionId)
      try {
        if (runtime.sessionId !== sessionId) throw new Error("SessionRuntime 工厂返回了错误实例")
        const { events } = await runtime.readSnapshot()
        const blocksByStep = indexAssistantBlocks(events)
        const messages: string[] = []
        for (const event of events) {
          if (event.type !== "user/message" && event.type !== "assistant/message") continue
          const content = event.type === "user/message" ? event.message.content
            : (blocksByStep.get(stepKey(event.turn, event.step)) ?? []).map(({ block }) => block)
          const body = content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n\n")
          if (body.trim()) messages.push(`## ${event.type === "user/message" ? "用户" : "助手"}\n\n${body}`)
        }
        if (messages.length === 0) throw new Error("对话没有可复制的正文")
        return messages.join("\n\n")
      } finally {
        if (!active) runtime.close()
      }
    })
  })
  ipcMain.handle(SESSION_IPC_CHANNELS.updateSessionSettings, async (_event, rawProjectId, rawSessionId, rawPatch) => {
    const projectId = requireProjectId(rawProjectId), sessionId = requireSessionId(rawSessionId)
    const patch = requireSettingsPatch(rawPatch)
    return serial(keyOf(projectId, sessionId), () => withRuntime(projectId, sessionId, async (runtime) => {
      await runtime.updateSettings(patch)
      const control = controlOf(keyOf(projectId, sessionId), await runtime.readSnapshot())
      await sendState(runtime, { kind: "state", projectId, sessionId, control })
      return control
    }))
  })
  ipcMain.handle(SESSION_IPC_CHANNELS.decideSessionApproval, async (_event, rawProjectId, rawSessionId, rawApprovalId, decision) => {
    const projectId = requireProjectId(rawProjectId), sessionId = requireSessionId(rawSessionId), approvalId = requireSessionId(rawApprovalId)
    if (decision !== "approved" && decision !== "approved_and_persist" && decision !== "approved_and_persist_server" && decision !== "denied") throw new TypeError("审批决定无效")
    return serial(keyOf(projectId, sessionId), () => withRuntime(projectId, sessionId, async (runtime) => {
      const accepted = runtime.decideApproval(approvalId, decision)
      try { await publishState(projectId, runtime) }
      catch (error) { await report(projectId, runtime, "runtime", error) }
      return { accepted }
    }))
  })
  ipcMain.handle(SESSION_IPC_CHANNELS.answerSessionQuestion, async (_event, rawProjectId, rawSessionId, rawRequestId, answer) => {
    const projectId = requireProjectId(rawProjectId), sessionId = requireSessionId(rawSessionId), requestId = requireSessionId(rawRequestId)
    const key = keyOf(projectId, sessionId)
    return serial(key, async () => ({
      accepted: activeSessions.get(key)?.answerUserQuestion(requestId, answer) ?? false,
    }))
  })
  return {
    onWorkspaceChange(identity) {
      const selected = identity && consoleSubscribers.get(keyOf(identity.projectId, identity.routerId))
      if (identity) {
        if (!selected || !team) return
        selected.update.latestEventSeq = team.store.latestConsoleEventSeq(identity)
      }
      for (const { recipients, update } of selected ? [selected] : consoleSubscribers.values()) {
        for (const sender of recipients) {
          if (sender.isDestroyed()) continue
          try { sender.send(TEAM_CONSOLE_CHANNELS.update, update) }
          catch (error) { onCompletionFailure({ sessionId: update.routerId, turn: 0, error }) }
        }
      }
    },
    kick,
    wake,
    repairTeamSession,
    async restore() {
      if (runtimeDatabasePath !== undefined) {
        await team?.restore()
        for (const { projectId, sessionId } of listRunnableQueues(runtimeDatabasePath)) kick(projectId, sessionId)
      }
    },
    async shutdown() {
      exiting = true
      for (const runtime of activeSessions.values()) {
        if (teamStopReasons.has(runtime) && !teamStopReasons.get(runtime)) {
          teamStopReasons.set(runtime, "应用退出时取消了 Team 会话")
        }
        runtime.stop(false)
      }
      await Promise.allSettled([...sessionIpcStates.values()].map(({ tail }) => tail))
      await Promise.allSettled(processing)
    },
  }
}

/**
 * 确认可信主文档当前打开与发送或恢复请求对应的 Router 路由。
 * @param event 已通过桌面 IPC 来源检查的调用事件。
 * @param router 已从持久层验证的 Router 身份。
 * @throws Error 页面已经离开 Router 的会话路由时拒绝请求。
 */
function requireRouterPage(event: unknown, router: TeamIdentity): void {
  const url = (event as IpcMainInvokeEvent | undefined)?.senderFrame?.url
  const route = `#/sessions/${encodeURIComponent(router.projectId)}/${encodeURIComponent(router.sessionId)}`
  if (typeof url !== "string" || new URL(url).hash !== route) throw new Error("请在所属 Router 页面操作")
}

/**
 * @param value IPC 输入。
 * @returns 已校验首轮输入。
 * @throws TypeError 无效文本、模型或权限。
 */
function requireUserMessageInput(value: unknown): RawMessageContent & Pick<StartNewSessionInput, "model" | "sandboxMode"> {
  if (!isRecord(value) || !isTextContent(value.content) || !isModelRef(value.model) ||
    (value.sandboxMode !== undefined && !isSandboxMode(value.sandboxMode))) throw new TypeError("Session 输入无效")
  return { content: value.content, model: value.model, sandboxMode: value.sandboxMode, fileReferences: value.fileReferences }
}
/**
 * 校验已有对话的文本与可选引用字段，模型选择由 Session Meta 提供。
 * @param value Renderer 发来的未知值。
 * @param errorMessage 请求形状错误时的提示。
 * @returns 含文本与待验证引用的继续输入。
 * @throws TypeError 当内容无效或试图覆盖模型、权限时抛出。
 */
function requireContinueSessionInput(value: unknown, errorMessage = "继续对话输入无效"): RawMessageContent {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== "content" && key !== "fileReferences") || !isTextContent(value.content)) {
    throw new TypeError(errorMessage)
  }
  return { content: value.content, fileReferences: value.fileReferences }
}
/**
 * @param value IPC patch。
 * @returns 仅含已知设置字段的 patch。
 * @throws TypeError 空 patch 或未知字段。
 */
function requireSettingsPatch(value: unknown): Omit<SessionSettingsPatch, "name"> {
  if (!isRecord(value) || Object.keys(value).length === 0 || Object.keys(value).some((key) => key !== "model" && key !== "sandboxMode") ||
    ("model" in value && !isModelRef(value.model)) || ("sandboxMode" in value && !isSandboxMode(value.sandboxMode))) throw new TypeError("Session 设置无效")
  return value as Omit<SessionSettingsPatch, "name">
}
/**
 * @param value 待校验身份。
 * @returns 非空身份。
 * @throws TypeError 无效身份。
 */
function requireSessionId(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw new TypeError("sessionId 无效")
  return value
}
/**
 * @param value 权限值。
 * @returns 是否为已确定的权限模式。
 */
function isSandboxMode(value: unknown): value is SandboxMode { return SANDBOX_MODES.includes(value as SandboxMode) }
/**
 * @param value IPC 模型引用。
 * @returns 是否含恰好五个有效字段。
 */
function isModelRef(value: unknown): value is ModelRef {
  return isRecord(value) && Object.keys(value).length === 5 &&
    typeof value.providerId === "string" && value.providerId.length > 0 && typeof value.modelId === "string" && value.modelId.length > 0 &&
    typeof value.name === "string" && value.name.length > 0 &&
    typeof value.reasoningLevel === "string" && value.reasoningLevel.trim() !== "" &&
    (value.protocol === "anthropic_messages" || value.protocol === "chat_completions" || value.protocol === "responses")
}
/**
 * @param value IPC 文本数组。
 * @returns 是否只有文本块。
 */
function isTextContent(value: unknown): value is UserMessageContent["content"] {
  return Array.isArray(value) && value.every((block) => isRecord(block) && block.type === "text" && typeof block.text === "string")
}
/**
 * @param value 未知值。
 * @returns 是否为普通对象。
 */
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value) }
