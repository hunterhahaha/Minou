import { requestMessages } from "../../model/test/helpers.ts"
/**
 * 验证 SessionRuntime 的 Turn 入口、FIFO 队列、资源绑定、取消和事件日志恢复。
 *
 * 内存夹具记录调用顺序并注入失败；持久化场景使用临时 SQLite 与派生文件，
 * 检查模型读取时机、上下文回放、恢复补写顺序和重复恢复的幂等性。
 */
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { initializeSessionRuntimeDatabase } from "../../session/src/event-log.ts"
import { createAbortError } from "../../error/src/abort.ts"

import type { ModelAdapter, ModelRef, ModelStreamEvent } from "../../model/src/types.ts"
import type { CurrentSessionBaseline, FileSessionState } from "../../session/src/session-state.ts"
import { initializeSessionMetaDatabase } from "../../session/src/meta-store.ts"
import type {
  SessionEvent,
  SessionEventInput,
  SessionLiveEvent,
} from "../../session/src/events.ts"
import {
  contextUpdates,
  repairSession,
  SessionRuntime,
  SessionLogCorruptedError,
} from "../src/session-runtime.ts"
import type { SessionRepairPorts } from "../src/session-runtime.ts"
import { readAgentsBaseline } from "../../../src/main/project-context.ts"
import type { SessionRuntimeGlobal } from "../../../src/main/session-runtime-global.ts"
import { fakeSessionQueue } from "../../../test/fixtures/session-queue.ts"

const MODEL: ModelRef = { providerId: "provider-1", protocol: "anthropic_messages", modelId: "model-1", name: "claude-test", reasoningLevel: "medium" }
const OTHER_MODEL: ModelRef = { providerId: "provider-2", protocol: "responses", modelId: "model-2", name: "gpt-test", reasoningLevel: "high" }
const MESSAGE = [{ type: "text" as const, text: "你好" }]
let fixtureDatabase: string

/**
 * 创建内存 SessionRuntime 夹具，替换存储和上下文入口以记录调用顺序及模型选择。
 * @param sessionId 夹具绑定的 Session 身份，省略时使用固定测试身份。
 * @param initialEvents 用于模拟已有持久化记录的初始事件，复制数组后保留事件对象。
 * @returns Runtime、恢复端口、调用与模型记录，以及预设后续模型读取值的入口。
 */
function fixture(
  sessionId = "session-1",
  initialEvents: readonly SessionEvent[] = [],
): {
  ports: SessionRuntime
  global: SessionRuntimeGlobal
  repairPorts: SessionRepairPorts
  calls: string[]
  batches: Parameters<SessionRuntime["appendTurnStartAndUserMessage"]>[0][]
  events: SessionEvent[]
  loopEvents: SessionEventInput[]
  seenModels: ModelRef[]
  writtenModels: ModelRef[]
  queueReadModels(...models: ModelRef[]): void
} {
  const calls: string[] = []
  const batches: Parameters<SessionRuntime["appendTurnStartAndUserMessage"]>[0][] = []
  const events = [...initialEvents]
  const loopEvents: SessionEventInput[] = []
  const seenModels: ModelRef[] = []
  const writtenModels: ModelRef[] = []
  const pendingReadModels: ModelRef[] = []
  const messageQueue = fakeSessionQueue()
  let diskModel = structuredClone(MODEL)
  const repairPorts: SessionRepairPorts = {
    readEvents: async () => {
      calls.push("readEvents")
      return events
    },
    initializeSession: async () => { calls.push("initialize") },
    repairDerivedState: async () => {
      calls.push("repairDerivedState")
    },
    appendEvent: async (input) => {
      loopEvents.push(input)
      calls.push(input.type)
      const event = persistedEvent(sessionId, events.length + 1, input)
      events.push(event)
      return event
    },
  }
  const overrides = {
    createSessionDirectory: async () => { calls.push("createDirectory") },
    appendTurnStartAndUserMessage: async (
      inputs: Parameters<SessionRuntime["appendTurnStartAndUserMessage"]>[0],
    ) => {
      calls.push("appendBatch")
      batches.push(inputs)
      const start = persistedEvent(sessionId, events.length + 1, inputs[0])
      const message = persistedEvent(sessionId, events.length + 2, inputs[1])
      assert.equal(start.type, "turn/start")
      assert.equal(message.type, "user/message")
      if (start.type !== "turn/start" || message.type !== "user/message") {
        throw new Error("unreachable")
      }
      events.push(start, message)
      return [start, message]
    },
    prepareExistingTurn: async () => { calls.push("prepare") },
    writeCurrentModel: async (model: ModelRef) => {
      calls.push("writeCurrentModel")
      diskModel = structuredClone(model)
      writtenModels.push(structuredClone(model))
    },
    readCurrentModel: async () => {
      calls.push("readCurrentModel")
      return structuredClone(pendingReadModels.shift() ?? diskModel)
    },
    buildHistory: async () => {
      calls.push("buildHistory")
      return { system: "fixed", mcpBaseline: [], events: [] }
    },
    createLoopOptions: async (model: ModelRef) => {
      calls.push("createLoopOptions")
      seenModels.push(model)
      return {
        adapter: {
          contextWindow: 128000, maxOutputTokens: 4096, stream: async function* (request: Parameters<import("../../model/src/types.ts").ModelAdapter["stream"]>[0]) {
            calls.push("modelRequest")
            assert.deepEqual(request.model, model)
            assert.equal(requestMessages(request)[0].role, "system")
            assert.deepEqual(requestMessages(request).at(-1), {
              role: "user", content: events.filter((event) => event.type === "user/message").at(-1)?.message.content,
            })
            yield { type: "stream_end" as const, completion: "finished" as const }
          },
        },
        tools: [],
        executeTool: async () => { throw new Error("unexpected tool call") },
      }
    },
  }
  const global = {
    interruptTerminals: () => [],
    disposeProcessTools: async () => {},
    resolveProjectContext: () => ({
      workspaceInfo: "test",
      resolveCurrentBaseline: async () => { throw new Error("unexpected baseline") },
    }),
    estimateSkillTokens: () => 0,
    createTurnModelAdapter: async (model: ModelRef) => (await overrides.createLoopOptions(model)).adapter,
    listToolDefinitions: () => [],
    executeTool: async () => { throw new Error("unexpected tool") },
  } as unknown as SessionRuntimeGlobal
  const ports = new SessionRuntime({
    sessionId,
    sessionDirectory: join(tmpdir(), sessionId),
    projectGroupId: "default",
    databasePath: fixtureDatabase,
    metaDatabasePath: join(tmpdir(), "unused-meta.sqlite"),
    systemPrompt: "test",
    global,
  })
  Object.assign(ports, {
    messageQueue,
    eventLog: {
      readEvents: () => repairPorts.readEvents(),
      appendEvent: (input: SessionEventInput) => repairPorts.appendEvent(input),
      appendAssistantResponse: async (...[blocks, message]: Parameters<import("../../session/src/events.ts").AppendAssistantResponse>) => {
        const written = []
        for (const event of [...blocks, message]) written.push(await repairPorts.appendEvent(event))
        return written
      },
      appendTurnStartAndUserMessage: overrides.appendTurnStartAndUserMessage,
    },
    sessionState: {
      readLatestContextTokens: async () => 0,
      readUsage: async () => ({ totalTokens: 0, inputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0, cacheHitRate: 0, latestContextTokens: 0, contextUsageRate: 0 }),
      synchronizeUsage: async () => {},
      readLoadedMCPTools: async () => [],
      writeLoadedMCPTools: async () => {},
      initializeSession: () => repairPorts.initializeSession(),
      repairDerivedState: (values: readonly SessionEvent[]) => repairPorts.repairDerivedState(values),
    },
    createSessionDirectory: overrides.createSessionDirectory,
    prepareExistingTurn: overrides.prepareExistingTurn,
    writeCurrentModel: overrides.writeCurrentModel,
    readCurrentModel: overrides.readCurrentModel,
    buildHistory: overrides.buildHistory,
  })
  return {
    ports,
    global,
    repairPorts,
    calls,
    batches,
    events,
    loopEvents,
    seenModels,
    writtenModels,
    queueReadModels: (...models) => pendingReadModels.push(...models.map((model) => structuredClone(model))),
  }
}

