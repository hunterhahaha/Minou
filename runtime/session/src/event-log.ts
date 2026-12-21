/** Per-session JSONL storage and desktop runtime database initialization. */
import { randomUUID } from "node:crypto"
import { lstat, open } from "node:fs/promises"
import type { FileHandle } from "node:fs/promises"
import { isAbsolute, join, resolve } from "node:path"
import { MESSAGE_QUEUE_SCHEMA, withSessionDatabase } from "./message-queue.ts"
import { TEAM_SCHEMA } from "./team-store.ts"
import { SESSION_STATUS_SCHEMA } from "./session-status.ts"
import { TEAM_META_SCHEMA } from "./meta-store.ts"
import { requireProjectId } from "./project-id.ts"
import { isModelRef } from "./session-state.ts"
import { hasValidTeamDelivery } from "./events.ts"
import type {
  AppendAssistantResponse, ContextUpdateEventInput, McpToolChangeInput, SessionEvent, SessionEventInput,
  ToolResultEventInput, TurnStartEvent, TurnStartEventInput, UserMessageEvent, UserMessageEventInput,
} from "./events.ts"

/** Storage location and identity assigned to every event. */
export interface FileSessionEventLogOptions {
  sessionId: string
  projectGroupId: string
  sessionDirectory: string
  now?: () => Date
  createEventId?: () => string
}

/** Serialized reader and writer bound to one session directory. */
export interface FileSessionEventLog {
  /** Returns validated events. @param allowEmpty Whether a missing or empty log is valid. */
  readEvents(allowEmpty?: boolean): Promise<readonly SessionEvent[]>
  /** Whether any complete lines remain after the tail check. */
  hasCommittedLines(): Promise<boolean>
  /** Reads the index boundaries without parsing intervening events. */
  readBounds(): Promise<readonly [SessionEvent, SessionEvent]>
  /** Appends one event. @param event Input without log identity. */
  appendEvent(event: SessionEventInput): Promise<SessionEvent>
  appendAssistantResponse: AppendAssistantResponse
  /** Appends changes after validating the full history. @param events Ordered MCP changes. */
  appendMcpToolChanges(events: readonly McpToolChangeInput[]): Promise<SessionEvent[]>
  /** Appends an MCP batch ending in its result. @param result Result event. @param changes Ordered MCP changes. */
  appendToolResult(result: ToolResultEventInput, changes?: readonly McpToolChangeInput[]): Promise<SessionEvent[]>
  /** Durably opens a Turn. @param events Opening events. @param context Context for the new Turn. */
  appendTurnStartAndUserMessage(events: readonly [TurnStartEventInput, UserMessageEventInput]): Promise<readonly [TurnStartEvent, UserMessageEvent]>
  appendTurnStartAndUserMessage(events: readonly [TurnStartEventInput, UserMessageEventInput],
    context: readonly ContextUpdateEventInput[]): Promise<readonly SessionEvent[]>
  /** Appends a notification to its active Turn. @param input Notification input. */
  appendTeamNotification(input: UserMessageEventInput): Promise<UserMessageEvent>
}

/** Desktop runtime SQLite filename. */
export const SESSION_RUNTIME_DATABASE_FILE = "session-runtime.sqlite"
/** Event log filename used inside each session directory. */
export const SESSION_EVENTS_FILE = "events.jsonl"
const WRITE_TAILS = new Map<string, Promise<void>>()
const BLOCK_SIZE = 8192
const EVENT_TYPES = new Set([
  "mcp/tools_added", "mcp/tools_removed", "turn/start", "turn/end", "user/message", "step/start", "step/end",
  "assistant/block_end", "assistant/message", "tool/result", "approval/request", "approval/result",
  "context_update", "app/error", "summary/start", "summary/end", "turn/file_changes",
])

/** Initializes the desktop SQLite state tables. @param path Absolute runtime database path. */
export async function initializeSessionRuntimeDatabase(path: string): Promise<void> {
  if (!isAbsolute(path)) throw new Error("Session runtime database path must be absolute: " + path)
  const kind = await pathKind(path)
  if (kind !== "missing" && kind !== "file") throw new Error("Session runtime database is not a regular file: " + path)
  withSessionDatabase(path, (db) => db.exec(MESSAGE_QUEUE_SCHEMA + TEAM_SCHEMA + TEAM_META_SCHEMA + ";" + SESSION_STATUS_SCHEMA), 2000)
}

