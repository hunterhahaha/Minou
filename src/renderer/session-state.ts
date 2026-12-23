/** 工作区生命周期内的原始事件缓存与纯展示投影，不保存凭据或模型 Adapter。 */
import type { JSONContent } from "@tiptap/core"
import type { AssistantContentBlock, ModelTextBlock } from "../../runtime/model/src/types.ts"
import type { SessionEvent, SessionLiveEvent, UserMessageContent } from "../../runtime/session/src/events.ts"
import { isUpdatePlanParams, type PlanStep } from "../../runtime/tools/src/plan/types.ts"
import type { MinouPreloadApi, SessionControl, SessionData, SessionKind, SessionSummary, SessionUpdate } from "../preload/session-api.ts"

/** 联合身份使用 JSON 数组编码。 */
export type SessionKey = string

/**
 * 从同一会话的已提交调用和结果中读取当前计划。
 * @param events 历史与实时消息合并后的会话事件，按持久化序号排列。
 * @returns 最近成功更新的完整计划，空数组表示已清空，无成功调用时返回 undefined。
 */
export function latestSessionPlan(events: readonly SessionLiveEvent[]): readonly PlanStep[] | undefined {
  const calls = new Map<string, unknown>()
  let plan: readonly PlanStep[] | undefined
  for (const event of events) {
    if (event.type === "assistant/block_end" && event.block.type === "tool_call" && event.block.name === "update_plan") {
      calls.set(event.eventId, event.block.arguments)
    } else if (event.type === "tool/result" && event.result.status === "success") {
      const args = calls.get(event.toolCallEventId)
      if (isUpdatePlanParams(args)) plan = args.plan
    }
  }
  return plan
}

/** 摘要、控制快照与操作状态独立于原始历史保存。 */
export interface SessionView {
  /** 主进程确认的会话角色，用于同步顶部模式。 */
  kind?: SessionKind
  /** 历史查询或实时状态更新返回的摘要。 */
  summary?: SessionSummary
  /** 摘要来源的版本；控制更新可以独立推进。 */
  summaryRevision?: number
  /** 已取得事件水位后生效的控制快照。 */
  control?: SessionControl
  /** 更高版本但尚未取得其 throughSeq 的快照。 */
  pendingControl?: SessionControl
  /** 正在执行首次加载或补查。 */
  loading?: boolean
  /** 历史查询失败；明确重试时清除。 */
  loadError?: string
  /** 命令或后台错误；下一次用户操作前清除。 */
  operationError?: string
  /** 当前正在提交用户操作，防止重复点击。 */
  busy?: boolean
  /** 当前活动 Turn 的实时已耗时（毫秒）；未运行或无有效 turn/start 时为 undefined。 */
  activeTurnElapsedMs?: number
}
/**
 * @param projectId 所属分组。
 * @param sessionId 对话或新聊天标识。
 * @returns 无拼接歧义的字典键。
 */
export function sessionKey(projectId: string, sessionId: string): SessionKey { return JSON.stringify([projectId, sessionId]) }
/**
 * @param event 持久化事件或活动 Step 的流片段。
 * @returns 事件的持久化序号，或该片段紧随的持久化序号。
 */
function eventAnchor(event: SessionLiveEvent): number {
  return "streamSeq" in event ? event.afterSeq : event.seq
}
/**
 * @param groups 历史和实时事件。
 * @returns 按两套序号合并的展示事件，已结束 Step 的流片段会被释放。
 * @throws Error 同一位置或同一身份冲突。
 */
export function mergeSessionEvents(...groups: readonly (readonly SessionLiveEvent[])[]): SessionLiveEvent[] {
  const events = new Map<string, SessionLiveEvent>()
  const positions = new Map<string, string>()
  const endedSteps = new Set<string>()
  const resets = new Map<string, number>()
  for (const group of groups) for (const event of group) {
    const previous = events.get(event.eventId)
    const position = eventPosition(event)
    if ((previous && (eventPosition(previous) !== position || eventAnchor(previous) !== eventAnchor(event))) ||
        (positions.has(position) && positions.get(position) !== event.eventId)) {
      throw new Error("对话事件身份冲突")
    }
    events.set(event.eventId, event)
    positions.set(position, event.eventId)
    if (event.type === "step/end") endedSteps.add(JSON.stringify([event.turn, event.step]))
    if (event.type === "assistant/stream_reset") {
      const step = JSON.stringify([event.turn, event.step])
      resets.set(step, Math.max(resets.get(step) ?? 0, event.streamSeq))
    }
  }
  return [...events.values()]
    .filter((event) => {
      if (!("streamSeq" in event)) return true
      const step = JSON.stringify([event.turn, event.step])
      return !endedSteps.has(step) && event.streamSeq >= (resets.get(step) ?? 0)
    })
    .sort((a, b) => eventAnchor(a) - eventAnchor(b) ||
      ("streamSeq" in a ? a.streamSeq : 0) - ("streamSeq" in b ? b.streamSeq : 0))
}
/**
 * @param event 持久化事件或活动 Step 的流片段。
 * @returns 在各自序号空间内的唯一位置。
 */