/**
 * 为测试事件补充确定性的 Session 身份、序号、事件 ID 和时间。
 * @param sessionId 事件所属的 Session 身份。
 * @param seq 同时用于事件 ID 和时间构造的日志序号。
 * @param input 尚未补充持久化身份的事件内容。
 * @returns 包含确定性持久化身份的完整 Session 事件。
 */
function persistedEvent(
  sessionId: string,
  seq: number,
  input: SessionEventInput,
): SessionEvent {
  return {
    ...input,
    eventId: `event-${seq}`,
    sessionId,
    seq,
    createdAt: `2026-09-18T00:00:${String(seq).padStart(2, "0")}.000Z`,
  } as SessionEvent
}

/**
 * 构造首个 Turn 已提交的开始事件与用户消息，作为恢复场景的初始日志。
 * @param sessionId 测试日志所属的 Session 身份。
 * @returns 按提交顺序排列的 turn/start 与 user/message 事件。
 */
function initialRepairEvents(sessionId: string): SessionEvent[] {
  return [
    persistedEvent(sessionId, 1, { type: "turn/start", turn: 1, model: MODEL }),
    persistedEvent(sessionId, 2, {
      type: "user/message",
      turn: 1,
      message: { id: "message-1", role: "user", content: MESSAGE },
    }),
  ]
}

/**
 * 构造已经关闭首个 Turn 的日志，供继续与排队入口测试使用。
 * @param sessionId 测试日志所属的 Session 身份。
 * @returns 首个 Turn 已以 completed 结束的事件数组。
 */
function completedSessionEvents(sessionId: string): SessionEvent[] {
  const events = initialRepairEvents(sessionId)
  events.push(persistedEvent(sessionId, 3, { type: "turn/end", turn: 1, reason: "completed" }))
  return events
}

/**
 * 创建内存恢复端口，记录读写调用并将补写事件追加到可观察数组。
 * @param initial 待恢复的初始日志；夹具复制数组以观察后续补写。
 * @returns 恢复端口、事件和调用记录，以及绑定当前 Session 的恢复函数。
 */
function repairFixture(initial: readonly SessionEvent[]): {
  events: SessionEvent[]
  calls: string[]
  repair: () => Promise<{ lastTurn: number }>
  ports: SessionRepairPorts
} {
  const events = [...initial]
  const calls: string[] = []
  const ports: SessionRepairPorts = {
    readEvents: async () => {
      calls.push("readEvents")
      return events
    },
    initializeSession: async () => { calls.push("initialize") },
    repairDerivedState: async (validatedEvents) => {
      calls.push("repairDerivedState")
      assert.equal(validatedEvents.length, events.length)
    },
    appendEvent: async (input) => {
      calls.push(`append:${input.type}`)
      const event = persistedEvent(initial[0]?.sessionId ?? "session-repair", events.length + 1, input)
      events.push(event)
      return event
    },
  }
  const sessionId = initial[0]?.sessionId ?? "session-repair"
  return { events, calls, repair: () => repairSession(sessionId, ports), ports }
}

/**
 * 验证首批事件先提交、初始化后启动模型，以及事件流与 Turn 收尾顺序。
 * @returns 当前场景的断言及异步操作完成后解析。
 * @throws Error 断言或场景执行失败时向上传播，测试入口记录错误并设置失败退出码。
 */
async function testNewSession(): Promise<void> {
  const { ports, repairPorts, calls, batches, loopEvents, seenModels } = fixture()
  let releaseInitialization!: () => void
  const initializationGate = new Promise<void>((resolve) => { releaseInitialization = resolve })
  repairPorts.initializeSession = async () => {
    calls.push("initialize")
    await initializationGate
  }

  const started = await ports.startNewSession({ content: MESSAGE, model: MODEL })
  const processing = ports.processMessageQueue(started)
  const streamed: SessionLiveEvent[] = []
  const streamDone = (async () => {
    for await (const event of started.events) streamed.push(event)
  })()
  assert.equal(started.sessionId, "session-1")
  assert.equal(started.turn, 1)
  assert.deepEqual(calls, ["createDirectory", "appendBatch", "initialize"])
  const firstBatch = batches[0]
  assert.ok(firstBatch)
  assert.deepEqual(firstBatch.map((event) => event.type), ["turn/start", "user/message"])
  assert.deepEqual(firstBatch[0], { type: "turn/start", turn: 1, model: MODEL })
  assert.equal(firstBatch[1].message.role, "user")
  assert.deepEqual(firstBatch[1].message.content, MESSAGE)
  assert.ok(firstBatch[1].message.id.length > 0)

  releaseInitialization()
  await processing.completion
  await streamDone
  assert.deepEqual(seenModels, [MODEL])
  assert.deepEqual(
    loopEvents.map((event) => event.type),
    ["step/start", "assistant/message", "step/end", "turn/end"],
  )
  assert.deepEqual(streamed.map((event) => event.type), [
    "turn/start",
    "user/message",
    "step/start",
    "assistant/message",
    "step/end",
    "turn/end",
  ])
  assert.deepEqual(calls.slice(3, 7), [
    "writeCurrentModel",
    "readCurrentModel",
    "createLoopOptions",
    "buildHistory",
  ])
}