/** Binds a JSONL reader/writer. @param options Session path, identity, clock and ID source. */
export function createFileSessionEventLog(options: FileSessionEventLogOptions): FileSessionEventLog {
  validateSegment(options.sessionId, "Session ID")
  requireProjectId(options.projectGroupId)
  if (!isAbsolute(options.sessionDirectory)) throw new Error("Session directory must be absolute: " + options.sessionDirectory)
  const directory = resolve(options.sessionDirectory)
  const path = join(directory, SESSION_EVENTS_FILE)
  const key = process.platform === "win32" ? path.toUpperCase() : path
  const now = options.now ?? (() => new Date())
  const createEventId = options.createEventId ?? randomUUID

  /**
   * Serializes file access, including reads that can truncate an unfinished last line.
   * @param action Receives an open handle or undefined for an absent log.
   */
  function access<T>(action: (file: FileHandle | undefined, size: number) => Promise<T>): Promise<T> {
    return runSerializedWrite(key, async () => {
      const kind = await pathKind(directory)
      if (kind === "missing") return action(undefined, 0)
      if (kind !== "directory") throw new Error("Invalid session directory: " + directory)
      const fileKind = await pathKind(path)
      if (fileKind === "missing") return action(undefined, 0)
      if (fileKind !== "file") throw new Error("Session event log is not a regular file: " + path)
      const file = await open(path, "r+")
      try {
        const { size } = await file.stat()
        const end = await newlineBefore(file, size)
        if (end + 1 !== size) await file.truncate(end + 1)
        return await action(file, await rollbackIncompleteTurn(file, end + 1))
      } finally {
        await file.close()
      }
    })
  }

  /**
   * Removes a final opening batch that never reached its user message.
   * @param file Open log under the per-file lock.
   * @param size Length after trimming an unfinished JSON line.
   * @returns Committed length after discarding the incomplete batch.
   */
  async function rollbackIncompleteTurn(file: FileHandle, size: number): Promise<number> {
    if (!size) return size
    const [last] = await read(file, size, "tail").catch(() => [])
    if (last?.type !== "turn/start") return size
    if (!isModelRef(last.model)) throw new Error("Invalid turn/start model at " + path + ":" + last.seq)

    const events = await read(file, size, "all")
    let first = events.length - 1
    while (first > 0) {
      const previous = events[first - 1]
      if (previous.type !== "context_update" || previous.turn !== last.turn) break
      first--
    }
    const history = events.slice(0, first)
    if (!history.length) {
      if (last.turn !== 1 || first !== events.length - 1) return size
    } else {
      for (const [index, event] of history.entries()) {
        if (event.type !== "turn/start") continue
        const user = history[index + 1]
        if (user?.type !== "user/message" || user.turn !== event.turn) return size
      }
      validateNextTurn(history, last.turn, path)
    }
    let committed = size
    for (let index = first; index < events.length; index++) {
      committed = 1 + await newlineBefore(file, committed - 1)
    }
    await file.truncate(committed)
    await file.sync()
    return committed
  }

  /** Validates log-level event identity. @param value Decoded line. @param seq Expected sequence if known. */
  function validate(value: unknown, seq?: number): SessionEvent {
    if (!isRecord(value) || typeof value.type !== "string" || !EVENT_TYPES.has(value.type) ||
      value.sessionId !== options.sessionId || !isPositiveSafeInteger(value.seq) ||
      (seq !== undefined && value.seq !== seq) || typeof value.eventId !== "string" || !value.eventId.trim() ||
      typeof value.createdAt !== "string" || !Number.isFinite(Date.parse(value.createdAt)) ||
      (value.type === "turn/start" && !isPositiveSafeInteger(value.turn)) ||
      (value.type === "user/message" && (!hasValidTeamDelivery(value) || !isRecord(value.message) ||
        value.message.role !== "user" || typeof value.message.id !== "string" || !value.message.id.trim()))) {
      throw new Error("Invalid session event at " + path + ":" + (seq ?? "last line"))
    }
    return value as unknown as SessionEvent
  }

  /** Parses a complete UTF-8 line. @param bytes Line bytes without LF. @param seq Expected sequence if known. */
  function parse(bytes: Buffer, seq?: number): SessionEvent {
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf || bytes.at(-1) === 13) {
      throw new Error("Invalid JSONL encoding at " + path + ":" + (seq ?? "last line"))
    }
    try {
      return validate(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)), seq)
    } catch (cause) {
      throw new Error("Invalid session event at " + path + ":" + (seq ?? "last line"), { cause })
    }
  }

  /** Reads log history or its final complete line. @param file Handle. @param size Valid byte length. @param history Read scope. */
  async function read(file: FileHandle | undefined, size: number, history: "all" | "tail"): Promise<SessionEvent[]> {
    if (!file || size === 0) return []
    if (history === "tail") {
      const start = 1 + await newlineBefore(file, size - 1)
      return [parse(await readBytes(file, start, size - start - 1), start === 0 ? 1 : undefined)]
    }
    const bytes = await readBytes(file, 0, size)
    const events: SessionEvent[] = []
    const ids = new Set<string>()
    for (let start = 0; start < bytes.length;) {
      const end = bytes.indexOf(10, start)
      const event = parse(bytes.subarray(start, end), events.length + 1)
      if (ids.has(event.eventId)) throw new Error("Duplicate event ID at " + path + ":" + event.seq)
      ids.add(event.eventId)
      events.push(event)
      start = end + 1
    }
    return events
  }

  /**
   * Assigns IDs and writes a batch, rolling back short writes reported by the OS.
   * @param file Existing log handle. @param size Offset before append. @param history Validated events.
   * @param inputs Batch inputs. @param sync Whether to flush to disk before returning.
   */
  async function commit(file: FileHandle | undefined, size: number, history: SessionEvent[],
    inputs: readonly SessionEventInput[], sync: boolean): Promise<SessionEvent[]> {
    const start = history.length ? nextSequence(history, path, inputs.length) : 1
    const events = materializeEvents(inputs, options.sessionId, start, now, createEventId, path)
    const ids = new Set(history.map((event) => event.eventId))
    const lines = events.map((event) => {
      const line = JSON.stringify(event)
      validate(JSON.parse(line), event.seq)
      if (ids.has(event.eventId)) throw new Error("Duplicate event ID at " + path + ":" + event.seq)
      ids.add(event.eventId)
      return line + "\n"
    })
    const bytes = Buffer.from(lines.join(""))
    const target = file ?? await open(path, "wx+")
    try {
      const { bytesWritten } = await target.write(bytes, 0, bytes.length, size)
      if (bytesWritten !== bytes.length) throw new Error("Incomplete session event write: " + path)
      if (sync) await target.sync()
    } catch (error) {
      await target.truncate(size).catch(() => {})
      throw error
    } finally {
      if (!file) await target.close()
    }
    return events
  }

  /** Appends events to an existing session. @param inputs Batch. @param history Read scope. */
  function append(inputs: readonly SessionEventInput[], history: "all" | "tail"): Promise<SessionEvent[]> {
    return access(async (file, size) => {
      const previous = await read(file, size, options.createEventId ? "all" : history)
      if (!previous.length) throw new Error("Missing or empty session event log: " + path)
      return commit(file, size, previous, inputs, inputs.some((input) => input.type === "turn/end"))
    })
  }

  function appendTurnStartAndUserMessage(events: readonly [TurnStartEventInput, UserMessageEventInput]): Promise<readonly [TurnStartEvent, UserMessageEvent]>
  function appendTurnStartAndUserMessage(events: readonly [TurnStartEventInput, UserMessageEventInput],
    context: readonly ContextUpdateEventInput[]): Promise<readonly SessionEvent[]>
  /** Validates a fresh Turn and flushes its opening batch. @param events Opening pair. @param context Context updates. */
  function appendTurnStartAndUserMessage(events: readonly [TurnStartEventInput, UserMessageEventInput],
    context: readonly ContextUpdateEventInput[] = []): Promise<readonly SessionEvent[]> {
    return access(async (file, size) => {
      validateTurnBatch(events, path)
      const turn = events[0].turn
      if (context.some((event) => event.type !== "context_update" || event.turn !== turn) || turn === 1 && context.length) {
        throw new Error("Session context does not match the new Turn: " + path)
      }
      const previous = await read(file, size, "all")
      if (previous.length) validateNextTurn(previous, turn, path)
      else if (turn !== 1) throw new Error("First session Turn must be 1: " + path)
      if (previous.some((event) => event.type === "user/message" && event.message.id === events[1].message.id)) {
        throw new Error("User message is already committed: " + path)
      }
      return commit(file, size, previous, [...context, ...events], true)
    })
  }

  return {
    readEvents: (allowEmpty = false) => access(async (file, size) => {
      const events = await read(file, size, "all")
      if (!allowEmpty && !events.length) throw new Error("Missing or empty session event log: " + path)
      return events
    }),
    hasCommittedLines: () => access(async (_file, size) => size > 0),
    readBounds: () => access(async (file, size) => {
      if (!file || !size) throw new Error("Missing or empty session event log: " + path)
      let end = 0
      while (end < size) {
        const bytes = await readBytes(file, end, Math.min(BLOCK_SIZE, size - end))
        const delimiter = bytes.indexOf(10)
        if (delimiter >= 0) {
          end += delimiter
          break
        }
        end += bytes.length
      }
      return [parse(await readBytes(file, 0, end), 1), (await read(file, size, "tail"))[0]]
    }),
    appendEvent: async (event) => {
      if (!EVENT_TYPES.has(event.type)) throw new Error("Assistant 流片段只能在内存中发布")
      return (await append([event], "tail"))[0]
    },
    appendAssistantResponse: (blocks, message) => append([...blocks, message], "tail"),
    appendMcpToolChanges: (events) => events.length ? append(events, "all") : Promise.resolve([]),
    appendToolResult: (result, changes = []) => append([...changes, result], changes.length ? "all" : "tail"),
    appendTurnStartAndUserMessage,
    appendTeamNotification: (input) => access(async (file, size) => {
      const history = await read(file, size, "all")
      const last = [...history].reverse().find((event) => event.type === "turn/start" || event.type === "turn/end")
      if (last?.type !== "turn/start" || last.turn !== input.turn || input.origin !== "team_issue") {
        throw new Error("Team notification requires an active Turn: " + path)
      }
      return (await commit(file, size, history, [input], false))[0] as UserMessageEvent
    }),
  }
}

