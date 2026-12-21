/** 通过隐藏 Electron 窗口验证询问卡片、真实 IPC、会话隔离及同 Turn 回填。 */
const assert = require("node:assert/strict")
const { mkdtemp, rm } = require("node:fs/promises")
const { tmpdir } = require("node:os")
const { join } = require("node:path")
const { setTimeout: delay } = require("node:timers/promises")
const { app, BrowserWindow, ipcMain } = require("electron")
const { initializeConfigFiles } = require("../../dist/src/main/config-files.js")
const { registerStartupDataIpcHandlers } = require("../../dist/src/main/startup-data-ipc.js")
const { registerWindowIpcHandlers } = require("../../dist/src/main/window-ipc.js")
const { registerSessionIpcHandlers } = require("../../dist/src/main/session-ipc.js")
const { SessionRuntimeGlobal } = require("../../dist/src/main/session-runtime-global.js")
const { SessionRuntime } = require("../../dist/runtime/agent/src/session-runtime.js")
const { splitSystemMessage } = require("../../dist/runtime/model/src/shared.js")
const { ToolRegistry, RenderRegistry } = require("../../dist/runtime/tools/src/index.js")
const { SESSION_IPC_CHANNELS, STARTUP_DATA_IPC_CHANNELS } = require("../../dist/src/preload/session-api.js")

const model = { providerId: "offline", modelId: "ask-user", protocol: "responses", name: "离线询问", reasoningLevel: "medium" }
const expected = [
  { status: "answered", selected: ["方案 A", "方案 B"], customInput: "先实现 A" },
  { status: "cancelled", selected: [], customInput: "" },
  { status: "answered", selected: [], customInput: "保留现有接口" },
]
let window, profile, runtimeGlobal, dispatch
const requests = [], failures = [], rendererErrors = []
app.on("window-all-closed", () => {})

/** @param predicate 等待的可观察条件。 @returns 条件在十秒内满足。 */
async function until(predicate) {
  const deadline = Date.now() + 10000
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("等待用户询问状态超时")
    await delay(20)
  }
}

/** @param source Renderer 测试脚本。 @returns 脚本执行结果。 */
const evaluate = (source) => window.webContents.executeJavaScript(source).catch((error) => {
  throw new Error(error.message + "\nRenderer 步骤 " + source, { cause: error })
})

/** @param id 对话身份。 @returns 该对话真实的快照和事件。 */
const data = (id) => evaluate(`window.minou.getSessionData("default", ${JSON.stringify(id)})`)

/** @param args preload 调用的参数序列。 @returns 真实 IPC 的答复。 */
const answer = (...args) => evaluate(`window.minou.answerSessionQuestion(...${JSON.stringify(["default", ...args])})`)