/**
 * 验证继续入口先恢复和准备上下文，再读取当前模型并提交下一 Turn。
 * @returns 当前场景的断言及异步操作完成后解析。
 * @throws Error 断言或场景执行失败时向上传播，测试入口记录错误并设置失败退出码。
 */
async function testContinueSession(): Promise<void> {
  const state = fixture(
    "session-existing",
    completedSessionEvents("session-existing"),
  )
  state.queueReadModels(OTHER_MODEL)
  const started = await state.ports.continueSession({ content: MESSAGE })
  assert.equal(started.sessionId, "session-existing")
  assert.equal(started.turn, 2)
  await started.completion
  assert.deepEqual(state.calls.slice(0, 8), [
    "readEvents",
    "initialize",
    "repairDerivedState",
    "prepare",
    "readCurrentModel",
    "createLoopOptions",
    "appendBatch",
    "buildHistory",
  ])
  assert.deepEqual(state.writtenModels, [])
  assert.deepEqual(state.batches[0]?.[0], {
    type: "turn/start",
    turn: 2,
    model: OTHER_MODEL,
  })
  assert.deepEqual(state.seenModels, [OTHER_MODEL])
}

/**
 * 验证一个 Turn 的多个 Step 共用同一次工厂创建的 Adapter。
 * @returns 当前场景的断言及异步操作完成后解析。
 * @throws Error 断言或场景执行失败时向上传播，测试入口记录错误并设置失败退出码。
 */
async function testOneAdapterServesAllStepsInTurn(): Promise<void> {
  const state = fixture("session-multi-step")
  let adapterFactoryCalls = 0
  let modelRequests = 0
  state.global.createTurnModelAdapter = async (model: ModelRef) => {
    adapterFactoryCalls += 1
    const adapter: ModelAdapter = {
      contextWindow: 128000, maxOutputTokens: 4096, stream: async function* (): AsyncGenerator<ModelStreamEvent> {
        modelRequests += 1
        if (modelRequests === 1) {
          yield { type: "block_start", index: 0, blockType: "tool_call" }
          yield {
            type: "block_end",
            index: 0,
            block: {
              type: "tool_call",
              toolCallId: "call-1",
              name: "fake_tool",
              arguments: {},
            },
          }
          yield { type: "stream_end", completion: "tool_calls" }
          return
        }
        yield { type: "stream_end", completion: "finished" }
      },
    }
    return adapter
  }
  state.global.executeTool = async () => ({
    status: "success",
    content: [{ type: "text", text: "ok" }],
  })

  const started = await state.ports.startNewSession({ content: MESSAGE, model: MODEL })
  const processing = state.ports.processMessageQueue(started)
  await processing.completion
  assert.equal(adapterFactoryCalls, 1)
  assert.equal(modelRequests, 2)
  assert.deepEqual(state.seenModels, [], "测试覆盖的 Adapter 工厂不得回落到旧 fixture")
}

/**
 * 验证排队消息按 FIFO 提交、保留消息 ID，并在各 Turn 启动时读取模型。
 * @returns 当前场景的断言及异步操作完成后解析。
 * @throws Error 断言或场景执行失败时向上传播，测试入口记录错误并设置失败退出码。
 */
async function testQueuedMessagesRunInOrder(): Promise<void> {
  const state = fixture("session-queue")
  let releaseInitialization!: () => void
  const initializationGate = new Promise<void>((resolve) => { releaseInitialization = resolve })
  state.repairPorts.initializeSession = async () => {
    state.calls.push("initialize")
    await initializationGate
  }
  const started = await state.ports.startNewSession({ content: MESSAGE, model: MODEL })
  const processing = state.ports.processMessageQueue(started)
  const reference = { projectId: "project", directoryPath: "/workspace", relativePath: "main.ts", absolutePath: "/workspace/main.ts", name: "main.ts", offset: 4 }
  const second = [{ type: "text" as const, text: "第二条 " + reference.absolutePath }]
  const third = [{ type: "text" as const, text: "第三条" }]
  state.queueReadModels(MODEL, OTHER_MODEL, MODEL)
  const queued = state.ports.enqueueSessionMessage({ content: second, fileReferences: [reference] })
  assert.ok(queued.messageId)
  assert.deepEqual(queued, {
    sessionId: "session-queue",
    messageId: queued.messageId,
    content: second,
  })
  state.ports.enqueueSessionMessage({ content: third })
  releaseInitialization()
  await processing.completion

  assert.deepEqual(state.batches.map((batch) => batch[0].turn), [1, 2, 3])
  assert.equal(state.batches[1]?.[1].message.id, queued.messageId)
  assert.deepEqual(state.batches[1]?.[1].message.fileReferences, [reference])
  assert.notEqual(state.batches[1]?.[1].message.fileReferences?.[0], reference, "队列独立持有引用快照")
  assert.deepEqual(
    state.batches.map((batch) => batch[1].message.content),
    [MESSAGE, second, third],
  )
  assert.deepEqual(state.batches.map((batch) => batch[0].model), [MODEL, OTHER_MODEL, MODEL])
  assert.deepEqual(state.seenModels, [MODEL, OTHER_MODEL, MODEL])
  assert.deepEqual(state.writtenModels, [MODEL], "Queue Turn 不得覆盖 currentModel")
  assert.throws(() => state.ports.enqueueSessionMessage({ content: MESSAGE }), /已关闭/)
}

/**
 * 验证首批提交、恢复、初始化和 Adapter 创建失败时的新 Turn 提交边界。
 * @returns 当前场景的断言及异步操作完成后解析。
 * @throws Error 断言或场景执行失败时向上传播，测试入口记录错误并设置失败退出码。
 */