function eventPosition(event: SessionLiveEvent): string {
  return "streamSeq" in event ? JSON.stringify([event.turn, event.step, event.streamSeq]) : String(event.seq)
}
/**
 * @param events 已排序事件。
 * @returns 从 1 起连续取得的最后持久化序号。
 */
export function throughSeq(events: readonly SessionLiveEvent[]): number {
  let seq = 0
  for (const event of events) {
    if ("streamSeq" in event) continue
    if (event.seq !== seq + 1) break
    seq = event.seq
  }
  return seq
}
/**
 * @param error IPC 或缓存错误。
 * @returns 可显示的错误消息。
 */
export function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error) }

/**
 * 计算一对起止时间戳之间的非负毫秒差。
 * @param startCreatedAt Turn 开始事件的 ISO 时间字符串。
 * @param endCreatedAt Turn 结束事件的 ISO 时间字符串。
 * @returns 合法时间戳的非负差值（毫秒）；任一时间无效时返回 undefined。
 */
export function turnDurationMs(startCreatedAt: string, endCreatedAt: string): number | undefined {
  const start = Date.parse(startCreatedAt)
  const end = Date.parse(endCreatedAt)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined
  return Math.max(0, end - start)
}

/**
 * 查找当前尚未闭合 Turn 的 `turn/start` 毫秒时间戳。
 * @param events 单个对话的事件列表。
 * @param turn 可选的目标 Turn 编号；省略时匹配最后一个未闭合的 `turn/start`。
 * @returns 未闭合 `turn/start` 的时间戳（毫秒）；不存在或时间无效时返回 undefined。
 */
export function activeTurnStartedAt(events: readonly SessionLiveEvent[], turn?: number): number | undefined {
  const endedTurns = new Set<number>()
  let matched: Extract<SessionEvent, { type: "turn/start" }> | undefined
  for (const event of events) {
    if ("streamSeq" in event) continue
    if (event.type === "turn/end") endedTurns.add(event.turn)
    else if (event.type === "turn/start" && (turn === undefined || event.turn === turn)) matched = event
  }
  if (!matched || endedTurns.has(matched.turn)) return undefined
  const startedAt = Date.parse(matched.createdAt)
  return Number.isFinite(startedAt) ? startedAt : undefined
}

/**
 * 将 Turn 运行耗时格式化为紧凑的等宽可读文本。
 * @param durationMs 非负耗时毫秒数。
 * @param live 是否为运行中的实时计时；false 时小于 1 秒显示 `< 1s`。
 * @returns 面向界面展示的耗时字符串（如 `0s`、`< 1s`、`12s`、`1m 05s`、`1h 02m 05s`）。
 */
export function formatTurnDuration(durationMs: number, live = false): string {
  const clamped = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0
  if (!live && clamped < 1000) return "< 1s"
  const totalSeconds = live ? Math.floor(clamped / 1000) : Math.round(clamped / 1000)
  if (totalSeconds < 60) return `${totalSeconds}s`
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  const pad = (value: number) => String(value).padStart(2, "0")
  if (hours > 0) return `${hours}h ${pad(minutes)}m ${pad(seconds)}s`
  return `${minutes}m ${pad(seconds)}s`
}

/** 合并事件的身份、持久化水位、流前缀与轮次计时索引。 */
interface SessionEventIndex {
  /** 当前合并结果中保留的事件身份。 */
  ids: Set<string>
  committed: SessionEvent[]
  through: number
  committedGap: boolean
  streamSeqs: Map<string, number>
  streamGap: boolean
  endedSteps: Set<string>
  starts: Map<number, Extract<SessionEvent, { type: "turn/start" }>>
  latestStart?: Extract<SessionEvent, { type: "turn/start" }>
  endedTurns: Set<number>
}

/**
 * 更新连续水位、Step 流前缀与计时所需的 Turn 索引。
 * @param index 当前合并结果的索引。
 * @param event 已通过合并或追加校验的新事件。
 */
function indexEvent(index: SessionEventIndex, event: SessionLiveEvent): void {
  index.ids.add(event.eventId)
  if ("streamSeq" in event) {
    const step = JSON.stringify([event.turn, event.step])
    if (event.type !== "assistant/stream_reset" && event.streamSeq !== (index.streamSeqs.get(step) ?? 0) + 1) index.streamGap = true
    index.streamSeqs.set(step, event.streamSeq)
    return
  }
  if (event.seq !== index.through + 1) index.committedGap = true
  if (!index.committedGap) index.through = event.seq
  if (event.type === "step/end") index.endedSteps.add(JSON.stringify([event.turn, event.step]))
  if (event.type === "turn/start") {
    index.starts.set(event.turn, event)
    index.latestStart = event
  } else if (event.type === "turn/end") index.endedTurns.add(event.turn)
}

/**
 * Workspace 持有一个实例；路由卸载保留字典、草稿和未完成请求。
 * 变更通知携带对话键，首次加载和缺口修复共用同一个请求表。
 */