/** Reads an exact byte range. @param file Open log. @param start Byte offset. @param length Number of bytes. */
async function readBytes(file: FileHandle, start: number, length: number): Promise<Buffer> {
  const bytes = Buffer.alloc(length)
  for (let offset = 0; offset < length;) {
    const { bytesRead } = await file.read(bytes, offset, length - offset, start + offset)
    if (!bytesRead) throw new Error("Session event log changed during read")
    offset += bytesRead
  }
  return bytes
}

/** Searches backwards for LF. @param file Open log. @param end Exclusive search end. @returns LF offset or -1. */
async function newlineBefore(file: FileHandle, end: number): Promise<number> {
  while (end > 0) {
    const start = Math.max(0, end - BLOCK_SIZE)
    const bytes = await readBytes(file, start, end - start)
    const last = bytes.lastIndexOf(10)
    if (last >= 0) return start + last
    end = start
  }
  return -1
}


/** Runs an operation in invocation order. @param key Log identity. @param operation Exclusive operation. */
function runSerializedWrite<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = WRITE_TAILS.get(key) ?? Promise.resolve()
  const result = previous.then(operation)
  const settled = result.then(() => undefined, () => undefined)
  WRITE_TAILS.set(key, settled)
  void settled.then(() => {
    if (WRITE_TAILS.get(key) === settled) WRITE_TAILS.delete(key)
  })
  return result
}