async function testFailureBoundaries(): Promise<void> {
  const failedBatch = fixture()
  failedBatch.ports.appendTurnStartAndUserMessage = async () => { throw new Error("batch failed") }
  await assert.rejects(failedBatch.ports.startNewSession({ content: MESSAGE, model: MODEL }), /batch failed/)
  assert.deepEqual(failedBatch.calls, ["createDirectory"])

  const failedRepair = fixture("session-existing", completedSessionEvents("session-existing"))
  failedRepair.repairPorts.readEvents = async () => { throw new Error("repair failed") }
  await assert.rejects(
    failedRepair.ports.continueSession({ content: MESSAGE }),
    /repair failed/,
  )
  assert.deepEqual(failedRepair.calls, [])

  const failedInitialization = fixture()
  failedInitialization.repairPorts.initializeSession = async () => { throw new Error("initialize failed") }
  const started = await failedInitialization.ports.startNewSession({ content: MESSAGE, model: MODEL })
  await assert.rejects(started.completion, /initialize failed/)
  assert.deepEqual(
    failedInitialization.loopEvents.map((event) => event.type),
    ["app/error", "turn/end"],
  )

  const failedNewAdapter = fixture("session-new-adapter-failure")
  failedNewAdapter.global.createTurnModelAdapter = async () => {
    throw new Error("new adapter failed")
  }
  const failedNewTurn = await failedNewAdapter.ports.startNewSession(
    { content: MESSAGE, model: MODEL },
  )
  await assert.rejects(failedNewTurn.completion, /new adapter failed/)
  assert.deepEqual(
    failedNewAdapter.loopEvents.map((event) => event.type),
    ["app/error", "turn/end"],
  )

  const failedAdapter = fixture(
    "session-adapter-failure",
    completedSessionEvents("session-adapter-failure"),
  )
  failedAdapter.global.createTurnModelAdapter = async () => {
    throw new Error("adapter failed")
  }
  await assert.rejects(
    failedAdapter.ports.continueSession({ content: MESSAGE }),
    /adapter failed/,
  )
  assert.deepEqual(failedAdapter.writtenModels, [])
  assert.equal(failedAdapter.batches.length, 0, "Adapter 失败前不得提交新 Turn")
}

/**
 * 验证已提交块独立恢复消息、关闭中断 Step 和 Turn，并保证恢复幂等。
 * @returns 当前场景的断言及异步操作完成后解析。
 * @throws Error 断言或场景执行失败时向上传播，测试入口记录错误并设置失败退出码。
 */
async function testRepairInterruptedTextStep(): Promise<void> {
  const sessionId = "session-repair-text"
  const initial = initialRepairEvents(sessionId)
  initial.push(
    persistedEvent(sessionId, 3, { type: "step/start", turn: 1, step: 1 }),
    persistedEvent(sessionId, 4, {
      type: "assistant/block_end", turn: 1, step: 1, blockId: "1:1:0", index: 0,
      block: { type: "text", text: "完整文本" },
    }),
  )
  const state = repairFixture(initial)

  assert.deepEqual(await state.repair(), { lastTurn: 1 })
  assert.deepEqual(
    state.events.slice(4).map((event) => event.type),
    ["assistant/message", "step/end", "turn/end"],
  )
  const message = state.events[4]
  assert.equal(message.type, "assistant/message")
  if (message.type === "assistant/message") {
    assert.equal("content" in message.message, false)
    assert.deepEqual(message.model, MODEL)
    assert.equal(message.usage, undefined)
    assert.equal(message.finishReason, undefined)
  }
  const stepEnd = state.events[5]
  const turnEnd = state.events[6]
  assert.ok(stepEnd.type === "step/end" && stepEnd.reason === "error")
  assert.ok(turnEnd.type === "turn/end" && turnEnd.reason === "error")

  const eventCount = state.events.length
  await state.repair()
  assert.equal(state.events.length, eventCount, "重复恢复不得再次补写事件")
}

/**
 * 验证恢复审批和工具结果时区分取消、拒绝与执行状态未知，随后关闭 Step 和 Turn。
 * @returns 当前场景的断言及异步操作完成后解析。
 * @throws Error 断言或场景执行失败时向上传播，测试入口记录错误并设置失败退出码。
 */
async function testRepairApprovalAndToolResults(): Promise<void> {
  const sessionId = "session-repair-tools"
  const initial = initialRepairEvents(sessionId)
  let seq = initial.length
  /**
   * 分配递增序号并向初始恢复日志追加事件，供审批关联场景使用。
   * @param input 要追加到初始日志的事件输入。
   * @returns 已补充身份并加入初始日志的事件。
   */
  const add = (input: SessionEventInput): SessionEvent => {
    const event = persistedEvent(sessionId, ++seq, input)
    initial.push(event)
    return event
  }
  add({ type: "step/start", turn: 1, step: 1 })

  const toolEnds = [
    ["call-pending", "read"],
    ["call-approved", "write"],
    ["call-denied", "shell"],
    ["call-cancelled", "edit"],
    ["call-without-approval", "grep"],
    ["call-team-write", "issue_create"],
    ["call-dynamic", "mcp__offline__remote"],
    ["call-permissions", "request_permissions"],
    ["call-with-existing-result", "read"],
  ].map(([toolCallId, name], index) => {
    const blockId = `1:1:${index}`
    return add({
      type: "assistant/block_end",
      turn: 1,
      step: 1,
      blockId,
      index,
      block: { type: "tool_call", toolCallId, name, arguments: { path: `${index}` } },
    })
  })

  add({
    type: "assistant/message",
    turn: 1,
    step: 1,
    message: { id: "assistant-tools", role: "assistant" },
    model: MODEL,
  })

  /**
   * 根据完整工具调用块构造对应的审批请求并加入初始恢复日志。
   * @param approvalId 当前审批请求的唯一身份。
   * @param end 审批关联的工具调用块结束事件。
   * @throws AssertionError 关联事件不是完整工具调用块时抛出，停止构造场景。
   */
  const request = (
    approvalId: string,
    end: SessionEvent,
    permissionScope?: "persistent",
  ): void => {
    assert.equal(end.type, "assistant/block_end")
    if (end.type !== "assistant/block_end" || end.block.type !== "tool_call") throw new Error("unreachable")
    add({
      type: "approval/request",
      turn: 1,
      step: 1,
      approvalId,
      toolCallEventId: end.eventId,
      toolCallId: end.block.toolCallId,
      blockId: end.blockId,
      toolName: end.block.name,
      arguments: end.block.arguments,
      ...(permissionScope && { permissionScope }),
    })
  }
  request("approval-pending", toolEnds[0])
  request("approval-approved", toolEnds[1])
  add({
    type: "approval/result",
    turn: 1,
    step: 1,
    approvalId: "approval-approved",
    decision: "approved",
  })
  request("approval-denied", toolEnds[2])
  add({
    type: "approval/result",
    turn: 1,
    step: 1,
    approvalId: "approval-denied",
    decision: "denied",
  })
  request("approval-cancelled", toolEnds[3])
  add({
    type: "approval/result",
    turn: 1,
    step: 1,
    approvalId: "approval-cancelled",
    decision: "cancelled",
  })
  request("permission-granted", toolEnds[7], "persistent")
  add({ type: "approval/result", turn: 1, step: 1, approvalId: "permission-granted", decision: "approved" })
  request("permission-pending", toolEnds[7], "persistent")
  const prior = toolEnds[8]
  assert.equal(prior.type, "assistant/block_end")
  add({
    type: "tool/result", turn: 1, step: 1, toolCallEventId: prior.eventId,
    toolCallId: "call-with-existing-result", blockId: prior.blockId,
    result: { status: "success", content: [{ type: "text", text: "already saved" }] },
  })

  const state = repairFixture(initial)
  await state.repair()
  const appended = state.events.slice(initial.length)
  assert.deepEqual(
    appended.map((event) => event.type),
    [
      "approval/result",
      "approval/result",
      "tool/result",
      "tool/result",
      "tool/result",
      "tool/result",
      "tool/result",
      "tool/result",
      "tool/result",
      "tool/result",
      "step/end",
      "turn/end",
    ],
  )
  const unknown = "The runtime was interrupted during tool execution, and the result could not be saved. The operation may have had side effects. Check the actual state before deciding whether to retry."
  const cancelled = "The tool call was cancelled during session recovery."
  const expected = [
    ["CANCELLED", cancelled],
    ["EXECUTION_STATE_UNKNOWN", unknown],
    ["APPROVAL_DENIED", "The tool call was not approved."],
    ["CANCELLED", cancelled],
    ["TOOL_RESULT_UNAVAILABLE", "The runtime was interrupted during tool execution, and the result could not be saved. This tool has no side effects. You can call it again to obtain the result."],
    ["EXECUTION_STATE_UNKNOWN", unknown],
    ["EXECUTION_STATE_UNKNOWN", unknown],
    ["EXECUTION_STATE_UNKNOWN", unknown],
  ]
  const results = appended.filter((event) => event.type === "tool/result")
  assert.equal(results.length, expected.length)
  for (const [index, event] of results.entries()) {
    const [code, message] = expected[index]
    assert.equal(event.toolCallEventId, toolEnds[index].eventId)
    assert.deepEqual(event.result, {
      status: "error", content: [{ type: "text", text: message }], error: { source: "tool", code, message },
    })
  }
  const recovered = [...state.events]
  await state.repair()
  assert.deepEqual(state.events, recovered)
}