export class WorkspaceSessionState {
  private readonly eventIndexes = new Map<SessionKey, SessionEventIndex>()
  private readonly projections = new Map<SessionKey, SessionProjection>()
  /** 只有完整初始化后才建立键，空数组同样属于有效缓存。 */
  readonly sessionEventsByKey: Record<SessionKey, SessionLiveEvent[]> = {}
  /** 各对话控制、加载和操作状态。 */
  readonly sessionViewsByKey: Record<SessionKey, SessionView> = {}
  /** 对话及分组新聊天草稿。 */
  readonly draftsByKey: Partial<Record<SessionKey, JSONContent>> = {}
  /** 同一身份只允许一个历史请求。 */
  readonly sessionLoadsRef = new Map<SessionKey, Promise<void>>()
  /** 未初始化历史对话先收到的事件。 */
  readonly pendingEventsRef = new Map<SessionKey, SessionLiveEvent[]>()

  /** 唯一的历史查询出口；缓存命中不会调用。 */
  private readonly api: Pick<MinouPreloadApi, "getSessionData">
  /** Workspace 的 React 更新通知。 */
  private readonly changed: (key: SessionKey) => void
  /** 每个已订阅对话独立发布快照版本。 */
  private readonly listeners = new Map<SessionKey, Set<() => void>>()
  private readonly clockListeners = new Map<SessionKey, Set<() => void>>()
  private readonly revisions = new Map<SessionKey, number>()
  private readonly running = new Set<SessionKey>()

  /** 返回运行或停止中的会话数，供工作区顶栏读取。 */
  get runningCount(): number { return this.running.size }

  /**
   * @param key 对话或草稿身份。
   * @returns 供 React 比较的稳定版本。
   */
  version(key: SessionKey): number { return this.revisions.get(key) ?? 0 }

  /**
   * @param key 对话或草稿身份。
   * @param listener 该键变更后的通知。
   * @param clock 只订阅秒级计时变化。
   * @returns 解除监听的函数。
   */
  observe(key: SessionKey, listener: () => void, clock = false): () => void {
    const subscriptions = clock ? this.clockListeners : this.listeners
    const listeners = subscriptions.get(key) ?? new Set()
    listeners.add(listener)
    subscriptions.set(key, listeners)
    return () => {
      listeners.delete(listener)
      if (!listeners.size) subscriptions.delete(key)
    }
  }