/**
 * 校验首批事件的顺序及共同身份。
 * @param events 固定事件对。
 * @param path 事件日志路径。
 * @throws Error 当事件无效时抛出。
 */
function validateTurnBatch(events: readonly [TurnStartEventInput, UserMessageEventInput], path: string): void {
  const [start, message] = events
  if (start.type !== "turn/start" || message.type !== "user/message") {
    throw new Error(`Session Turn 批次顺序无效：${path}`)
  }
  if (!isPositiveSafeInteger(start.turn) || message.turn !== start.turn) {
    throw new Error(`Session Turn 批次编号无效：${path}`)
  }
  if (
    !isRecord(message.message) || message.message.role !== "user"
    || typeof message.message.id !== "string" || message.message.id.trim() === ""
  ) {
    throw new Error(`Session Turn 批次的用户消息无效：${path}`)
  }
}

/**
 * 校验新 Turn 紧接最后一个已结束 Turn。
 * @param values 当前 Session 的事件值。
 * @param turn 待创建的 Turn 编号。
 * @param path 事件日志路径。
 * @throws Error 当上一 Turn 未结束或编号不连续时抛出。
 */
function validateNextTurn(values: readonly unknown[], turn: number, path: string): void {
  const lastStart = [...values].reverse().find((value) => isRecord(value) && value.type === "turn/start")
  const lastEnd = [...values].reverse().find((value) => isRecord(value) && value.type === "turn/end")
  if (
    !isRecord(lastStart) || !isPositiveSafeInteger(lastStart.turn)
    || !isRecord(lastEnd) || lastEnd.turn !== lastStart.turn
  ) {
    throw new Error(`上一个 Session Turn 尚未完整结束：${path}`)
  }
  const expectedTurn = lastStart.turn + 1
  if (turn !== expectedTurn) {
    throw new Error(`Session Turn 编号不连续：期望 ${expectedTurn}，实际 ${turn}（${path}）。`)
  }
  for (const value of values) {
    if (
      isRecord(value) && value.type === "context_update"
      && typeof value.turn === "number" && value.turn > lastStart.turn && value.turn !== turn
    ) {
      throw new Error(`Session context_update 不属于待提交 Turn ${turn}：${path}`)
    }
  }
}