/**
 * 验证不完整工具调用不会在恢复时生成孤立的工具结果。
 * @returns 当前场景的断言及异步操作完成后解析。
 * @throws Error 断言或场景执行失败时向上传播，测试入口记录错误并设置失败退出码。
 */
async function testInterruptedToolCallDoesNotCreateOrphanResult(): Promise<void> {
  const sessionId = "session-repair-incomplete-tool"
  const initial = initialRepairEvents(sessionId)
  initial.push(
    persistedEvent(sessionId, 3, { type: "step/start", turn: 1, step: 1 }),
  )
  const state = repairFixture(initial)
  await state.repair()
  assert.deepEqual(state.events.slice(3).map((event) => event.type), ["step/end", "turn/end"])
}

/**
 * 验证恢复保留上下文增量，且不为只有开始事件的 Summary 补写成功结果。
 * @returns 当前场景的断言及异步操作完成后解析。
 * @throws Error 断言或场景执行失败时向上传播，测试入口记录错误并设置失败退出码。
 */
async function testRepairPreservesContextAndUncommittedSummary(): Promise<void> {
  const sessionId = "session-repair-summary"
  const initial = initialRepairEvents(sessionId)
  initial.push(
    persistedEvent(sessionId, 3, { type: "step/start", turn: 1, step: 1 }),
    persistedEvent(sessionId, 4, {
      type: "assistant/message",
      turn: 1,
      step: 1,
      message: { id: "empty-assistant", role: "assistant" },
      model: MODEL,
    }),
    persistedEvent(sessionId, 5, { type: "step/end", turn: 1, step: 1, reason: "completed" }),
    persistedEvent(sessionId, 6, { type: "turn/end", turn: 1, reason: "completed" }),
    persistedEvent(sessionId, 7, {
      type: "context_update",
      turn: 2,
      source: {
        type: "agents_md",
        path: "G:/code/Minou/AGENTS.md",
        hash: "hash-2",
        fullContent: "updated",
      },
      content: "<agents_md_update>updated</agents_md_update>",
    }),
    persistedEvent(sessionId, 8, { type: "turn/start", turn: 2, model: MODEL }),
    persistedEvent(sessionId, 9, {
      type: "user/message",
      turn: 2,
      message: { id: "message-2", role: "user", content: MESSAGE },
    }),
    persistedEvent(sessionId, 10, {
      type: "summary/start", turn: 2, summaryId: "uncommitted", fromEventSeq: 3, throughEventSeq: 9,
    }),
  )
  const state = repairFixture(initial)
  assert.deepEqual(await state.repair(), { lastTurn: 2 })
  assert.deepEqual(state.events.slice(10).map((event) => event.type), ["turn/end"])
  assert.equal(state.events.filter((event) => event.type === "summary/end").length, 0)
}

/**
 * 验证重复块索引和缺失首条用户消息的日志在初始化或补写前被拒绝。
 * @returns 当前场景的断言及异步操作完成后解析。
 * @throws Error 断言或场景执行失败时向上传播，测试入口记录错误并设置失败退出码。
 */
async function testCorruptedLogIsRejectedBeforeWrites(): Promise<void> {
  const sessionId = "session-corrupted"
  const initial = initialRepairEvents(sessionId)
  initial.push(
    persistedEvent(sessionId, 3, { type: "step/start", turn: 1, step: 1 }),
    persistedEvent(sessionId, 4, {
      type: "assistant/block_end", turn: 1, step: 1, blockId: "1:1:0", index: 0,
      block: { type: "text", text: "first" },
    }),
    persistedEvent(sessionId, 5, {
      type: "assistant/block_end", turn: 1, step: 1, blockId: "duplicate-index", index: 0,
      block: { type: "text", text: "second" },
    }),
  )
  const state = repairFixture(initial)
  await assert.rejects(
    state.repair(),
    (error: unknown) => error instanceof SessionLogCorruptedError && error.code === "SESSION_LOG_CORRUPTED",
  )
  assert.deepEqual(state.calls, ["readEvents"])
  assert.equal(state.events.length, initial.length)

  const missingFirstMessage = repairFixture([
    persistedEvent(sessionId, 1, { type: "turn/start", turn: 1, model: MODEL }),
    persistedEvent(sessionId, 2, { type: "step/start", turn: 1, step: 1 }),
  ])
  await assert.rejects(missingFirstMessage.repair(), SessionLogCorruptedError)
  assert.deepEqual(missingFirstMessage.calls, ["readEvents"])
}