  /**
   * @param key 已更新的视图或草稿身份。
   */
  private publish(key: SessionKey): void {
    const phase = this.sessionViewsByKey[key]?.control?.phase
    if (phase === "running" || phase === "stopping") this.running.add(key)
    else this.running.delete(key)
    this.revisions.set(key, this.version(key) + 1)
    this.listeners.get(key)?.forEach((listener) => listener())
    this.clockListeners.get(key)?.forEach((listener) => listener())
    this.changed(key)
  }
  /** 读取当前毫秒时间戳的时钟函数，默认使用系统时间。 */
  private readonly now: () => number
  /** 每个正在运行对话各自维护的实时计时器。 */
  private readonly turnTimers = new Map<SessionKey, { startedAt: number; timer: ReturnType<typeof setInterval> }>()
  /**
   * 构造一个由 Workspace 持有的缓存实例。
   * @param api preload 查询能力。
   * @param changed 通知状态改变的对话键。
   * @param now 可选的时钟函数，供测试注入确定时间。
   */
  constructor(api: Pick<MinouPreloadApi, "getSessionData">, changed: (key: SessionKey) => void, now: () => number = Date.now) {
    this.api = api
    this.changed = changed
    this.now = now
  }
  /**
   * 停止并清理指定对话的运行计时器及实时耗时缓存。
   * @param key 对话联合身份。
   */
  clearTimer(key: SessionKey): void {
    const active = this.turnTimers.get(key)
    if (active) {
      clearInterval(active.timer)
      this.turnTimers.delete(key)
    }
    const view = this.sessionViewsByKey[key]
    if (view && view.activeTurnElapsedMs !== undefined) view.activeTurnElapsedMs = undefined
  }
  /**
   * 移除已归档对话的历史、待合并事件和视图缓存，保留草稿。
   * @param key 对话联合身份。
   */
  forget(key: SessionKey): void {
    this.clearTimer(key)
    this.eventIndexes.delete(key)
    this.projections.delete(key)
    delete this.sessionEventsByKey[key]
    delete this.sessionViewsByKey[key]
    this.pendingEventsRef.delete(key)
    this.sessionLoadsRef.delete(key)
    this.publish(key)
  }
  /**
   * 清理当前工作区维护的所有对话计时器；在工作区卸载时调用。
   */
  dispose(): void {
    for (const key of [...this.turnTimers.keys()]) this.clearTimer(key)
  }
  /**
   * @param key 联合身份。
   * @returns 键是否已经完整初始化。
   */
  has(key: SessionKey): boolean { return Object.hasOwn(this.sessionEventsByKey, key) }
  /**
   * @param key 联合身份。
   * @returns 独立的视图状态；不创建事件条目。
   */
  view(key: SessionKey): SessionView { return this.sessionViewsByKey[key] ??= {} }
  /**
   * @param key 草稿身份。
   * @param document 新草稿；省略时清除。
   */
  setDraft(key: SessionKey, document?: JSONContent): void {
    if (document === undefined) delete this.draftsByKey[key]
    else this.draftsByKey[key] = document
    this.publish(key)
  }
  /**
   * @param key 对话身份。
   * @param patch 操作或加载状态。
   */
  setView(key: SessionKey, patch: Partial<SessionView>): void { Object.assign(this.view(key), patch); this.publish(key) }
  /**
   * @param projectId 分组。
   * @param sessionId 对话。
   * @param force 明确重试或缺口修复时允许查询缓存。
   * @returns 请求结束；失败保留已有数据并传播。
   */
  load(projectId: string, sessionId: string, force = false): Promise<void> {
    const key = sessionKey(projectId, sessionId)
    const existing = this.sessionLoadsRef.get(key)
    if (existing) return existing
    if (this.has(key) && !force) return Promise.resolve()
    this.setView(key, { loading: true, loadError: undefined })
    let succeeded = false
    const request = Promise.resolve().then(() => this.api.getSessionData(projectId, sessionId)).then((data) => {
      if (this.sessionLoadsRef.get(key) !== request) return
      this.applyData(data)
      succeeded = true
    }).catch((error: unknown) => {
      if (this.sessionLoadsRef.get(key) === request) this.setView(key, { loadError: errorMessage(error) })
      throw error
    }).finally(() => {
      if (this.sessionLoadsRef.get(key) !== request) return
      this.sessionLoadsRef.delete(key)
      this.setView(key, { loading: false })
      if (succeeded && this.needsRepair(key)) void this.load(projectId, sessionId, true).catch(() => {})
    })
    this.sessionLoadsRef.set(key, request)
    return request
  }
  /**
   * @param data 查询结果；合并请求期间已到达的事件，不覆盖较新控制版本。
   */
  applyData(data: SessionData): void {
    const key = sessionKey(data.projectId, data.sessionId)
    const merged = mergeSessionEvents(
      data.events, data.streamEvents, this.sessionEventsByKey[key] ?? [], this.pendingEventsRef.get(key) ?? [],
    )
    this.reindex(key, merged)
    this.sessionEventsByKey[key] = merged
    this.pendingEventsRef.delete(key)
    const view = this.view(key)
    view.kind = data.kind
    if (data.control.revision > (view.summaryRevision ?? -1)) {
      view.summary = data.summary
      view.summaryRevision = data.control.revision
    }
    this.acceptControl(key, data.control)
    this.releaseControl(key)
    this.syncTurnTimer(key)
    this.publish(key)
  }
  /**
   * @param update 工作区订阅到的整批流片段及随包到达的事件、控制或后台错误。
   */
  receive(update: SessionUpdate): void {
    const key = sessionKey(update.projectId, update.sessionId)
    if (update.kind === "event" || update.streamEvents !== undefined) {
      const event = update.kind === "event" ? update.event : undefined
      const incoming = event ? [...(update.streamEvents ?? []), event] : update.streamEvents ?? []
      if (!this.appendEvents(key, incoming)) {
        const merged = mergeSessionEvents(this.sessionEventsByKey[key] ?? [], this.pendingEventsRef.get(key) ?? [], incoming)
        this.reindex(key, merged)
        if (this.has(key) || event?.seq === 1) {
          this.sessionEventsByKey[key] = merged
          this.pendingEventsRef.delete(key)
        } else {
          this.pendingEventsRef.set(key, merged)
        }
      }
      if (update.kind === "event" && update.sessionKind !== undefined) this.view(key).kind = update.sessionKind
      this.releaseControl(key)
    }
    if (update.kind === "state") {
      const view = this.view(key)
      if (update.summary && update.control.revision > (view.summaryRevision ?? -1)) {
        view.summary = update.summary
        view.summaryRevision = update.control.revision
      }
      this.acceptControl(key, update.control)
    } else if (update.kind === "error") this.view(key).operationError = update.error.message
    this.syncTurnTimer(key)
    this.publish(key)
    if (this.needsRepair(key)) void this.load(update.projectId, update.sessionId, true).catch(() => {})
  }
  /**
   * @param key 身份。
   * @param control 设置响应或推送。
   */
  acceptControl(key: SessionKey, control: SessionControl): void {
    const view = this.view(key)
    const revision = Math.max(view.control?.revision ?? -1, view.pendingControl?.revision ?? -1)
    if (control.revision <= revision) return
    view.pendingControl = control
    this.releaseControl(key)
  }
  /**
   * @param key 身份。
   * @returns 是否已有正式缓存但缺少事件或状态对应的历史。
   */
  private needsRepair(key: SessionKey): boolean {
    if (!this.has(key)) return false
    const index = this.eventIndexes.get(key)!
    const last = this.sessionEventsByKey[key].at(-1)
    return index.streamGap || index.through < (last ? eventAnchor(last) : 0)
      || index.through < (this.view(key).pendingControl?.throughSeq ?? 0)
  }