/**
 * 计算下一批事件的起始 seq。
 * @param values 当前 Session 的事件值。
 * @param path 事件日志路径。
 * @param count 本批事件数量。
 * @returns 下一批第一条事件的 seq。
 * @throws Error 当末尾 seq 无效或空间不足时抛出。
 */
function nextSequence(values: readonly unknown[], path: string, count: number): number {
  const last = values.at(-1)
  if (!isRecord(last) || !isPositiveSafeInteger(last.seq)) {
    throw new Error(`无法追加 Session Event：${path} 的末尾事件缺少有效 seq。`)
  }
  if (last.seq > Number.MAX_SAFE_INTEGER - count) {
    throw new Error(`无法追加 Session Event：${path} 的 seq 已达到安全整数上限。`)
  }
  return last.seq + 1
}

/**
 * 给事件输入分配连续身份。
 * @param inputs 尚未分配身份的事件。
 * @param sessionId 当前 Session ID。
 * @param firstSeq 第一条事件的 seq。
 * @param now 时间来源。
 * @param createEventId 事件 ID 来源。
 * @param path 事件日志路径。
 * @returns 尚未提交的完整事件。
 * @throws Error 当事件 ID 为空时抛出。
 */
function materializeEvents(
  inputs: readonly SessionEventInput[], sessionId: string, firstSeq: number,
  now: () => Date, createEventId: () => string, path: string,
): SessionEvent[] {
  return inputs.map((input, index) => {
    const eventId = createEventId()
    if (eventId.trim() === "") {
      throw new Error(`无法追加 Session Event：事件 ID 不能为空（${path}）。`)
    }
    return { ...input, eventId, sessionId, seq: firstSeq + index, createdAt: now().toISOString() } as SessionEvent
  })
}

/**
 * 校验不含路径分隔符的非空身份。
 * @param value 待校验的身份。
 * @param label 错误信息中的身份名称。
 * @throws Error 当身份无效时抛出。
 */
function validateSegment(value: string, label: string): void {
  if (value.trim() === "" || value !== value.trim() || value.endsWith(".") || /[\\/:*?"<>|\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(`${label} 必须是不含路径分隔符的非空目录名：${value}`)
  }
}

/**
 * 检查路径类型。
 * @param path 目标路径。
 * @returns 普通文件、目录、其它节点或不存在。
 */
async function pathKind(path: string): Promise<"file" | "directory" | "other" | "missing"> {
  try {
    const stats = await lstat(path)
    if (stats.isFile()) return "file"
    if (stats.isDirectory()) return "directory"
    return "other"
  } catch (error) {
    if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") return "missing"
    throw new Error(`无法检查 Session Event Log：${path}`, { cause: error })
  }
}

/**
 * 判断未知值是否为非数组对象。
 * @param value 待检查的值。
 * @returns 是否可按字符串字段读取。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * 判断值是否为正的安全整数。
 * @param value 待检查的值。
 * @returns 是否可用作 Event seq。
 */
function isPositiveSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0
}