/** @returns 桌面询问流程和异常边界验证完成。 */
async function main() {
  profile = await mkdtemp(join(tmpdir(), "minou-ask-user-electron-"))
  app.setPath("userData", join(profile, "electron"))
  const paths = await initializeConfigFiles(profile)
  await app.whenReady()
  runtimeGlobal = new SessionRuntimeGlobal(paths, new ToolRegistry(), new RenderRegistry())
  runtimeGlobal.createTurnModelAdapter = async () => {
    const modelRequests = []
    requests.push(modelRequests)
    const firstSession = requests.length === 1
    return { contextWindow: 128000, maxOutputTokens: 4096, stream: async function* (request, _signal, options) {
      if (options?.timeoutMs !== undefined) return
      const { rest, tools } = splitSystemMessage(request)
      assert.ok(tools.some(({ name }) => name === "ask_user"))
      modelRequests.push(rest)
      if (modelRequests.length === 1) {
        const questions = firstSession
          ? [{ question: "选择方案", options: [{ label: "方案 A", description: "先落地" }, { label: "方案 B" }], multiple: true },
            { question: "确认方案", options: [{ label: "确认" }, { label: "再讨论" }] },
            { question: "还有什么约束？" }]
          : [{ question: "请简述你的需求" }]
        for (const [index, args] of questions.entries()) {
          yield { type: "block_start", index, blockType: "tool_call" }
          yield { type: "block_end", index, block: { type: "tool_call", name: "ask_user", toolCallId: "question-" + index, arguments: args } }
        }
        yield { type: "stream_end", completion: "tool_calls" }
      } else {
        assert.deepEqual(rest.filter(({ role }) => role === "tool").map(({ content }) => JSON.parse(content[0].text)), expected)
        yield { type: "block_start", index: 0, blockType: "text" }
        yield { type: "block_end", index: 0, block: { type: "text", text: "收到回答，继续任务。" } }
        yield { type: "stream_end", completion: "finished" }
      }
    } }
  }
  registerWindowIpcHandlers(ipcMain, BrowserWindow)
  registerStartupDataIpcHandlers(ipcMain, paths)
  ipcMain.removeHandler(STARTUP_DATA_IPC_CHANNELS.listProviders)
  ipcMain.handle(STARTUP_DATA_IPC_CHANNELS.listProviders, () => [{ providerId: model.providerId, name: "离线测试", type: "custom", protocol: model.protocol,
    models: [{ modelId: model.modelId, name: model.name, isDefault: true, contextWindow: 128000, maxOutputTokens: 4096,
      supportsReasoning: true, reasoningLevels: ["medium"], reasoningField: { path: ["reasoning", "effort"] } }] }])
  dispatch = registerSessionIpcHandlers(ipcMain, (projectId, sessionId, onStateChanged) => new SessionRuntime({
    projectGroupId: projectId, sessionId, sessionDirectory: join(paths.rootDir, "sessions", projectId, sessionId),
    databasePath: join(paths.rootDir, "session-runtime.sqlite"), metaDatabasePath: paths.metaDatabasePath,
    systemPrompt: "offline", global: runtimeGlobal, onStateChanged,
  }), (error) => failures.push(error), { sendSessionUpdateToRenderer(update) {
    window.webContents.send(SESSION_IPC_CHANNELS.update, update)
  } }, paths)
  window = new BrowserWindow({ show: false, width: 640, height: 540, webPreferences: {
    preload: join(process.cwd(), "dist/src/preload/index.js"), contextIsolation: true, nodeIntegration: false, sandbox: false, backgroundThrottling: false,
  } })
  window.webContents.on("console-message", (details) => { if (details.level === "error") rendererErrors.push(details.message) })
  await window.loadFile(join(process.cwd(), "dist/src/renderer/index.html"))
  await until(() => evaluate('Boolean(document.querySelector(\'[aria-label="任务描述"]\'))'))
  await evaluate(`(() => {
    document.querySelector('[aria-label="任务描述"]').focus()
    document.execCommand("insertText", false, "请询问方案")
  })()`)
  await until(() => evaluate('document.querySelector(\'[aria-label="发送消息"]\')?.disabled === false'))
  await evaluate('document.querySelector(\'[aria-label="发送消息"]\').click()')
  await until(() => evaluate('Boolean(document.querySelector(".ask-user-card"))'))
  const route = await evaluate("location.hash")
  const id = await evaluate('document.querySelector(".chat-page").dataset.sessionId')
  const first = (await data(id)).control.pendingAskUser
  assert.equal(requests[0].length, 1, "等待期间没有发起新的模型 Step")
  assert.equal(await evaluate('document.querySelector(".ask-user-card button[type=submit]").disabled'), true)
  assert.equal(await evaluate('document.querySelectorAll(".ask-user-card input[type=checkbox]").length'), 2)
  assert.equal(await evaluate('document.querySelector(".ask-user-card").scrollWidth === document.querySelector(".ask-user-card").clientWidth'), true)
  assert.deepEqual(await answer(id, "stale", expected[0]), { accepted: false })
  await assert.rejects(answer(id, first.requestId, { ...expected[0], selected: ["未知选项"] }), /询问选项无效/)
  await assert.rejects(answer(id, first.requestId, { ...expected[0], selected: ["方案 A", "方案 A"] }), /询问选项无效/)
  assert.equal((await data(id)).control.pendingAskUser.requestId, first.requestId)

  await evaluate('location.hash = "/default/new-chat"')
  await until(() => evaluate('!document.querySelector(".ask-user-card")'))
  const other = await evaluate(`window.minou.startNewSession("default", ${JSON.stringify({
    model, sandboxMode: "sandbox-read-only", content: [{ type: "text", text: "第二个对话" }],
  })})`)
  await until(async () => Boolean((await data(other.sessionId)).control.pendingAskUser))
  const otherRequest = (await data(other.sessionId)).control.pendingAskUser
  assert.notEqual(otherRequest.requestId, first.requestId)
  assert.deepEqual(await answer(other.sessionId, first.requestId, expected[0]), { accepted: false })
  await evaluate("location.hash = " + JSON.stringify(route))
  await until(() => evaluate(`document.querySelector(".ask-user-card")?.dataset.requestId === ${JSON.stringify(first.requestId)}`))
  await evaluate(`(() => {
    const card = document.querySelector(".ask-user-card")
    card.querySelectorAll("input").forEach(input => input.click())
    card.querySelector("textarea").focus()
    document.execCommand("insertText", false, "先实现 A")
  })()`)
  await evaluate(`(() => {
    const submit = document.querySelector(".ask-user-card button[type=submit]")
    submit.click()
    submit.click()
  })()`)
  await until(() => evaluate('document.querySelectorAll(".ask-user-card input[type=radio]").length === 2'))
  const second = (await data(id)).control.pendingAskUser
  assert.equal(requests[0].length, 1, "同批次的两个询问依次执行")
  assert.deepEqual(await answer(id, first.requestId, expected[0]), { accepted: false })
  await assert.rejects(answer(id, second.requestId, { ...expected[0], selected: ["确认", "再讨论"] }), /询问选项无效/)
  await assert.rejects(answer(id, second.requestId, { ...expected[1], customInput: "无效取消" }), /取消询问时答复必须为空/)
  await evaluate('document.querySelector(".ask-user-actions button[type=button]").click()')
  await until(() => evaluate('document.querySelector(".ask-user-card h3")?.textContent === "还有什么约束？"'))
  assert.equal(await evaluate('document.querySelectorAll(".ask-user-card input").length'), 0)
  await evaluate(`(() => {
    document.querySelector(".ask-user-card textarea").focus()
    document.execCommand("insertText", false, "保留现有接口")
  })()`)
  await until(() => evaluate('document.querySelector(".ask-user-card button[type=submit]")?.disabled === false'))
  await evaluate('document.querySelector(".ask-user-card button[type=submit]").click()')
  await until(() => evaluate('!document.querySelector(".ask-user-card") && document.body.textContent.includes("收到回答，继续任务。")'))
  const completed = await data(id)
  const results = completed.events.filter(({ type }) => type === "tool/result")
  assert.deepEqual(results.map(({ result }) => JSON.parse(result.content[0].text)), expected)
  assert.equal(new Set(results.map(({ turn }) => turn)).size, 1)
  assert.equal(completed.events.filter(({ type }) => type === "user/message").length, 1)
  assert.equal(requests[0].length, 2)

  await evaluate(`window.minou.stopSession("default", ${JSON.stringify(other.sessionId)})`)
  await until(async () => (await data(other.sessionId)).control.phase === "idle")
  assert.equal((await data(other.sessionId)).control.pendingAskUser, undefined)
  assert.deepEqual(await answer(other.sessionId, otherRequest.requestId, expected[1]), { accepted: false })
  assert.equal(requests[1].length, 1, "停止后不会继续模型 Step")
  assert.deepEqual(failures, [])
  assert.deepEqual(rendererErrors.filter((message) => !message.includes("询问选项无效") && !message.includes("取消询问时答复必须为空")), [])
  console.log("electron-ask-user.test.cjs: 卡片、组合回答、取消、会话隔离、失效 IPC 和停止通过")
}

main().catch((error) => { console.error(error); process.exitCode = 1 }).finally(async () => {
  try {
    await dispatch?.shutdown()
    await runtimeGlobal?.disposeProcessTools()
    window?.destroy()
    if (profile) await rm(profile, { recursive: true, force: true })
  } catch (error) {
    if (process.platform === "win32" && ["EBUSY", "EPERM"].includes(error.code)) {
      console.warn("Chromium 临时目录仍被占用 " + profile)
    } else {
      console.error(error)
      process.exitCode = 1
    }
  } finally { app.exit(process.exitCode ?? 0) }
})