  /**
   * @param key 会话身份。
   * @param events 已排序并过滤失效片段的合并结果。
   */
  private reindex(key: SessionKey, events: readonly SessionLiveEvent[]): void {
    const index: SessionEventIndex = {
      ids: new Set(), committed: [], through: 0, committedGap: false, streamSeqs: new Map(), streamGap: false,
      endedSteps: new Set(), starts: new Map(), endedTurns: new Set(),
    }
    for (const event of events) {
      indexEvent(index, event)
      if (!("streamSeq" in event)) index.committed.push(event)
    }
    const oldCommitted = this.eventIndexes.get(key)?.committed
    if (oldCommitted && oldCommitted.length === index.committed.length && oldCommitted.every((event, i) => event === index.committed[i])) {
      index.committed = oldCommitted
    }
    this.eventIndexes.set(key, index)
    const projection = this.projections.get(key)
    const previous = this.sessionEventsByKey[key]
    if (projection && previous) {
      for (let i = 0; i < projection.offset; i++) {
        if (previous[i] !== events[i]) {
          this.projections.delete(key)
          break
        }
      }
    }
  }

  /**
   * @param key 会话身份。
   * @returns 已加载的持久化事件；流式片段不会改变此快照。
   */
  committedEvents(key: SessionKey): readonly SessionEvent[] | undefined {
    return this.has(key) ? this.eventIndexes.get(key)?.committed : undefined
  }

  /**
   * 保留已闭合且与活动事件分离的轮次投影。回填旧轮次或更换历史前缀会使其失效。
   * @param key 会话身份。
   * @returns 已完成轮次和当前活动部分的展示序列。
   */
  project(key: SessionKey): readonly ChatDisplay[] {
    const events = this.sessionEventsByKey[key]
    if (!events) return []
    let cached = this.projections.get(key)
    if (cached?.source === events) return cached.display
    let suffix = events.slice(cached?.offset ?? 0)
    const previousMaxTurn = cached?.maxTurn ?? -Infinity
    if (!cached || suffix.some((event) => event.turn !== undefined && event.turn <= previousMaxTurn)) {
      cached = { offset: 0, maxTurn: -Infinity, prefix: [], display: [] }
      suffix = events
    }
    const lastByTurn = new Map<number, number>()
    suffix.forEach((event, i) => { if (event.turn !== undefined) lastByTurn.set(event.turn, i) })
    const open = new Set<number>()
    const closed = new Set<number>()
    let boundary = 0
    let furthest = -1
    let maxTurn = cached.maxTurn
    let sealedMaxTurn = maxTurn
    for (let i = 0; i < suffix.length; i++) {
      const event = suffix[i]
      if (event.turn !== undefined) {
        maxTurn = Math.max(maxTurn, event.turn)
        furthest = Math.max(furthest, lastByTurn.get(event.turn)!)
        if (event.type === "turn/end") {
          open.delete(event.turn)
          closed.add(event.turn)
        } else if (!closed.has(event.turn)) open.add(event.turn)
      }
      if (open.size === 0 && i >= furthest) {
        boundary = i + 1
        sealedMaxTurn = maxTurn
      }
    }
    const prefix = boundary ? cached.prefix.concat(projectSessionEvents(suffix.slice(0, boundary))) : cached.prefix
    const display = boundary === suffix.length ? prefix : prefix.concat(projectSessionEvents(suffix.slice(boundary)))
    this.projections.set(key, {
      source: events, offset: cached.offset + boundary, maxTurn: sealedMaxTurn, prefix, display,
    })
    return display
  }

  /**
   * 批量预检严格递增的尾部事件。重叠、乱序和流清理交给完整合并。
   * @param key 会话身份。
   * @param incoming 按接收顺序排列的批次。
   * @returns 批次已追加，或为空且无需更改历史。
   */
  private appendEvents(key: SessionKey, incoming: readonly SessionLiveEvent[]): boolean {
    const history = this.sessionEventsByKey[key]
    const index = this.eventIndexes.get(key)
    if (!history || !index) return false
    if (incoming.length === 0) return true
    // 有缺口时，排序末尾的流序号可能小于该 Step 之前已经见过的序号。
    if (index.streamGap) return false
    let last = history.at(-1)
    const ids = new Set<string>()
    const streamSeqs = new Map<string, number>()
    for (const event of incoming) {
      if (ids.has(event.eventId) || index.ids.has(event.eventId)) return false
      const anchor = eventAnchor(event)
      if (last && (anchor < eventAnchor(last) ||
        (anchor === eventAnchor(last) && (!("streamSeq" in event) || ("streamSeq" in last && event.streamSeq <= last.streamSeq))))) return false
      if ("streamSeq" in event) {
        const step = JSON.stringify([event.turn, event.step])
        if (event.type === "assistant/stream_reset" || index.endedSteps.has(step)) return false
        const previous = streamSeqs.get(step) ?? index.streamSeqs.get(step) ?? 0
        if (event.streamSeq <= previous) return false
        streamSeqs.set(step, event.streamSeq)
      } else if (event.type === "step/end") return false
      ids.add(event.eventId)
      last = event
    }
    const committed: SessionEvent[] = []
    for (const event of incoming) {
      indexEvent(index, event)
      if (!("streamSeq" in event)) committed.push(event)
    }
    if (committed.length) index.committed = index.committed.concat(committed)
    this.sessionEventsByKey[key] = history.concat(incoming)
    return true
  }