/**
 * 使用临时 SQLite 和派生文件验证目录、事件提交、基线变化、摘要回放及 Adapter 装配。
 * @returns 当前场景的断言及异步操作完成后解析。
 * @throws Error 断言或场景执行失败时向上传播，测试入口记录错误并设置失败退出码。
 */
async function testConcreteRuntimeBindings(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "minou-runtime-bindings-"))
  try {
    const sessionId = "session-concrete"
    const sessionDirectory = join(root, sessionId)
    let baseline: CurrentSessionBaseline = {
      agentsmd: {
        path: join(root, "AGENTS.md"),
        hash: "hash-1",
        content: "Use npm.\nRun tests before committing.",
      },
      memorymd: {
        path: join(root, "MEMORY.md"),
        hash: "mem-hash-1",
        content: "",
      },
      skills: {
        content: "skills-1",
        entries: [{ name: "alpha", path: join(root, "skills", "alpha"), scope: "global" as const, enabled: true, estimatedTokens: 5 }],
        descriptions: { alpha: "alpha" },
      },
      mcp: [],
    }
    const createdAdapters: Array<import("../../model/src/types.ts").ModelAdapter> = []
    const metaDatabasePath = join(root, "meta.sqlite")
    initializeSessionMetaDatabase(metaDatabasePath)
    await initializeSessionRuntimeDatabase(join(root, "session-runtime.sqlite"))
    const runtime = new SessionRuntime({
      projectGroupId: "00000000-0000-4000-8000-000000000001",
      databasePath: join(root, "session-runtime.sqlite"),
      metaDatabasePath,
      sessionId,
      sessionDirectory,
      systemPrompt: "system",
      global: {
        resolveProjectContext: () => ({
          workspaceInfo: "workspace",
          resolveCurrentBaseline: async () => baseline,
        }),
        estimateSkillTokens: (description: string) => description.length,
        createTurnModelAdapter: async (model: ModelRef) => {
          if (model.modelId === "missing") throw new Error("model missing")
          const adapter = {
            contextWindow: 128000, maxOutputTokens: 4096, stream: async function* () {
              yield { type: "stream_end" as const, completion: "finished" as const }
            },
          }
          createdAdapters.push(adapter)
          return adapter
        },
        listToolDefinitions: () => [],
        executeTool: async () => ({ status: "success", content: [] }),
      } as unknown as SessionRuntimeGlobal,
      now: () => new Date("2026-09-21T00:00:00.000Z"),
      createEventId: (() => {
        let id = 0
        return () => "concrete-" + ++id
      })(),
    })

    await runtime.createSessionDirectory()
    await assert.rejects(runtime.createSessionDirectory(), /无法创建 Session 目录/)
    const first = await runtime.appendTurnStartAndUserMessage([
      { type: "turn/start", turn: 1, model: MODEL },
      { type: "user/message", turn: 1, message: { id: "user-1", role: "user", content: MESSAGE } },
    ])
    assert.deepEqual(first.map((event) => event.seq), [1, 2])
    await runtime.initializeSession()
    assert.deepEqual(await runtime.buildContent(1), [
      { role: "system", content: "system\n\nworkspace\n\nUse npm.\nRun tests before committing.\n\nskills-1" },
      { role: "user", content: MESSAGE },
    ])

    const loopResources = await runtime.createLoopOptions(MODEL)
    assert.equal(loopResources.adapter, createdAdapters[0])
    assert.deepEqual(typeof loopResources.tools === "function" ? await loopResources.tools() : loopResources.tools, [])
    const nextTurnResources = await runtime.createLoopOptions(MODEL)
    assert.notEqual(loopResources.adapter, nextTurnResources.adapter)
    assert.equal(createdAdapters.length, 2)

    await runtime.appendEvent({ type: "turn/end", turn: 1, reason: "completed" })
    baseline = {
      agentsmd: {
        path: join(root, "AGENTS.md"),
        hash: "hash-2",
        content: "Use pnpm.\r\nRun tests before committing.\r\n",
      },
      memorymd: {
        path: join(root, "MEMORY.md"),
        hash: "mem-hash-1",
        content: "",
      },
      skills: {
        content: "skills-2",
        entries: [{ name: "beta", path: join(root, "skills", "beta"), scope: "project" as const, enabled: true, estimatedTokens: 4 }],
        descriptions: { beta: "beta" },
      },
      mcp: [],
    }
    await runtime.prepareExistingTurn()
    await runtime.appendTurnStartAndUserMessage([
      { type: "turn/start", turn: 2, model: MODEL },
      { type: "user/message", turn: 2, message: { id: "user-2", role: "user", content: [{ type: "text", text: "继续" }] } },
    ])

    const content = await runtime.buildContent(2)
    assert.equal(content[0]?.role, "system")
    assert.equal(content[0]?.content, "system\n\nworkspace\n\nUse npm.\nRun tests before committing.\n\nskills-1", "普通 Turn 的规则变化只追加更新消息")
    assert.deepEqual(content.slice(1).map((message) => message.role), ["user", "user", "user", "user"])
    const log = await runtime.readEvents() as SessionEvent[]
    const updates = log.filter((event) => event.type === "context_update")
    assert.equal(updates.length, 2)
    const expectedAgentsUpdate = [
      "<agents_md_update>",
      "",
      "The previous AGENTS.md content has been superseded and is no longer valid.",
      "",
      "The current AGENTS.md is reproduced in full below.",
      "",
      "Use pnpm.\r\nRun tests before committing.\r\n",
      "",
      "</agents_md_update>",
    ].join("\n")
    assert.equal(updates[0].content, expectedAgentsUpdate)
    assert.deepEqual(updates[0].source, {
      type: "agents_md",
      path: baseline.agentsmd.path,
      hash: baseline.agentsmd.hash,
      fullContent: baseline.agentsmd.content,
    })
    assert.deepEqual(content[2], { role: "user", content: expectedAgentsUpdate })
    assert.deepEqual(updates[1].source, {
      type: "skill",
      changes: [
        { type: "new", name: "beta", path: join(root, "skills", "beta"), scope: "project", description: "beta" },
      ],
    })

    await runtime.appendEvent({
      type: "summary/start",
      turn: 2,
      summaryId: "summary-1",
      fromEventSeq: 2,
      throughEventSeq: log.at(-1)!.seq,
    })
    await runtime.appendEvent({
      type: "summary/end",
      turn: 2,
      summaryId: "summary-1",
      summary: "Earlier context summary.",
      fromEventSeq: 2,
      throughEventSeq: log.at(-1)!.seq,
      baseline: { agentsmd: baseline.agentsmd, memorymd: baseline.memorymd, skills: baseline.skills, mcp: [] },
    })
    assert.deepEqual(await runtime.buildContent(2), [
      { role: "system", content: "system\n\nworkspace\n\nUse npm.\nRun tests before committing.\n\nskills-1" },
      { role: "user", content: "Earlier context summary." },
    ])
    const state = (runtime as unknown as { sessionState: FileSessionState }).sessionState
    await state.repairDerivedState(await runtime.readEvents() as SessionEvent[])
    assert.deepEqual(await runtime.buildContent(2), [
      { role: "system", content: "system\n\nworkspace\n\nUse pnpm.\r\nRun tests before committing.\r\n\n\nskills-2" },
      { role: "user", content: "Earlier context summary." },
    ])
    await assert.rejects(
      runtime.createLoopOptions({ ...MODEL, modelId: "missing" }),
      /model missing/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

/**
 * 验证磁盘上的非空、删除、空文件和纯空白规则经基线读取后如何触发增量。
 * @returns 空态正文和未变更快照的断言完成后解析。
 * @throws Error 规则读取或断言失败时向测试入口传播。
 */
async function testEmptyAndUnchangedAgentsMdUpdates(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "minou-agents-md-updates-"))
  try {
    const path = join(root, "AGENTS.md")
    const memoryPath = join(root, "MEMORY.md")
    const previousContent = "Use npm."
    const skills = { content: "", entries: [], descriptions: {} }
    const memorymd = { path: memoryPath, hash: "mem-empty", content: "" }
    const comparison = { agentsSnapshot: previousContent, memorySnapshot: "", skills: { id: null, entries: [] } }
    await writeFile(path, previousContent)
    const current = { agentsmd: await readAgentsBaseline(path), memorymd, skills, mcp: [] }
    assert.deepEqual(contextUpdates(2, current, comparison), [])
    await rm(path)

    const expectedEmptyUpdate = [
      "<agents_md_update>",
      "",
      "The previous AGENTS.md content has been superseded and is no longer valid.",
      "",
      "The current AGENTS.md has been deleted or is empty.",
      "",
      "</agents_md_update>",
    ].join("\n")
    for (const fileContent of [undefined, "", " \t\r\n"]) {
      if (fileContent !== undefined) await writeFile(path, fileContent)
      const agentsmd = await readAgentsBaseline(path)
      const baseline = { agentsmd, memorymd, skills, mcp: [] }
      assert.equal(agentsmd.content, fileContent ?? "")
      assert.deepEqual(contextUpdates(2, baseline, comparison), [{
        type: "context_update",
        turn: 2,
        source: { type: "agents_md", path, hash: agentsmd.hash, fullContent: agentsmd.content },
        content: expectedEmptyUpdate,
      }])
      assert.deepEqual(contextUpdates(2, baseline, { ...comparison, agentsSnapshot: agentsmd.content }), [])
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

/**
 * 验证同一实例跨 Turn 共用取消信号，其他 Session 实例不受影响。
 * @returns 当前场景的断言及异步操作完成后解析。
 * @throws Error 断言或场景执行失败时向上传播，测试入口记录错误并设置失败退出码。
 */
async function testRuntimeScopedCancellation(): Promise<void> {
  const first = fixture("session-cancellation-1")
  const second = fixture("session-cancellation-2")
  const firstOptions = await first.ports.createLoopOptions(MODEL)
  const nextTurnOptions = await first.ports.createLoopOptions(MODEL)
  const otherRuntimeOptions = await second.ports.createLoopOptions(MODEL)

  assert.equal(firstOptions.signal, nextTurnOptions.signal)
  assert.notEqual(firstOptions.signal, otherRuntimeOptions.signal)
  assert.equal(firstOptions.signal.aborted, false)

  first.ports.stop()
  first.ports.stop()
  assert.equal(firstOptions.signal.aborted, true)
  assert.equal(nextTurnOptions.signal.aborted, true)
  assert.equal(otherRuntimeOptions.signal.aborted, false)
  assert.throws(
    () => first.ports.enqueueSessionMessage({ content: MESSAGE }),
    /正在停止/,
  )

  first.ports.close()
  first.ports.stop()
  second.ports.close()
}

/**
 * 使用真实临时 SQLite 日志验证停止和进程中断边界，并由新实例继续发送。
 * @param interruption 主动停止，或在输出第二个块时关闭实例以阻断一切收尾写入。
 * @returns 新 Turn 正常完成且只回放已提交的块后解析。
 * @throws Error 当临时存储或运行失败时抛出；AssertionError 表示收尾顺序或继续行为不符合契约。
 */
async function testInterruptedThinkingCanContinue(interruption: "stop" | "crash" | "retry"): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "minou-interrupt-continue-"))
  const metaDatabasePath = join(root, "meta.sqlite")
  initializeSessionMetaDatabase(metaDatabasePath)
  await initializeSessionRuntimeDatabase(join(root, "session-runtime.sqlite"))
  let active: SessionRuntime | undefined
  let requests = 0
  let reachedPartial!: () => void
  let releasePartial!: () => void
  const partialReady = new Promise<void>((resolve) => { reachedPartial = resolve })
  const partialGate = new Promise<void>((resolve) => { releasePartial = resolve })
  const global = {
    resolveProjectContext: () => ({
      workspaceInfo: "workspace",
      resolveCurrentBaseline: async (): Promise<CurrentSessionBaseline> => ({
        agentsmd: { path: join(root, "AGENTS.md"), hash: "empty", content: "" },
        memorymd: { path: join(root, "MEMORY.md"), hash: "empty", content: "" },
        skills: { content: "", entries: [], descriptions: {} }, mcp: [],
      }),
    }),
    estimateSkillTokens: () => 0,
    createTurnModelAdapter: async () => ({
      contextWindow: 128000, maxOutputTokens: 4096, stream: async function* (request: Parameters<ModelAdapter["stream"]>[0]): AsyncGenerator<ModelStreamEvent> {
        requests++
        if (requests === 1) {
          yield { type: "block_start", index: 0, blockType: "thinking" }
          yield { type: "block_delta", index: 0, delta: { type: "thinking", text: "停止前的思考" } }
          if (interruption === "stop") {
            active!.stop()
            throw createAbortError()
          }
          yield { type: "block_end", index: 0, block: { type: "thinking", text: "停止前的思考" } }
          if (interruption === "retry") {
            throw { source: "model", code: "REQUEST_FAILED", message: "interrupted", details: { retryable: true } }
          }
          yield { type: "block_start", index: 1, blockType: "text" }
          yield { type: "block_delta", index: 1, delta: { type: "text", text: "崩溃前未完成的正文" } }
          reachedPartial()
          await partialGate
          yield { type: "block_end", index: 1, block: { type: "text", text: "不应落库" } }
          yield { type: "stream_end", completion: "finished" }
          return
        }
        if (interruption === "retry") {
          const snapshot = await active!.readSnapshot()
          assert.deepEqual(snapshot.streamEvents.map(({ type, streamSeq }) => [type, streamSeq]), [["assistant/stream_reset", 3]])
          assert.equal(snapshot.events.at(-1)?.type, "step/start")
        }
        assert.equal(requestMessages(request).some((message) => message.role === "assistant" &&
          Array.isArray(message.content) && message.content.some((block) => block.type === "thinking" && block.text === "停止前的思考")), interruption === "stop")
        yield { type: "block_start", index: 0, blockType: "text" }
        yield { type: "block_end", index: 0, block: { type: "text", text: "已继续" } }
        yield { type: "stream_end", completion: "finished" }
      },
    }),
    listToolDefinitions: () => [],
    executeTool: async () => { throw new Error("unexpected tool") },
  } as unknown as SessionRuntimeGlobal
  const options = {
    sessionId: "session-stop-continue", projectGroupId: "default" as const,
    sessionDirectory: join(root, "session-stop-continue"), databasePath: join(root, "session-runtime.sqlite"),
    metaDatabasePath, systemPrompt: "system", global,
  }
  try {
    active = new SessionRuntime(options)
    const first = await active.startNewSession({ model: MODEL, content: MESSAGE })
    if (interruption === "retry") {
      assert.equal((await first.completion).stopped, false)
      assert.equal(requests, 2)
      const events = await active.readEvents() as SessionEvent[]
      assert.deepEqual(events.map(({ type }) => type), [
        "turn/start", "user/message", "step/start", "assistant/block_end", "assistant/message", "step/end", "turn/end",
      ])
      assert.doesNotMatch(JSON.stringify(events), /停止前的思考/)
      assert.deepEqual((await active.readSnapshot()).streamEvents, [])
      return
    }
    if (interruption === "stop") {
      assert.equal((await first.completion).stopped, true)
    } else {
      const completion = assert.rejects(first.completion, /SessionRuntime 已关闭/)
      await Promise.race([partialReady, first.completion])
      const snapshot = await active.readSnapshot()
      assert.deepEqual(snapshot.streamEvents.map(({ streamSeq, afterSeq }) => [streamSeq, afterSeq]), [[1, 3], [2, 3], [3, 3], [4, 3]])
      assert.equal(snapshot.throughSeq, 3)
      assert.equal(snapshot.events.at(-1)?.type, "step/start")
      const rows: SessionEvent[] = (await readFile(join(options.sessionDirectory, "events.jsonl"), "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line))
      assert.deepEqual(rows.map(({ seq, type }) => [seq, type]), [
        [1, "turn/start"], [2, "user/message"], [3, "step/start"],
      ])
      active.close()
      releasePartial()
      await completion
    }
    const stoppedEvents = interruption === "stop" ? await active.readEvents() as SessionEvent[] : undefined
    if (stoppedEvents) assert.deepEqual(stoppedEvents.map((event) => event.type), [
      "turn/start", "user/message", "step/start",
      "assistant/block_end", "assistant/message", "step/end", "turn/end",
    ])
    active.close()
    active = new SessionRuntime(options)
    assert.deepEqual(await active.repairSession(), { lastTurn: 1 })
    const repaired = await active.readSnapshot()
    assert.deepEqual(repaired.streamEvents, [])
    assert.doesNotMatch(JSON.stringify(repaired.events), /崩溃前未完成的正文|不应落库/)
    assert.deepEqual(repaired.events.filter((event) => event.type === "assistant/block_end").map((event) => event.block),
      interruption === "stop" ? [{ type: "thinking", text: "停止前的思考" }] : [])
    assert.deepEqual(await active.repairSession(), { lastTurn: 1 })
    assert.deepEqual(await active.readEvents(), repaired.events, "第二次恢复不再补写")
    if (stoppedEvents) assert.deepEqual(repaired.events, stoppedEvents, "主动停止已完成收尾")
    const second = await active.continueSession({ content: [{ type: "text", text: "继续" }] })
    assert.equal(second.turn, 2)
    assert.equal((await second.completion).stopped, false)
    assert.equal(requests, 2)
    const completedEvents = await active.readEvents()
    await active.repairSession()
    assert.deepEqual(await active.readEvents(), completedEvents)
  } finally {
    active?.close()
    releasePartial()
    await rm(root, { recursive: true, force: true })
  }
}

/**
 * 依次执行 Session 入口、队列、恢复、资源绑定和停止后继续的断言场景。
 * @returns 当前场景的断言及异步操作完成后解析。
 * @throws Error 断言或场景执行失败时向上传播，测试入口记录错误并设置失败退出码。
 */
async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "minou-runtime-fixture-"))
  fixtureDatabase = join(root, "session-runtime.sqlite")
  try {
    await initializeSessionRuntimeDatabase(fixtureDatabase)
    await testNewSession()
    await testContinueSession()
    await testOneAdapterServesAllStepsInTurn()
    await testQueuedMessagesRunInOrder()
    await testFailureBoundaries()
    await testRepairInterruptedTextStep()
    await testRepairApprovalAndToolResults()
    await testInterruptedToolCallDoesNotCreateOrphanResult()
    await testRepairPreservesContextAndUncommittedSummary()
    await testCorruptedLogIsRejectedBeforeWrites()
    await testConcreteRuntimeBindings()
    await testEmptyAndUnchangedAgentsMdUpdates()
    await testRuntimeScopedCancellation()
    await testInterruptedThinkingCanContinue("stop")
    await testInterruptedThinkingCanContinue("crash")
    await testInterruptedThinkingCanContinue("retry")
    console.log("session-runtime.test.ts: SessionRuntime 入口与恢复断言通过")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