  /**
   * @param key 会话身份。
   * @param turn 指定的 Turn；省略时取最后开始的 Turn。
   * @returns 未结束轮次的开始时间。
   */
  private turnStartedAt(key: SessionKey, turn?: number): number | undefined {
    const index = this.eventIndexes.get(key)
    const start = turn === undefined ? index?.latestStart : index?.starts.get(turn)
    if (!start || index?.endedTurns.has(start.turn)) return undefined
    const time = Date.parse(start.createdAt)
    return Number.isFinite(time) ? time : undefined
  }
  /**
   * @param key 身份；状态只在其 throughSeq 已取得时生效。
   */
  private releaseControl(key: SessionKey): void {
    const view = this.view(key)
    if (this.has(key) && view.pendingControl && view.pendingControl.throughSeq <= this.eventIndexes.get(key)!.through) {
      view.control = view.pendingControl
      view.pendingControl = undefined
      this.syncTurnTimer(key)
    }
  }
  /**
   * 依据当前控制阶段与未闭合的 `turn/start` 同步该对话的实时计时器；
   * Turn 结束（收到 `turn/end`）或对话回到 `idle` 时立即清理计时器。
   * @param key 对话联合身份。
   */
  private syncTurnTimer(key: SessionKey): void {
    const view = this.sessionViewsByKey[key]
    const control = view?.control
    const isRunning = control?.phase === "running" || control?.phase === "stopping"
    const startedAt = isRunning ? this.turnStartedAt(key, control.currentTurn) : undefined
    if (startedAt === undefined || !view) {
      this.clearTimer(key)
      return
    }
    view.activeTurnElapsedMs = Math.max(0, this.now() - startedAt)
    const existing = this.turnTimers.get(key)
    if (existing?.startedAt === startedAt) return
    if (existing) {
      clearInterval(existing.timer)
      this.turnTimers.delete(key)
    }
    const timer = setInterval(() => {
      const currentView = this.sessionViewsByKey[key]
      const currentControl = currentView?.control
      const stillRunning = currentControl?.phase === "running" || currentControl?.phase === "stopping"
      if (!stillRunning || this.turnStartedAt(key, currentControl?.currentTurn) !== startedAt) {
        this.clearTimer(key)
        this.clockListeners.get(key)?.forEach((listener) => listener())
        return
      }
      currentView.activeTurnElapsedMs = Math.max(0, this.now() - startedAt)
      this.clockListeners.get(key)?.forEach((listener) => listener())
    }, 1000)
    if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
      timer.unref()
    }
    this.turnTimers.set(key, { startedAt, timer })
  }
}

/** 已闭合的事件前缀及对应的展示快照。 */
interface SessionProjection {
  source?: readonly SessionLiveEvent[]
  offset: number
  maxTurn: number
  prefix: ChatDisplay[]
  display: ChatDisplay[]
}

/** 一个 Step 的流式或权威正文。 */
export interface AssistantDisplay {
  /** Assistant Step 展示分支。 */
  kind: "assistant"
  /** 当前对话内由 Turn/Step 组成的稳定身份。 */
  id: string
  /** 内容所属的 Turn。 */
  turn: number
  /** Turn 内的模型请求编号。 */
  step: number
  /** 按块顺序排列的可见流式或权威内容。 */
  blocks: AssistantContentBlock[]
  /** 与 blocks 对齐的过滤前位置，供界面保留相邻块的组件身份。 */
  blockPositions: number[]
}
/** 复用原始事件的展示项；是否生成标签由页面决定。 */
export interface EventDisplay {
  /** 原始事件展示分支。 */
  kind: "event"
  /** 原始事件的稳定身份。 */
  id: string
  /** 展示来源；投影不改写该事件。 */
  event: SessionEvent
}
/** 进行中直接展示或结束后收入过程区域的内容。 */
export type ChatItem = AssistantDisplay | EventDisplay
/** 已收到 turn/end 的助手展示；用户消息继续作为独立项。 */
export interface CompletedTurnDisplay {
  /** Turn 整体展示分支，包括 completed、stopped 与 error。 */
  kind: "completed-turn"
  /** 当前对话内由 Turn 编号组成的稳定身份。 */
  id: string
  /** 内容所属的 Turn。 */
  turn: number
  /** 原始 turn/end 的结束原因。 */
  reason: Extract<SessionEvent, { type: "turn/end" }>["reason"]
  /** 非 error 终态由 turn/start 与 turn/end 计算得到的运行耗时（毫秒）。 */
  durationMs?: number
  /** 保持原投影顺序的非最终正文内容，包含结束状态事件。 */
  process: ChatItem[]
  /** completed 时最后一条权威消息的全部 text 块；其它终态或无正文时为空。 */
  finalAnswer: ModelTextBlock[]
}
/** 未结束的直接展示项、用户消息或已结束 Turn 的整体展示。 */
export type ChatDisplay = ChatItem | CompletedTurnDisplay
/**
 * 汇聚 Assistant 流式块并以权威消息覆盖同一 Step；收到 turn/end 后重组该 Turn。
 * 文本为空字符串的思考块不进入展示；仅有空思考的 Step 不产生展示项。
 * 仅 completed 提取最后一条权威消息的全部正文，用户消息与无 Turn 事件独立展示。
 * 不修改输入事件或工作区缓存；历史与实时更新使用相同投影规则。
 * @param events 单个对话按持久化与流式序号合并的原始事件。
 * @returns 未结束的平铺内容以及已结束 Turn 的过程和可选最终正文。
 */
export function projectSessionEvents(events: readonly SessionLiveEvent[]): ChatDisplay[] {
  const result: ChatItem[] = []
  const steps = new Map<string, {
    display: AssistantDisplay
    blocks: Map<string, { index: number; block: AssistantContentBlock; committed?: true }>
    authoritative: boolean
  }>()
  const starts = new Map<number, Extract<SessionEvent, { type: "turn/start" }>>()
  const endings = new Map<number, Extract<SessionEvent, { type: "turn/end" }>>()
  const lastMessageSteps = new Map<number, number>()
  for (const event of events) {
    if (event.type === "assistant/stream_reset") {
      const state = steps.get(JSON.stringify([event.turn, event.step]))
      if (state && !state.authoritative) {
        state.blocks.clear()
        state.display.blocks = []
      }
      continue
    }
    if (event.type === "turn/start") starts.set(event.turn, event)
    if (event.type === "turn/end") endings.set(event.turn, event)
    if (event.type === "assistant/block_start" || event.type === "assistant/block_delta" || event.type === "assistant/block_end" || event.type === "assistant/message") {
      const key = JSON.stringify([event.turn, event.step])
      let state = steps.get(key)
      if (!state) {
        const display: AssistantDisplay = { kind: "assistant", id: key, turn: event.turn, step: event.step, blocks: [], blockPositions: [] }
        state = { display, blocks: new Map(), authoritative: false }
        steps.set(key, state); result.push(display)
      }
      if (event.type === "assistant/message") {
        state.display.blocks = [...state.blocks.values()].filter(({ committed }) => committed)
          .sort((left, right) => left.index - right.index).map(({ block }) => block)
        state.authoritative = true
        lastMessageSteps.set(event.turn, event.step)
        continue
      }
      if (state.authoritative) continue
      if (event.type === "assistant/block_start") {
        if (state.blocks.get(event.blockId)?.committed) continue
        state.blocks.set(event.blockId, { index: event.index, block: event.blockType === "tool_call"
          ? { type: "tool_call", toolCallId: "", name: "", arguments: "" }
          : { type: event.blockType, text: "" },
        })
      }
      else if (event.type === "assistant/block_end") state.blocks.set(event.blockId, {
        index: event.index, block: structuredClone(event.block), committed: true,
      })
      else {
        const current = state.blocks.get(event.blockId)
        if (current && !current.committed && current.block.type === event.delta.type) {
          if (current.block.type === "tool_call" && event.delta.type === "tool_call") {
            current.block.toolCallId = event.delta.toolCallId
            current.block.name += event.delta.nameDelta ?? ""
            current.block.arguments = String(current.block.arguments ?? "") + (event.delta.argumentsDelta ?? "")
          } else if (current.block.type !== "tool_call" && event.delta.type !== "tool_call") current.block.text += event.delta.text
        }
      }
      state.display.blocks = [...state.blocks.values()].sort((a, b) => a.index - b.index).map((value) => value.block)
    } else if (["user/message", "tool/result", "approval/request", "approval/result", "app/error", "turn/file_changes", "turn/end", "summary/start", "summary/end", "context_update"].includes(event.type)) {
      result.push({ kind: "event", id: event.eventId, event })
    }
  }
  const visible = result.filter((item) => {
    if (item.kind === "event" || item.blocks.length === 0) return true
    item.blocks = item.blocks.filter((block, position) => {
      if (block.type === "thinking" && block.text === "") return false
      item.blockPositions.push(position)
      return true
    })
    return item.blocks.length > 0
  })
  /** 每个已结束 Turn 的整体展示与外部用户消息；只存本次投影派生数据。 */
  const completed = new Map<number, { display: CompletedTurnDisplay; users: EventDisplay[] }>()
  for (const [turn, end] of endings) {
    const start = starts.get(turn)
    const durationMs = end.reason !== "error" && start ? turnDurationMs(start.createdAt, end.createdAt) : undefined
    completed.set(turn, {
      display: {
        kind: "completed-turn", id: JSON.stringify(["turn", turn]), turn, reason: end.reason,
        ...(durationMs === undefined ? {} : { durationMs }),
        process: [], finalAnswer: [],
      },
      users: [],
    })
  }
  for (const item of visible) {
    const turn = item.kind === "assistant" ? item.turn : item.event.turn
    const group = turn === undefined ? undefined : completed.get(turn)
    if (!group) continue
    if (item.kind === "event" && item.event.type === "user/message") {
      group.users.push(item)
    } else if (item.kind === "assistant" && group.display.reason === "completed" && item.step === lastMessageSteps.get(item.turn)) {
      group.display.finalAnswer = item.blocks.filter((block) => block.type === "text")
      const processBlocks = item.blocks.filter((block) => block.type !== "text")
      if (processBlocks.length > 0) group.display.process.push({ ...item, blocks: processBlocks,
        blockPositions: item.blockPositions.filter((_, index) => item.blocks[index].type !== "text") })
    } else group.display.process.push(item)
  }
  const display: ChatDisplay[] = []
  const emitted = new Set<number>()
  for (const item of visible) {
    const turn = item.kind === "assistant" ? item.turn : item.event.turn
    const group = turn === undefined ? undefined : completed.get(turn)
    if (!group) display.push(item)
    else if (!emitted.has(group.display.turn)) {
      display.push(...group.users, group.display)
      emitted.add(group.display.turn)
    }
  }
  return display
}

/** 对话侧边快速跳转索引条中的单条用户消息条目。 */
export interface MessageJumpItem {
  /** 对应 `user/message` 事件的唯一身份，用于稳定 key 与 DOM 定位。 */
  eventId: string
  /** 该用户消息所属的 Turn 编号。 */
  turn: number
  /** 用于悬浮预览展示的用户消息纯文本摘要；有效文件引用替换为文件名。 */
  userText: string
  /** 所属 Turn 正常完成时的最终回答纯文本摘要；未完成、中断、出错或无正文时省略。 */
  finalAnswerText?: string
}

/**
 * 在不拆分 Unicode 代理对的前提下截断文本并追加省略号。
 * @param text 已规整空白的输入文本。
 * @param maxLength 允许保留的最大 UTF-16 单元数（不含省略号）。
 * @returns 不超过限制长度的文本。
 */
function truncatePreviewText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  let end = maxLength
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end--
  return text.slice(0, end).trimEnd() + "…"
}

/**
 * 将用户消息正文及其结构化文件引用整理为紧凑的预览纯文本。
 * @param message `user/message` 事件中的用户消息内容。
 * @param projectId 当前对话所属项目 ID，用于校验文件引用归属。
 * @param maxLength 摘要最大字符数，默认 240。
 * @returns 单段紧凑文本；消息仅含空白时返回空字符串。
 */
export function formatUserMessagePreview(message: UserMessageContent, projectId: string, maxLength = 240): string {
  const raw = message.content.map((block) => block.text).join("\n")
  let end = 0
  let resolved = ""
  for (const file of message.fileReferences ?? []) {
    if (file.projectId !== projectId || file.offset < end || !raw.startsWith(file.absolutePath, file.offset)) continue
    resolved += raw.slice(end, file.offset) + file.name
    end = file.offset + file.absolutePath.length
  }
  resolved += raw.slice(end)
  const normalized = resolved.replace(/\s+/g, " ").trim()
  return truncatePreviewText(normalized, maxLength)
}

/**
 * 将最终回答的 Markdown 文本转为适合悬浮卡片阅读的紧凑纯文本摘要。
 * @param markdown 权威最终回答的原始 Markdown 文本。
 * @param maxLength 摘要最大字符数，默认 280。
 * @returns 去除常见 Markdown 标记后的紧凑纯文本；无可读内容时返回空字符串。
 */
export function plainMarkdownPreview(markdown: string, maxLength = 280): string {
  const stripped = markdown
    .replace(/^```[^\n]*\n?/gm, "")
    .replace(/^~~~[^\n]*\n?/gm, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*$/gm, "")
    .replace(/^\s*(?:[-*_]\s*){3,}$/gm, "")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "$1")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  return truncatePreviewText(stripped, maxLength)
}

/**
 * 从会话展示投影派生侧边快速跳转目录。
 * 每条 `user/message`（包含协作通知）对应一条索引；仅所属 Turn 已正常完成（`completed`）
 * 且包含非空 `finalAnswer` 时才附带回答预览。不修改输入投影数组。
 * @param blocks `projectSessionEvents()` 生成的当前对话展示投影。
 * @param projectId 当前对话所属项目 ID，用于将文件引用替换为短文件名。
 * @returns 按展示顺序排列的快速跳转条目列表。
 */
export function buildMessageJumpItems(blocks: readonly ChatDisplay[], projectId: string): MessageJumpItem[] {
  const finalAnswerByTurn = new Map<number, string>()
  for (const block of blocks) {
    if (block.kind !== "completed-turn" || block.reason !== "completed" || block.finalAnswer.length === 0) continue
    const summary = plainMarkdownPreview(block.finalAnswer.map((content) => content.text).join("\n\n"))
    if (summary) finalAnswerByTurn.set(block.turn, summary)
  }
  const items: MessageJumpItem[] = []
  for (const block of blocks) {
    if (block.kind !== "event" || block.event.type !== "user/message") continue
    const finalAnswerText = finalAnswerByTurn.get(block.event.turn)
    items.push({
      eventId: block.event.eventId,
      turn: block.event.turn,
      userText: formatUserMessagePreview(block.event.message, projectId),
      ...(finalAnswerText ? { finalAnswerText } : {}),
    })
  }
  return items
}
