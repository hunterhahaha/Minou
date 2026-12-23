/** 使用真实 Electron、preload 和构建后的 React 页面进行本机交互验证，不访问网络或用户数据。 */
const assert = require("node:assert/strict")
const { mkdir, mkdtemp, readFile, realpath, rm, writeFile } = require("node:fs/promises")
const { tmpdir } = require("node:os")
const { join, resolve, sep } = require("node:path")
const { createServer } = require("node:http")
const { TagManager } = require("../../dist/src/main/tag-manager.js")
const { app, BrowserWindow, ipcMain } = require("electron")
const { registerWindowIpcHandlers } = require("../../dist/src/main/window-ipc.js")
const { initializeConfigFiles } = require("../../dist/src/main/config-files.js")
const { readSessionMeta } = require("../../dist/runtime/session/src/meta-store.js")
const { SessionRuntime } = require("../../dist/runtime/agent/src/session-runtime.js")
const { registerSessionIpcHandlers } = require("../../dist/src/main/session-ipc.js")
const { registerStartupDataIpcHandlers } = require("../../dist/src/main/startup-data-ipc.js")
const { registerFileExplorerIpc } = require("../../dist/src/main/file-explorer-ipc.js")
const { insertProjectWorkspace } = require("../../dist/src/main/workspace-store.js")
const { SESSION_IPC_CHANNELS: channels, STARTUP_DATA_IPC_CHANNELS } = require("../../dist/src/preload/session-api.js")
const model = { providerId: "p", protocol: "responses", modelId: "m", name: "本机测试模型", reasoningLevel: "medium" }
const alternateModel = { ...model, modelId: "alternate", name: "短上下文模型" }
const firstUsage = { inputTokens: 8000, cacheReadTokens: 2000, cacheWriteTokens: 1000, outputTokens: 15 }
const alternateUsage = { inputTokens: 6000, cacheReadTokens: 4000, cacheWriteTokens: 2000, outputTokens: 15 }
let providerSupportsReasoning = true
let window, profile, failed = false
const rendererErrors = []
const failures = []
const modelUserInputs = []
let historyQueries = 0
let releaseTitle
const titleGate = new Promise((done) => { releaseTitle = done })
let releaseLoop
const loopGate = new Promise((done) => { releaseLoop = done })
let releaseAnswer
const answerGate = new Promise((done) => { releaseAnswer = done })
/** 清理结束后统一退出，避免窗口销毁时提前以成功状态结束测试。 */
app.on("window-all-closed", () => {})
/** @param predicate 等待的观察条件。 @returns 条件在十秒内满足。 */
async function until(predicate) {
  const deadline = Date.now() + 10000
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("Electron 页面验证等待超时")
    await new Promise((done) => setTimeout(done, 20))
  }
}
/** @param script Renderer 主世界的 DOM 操作。 @returns 执行结果。 */
const evaluate = (script) => window.webContents.executeJavaScript(script)
/** @returns 输入框下各项用量的可见文字，保留展示顺序。 */
const readUsage = () => evaluate(`["context", "cache", "turns", "tools"].flatMap(metric => {
  const node = document.querySelector('[data-usage-metric="' + metric + '"]')
  return node ? [node.textContent] : []
})`)
/** @param label 输入框名称。 @param text 输入内容。 @returns React 输入事件处理完成。 */
async function type(label, text) {
  await evaluate(`(() => {
    const node = document.querySelector('.composer-editor[aria-label=' + ${JSON.stringify(JSON.stringify(label))} + ']')
    node.focus()
    window.getSelection().selectAllChildren(node)
    document.execCommand('insertText', false, ${JSON.stringify(text)})
  })()`)
}
/** @param name 截图文件名。 @returns 样式过渡完成后的实际窗口截图已写入 dist。 */
async function copyScreenshot(name) {
  await evaluate("document.getAnimations().forEach(animation => { if (animation.effect?.getComputedTiming().endTime !== Infinity) animation.finish() })")
  await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
  await writeFile(join(process.cwd(), "dist", name + ".png"), (await window.webContents.capturePage()).toPNG())
}
/** @returns 真实 Renderer 操作与缓存命中验证完成。 */
async function main() {
  registerWindowIpcHandlers(ipcMain, BrowserWindow)
  profile = await mkdtemp(join(tmpdir(), "minou-renderer-electron-"))
  app.setPath("userData", join(profile, "electron"))
  const paths = await initializeConfigFiles(profile)
  await app.whenReady()
  let retryFirstResponse = true
  let releaseRetry = () => {}
  const retryGate = new Promise((resolve) => { releaseRetry = resolve })
  const global = {
    resolveProjectContext: () => ({ workspaceInfo: "test", resolveCurrentBaseline: async () => ({
      agentsmd: { path: join(profile, "AGENTS.md"), hash: "test", content: "test" },
      memorymd: { path: join(profile, "MEMORY.md"), hash: "memory", content: "" },
      skills: { content: "", entries: [], descriptions: {} }, mcp: [],
    }) }),
    estimateSkillTokens: () => 0, listToolDefinitions: () => [],
    executeTool: async () => { throw new Error("unexpected tool") },
    /** 对话展示测试使用足够大的窗口，避免进入另有专门测试的 Summary 压缩流程。 */
    createTurnModelAdapter: async (selectedModel) => ({ contextWindow: selectedModel.modelId === alternateModel.modelId ? 128000 : 256000, maxOutputTokens: 32000, stream: async function* (request, _signal, options) {
      if (options?.timeoutMs !== undefined) {
        await titleGate
        yield { type: "block_start", index: 0, blockType: "text" }
        yield { type: "block_end", index: 0, block: { type: "text", text: '{"title":"真实页面标题"}' } }
        yield { type: "stream_end", completion: "finished" }
        return
      }
      await loopGate
      if (retryFirstResponse) {
        retryFirstResponse = false
        yield { type: "block_start", index: 0, blockType: "text" }
        yield { type: "block_delta", index: 0, delta: { type: "text", text: "discarded-before-retry" } }
        await retryGate
        throw { source: "model", code: "REQUEST_FAILED", message: "interrupted", details: { retryable: true } }
      }
      modelUserInputs.push(...(request.context.history?.events.filter((event) => event.type === "user/message") ?? []))
      yield { type: "block_start", index: 0, blockType: "thinking" }
      yield { type: "block_delta", index: 0, delta: { type: "thinking", text: "" } }
      yield { type: "block_end", index: 0, block: { type: "thinking", text: "" } }
      yield { type: "block_start", index: 1, blockType: "thinking" }
      yield { type: "block_delta", index: 1, delta: { type: "thinking", text: "本机思考过程" } }
      yield { type: "block_end", index: 1, block: { type: "thinking", text: "本机思考过程" } }
      yield { type: "block_start", index: 2, blockType: "text" }
      yield { type: "block_delta", index: 2, delta: { type: "text", text: "本机流式正文" } }
      await answerGate
      yield { type: "block_end", index: 2, block: { type: "text", text: "本机流式正文" } }
      yield { type: "block_start", index: 3, blockType: "text" }
      yield { type: "block_delta", index: 3, delta: { type: "text", text: "最终第二段" } }
      yield { type: "block_end", index: 3, block: { type: "text", text: "最终第二段" } }
      yield { type: "stream_end", completion: "finished", usage: selectedModel.modelId === alternateModel.modelId ? alternateUsage : firstUsage }
    } }),
  }
  const historyFixtures = new Map()
  const port = { handle(channel, listener) {
    ipcMain.handle(channel, (event, ...args) => {
      if (channel === channels.getSessionData && args[0] === "default" && historyFixtures.has(args[1])) return historyFixtures.get(args[1])
      if (channel === channels.getSessionData) historyQueries++
      return listener(event, ...args)
    })
  } }
  registerSessionIpcHandlers(port, (projectId, sessionId, onStateChanged) => new SessionRuntime({
    sessionId, projectGroupId: projectId, sessionDirectory: join(paths.rootDir, "sessions", projectId, sessionId),
    databasePath: join(paths.rootDir, "session-runtime.sqlite"), metaDatabasePath: paths.metaDatabasePath, global, systemPrompt: "test", onStateChanged,
  }), (failure) => failures.push(failure), { sendSessionUpdateToRenderer: (update) => {
    if (window && !window.isDestroyed()) window.webContents.send(channels.update, update)
  } }, paths)
  registerStartupDataIpcHandlers(port, paths)
  registerFileExplorerIpc(ipcMain, paths.workspaceDatabasePath)
  ipcMain.removeHandler(STARTUP_DATA_IPC_CHANNELS.listProviders)
  ipcMain.handle(STARTUP_DATA_IPC_CHANNELS.listProviders, () => [{ providerId: "p", name: "测试", type: "custom", protocol: "responses",
    models: [{ supportsReasoning: providerSupportsReasoning, modelId: "m", name: model.name, isDefault: true, contextWindow: 256000, maxOutputTokens: 32000,
      reasoningLevels: ["low", "medium", "high"], reasoningField: { path: ["reasoning", "effort"] } },
      { supportsReasoning: providerSupportsReasoning, modelId: alternateModel.modelId, name: alternateModel.name, isDefault: false, contextWindow: 128000, maxOutputTokens: 16000,
        reasoningLevels: ["low", "medium"], reasoningField: { path: ["reasoning", "effort"] } }] }])
  window = new BrowserWindow({ show: false, width: 1200, height: 800, webPreferences: {
    preload: join(process.cwd(), "dist/src/preload/index.js"), contextIsolation: true, nodeIntegration: false, sandbox: false, backgroundThrottling: false,
  } })
  window.webContents.on("console-message", (details) => { if (details.level === "error") rendererErrors.push(details.message) })
  new TagManager(ipcMain).register(window)
  await window.loadFile(join(process.cwd(), "dist/src/renderer/index.html"))
  assert.equal(await evaluate("isSecureContext && typeof navigator.clipboard?.writeText === 'function'"), true, "实际 Electron 页面提供剪贴板写入能力")
  /** 隔离剪贴板写入结果与失败场景，避免测试覆盖用户的系统剪贴板。 */
  await evaluate(`(() => {
    window.copiedMessages = []
    window.failClipboard = false
    Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async text => {
      if (window.failClipboard) throw new Error('注入剪贴板写入失败')
      window.copiedMessages.push(text)
    } })
  })()`)
  await until(() => evaluate(`document.querySelector('.composer-editor[aria-label="任务描述"]') !== null`))
  assert.deepEqual(await readUsage(), [], "新聊天页不显示会话用量")
  const sendAppearance = `(() => {
    const button = document.querySelector('.send-button'), style = getComputedStyle(button)
    const probe = document.createElement('span')
    document.body.appendChild(probe)
    const color = (value) => { probe.style.color = value; return getComputedStyle(probe).color }
    const result = { disabled: button.disabled, background: style.backgroundColor, foreground: style.color, opacity: style.opacity,
      accent: color('var(--accent)'), onAccent: color('var(--on-accent)'), mutedSurface: color('var(--surface-muted)'), muted: color('var(--muted)') }
    probe.remove()
    return result
  })()`
  await evaluate("document.getAnimations().forEach(animation => { if (animation.effect?.getComputedTiming().endTime !== Infinity) animation.finish() })")
  const disabledSend = await evaluate(sendAppearance)
  assert.equal(disabledSend.disabled, true, "空草稿时发送不可用")
  assert.equal(disabledSend.background, disabledSend.mutedSurface, "不可用发送按钮使用次级表面")
  assert.equal(disabledSend.foreground, disabledSend.muted, "不可用发送按钮保留可读前景")
  assert.equal(disabledSend.opacity, '1', "不可用发送按钮不整体降低透明度")
  await type("任务描述", "第一条真实页面消息")
  await until(() => evaluate(`document.querySelector('[aria-label="发送消息"]')?.disabled === false`))
  await evaluate("document.getAnimations().forEach(animation => { if (animation.effect?.getComputedTiming().endTime !== Infinity) animation.finish() })")
  const enabledSend = await evaluate(sendAppearance)
  assert.equal(enabledSend.background, enabledSend.accent, "可用发送按钮使用主操作底色")
  assert.equal(enabledSend.foreground, enabledSend.onAccent, "可用发送按钮使用主操作前景")
  await evaluate(`document.querySelector('[aria-label="发送消息"]').click()`)
  await until(() => evaluate(`document.querySelector('.user-bubble')?.textContent === '第一条真实页面消息'`))
  await until(() => evaluate(`Boolean(document.querySelector('.session-name[title="新对话"]'))`))
  releaseTitle()
  await until(() => evaluate(`Boolean(document.querySelector('.session-name[title="真实页面标题"]'))`))
  assert.equal(await evaluate("document.querySelector('.user-label')"), null, "移除用户消息上方的你字")
  window.webContents.sendInputEvent({ type: "mouseMove", x: 5, y: 5 })
  await evaluate("document.activeElement.blur()")
  await until(() => evaluate("getComputedStyle(document.querySelector('.user-message-actions')).opacity === '0'"))
  const userPoint = await evaluate("(() => { const rect = document.querySelector('.user-bubble').getBoundingClientRect(); return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) } })()")
  window.webContents.sendInputEvent({ type: "mouseMove", ...userPoint })
  await until(() => evaluate("getComputedStyle(document.querySelector('.user-message-actions')).opacity === '1'"))
  await evaluate("document.querySelector('.user-message .message-copy-button').click()")
  await until(() => evaluate("document.querySelector('.user-message .message-copy-feedback').textContent === '已复制'"))
  assert.equal(await evaluate("window.copiedMessages.at(-1)"), "第一条真实页面消息", "复制用户消息原文")
  await evaluate("window.failClipboard = true; document.querySelector('.user-message .message-copy-button').click()")
  await until(() => evaluate("document.querySelector('.user-message .message-copy-error')?.textContent === '复制失败，请重试'"))
  await evaluate("window.failClipboard = false; document.querySelector('.user-message .message-copy-button').click()")
  await until(() => evaluate("window.copiedMessages.length === 2"))
  window.webContents.sendInputEvent({ type: "mouseMove", x: 5, y: 5 })
  await evaluate("document.querySelector('.user-message .message-copy-button').focus()")
  await until(() => evaluate("getComputedStyle(document.querySelector('.user-message-actions')).opacity === '1'"))
  assert.equal(await evaluate("document.activeElement.matches('.message-copy-button')"), true, "键盘聚焦时用户复制操作可见")
  await until(() => evaluate(`document.querySelector('[aria-label="停止"]')?.disabled === false`))
  assert.equal(await evaluate("document.querySelectorAll('.chat-footer .send-button').length"), 1, "运行中只显示一个发送或停止控件")
  assert.equal(await evaluate(`(() => {
    const button = document.querySelector('.chat-footer .send-button'), style = getComputedStyle(button), rect = button.getBoundingClientRect()
    const radius = style.borderTopLeftRadius.endsWith('%') ? parseFloat(style.borderTopLeftRadius) * rect.width / 100 : parseFloat(style.borderTopLeftRadius)
    button.dataset.testIdentity = 'same-button'
    return Math.abs(rect.width - rect.height) < 1 && radius >= rect.width / 2 - 0.5
  })()`), true, "运行中操作按钮为圆形")
  await type("消息内容", "  \n  ")
  assert.equal(await evaluate(`document.querySelector('[aria-label="停止"]')?.disabled === false`), true, "仅空白内容仍显示可用停止操作")
  const route = await evaluate(`location.hash`)
  await type("消息内容", "排队中的真实页面消息")
  await until(() => evaluate(`document.querySelector('[aria-label="加入队列"]')?.disabled === false`))
  assert.equal(await evaluate(`document.querySelector('[aria-label="加入队列"]').dataset.testIdentity`), "same-button", "输入变化时保持同一操作按钮和焦点身份")
  await evaluate(`document.querySelector('[aria-label="加入队列"]').click()`)
  await until(() => evaluate(`document.querySelector('[aria-label="待处理消息"]')?.textContent.includes('排队中的真实页面消息')`))
  assert.deepEqual(await readUsage(), ["上下文 — / 256,000 Token", "缓存命中率 —", "轮数 1", "工具调用 0"], "未开始的排队消息不计轮数")
  assert.equal(await evaluate("document.querySelector('.chat-footer .composer-caption')?.textContent"), "发送的消息将加入队列")
  await until(() => evaluate(`document.querySelector('[aria-label="停止"]')?.disabled === false`))
  assert.equal(await evaluate(`document.querySelector('[aria-label="停止"]').dataset.testIdentity`), "same-button", "加入队列并清空输入后同一按钮恢复停止")
  await evaluate(`document.querySelector('.new-chat').click()`)
  await until(() => evaluate(`document.querySelector('.composer-editor[aria-label="任务描述"]') !== null`))
  await type("任务描述", "切换保留的草稿")
  const beforeReturn = historyQueries
  await evaluate("location.hash = " + JSON.stringify(route))
  await until(() => evaluate(`document.querySelector('.chat-page') !== null`))
  assert.equal(historyQueries, beforeReturn, "缓存命中不能查询历史 IPC")
  releaseLoop()
  await until(() => evaluate("document.querySelector('.chat-messages').textContent.includes('discarded-before-retry')"))
  releaseRetry()
  await until(() => evaluate("!document.querySelector('.chat-messages').textContent.includes('discarded-before-retry')"))
  await until(() => evaluate(`Array.from(document.querySelectorAll('.assistant-text')).some(node => node.textContent === '本机流式正文')`))
  const activeSessionId = await evaluate("document.querySelector('.chat-page').dataset.sessionId")
  const rows = (await readFile(join(paths.rootDir, "sessions", "default", activeSessionId, "events.jsonl"), "utf8"))
    .trimEnd().split("\n").map((line) => JSON.parse(line))
  assert.deepEqual(rows.map(({ seq }) => seq), [1, 2, 3])
  assert.deepEqual(rows.map(({ type }) => type), ["turn/start", "user/message", "step/start"])
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.thinking-detail code')].map(node => node.textContent)"), ["本机思考过程"], "运行中只显示带文字的思考")
  assert.equal(await evaluate("document.querySelectorAll('[aria-label=\"复制AI回复\"]').length"), 0, "运行中的正文不显示 AI 复制入口")
  assert.equal(await evaluate("document.querySelectorAll('.message-label, .assistant-avatar').length"), 0, "运行中不再渲染 Minou 协作伙伴标题与图标")
  assert.equal(await evaluate("/^正在工作 .+s$/.test(document.querySelector('.agent-working [data-turn-duration=\"live\"]')?.textContent ?? '')"), true, "运行中通过独立计时器显示“正在工作 <耗时>”")
  assert.equal(await evaluate("Boolean(document.querySelector('.agent-working').compareDocumentPosition(document.querySelector('.assistant-entry')) & Node.DOCUMENT_POSITION_FOLLOWING)"), true, "运行中的“正在工作”位于本轮助手回复内容的上方")
  assert.equal(await evaluate(`document.querySelectorAll('.turn-process, .final-answer').length`), 0, "没有 turn/end 时保持流式展示")
  window.setContentSize(1200, 600)
  await until(() => evaluate("innerHeight === 600"))
  releaseAnswer()
  await until(() => evaluate(`document.querySelectorAll('.user-bubble').length === 2 && document.querySelector('.session-phase')?.textContent === '准备就绪'`))
  assert.deepEqual(await readUsage(), ["上下文 11,015 / 256,000 Token", "缓存命中率 18.2%", "轮数 2", "工具调用 0"], "流式回复提交后显示输入和输出的占用量，排队消息开始后计入轮数")
  await until(() => evaluate(`(() => {
    const scroll = document.querySelector('.chat-scroll')
    return scroll.scrollHeight > scroll.clientHeight + 100 && scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 24
  })()`))
  assert.equal(await evaluate("Boolean(document.querySelector('.scroll-to-bottom'))"), false, "位于对话底部时隐藏按钮")
  await evaluate("document.querySelector('.chat-scroll').scrollTop = 0")
  await until(() => evaluate("Boolean(document.querySelector('.scroll-to-bottom'))"))
  assert.equal(await evaluate(`(() => {
    const button = document.querySelector('[aria-label="回到最新消息"]')
    const rect = button.getBoundingClientRect()
    const footer = button.parentElement.getBoundingClientRect()
    return button.textContent.trim() === "" && Boolean(button.querySelector('svg'))
      && rect.width === 40 && rect.height === 40 && getComputedStyle(button).borderRadius === "50%"
      && Math.abs(rect.left + rect.width / 2 - footer.left - footer.width / 2) < 1
  })()`), true, "上滚后显示居中的圆形下箭头")
  await copyScreenshot("electron-scroll-to-bottom")
  await evaluate("document.querySelector('.scroll-to-bottom').click()")
  await until(() => evaluate(`(() => {
    const scroll = document.querySelector('.chat-scroll')
    const messages = scroll.querySelector('.chat-messages')
    const bottomPadding = parseFloat(getComputedStyle(messages).paddingBottom)
    return scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= bottomPadding + 2
      && !document.querySelector('.scroll-to-bottom')
  })()`))
  window.setContentSize(1200, 800)
  await until(() => evaluate("innerHeight === 800"))
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('.assistant-entry[data-turn]')).map(node => ({
    turn: Number(node.dataset.turn), parent: node.tagName,
    process: node.querySelector(':scope > .turn-process')?.tagName,
    open: node.querySelector(':scope > .turn-process')?.open,
    summaryMatchesDuration: /^工作了 .+s$/.test(node.querySelector(':scope > .turn-process > summary [data-turn-duration="completed"]')?.textContent ?? ''),
    final: node.querySelector(':scope > .final-answer')?.tagName,
    text: Array.from(node.querySelectorAll(':scope > .final-answer > .assistant-text')).map(text => text.textContent),
    innerGroups: node.querySelectorAll('.turn-process .process-group').length,
    innerDetails: node.querySelectorAll('.turn-process details').length,
    processText: Array.from(node.querySelectorAll('.turn-process .process-content')).map(text => text.textContent),
    statusCount: node.querySelectorAll('.turn-status').length,
    userInside: Boolean(node.querySelector('.user-bubble'))
  }))`), [1, 2].map(turn => ({ turn, parent: "DIV", process: "DETAILS", open: false, summaryMatchesDuration: true, final: "DIV",
    text: ["本机流式正文", "最终第二段"], innerGroups: 0, innerDetails: 1, processText: ["本机思考过程"], statusCount: 0, userInside: false })))
  assert.equal(await evaluate(`document.querySelectorAll('.assistant-text').length`), 4, "最终正文不重复，思考使用独立纯文本代码块")
  await evaluate(`document.querySelector('.assistant-entry[data-turn="1"] > .message-actions .message-copy-button').click()`)
  await until(() => evaluate("window.copiedMessages.at(-1) === '本机流式正文\\n\\n最终第二段'"))
  assert.equal(await evaluate("document.querySelectorAll('.assistant-entry[data-turn] > .message-actions .message-copy-button').length"), 2, "每条完整回复只提供一个正文复制入口")
  assert.equal(await evaluate("document.querySelectorAll('.message-label').length"), 0, "有执行过程时由折叠按钮承载顶部耗时，不再重复渲染静态耗时行")
  assert.equal(await evaluate("document.querySelectorAll('.assistant-avatar').length === 0 && document.querySelectorAll('.turn-process > summary [data-turn-duration=\"completed\"]').length === 2"), true, "完成态将“工作了 <耗时>”作为执行过程折叠按钮")
  assert.equal(await evaluate("document.querySelectorAll('.turn-process .message-label, .turn-process [aria-label=\"复制AI回复\"]').length"), 0, "过程区域不渲染重复标题或中间正文复制入口")
  const sessionSelectorAppearance = `Array.from(document.querySelectorAll('.chat-select-label select')).map(node => {
    const style = getComputedStyle(node)
    return { value: node.value, color: style.color, background: style.backgroundColor, shadow: style.boxShadow, font: style.font, weight: style.fontWeight }
  })`
  await evaluate("document.activeElement.blur()")
  const restingSessionSelectors = await evaluate(sessionSelectorAppearance)
  assert.equal(restingSessionSelectors.every(control => control.background === "rgba(0, 0, 0, 0)"), true, "已有对话的权限与模型没有独立底色")
  assert.equal(await evaluate("document.querySelectorAll('.chat-select-label svg').length === 1 && [...document.querySelectorAll('.chat-select-label select')].every(node => getComputedStyle(node, '::picker-icon').display === 'none')"), true, "模型无图标，权限图标与文字绑定，两个入口均无箭头")
  const composerPoint = await evaluate("(() => { const rect = document.querySelector('.chat-footer .composer-editor').getBoundingClientRect(); return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) } })()")
  window.webContents.sendInputEvent({ type: "mouseMove", ...composerPoint })
  await copyScreenshot("electron-composer-selectors-hover")
  assert.deepEqual(await evaluate(sessionSelectorAppearance), restingSessionSelectors, "悬停对话输入框不改变权限与模型外观")
  await evaluate("document.querySelector('.chat-footer .composer-editor').focus()")
  await copyScreenshot("electron-composer-selectors-focus")
  assert.deepEqual(await evaluate(sessionSelectorAppearance), restingSessionSelectors, "聚焦对话输入框不改变权限与模型外观")
  const permissionIconPoint = await evaluate("(() => { const icon = document.querySelector('.chat-permission-select > svg').getBoundingClientRect(); const select = document.querySelector('[aria-label=\"对话权限\"]').getBoundingClientRect(); return { x: Math.round(icon.x + icon.width / 2), y: Math.round(icon.y + icon.height / 2), inside: icon.left >= select.left && icon.right <= select.right && icon.top >= select.top && icon.bottom <= select.bottom } })()")
  assert.equal(permissionIconPoint.inside, true, "权限图标位于选择控件的同一个点击区域内")
  window.webContents.focus()
  for (const type of ["mouseDown", "mouseUp"]) window.webContents.sendInputEvent({ type, x: permissionIconPoint.x, y: permissionIconPoint.y, button: "left", clickCount: 1 })
  await until(() => evaluate("document.querySelector('[aria-label=\"对话权限\"]').matches(':open')"))
  assert.equal(await evaluate(`(() => {
    const group = document.querySelector('.chat-permission-select optgroup')
    const firstOption = group.querySelector('option')
    return group.label === '权限' && group.getBoundingClientRect().top < firstOption.getBoundingClientRect().top
  })()`), true, "已有对话权限菜单在选项上方显示标题")
  assert.equal(await evaluate(`(() => {
    const rects = [...document.querySelector('[aria-label="对话权限"]').options].map(option => option.getBoundingClientRect())
    return rects.every((rect, index) => rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight && (index === 0 || rect.top - rects[index - 1].bottom >= 2))
  })()`), true, "权限菜单选项之间有留白且均在窗口内")
  await copyScreenshot("electron-permission-options")
  for (const keyCode of ["End", "Enter"]) {
    window.webContents.sendInputEvent({ type: "keyDown", keyCode })
    window.webContents.sendInputEvent({ type: "keyUp", keyCode })
  }
  await until(() => evaluate("document.querySelector('[aria-label=\"对话权限\"]').value === 'full-access' && !document.querySelector('[aria-label=\"对话权限\"]').disabled"))
  for (const type of ["mouseDown", "mouseUp"]) window.webContents.sendInputEvent({ type, x: permissionIconPoint.x, y: permissionIconPoint.y, button: "left", clickCount: 1 })
  await until(() => evaluate("document.querySelector('[aria-label=\"对话权限\"]').matches(':open')"))
  for (const keyCode of ["Home", "Enter"]) {
    window.webContents.sendInputEvent({ type: "keyDown", keyCode })
    window.webContents.sendInputEvent({ type: "keyUp", keyCode })
  }
  await until(() => evaluate("document.querySelector('[aria-label=\"对话权限\"]').value === 'sandbox-full-access' && !document.querySelector('[aria-label=\"对话权限\"]').disabled"))
  const modelPoint = await evaluate("(() => { const rect = document.querySelector('[aria-label=\"对话模型\"]').getBoundingClientRect(); return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) } })()")
  for (const type of ["mouseDown", "mouseUp"]) window.webContents.sendInputEvent({ type, ...modelPoint, button: "left", clickCount: 1 })
  await until(() => evaluate("Boolean(document.querySelector('.composer-model-panel:popover-open'))"))
  for (const type of ["keyDown", "keyUp"]) window.webContents.sendInputEvent({ type, keyCode: "Escape" })
  await until(() => evaluate("!document.querySelector('.composer-model-panel:popover-open')"))
  await evaluate("document.querySelector('[aria-label=\"对话模型\"]').click()")
  await until(() => evaluate("Boolean(document.querySelector('.composer-model-panel:popover-open'))"))
  await evaluate("document.querySelector('.model-menu [aria-checked=true]').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))")
  await until(() => evaluate("Boolean(document.querySelector('.model-level-flyout'))"))
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.model-level-flyout button > span')].map(node => node.textContent)"), ["low", "medium", "high"])
  const reasoningSessionId = await evaluate("document.querySelector('.chat-page').dataset.sessionId")
  assert.notEqual(readSessionMeta(paths.metaDatabasePath, "default", reasoningSessionId)?.currentModel.reasoningLevel, "high", "打开等级列表不修改对话设置")
  await evaluate("[...document.querySelectorAll('.model-level-flyout button')].find(node => node.querySelector('span').textContent === 'high').click()")
  await until(() => readSessionMeta(paths.metaDatabasePath, "default", reasoningSessionId)?.currentModel.reasoningLevel === "high")
  await until(() => evaluate("Boolean(document.querySelector('[aria-label=对话模型]:not(:disabled)'))"))
  await evaluate("document.querySelector('[aria-label=对话模型]').click()")
  await until(() => evaluate("Boolean(document.querySelector('.composer-model-panel:popover-open'))"))
  await until(() => evaluate("Boolean(document.querySelector('.model-menu'))"))
  const alternateRow = await evaluate(`(() => {
    const rect = document.querySelector('.model-menu [title="测试 / 短上下文模型"]').getBoundingClientRect()
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
  })()`)
  window.webContents.sendInputEvent({ type: "mouseMove", ...alternateRow })
  await until(() => evaluate("document.querySelector('.model-level-flyout button')?.textContent === 'low' && document.querySelector('.model-level-flyout [aria-checked=true]')?.textContent === 'medium'"))
  assert.equal(readSessionMeta(paths.metaDatabasePath, "default", reasoningSessionId)?.currentModel.reasoningLevel, "high", "悬停预览不写入会话模型设置")
  const alternateLevel = await evaluate(`(() => {
    const rect = document.querySelector('.model-level-flyout button').getBoundingClientRect()
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
  })()`)
  window.webContents.sendInputEvent({ type: "mouseMove", ...alternateLevel })
  window.webContents.sendInputEvent({ type: "mouseDown", ...alternateLevel, button: "left", clickCount: 1 })
  window.webContents.sendInputEvent({ type: "mouseUp", ...alternateLevel, button: "left", clickCount: 1 })
  await until(() => {
    const current = readSessionMeta(paths.metaDatabasePath, "default", reasoningSessionId)?.currentModel
    return current?.modelId === alternateModel.modelId && current.reasoningLevel === "low"
  })
  await until(async () => (await readUsage())[0] === "上下文 11,015（来自其他模型） / 256,000 Token")
  assert.deepEqual((await readUsage()).slice(1), ["缓存命中率 18.2%", "轮数 2", "工具调用 0"], "切换模型时保留会话统计")
  assert.equal(await evaluate("document.querySelector('[data-usage-metric=pressure]').textContent"), "4.3%", "占用比例使用产生该用量的模型上限")
  const usagePoint = await evaluate(`(() => {
    const rect = document.querySelector('.session-usage-trigger').getBoundingClientRect()
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
  })()`)
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.session-usage-tooltip')).visibility"), "hidden", "统计默认收起")
  window.webContents.sendInputEvent({ type: "mouseMove", ...usagePoint })
  await until(() => evaluate("getComputedStyle(document.querySelector('.session-usage-tooltip')).visibility === 'visible'"))
  const usagePlacement = await evaluate(`(() => {
    const trigger = document.querySelector('.session-usage-trigger')
    const tooltip = document.querySelector('.session-usage-tooltip').getBoundingClientRect()
    const send = document.querySelector('.chat-footer .send-button').getBoundingClientRect()
    const ring = trigger.getBoundingClientRect()
    return { toolbar: Boolean(trigger.closest('.composer-toolbar')), gap: send.left - ring.right,
      verticalOffset: send.top - ring.top, tooltipOffset: ring.top - tooltip.bottom,
      footerUsage: Boolean(document.querySelector('.chat-footer > .session-usage')),
      caption: Boolean(document.querySelector('.chat-footer .composer-caption')) }
  })()`)
  assert.ok(usagePlacement.toolbar && usagePlacement.gap >= 0 && Math.abs(usagePlacement.verticalOffset) < 1 &&
    usagePlacement.tooltipOffset >= -0.5 && !usagePlacement.footerUsage && !usagePlacement.caption,
    `悬停时用量显示在发送按钮左侧圆环上方：${JSON.stringify(usagePlacement)}`)
  await copyScreenshot("electron-session-usage-light")
  window.webContents.sendInputEvent({ type: "mouseMove", x: 2, y: 2 })
  await until(() => evaluate("getComputedStyle(document.querySelector('.session-usage-tooltip')).visibility === 'hidden'"))
  await evaluate("document.querySelector('[aria-label=切换深色外观]').click()")
  window.setContentSize(480, 760)
  window.webContents.setZoomFactor(1.5)
  await until(() => evaluate("innerWidth <= 320 && document.documentElement.dataset.theme === 'dark' && !document.querySelector('.sidebar')"))
  await evaluate("document.querySelector('.session-usage-trigger').focus()")
  const narrowUsage = await evaluate(`(() => {
    const tooltip = document.querySelector('.session-usage-tooltip')
    const bounds = tooltip.getBoundingClientRect()
    const panel = document.querySelector('.main-panel').getBoundingClientRect()
    const row = document.querySelector('.session-usage')
    return { visibility: getComputedStyle(tooltip).visibility, fontSize: getComputedStyle(row).fontSize,
      leftInset: bounds.left - panel.left, rightInset: panel.right - bounds.right, topInset: bounds.top - panel.top,
      overflow: row.scrollWidth - row.clientWidth }
  })()`)
  assert.ok(narrowUsage.visibility === 'visible' && narrowUsage.fontSize === '12px' && narrowUsage.leftInset >= 0 &&
    narrowUsage.rightInset >= 0 && narrowUsage.topInset >= 0 && narrowUsage.overflow <= 0,
    `150% 深色窄窗聚焦圆环时用量浮窗可读且不溢出：${JSON.stringify(narrowUsage)}`)
  await copyScreenshot("electron-session-usage-dark-narrow")
  window.webContents.setZoomFactor(1)
  window.setContentSize(1200, 800)
  await until(() => evaluate("innerWidth === 1200 && Boolean(document.querySelector('.sidebar [aria-label=切换浅色外观]'))"))
  await evaluate("document.querySelector('.sidebar [aria-label=切换浅色外观]').click()")
  await until(() => evaluate("innerWidth === 1200 && document.documentElement.dataset.theme === 'light'"))
  await evaluate(`document.querySelector('.turn-process > summary').click()`)
  await until(() => evaluate(`document.querySelector('.turn-process').open`))
  await evaluate(`document.querySelector('.turn-process details > summary').click()`)
  assert.equal(await evaluate(`document.querySelector('.turn-process details').open`), true, "内部小 details 仍可单独展开")
  await type("消息内容", "第三轮真实页面消息")
  assert.equal(await evaluate(`document.querySelector('.turn-process').open`), true, "草稿重绘不能关闭过程区域")
  await until(() => evaluate(`document.querySelector('[aria-label="发送消息"]')?.disabled === false`))
  await evaluate(`document.querySelector('[aria-label="发送消息"]').click()`)
  await until(() => evaluate(`document.querySelectorAll('.turn-process').length === 3 && document.querySelector('.session-phase')?.textContent === '准备就绪'`))
  assert.deepEqual(await readUsage(), ["上下文 12,015 / 128,000 Token", "缓存命中率 23.5%", "轮数 3", "工具调用 0"], "所选模型提交用量后撤去来源提示，命中率继续按会话累计")
  assert.equal(await evaluate(`document.querySelector('.turn-process').open`), true, "后续 Turn 事件不能关闭已展开过程")
  await evaluate(`document.querySelector('.new-chat').click()`)
  await until(() => evaluate(`document.querySelector('.composer-editor[aria-label="任务描述"]')?.textContent === '切换保留的草稿'`))
  await evaluate("location.hash = " + JSON.stringify(route))
  await until(() => evaluate(`document.querySelectorAll('.user-bubble').length === 3`))
  assert.equal(historyQueries, beforeReturn)
  const originalSession = await evaluate(`document.querySelector('.chat-page').dataset.sessionId`)
  await evaluate(`document.querySelector('.turn-process > summary').click()`)
  await until(() => evaluate(`document.querySelector('.turn-process').open`))
  await evaluate(`document.querySelector('.new-chat').click()`)
  await until(() => evaluate(`document.querySelector('.composer-editor[aria-label="任务描述"]') !== null`))
  await type("任务描述", "不同对话的第一轮")
  await until(() => evaluate(`document.querySelector('[aria-label="发送消息"]')?.disabled === false`))
  await evaluate(`document.querySelector('[aria-label="发送消息"]').click()`)
  await until(() => evaluate(`document.querySelector('.turn-process') !== null && document.querySelector('.session-phase')?.textContent === '准备就绪'`))
  assert.notEqual(await evaluate(`document.querySelector('.chat-page').dataset.sessionId`), originalSession)
  assert.deepEqual(await readUsage(), ["上下文 11,015 / 256,000 Token", "缓存命中率 18.2%", "轮数 1", "工具调用 0"], "会话之间不共享统计")
  assert.equal(await evaluate(`document.querySelector('.turn-process').open`), false, "不同对话的相同 Turn 编号不能继承展开状态")
  await evaluate("location.hash = " + JSON.stringify(route))
  await until(() => evaluate(`document.querySelectorAll('.turn-process').length === 3`))
  assert.equal(historyQueries, beforeReturn)
  /**
   * @param turn Turn 编号。
   * @param step Step 编号。
   * @param id 消息 ID。
   * @param blocks 按索引排列的完整响应块。
   * @returns 按提交顺序排列的块和消息结束事件。
   */
  function assistantReply(turn, step, id, blocks) {
    return [
      ...blocks.map((block, index) => ({ type: "assistant/block_end", turn, step, index, blockId: id + "-" + index, block })),
      { type: "assistant/message", turn, step, model, message: { id, role: "assistant" } },
    ]
  }
  for (const reason of ["stopped", "error", "completed"]) {
    const fixtureSession = "turn-display-" + reason
    const content = reason === "completed" ? [{ type: "thinking", text: "只有思考没有正文" }]
      : [{ type: "thinking", text: "中断前思考" }, { type: "text", text: "中断前正文" }]
    const fixtures = [
      { type: "turn/start", turn: 1, model },
      { type: "user/message", turn: 1, message: { id: "u", role: "user", content: [{ type: "text", text: "终态页面验证" }] } },
      ...assistantReply(1, 1, "a", content),
      { type: "turn/end", turn: 1, reason },
    ]
    for (const [index, event] of fixtures.entries()) window.webContents.send(channels.update, { kind: "event", projectId: "default",
      sessionId: fixtureSession, event: { ...event, eventId: fixtureSession + index, sessionId: fixtureSession, seq: index + 1, createdAt: event.type === "turn/end" ? "2026-10-08T00:00:12.000Z" : "2026-10-08T00:00:00.000Z" } })
    await evaluate(`new Promise(resolve => requestAnimationFrame(resolve))`)
    await evaluate("location.hash = " + JSON.stringify(route.replace(originalSession, fixtureSession)))
    await until(() => evaluate(`document.querySelector('.chat-page')?.dataset.sessionId === ${JSON.stringify(fixtureSession)} && document.querySelector('.turn-process') !== null`))
    assert.equal(await evaluate("document.querySelector('.assistant-entry[data-turn] > .turn-process > summary')?.textContent"), reason === "error" ? "执行过程" : "工作了 12s", "completed 与 stopped 使用顶部耗时作为折叠按钮，error 兜底显示“执行过程”")
    assert.equal(await evaluate("document.querySelector('.assistant-entry[data-turn] [data-turn-duration=\"completed\"]')?.textContent ?? null"), reason === "error" ? null : "工作了 12s", "仅 completed 与 stopped 按 turn/start 与 turn/end 显示“工作了 <耗时>”，error 不显示")
    assert.deepEqual(await evaluate(`({
      open: document.querySelector('.turn-process').open,
      finalCount: document.querySelectorAll('.final-answer').length,
      text: Array.from(document.querySelectorAll('.turn-process .assistant-text, .turn-process .process-content')).map(node => node.textContent),
      statusCount: document.querySelectorAll('.turn-status').length,
      userInside: Boolean(document.querySelector('.turn-process .user-bubble'))
    })`), { open: false, finalCount: 0, text: content.map(block => block.text),
      statusCount: 0, userInside: false })
    assert.equal(await evaluate("document.querySelector('.assistant-entry[data-turn] > .message-actions')"), null, "没有最终正文时不显示最终回复复制入口")
    await evaluate("document.querySelector('.turn-process > summary').click()")
    assert.equal(await evaluate("document.querySelectorAll('[aria-label=\"复制AI回复\"]').length"), 0, "停止、失败或没有最终正文时，展开过程也不显示 AI 复制入口")
    assert.equal(await evaluate("document.querySelectorAll('.message-label').length"), 0, "有执行过程时不单独渲染静态耗时行")
  }
  const stepSession = "assistant-step-display"
  const flatProcessSurfaces = `Array.from(document.querySelectorAll('.chat-detail, .chat-detail > summary, .approval-actions button, .composer button')).map(node => {
    const style = getComputedStyle(node)
    return { name: node.className || node.tagName, background: style.backgroundColor, image: style.backgroundImage, shadow: style.boxShadow,
      borders: ['Top', 'Right', 'Bottom', 'Left'].map(side => style['border' + side + 'Width']) }
  })`
  const stepStages = [
    { headers: 0, copies: 0, events: [
      { type: "turn/start", turn: 1, model },
      { type: "user/message", turn: 1, message: { id: "u1", role: "user", content: [{ type: "text", text: "检查项目并汇总结果" }] } },
      ...assistantReply(1, 1, "a1", [
        { type: "thinking", text: "先确认检查范围" }, { type: "text", text: "我先检查项目中的文件。" },
        { type: "tool_call", toolCallId: "shell1", name: "shell", arguments: { command: "dir" } },
      ]),
      { type: "approval/request", turn: 1, step: 1, approvalId: "approval1", toolCallEventId: "call1", toolCallId: "shell1", blockId: "b1", toolName: "shell", arguments: { command: "dir" } },
    ] },
    { headers: 0, copies: 0, events: [
      { type: "approval/result", turn: 1, step: 1, approvalId: "approval1", decision: "denied" },
      { type: "tool/result", turn: 1, step: 1, toolCallEventId: "call1", toolCallId: "shell1", blockId: "b1", result: { status: "error", content: [{ type: "text", text: "审批已拒绝" }], error: { source: "tool", code: "APPROVAL_DENIED", message: "审批已拒绝" } } },
      { type: "assistant/block_start", turn: 1, step: 2, blockId: "b2", index: 0, blockType: "text" },
      { type: "assistant/block_delta", turn: 1, step: 2, blockId: "b2", delta: { type: "text", text: "改用文件读取工具继续检查。" } },
    ] },
    { headers: 0, copies: 0, events: [
      { type: "assistant/block_end", turn: 1, step: 2, blockId: "b2", index: 0, block: { type: "text", text: "改用文件读取工具继续检查。" } },
      { type: "assistant/block_end", turn: 1, step: 2, blockId: "b3", index: 1,
        block: { type: "tool_call", toolCallId: "read1", name: "read", arguments: { path: "README.md" } } },
      { type: "assistant/block_end", turn: 1, step: 2, blockId: "shell-output", index: 2,
        block: { type: "tool_call", toolCallId: "shell-output", name: "shell", arguments: { command: "Get-ChildItem" } } },
      { type: "assistant/block_end", turn: 1, step: 2, blockId: "terminal-send", index: 3,
        block: { type: "tool_call", toolCallId: "terminal-send", name: "shell_input", arguments: { sessionId: 1234, chars: "dir\r" } } },
      { type: "assistant/block_end", turn: 1, step: 2, blockId: "terminal-read", index: 4,
        block: { type: "tool_call", toolCallId: "terminal-read", name: "shell_input", arguments: { sessionId: 1234, chars: "" } } },
      ...assistantReply(1, 2, "a2", []),
      { type: "tool/result", turn: 1, step: 2, toolCallEventId: "call2", toolCallId: "read1", blockId: "b3", result: { status: "success", content: [{ type: "text", text: "文件检查完成" }] } },
      { type: "tool/result", turn: 1, step: 2, toolCallEventId: "shell-output", toolCallId: "shell-output", blockId: "shell-output",
        result: { status: "success", content: [{ type: "text", text: "命令输出\n".repeat(60) + "exit 3" }] } },
      { type: "tool/result", turn: 1, step: 2, toolCallEventId: "terminal-send", toolCallId: "terminal-send", blockId: "terminal-send",
        result: { status: "success", content: [{ type: "text", text: "终端已接收输入" }] } },
      { type: "tool/result", turn: 1, step: 2, toolCallEventId: "terminal-read", toolCallId: "terminal-read", blockId: "terminal-read",
        result: { status: "success", content: [{ type: "text", text: "终端输出\n".repeat(60) + "exit 0" }] } },
      ...assistantReply(1, 3, "a3", [
        { type: "text", text: "**检查完成**，这是最终结果。" }, { type: "text", text: "仅复制这两段最终正文。" },
      ]),
    ] },
    { headers: 1, copies: 1, events: [{ type: "turn/end", turn: 1, reason: "completed" }] },
    { headers: 1, copies: 1, events: [
      { type: "turn/start", turn: 2, model },
      { type: "user/message", turn: 2, message: { id: "u2", role: "user", content: [{ type: "text", text: "继续检查下一项" }] } },
      ...assistantReply(2, 1, "a4", [{ type: "text", text: "正在检查下一项。" }]),
      { type: "assistant/block_start", turn: 2, step: 2, blockId: "b4", index: 0, blockType: "thinking" },
    ] },
    { headers: 2, copies: 1, events: [{ type: "turn/end", turn: 2, reason: "stopped" }] },
  ]
  let stepSeq = 0
  for (const [index, stage] of stepStages.entries()) {
    for (const event of stage.events) {
      stepSeq++
      window.webContents.send(channels.update, { kind: "event", projectId: "default", sessionId: stepSession,
        event: { ...event, eventId: stepSession + stepSeq, sessionId: stepSession, seq: stepSeq, createdAt: "2026-10-24T00:00:00.000Z" } })
    }
    await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
    if (index === 0) {
      await evaluate("location.hash = " + JSON.stringify(route.replace(originalSession, stepSession)))
      await until(() => evaluate("document.querySelector('.chat-page')?.dataset.sessionId === 'assistant-step-display' && document.querySelector('.tool-detail') !== null"))
      assert.equal(await evaluate("document.querySelectorAll('.chat-messages .approval-card, .approval-popover').length"), 0, "请求不进入执行过程，非运行态也不弹出审批")
    }
    assert.equal(await evaluate("document.querySelectorAll('[data-turn-duration=\"completed\"]').length"), stage.headers, "工具、审批和后续模型步骤按 Turn 只显示一次耗时按钮，阶段 " + index)
    assert.equal(await evaluate("document.querySelectorAll('.message-label').length"), 0, "存在执行过程时不额外渲染静态耗时行，阶段 " + index)
    assert.equal(await evaluate("document.querySelectorAll('[aria-label=\"复制AI回复\"]').length"), stage.copies, "只有成功完成 Turn 的最终正文提供复制，阶段 " + index)
    assert.equal(await evaluate("document.querySelectorAll('.turn-process .message-label, .turn-process [aria-label=\"复制AI回复\"]').length"), 0, "中间过程没有标题和复制入口")
    assert.equal(await evaluate("document.querySelectorAll('.turn-status').length"), 0, "完成、停止和失败不再生成结束提示行")
    window.webContents.sendInputEvent({ type: "mouseMove", x: 5, y: 5 })
    await evaluate("document.activeElement.blur(); document.getAnimations().forEach(animation => { if (animation.effect?.getComputedTiming().endTime !== Infinity) animation.finish() })")
    const surfaces = await evaluate(flatProcessSurfaces)
    assert.equal(surfaces.every(surface => surface.image === 'none' && surface.shadow === 'none' && surface.borders.every(width => width === '0px')), true,
      "执行过程、内部展开入口、审批区和输入按钮不叠加边框或阴影：" + JSON.stringify(surfaces))
    assert.equal(surfaces.filter(surface => !['send-button', 'settings-primary-button', 'settings-secondary-button'].includes(surface.name)).every(surface => surface.background === 'rgba(0, 0, 0, 0)'), true,
      "执行过程、内部展开入口和辅助输入按钮保持透明：" + JSON.stringify(surfaces))
    assert.equal(await evaluate("[...document.querySelectorAll('.process-content')].every(node => node.children.length === 1 && node.firstElementChild.matches('code.language-text') && node.querySelectorAll('pre, button, .markdown-content').length === 0)"), true, "每项详情仅有一层纯文本代码块")
    if (index === 0) {
      assert.deepEqual(await evaluate(`({
        thinkingInGroup: Boolean(document.querySelector('.thinking-detail')?.closest('.process-group')),
        groups: [...document.querySelectorAll('.process-group')].map(group => ({
          open: group.open,
          summary: group.querySelector(':scope > summary')?.textContent,
          tools: group.querySelectorAll('.tool-detail').length,
        })),
      })`), { thinkingInGroup: false, groups: [{ open: true, summary: "命令调用 1 次", tools: 1 }] }, "运行中单思考块不包组，单工具块包组且默认展开")
    }
    if (index === 2) {
      assert.deepEqual(await evaluate(`({
        turnProcessCount: document.querySelectorAll('.turn-process, .final-answer').length,
        groups: [...document.querySelectorAll('.process-group')].map(group => ({
          open: group.open,
          tools: group.querySelectorAll('.tool-detail').length,
        })),
        texts: [...document.querySelectorAll('.assistant-text')].map(node => node.textContent),
      })`), {
        turnProcessCount: 0,
        groups: [{ open: true, tools: 1 }, { open: true, tools: 4 }],
        texts: ["我先检查项目中的文件。", "改用文件读取工具继续检查。", "检查完成，这是最终结果。", "仅复制这两段最终正文。"],
      }, "未收到 turn/end 前最终正文也先当普通文本块平铺，且连续工具分组默认展开")
    }
    if (index === 3) {
      assert.equal(await evaluate("document.querySelector('.assistant-entry[data-turn=\"1\"]').firstElementChild.matches('.turn-process')"), true, "完成态执行过程折叠按钮位于回复的最上面")
      assert.equal(await evaluate("Boolean(document.querySelector('.assistant-entry[data-turn=\"1\"] > .turn-process > summary [data-turn-duration=\"completed\"]'))"), true, "完成态顶部计时文字直接作为执行过程折叠按钮")
      assert.deepEqual(await evaluate("[...document.querySelectorAll('.assistant-entry[data-turn=\"1\"] .process-group')].map(group => group.open)"), [false, false], "收到 turn/end 转为完整形态后，内部连续分组默认收起")
    }
    if (index === 1) {
      assert.equal(await evaluate("document.querySelector('.tool-detail .tool-summary-status')?.textContent === '审批已拒绝'"), true, "执行过程按结果事件显示已拒绝")
      await evaluate("document.querySelector('.chat-scroll').scrollTop = 0")
      const disclosureAppearance = `(() => {
        const node = document.querySelector('.thinking-detail > summary'), style = getComputedStyle(node), arrow = getComputedStyle(node, '::after')
        return { color: style.color, background: style.backgroundColor, before: getComputedStyle(node, '::before').content,
          arrowOpacity: arrow.opacity, arrowOrder: arrow.order, width: node.getBoundingClientRect().width }
      })()`
      const restingDisclosure = await evaluate(disclosureAppearance)
      assert.equal(restingDisclosure.before, 'none', "左侧不再有展开指示")
      assert.equal(restingDisclosure.arrowOrder, '1', "展开指示位于文字与计数的右侧")
      assert.equal(restingDisclosure.arrowOpacity, '0', "收起时默认隐藏指示")
      assert.notEqual(restingDisclosure.color, await evaluate("getComputedStyle(document.querySelector('.assistant-text')).color"), "过程按钮文字弱于正文")
      await copyScreenshot("electron-process-disclosure-rest")
      const thinkingPoint = await evaluate("(() => { const rect = document.querySelector('.thinking-detail > summary').getBoundingClientRect(); return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) } })()")
      window.webContents.sendInputEvent({ type: "mouseMove", ...thinkingPoint })
      await until(() => evaluate("getComputedStyle(document.querySelector('.thinking-detail > summary'), '::after').opacity === '1'"))
      const hoveredDisclosure = await evaluate(disclosureAppearance)
      assert.notEqual(hoveredDisclosure.color, restingDisclosure.color, "悬停时文字变亮")
      assert.equal(hoveredDisclosure.background, 'rgba(0, 0, 0, 0)', "悬停不增加按钮底色")
      assert.equal(hoveredDisclosure.width, restingDisclosure.width, "指示显隐不引起按钮或文字位移")
      await copyScreenshot("electron-process-disclosure-hover")
      window.webContents.sendInputEvent({ type: "mouseMove", x: 5, y: 5 })
      await until(() => evaluate("getComputedStyle(document.querySelector('.thinking-detail > summary'), '::after').opacity === '0'"))
      await evaluate("document.querySelector('.thinking-detail > summary').focus()")
      for (const type of ["keyDown", "keyUp"]) window.webContents.sendInputEvent({ type, keyCode: "Right" })
      await until(() => evaluate("getComputedStyle(document.querySelector('.thinking-detail > summary'), '::after').opacity === '1'"))
      for (const type of ["keyDown", "keyUp"]) window.webContents.sendInputEvent({ type, keyCode: "Space" })
      await until(() => evaluate("document.querySelector('.thinking-detail').open"))
      assert.equal(await evaluate("document.querySelector('.thinking-detail .process-content code').textContent"), "先确认检查范围", "键盘展开后可阅读完整思考原文")
      assert.equal(await evaluate(`(() => {
        const lefts = [
          document.querySelector('.thinking-detail > summary'),
          document.querySelector('.assistant-text'),
          document.querySelector('.process-group > summary'),
        ].map(node => node.getBoundingClientRect().left)
        const contentStyle = getComputedStyle(document.querySelector('.thinking-detail > .process-content'))
        return Math.max(...lefts) - Math.min(...lefts) <= 0.5
          && contentStyle.backgroundColor === 'rgba(0, 0, 0, 0)'
          && contentStyle.borderRadius === '0px'
      })()`), true, "运行中各内容块左侧对齐，且思考正文无外框背景")
      window.webContents.sendInputEvent({ type: "mouseMove", x: 5, y: 5 })
      await evaluate("document.activeElement.blur()")
      assert.equal(await evaluate("getComputedStyle(document.querySelector('.thinking-detail > summary'), '::after').opacity"), '1', "展开后离开按钮仍保留收起指示")
      await copyScreenshot("electron-turn-running")
      window.setContentSize(640, 760)
      await until(() => evaluate("innerWidth === 640"))
      await copyScreenshot("electron-turn-running-narrow")
      assert.equal(await evaluate("document.querySelector('.chat-scroll').scrollWidth <= document.querySelector('.chat-scroll').clientWidth"), true, "多步回复在窄窗口不横向溢出")
      window.setContentSize(1200, 800)
      await until(() => evaluate("innerWidth === 1200"))
    }
    if (index === 3) {
      await evaluate("document.querySelector('.turn-process > summary').click()")
      await until(() => evaluate("document.querySelector('.turn-process').open"))
      assert.deepEqual(await evaluate("[...document.querySelectorAll('.turn-process .assistant-text')].map(node => node.textContent)"), ["我先检查项目中的文件。", "改用文件读取工具继续检查。"], "过程正文保留在原有顺序")
      assert.equal(await evaluate(`(() => {
        const lefts = [
          document.querySelector('.turn-process > summary'),
          document.querySelector('.turn-process .thinking-detail > summary'),
          document.querySelector('.turn-process .assistant-text'),
          document.querySelector('.turn-process .process-group > summary'),
          document.querySelector('.final-answer'),
        ].map(node => node.getBoundingClientRect().left)
        return Math.max(...lefts) - Math.min(...lefts) <= 0.5
      })()`), true, "完成态顶部耗时按钮、过程块、正文与最终回答左侧对齐在同一竖线上")
      await evaluate("document.querySelector('[aria-label=\"复制AI回复\"]').click()")
      await until(() => evaluate("window.copiedMessages.at(-1) === '**检查完成**，这是最终结果。\\n\\n仅复制这两段最终正文。'"))
      await evaluate("document.querySelector('.thinking-detail > summary').click(); document.querySelectorAll('.process-group')[0].open = true; document.querySelector('.tool-detail > summary').click()")
      assert.equal(await evaluate("document.querySelector('.shell-command code').textContent"), "dir", "Shell 卡片直接展示命令原文")
      const shellCard = "document.querySelectorAll('.process-group')[1].querySelector('.shell-detail')"
      assert.equal(await evaluate(`${shellCard}.querySelector('.tool-summary-status').textContent`), "失败 · 退出码 3")
      assert.equal(await evaluate(`Boolean(${shellCard}.querySelector(':scope > summary .shell-status-dot')) && Boolean(${shellCard}.querySelector('.shell-card.shell-card-error'))`), true, "非零退出码显示红色状态点与失败态一体化终端卡片")
      await evaluate("document.querySelectorAll('.process-group')[1].open = true; " + shellCard + ".open = true")
      await until(() => evaluate(`Boolean(${shellCard}.querySelector('.shell-output-toggle'))`))
      const shellOutput = `${shellCard}.querySelector('.shell-output')`
      assert.equal(await evaluate(`${shellOutput}.textContent`), "命令输出\n".repeat(11) + "命令输出", "预览只渲染前 12 行")
      await evaluate(`${shellCard}.querySelector('.shell-output-toggle').click()`)
      assert.equal(await evaluate(`${shellOutput}.textContent`), "命令输出\n".repeat(60) + "exit 3", "展开后同一输出框包含完整结果")
      assert.equal(await evaluate(`(() => { const output = ${shellOutput}; return getComputedStyle(output).maxHeight === '320px' && output.scrollHeight > output.clientHeight })()`), true, "完整输出仍受限高并在框内滚动")
      await evaluate(`${shellCard}.querySelector('.shell-output-toggle').click()`)
      assert.equal(await evaluate(`${shellOutput}.textContent.includes('exit 3')`), false, "收起后恢复部分文本")
      const terminalCards = "[...document.querySelectorAll('.process-group')[1].querySelectorAll('.shell-detail')].slice(1)"
      assert.deepEqual(await evaluate(`${terminalCards}.map(card => ({
        summary: card.querySelector('summary').textContent,
        check: Boolean(card.querySelector(':scope > summary .shell-status-check')),
        errorCard: Boolean(card.querySelector('.shell-card-error')),
        input: card.querySelector('.shell-command')?.textContent ?? null,
        output: card.querySelector('.shell-output')?.textContent.split('\\n')[0]
      }))`), [
        { summary: "向终端 #1234 发送dir完成", check: true, errorCard: false, input: "dir\r", output: "终端已接收输入" },
        { summary: "读取终端输出#1234完成", check: true, errorCard: false, input: null, output: "终端输出" },
      ], "终端交互复用 Shell 布局，成功显示完成与勾图标，发送保留原始字符，空输入只展示输出")
      const terminalRead = `${terminalCards}.at(-1)`
      await evaluate(`${terminalRead}.open = true; ${terminalRead}.querySelector('.shell-output-toggle').click()`)
      assert.equal(await evaluate(`(() => {
        const output = ${terminalRead}.querySelector('.shell-output')
        return output.textContent.endsWith('exit 0') && getComputedStyle(output).maxHeight === '320px'
          && output.scrollHeight > output.clientHeight
      })()`), true, "续读终端的完整结果也在限高框内滚动")
      await copyScreenshot("electron-shell-cards")
      await evaluate("document.querySelectorAll('.process-group').forEach(group => { group.open = false })")
      await copyScreenshot("electron-turn-final")
      await evaluate("document.querySelector('[aria-label=\"切换深色外观\"]').click()")
      await until(() => evaluate("document.documentElement.dataset.theme === 'dark'"))
      await evaluate("document.querySelector('.chat-scroll').scrollTop = 0; document.querySelector('.thinking-detail > summary').click()")
      await until(() => evaluate("getComputedStyle(document.querySelector('.thinking-detail > summary'), '::after').opacity === '0'"))
      const darkRest = await evaluate("getComputedStyle(document.querySelector('.thinking-detail > summary')).color")
      await copyScreenshot("electron-turn-final-dark")
      const darkPoint = await evaluate("(() => { const rect = document.querySelector('.thinking-detail > summary').getBoundingClientRect(); return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) } })()")
      window.webContents.sendInputEvent({ type: "mouseMove", ...darkPoint })
      await until(() => evaluate("getComputedStyle(document.querySelector('.thinking-detail > summary'), '::after').opacity === '1'"))
      assert.notEqual(await evaluate("getComputedStyle(document.querySelector('.thinking-detail > summary')).color"), darkRest, "深色悬停也提高文字亮度")
      assert.equal(await evaluate("getComputedStyle(document.querySelector('.thinking-detail > summary')).backgroundColor"), 'rgba(0, 0, 0, 0)', "深色悬停不增加底色")
      await copyScreenshot("electron-process-disclosure-hover-dark")
      window.webContents.sendInputEvent({ type: "mouseMove", x: 5, y: 5 })
      await evaluate("document.querySelector('[aria-label=\"切换浅色外观\"]').click()")
      await until(() => evaluate("document.documentElement.dataset.theme === 'light'"))
    }
  }
  /** 本地事件夹具使用真实订阅入口；返回累计事件用于历史恢复验证。 */
  const mergedToolHistory = []
  const mergedToolSession = "merged-tool-display"
  /** @param entries 当前批次事件。 @returns 页面已接收并绘制本批次事件。 */
  async function pushToolEvents(entries) {
    for (const entry of entries) {
      const event = { ...entry, eventId: mergedToolSession + (mergedToolHistory.length + 1), sessionId: mergedToolSession,
        seq: mergedToolHistory.length + 1, createdAt: "2026-11-02T00:00:00.000Z" }
      mergedToolHistory.push(event)
      window.webContents.send(channels.update, { kind: "event", projectId: "default", sessionId: mergedToolSession, event })
    }
    await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
  }
  /** @param id 调用 ID。 @param path 参数路径。 @returns 同名工具调用块。 */
  const toolBlock = (id, path) => ({ type: "tool_call", toolCallId: id, name: "read", arguments: { path } })
  /** @param turn 轮次。 @param step 模型步骤。 @param id 调用 ID。 @param text 结果正文。 @returns 成功结果事件。 */
  const toolResult = (turn, step, id, text) => ({ type: "tool/result", turn, step, toolCallId: id, toolCallEventId: "end-" + id,
    blockId: "block-" + id, result: { status: "success", content: [{ type: "text", text }] } })
  /** @returns 当前所有调用区域及独立结果区域的可比较展示快照。 */
  async function toolSnapshot() {
    return evaluate(`({ tools: [...document.querySelectorAll('.tool-detail')].map(node => ({
      summary: node.querySelector('summary').textContent, content: [...node.querySelectorAll('code')].map(code => code.textContent),
      nested: node.querySelectorAll('details').length, error: node.querySelector('.chat-error')?.textContent ?? null })),
      standalone: [...document.querySelectorAll('.chat-detail:not(.tool-detail)')].filter(node => node.querySelector(':scope > summary')?.textContent.startsWith('工具结果')).map(node => node.textContent),
      summaries: [...document.querySelectorAll('.turn-process > summary')].map(node => node.textContent) })`)
  }
  await pushToolEvents([
    { type: "turn/start", turn: 1, model },
    { type: "assistant/block_start", turn: 1, step: 1, blockId: "thinking", index: 0, blockType: "thinking" },
    { type: "assistant/block_delta", turn: 1, step: 1, blockId: "thinking", delta: { type: "thinking", text: "" } },
    { type: "assistant/block_start", turn: 1, step: 1, blockId: "block-shared", index: 1, blockType: "tool_call" },
    { type: "assistant/block_delta", turn: 1, step: 1, blockId: "block-shared", delta: { type: "tool_call", toolCallId: "shared", nameDelta: "read", argumentsDelta: '{"path":' } },
  ])
  await evaluate("location.hash = " + JSON.stringify(route.replace(originalSession, mergedToolSession)))
  await until(() => evaluate("document.querySelector('.chat-page')?.dataset.sessionId === 'merged-tool-display' && Boolean(document.querySelector('.tool-detail'))"))
  assert.equal(await evaluate("document.querySelector('.thinking-detail')"), null, "空思考开始和空增量不生成 DOM 入口")
  assert.equal(await evaluate("document.querySelector('.process-group')?.open"), true, "运行中单个独立工具块也包入默认展开的过程分组")
  assert.deepEqual((await readUsage()).slice(1), ["缓存命中率 —", "轮数 1", "工具调用 0"], "流式工具片段尚未计入调用数")
  assert.equal(await evaluate("document.querySelector('.tool-detail').open"), false)
  await evaluate("window.originalGroupNode = document.querySelector('.process-group'); window.originalToolNode = document.querySelector('.tool-detail'); window.originalToolNode.querySelector('summary').focus()")
  for (const type of ["keyDown", "keyUp"]) window.webContents.sendInputEvent({ type, keyCode: "Space" })
  await until(() => evaluate("window.originalToolNode.open"))
  const thinking = { type: "thinking", text: "思考内容稍后到达" }
  await pushToolEvents([
    { type: "assistant/block_delta", turn: 1, step: 1, blockId: "thinking", delta: thinking },
  ])
  assert.equal(await evaluate("document.querySelector('.thinking-detail code')?.textContent"), thinking.text)
  assert.equal(await evaluate("document.querySelector('.process-group') === window.originalGroupNode"), true, "思考出现时所在过程分组保留原节点")
  assert.equal(await evaluate(`(() => {
    const thinking = document.querySelector('.thinking-detail').getBoundingClientRect()
    const tool = document.querySelector('.tool-detail').getBoundingClientRect()
    return Math.round(tool.top - thinking.bottom)
  })()`), 2, "流式思考与工具卡片使用完成态过程组的间距")
  assert.equal(await evaluate("document.querySelector('.tool-detail') === window.originalToolNode && window.originalToolNode.open && document.activeElement === window.originalToolNode.querySelector('summary')"), true, "思考出现时工具保留原节点、展开状态和焦点")
  const thinkingBody = "document.querySelector('.thinking-detail .process-content')"
  const addThinking = (text) => pushToolEvents([
    { type: "assistant/block_delta", turn: 1, step: 1, blockId: "thinking", delta: { type: "thinking", text } },
  ]).then(() => until(() => evaluate(`${thinkingBody}.textContent.endsWith(${JSON.stringify(text)})`)))
  await evaluate("document.querySelector('.thinking-detail').open = true")
  await addThinking("\n读取思考正文".repeat(60))
  await until(() => evaluate(`${thinkingBody}.scrollHeight > ${thinkingBody}.clientHeight`))
  const scrollThinking = (top) => evaluate(`(() => {
    const body = ${thinkingBody}
    body.scrollTop = ${top}
    body.dispatchEvent(new Event('scroll'))
  })()`)
  const thinkingAtBottom = () => evaluate(`(() => {
    const body = ${thinkingBody}
    return body.scrollHeight - body.clientHeight - body.scrollTop <= 1
  })()`)
  await scrollThinking("body.scrollHeight")
  await addThinking("\n跟随追加")
  assert.equal(await thinkingAtBottom(), true, "思考滚到底部后跟随追加")
  await scrollThinking("40")
  await addThinking("\n暂停追加")
  assert.equal(await evaluate(`${thinkingBody}.scrollTop`), 40, "上滚阅读时保留思考正文的位置")
  await scrollThinking("body.scrollHeight")
  await addThinking("\n恢复追加")
  assert.equal(await thinkingAtBottom(), true, "滚回思考底部后恢复跟随")
  await evaluate("document.querySelector('.thinking-detail').open = false")
  await pushToolEvents([
    { type: "assistant/block_end", turn: 1, step: 1, blockId: "thinking", index: 0, block: thinking },
    { type: "assistant/block_end", turn: 1, step: 1, blockId: "block-shared", index: 1, block: toolBlock("shared", "first.ts") },
    { type: "assistant/block_end", turn: 1, step: 1, blockId: "block-second", index: 2, block: toolBlock("second", "second.ts") },
    { type: "assistant/message", turn: 1, step: 1, model, contextWindow: 256000, usage: firstUsage, message: { id: "tools1", role: "assistant" } },
    toolResult(1, 1, "second", "第二调用先返回"),
  ])
  assert.equal((await readUsage())[3], "工具调用 2", "权威回复中的调用只统计一次，工具结果不增加次数")
  assert.equal(await evaluate("document.querySelector('.tool-detail') === window.originalToolNode && window.originalToolNode.open"), true, "权威消息不重建已展开的调用区域")
  assert.equal(await evaluate("document.querySelectorAll('.tool-detail')[1].open"), false, "结果不自动展开工具")
  assert.deepEqual((await toolSnapshot()).tools.map(tool => tool.content), [
    [], ["第二调用先返回"],
  ])
  const longResult = "第一调用原文 <script>window.toolInjected=true</script> **不解析**\n" + "长结果".repeat(500)
  await pushToolEvents([toolResult(1, 1, "shared", longResult)])
  assert.equal(await evaluate("document.querySelector('.tool-detail') === window.originalToolNode && window.originalToolNode.open && document.activeElement === window.originalToolNode.querySelector('summary')"), true, "追加结果保留原节点、展开状态及焦点")
  assert.deepEqual((await toolSnapshot()).standalone, [], "配对结果没有独立展开项")
  assert.equal(await evaluate("document.querySelector('.tool-detail .tool-result-content code').textContent"), longResult)
  assert.equal(await evaluate("Boolean(window.toolInjected) || Boolean(document.querySelector('.tool-detail script, .tool-detail strong'))"), false, "结果保持纯文本")
  assert.equal((await toolSnapshot()).tools.every(tool => tool.nested === 0), true, "结果不嵌套展开区域")
  await copyScreenshot("tool-results-merged-light")
  await evaluate("document.querySelector('[aria-label=\"切换深色外观\"]').click()")
  await until(() => evaluate("document.documentElement.dataset.theme === 'dark'"))
  window.setContentSize(640, 760)
  await until(() => evaluate("innerWidth === 640"))
  assert.equal(await evaluate("document.querySelector('.chat-scroll').scrollWidth <= document.querySelector('.chat-scroll').clientWidth"), true, "长结果在窄窗无页面横向溢出")
  await copyScreenshot("tool-results-merged-dark-narrow")
  window.setContentSize(1200, 800)
  await evaluate("document.querySelector('[aria-label=\"切换浅色外观\"]').click()")
  await until(() => evaluate("document.documentElement.dataset.theme === 'light' && innerWidth === 1200"))
  await pushToolEvents([
    ...assistantReply(1, 2, "tools2", [{ type: "text", text: "接下来检查另外两个文件。" }, toolBlock("shared", "next-step.ts")]),
    { ...toolResult(1, 2, "shared", "失败结果正文"), result: { status: "error", content: [{ type: "text", text: "失败结果正文" }], error: { source: "tool", code: "TEST", message: "失败错误信息" } } },
    ...assistantReply(1, 3, "tools3", [toolBlock("missing", "missing.ts")]),
    toolResult(1, 3, "orphan", "无法配对的结果"),
    ...assistantReply(1, 4, "empty-thinking", [{ type: "thinking", text: "" }]),
    { type: "turn/end", turn: 1, reason: "stopped" },
    { type: "turn/start", turn: 2, model },
    ...assistantReply(2, 1, "tools4", [toolBlock("shared", "next-turn.ts")]),
    toolResult(2, 1, "shared", "第二轮独立结果"),
    { type: "turn/end", turn: 2, reason: "error" },
    { type: "turn/start", turn: 3, model },
    ...assistantReply(3, 1, "tools5", [toolBlock("done", "done.ts")]),
    toolResult(3, 1, "done", "完成轮次结果"),
    { type: "turn/end", turn: 3, reason: "completed" },
  ])
  const mergedSnapshot = await toolSnapshot()
  assert.deepEqual(await evaluate(`[...document.querySelector('.turn-process').children].map(node => ({
    group: node.matches('.process-group') ? node.querySelector('summary').textContent : null,
    details: node.querySelectorAll('.thinking-detail, .tool-detail').length,
    text: node.querySelector('.assistant-text')?.textContent ?? null
  })).slice(1, 4)`), [
    { group: "思考 1 次 · 读取文件 2 次", details: 3, text: null },
    { group: null, details: 0, text: "接下来检查另外两个文件。" },
    { group: "读取文件 2 次", details: 2, text: null },
  ], "连续思考和调用跨步骤合并，正文隔开两组")
  await evaluate("document.querySelector('.turn-process > summary').click(); document.querySelector('.process-group > summary').click(); document.querySelector('.process-group .tool-detail > summary').click()")
  assert.deepEqual(await evaluate("[...document.querySelectorAll('[data-turn=\"1\"] .process-group')].map(group => [group.open, group.querySelector('.tool-detail').open])"), [[true, true], [false, false]], "第二层和第三层可以独立展开")
  assert.deepEqual(await evaluate("[...document.querySelectorAll('[data-turn=\"2\"] .process-group, [data-turn=\"3\"] .process-group')].map(group => [group.open, group.querySelector(':scope > summary').textContent])"), [[false, "读取文件 1 次"], [false, "读取文件 1 次"]], "完成态单个独立工具块也包入默认收起的过程分组")
  assert.deepEqual(mergedSnapshot.tools.map(tool => tool.content.at(-1)), [longResult, "第二调用先返回", "失败结果正文\n\n失败错误信息", undefined, "第二轮独立结果", "完成轮次结果"])
  assert.equal(mergedSnapshot.tools[2].error, null, "错误信息只出现在结果框")
  assert.equal(mergedSnapshot.tools[3].summary, "读取missing.ts", "无结果不虚构终态")
  assert.equal(mergedSnapshot.standalone.length, 1)
  assert.ok(mergedSnapshot.standalone[0].includes("无法配对的结果"))
  assert.deepEqual(mergedSnapshot.summaries, ["工作了 < 1s", "执行过程", "工作了 < 1s"], "非 error 终态使用顶部计时文字作折叠按钮，error 兜底显示“执行过程”")
  await evaluate("location.hash = " + JSON.stringify(route))
  await until(() => evaluate("document.querySelector('.chat-page')?.dataset.sessionId === " + JSON.stringify(originalSession)))
  await evaluate("location.hash = " + JSON.stringify(route.replace(originalSession, mergedToolSession)))
  await until(() => evaluate("document.querySelectorAll('.tool-detail').length === 6"))
  assert.deepEqual(await toolSnapshot(), mergedSnapshot, "缓存恢复后的工具结果展示一致")
  const historySession = "merged-tool-history"
  historyFixtures.set(historySession, { projectId: "default", sessionId: historySession, kind: "ordinary",
    summary: { name: "工具合并历史", updatedAt: "2026-11-02T00:00:00.000Z", sessionId: historySession },
    events: mergedToolHistory.map(event => ({ ...event, sessionId: historySession })), streamEvents: [], latestSeq: mergedToolHistory.length,
    control: { phase: "idle", throughSeq: mergedToolHistory.length, currentTurn: 3, revision: 1, currentModel: model,
      sandboxMode: "sandbox-full-access", pendingMessages: [], discardedMessages: [] } })
  await evaluate("location.hash = " + JSON.stringify(route.replace(originalSession, historySession)))
  await until(() => evaluate("document.querySelector('.chat-page')?.dataset.sessionId === 'merged-tool-history' && document.querySelectorAll('.tool-detail').length === 6"))
  assert.deepEqual(await toolSnapshot(), mergedSnapshot, "历史 IPC 一次加载和实时逐条推送展示一致")
  assert.deepEqual(await readUsage(), ["上下文 11,015 / 256,000 Token", "缓存命中率 18.2%", "轮数 3", "工具调用 6"], "历史恢复完整统计，后续未报告用量的消息保留最近已知占用")
  await evaluate("location.hash = " + JSON.stringify(route.replace(originalSession, mergedToolSession)))
  await until(() => evaluate("document.querySelector('.chat-page')?.dataset.sessionId === 'merged-tool-display'"))
  await pushToolEvents([
    { type: "turn/start", turn: 4, model },
    ...assistantReply(4, 1, "ambiguous", [toolBlock("duplicate", "a.ts"), toolBlock("duplicate", "b.ts"), toolBlock("duplicate-result", "c.ts")]),
    toolResult(4, 1, "duplicate", "调用身份歧义"),
    toolResult(4, 1, "duplicate-result", "结果身份歧义一"),
    toolResult(4, 1, "duplicate-result", "结果身份歧义二"),
  ])
  const ambiguousSnapshot = await toolSnapshot()
  assert.equal(ambiguousSnapshot.standalone.length, 4, "歧义结果全部保留独立展示")
  assert.equal(ambiguousSnapshot.tools.slice(-3).every(tool => tool.content.length === 0), true, "不把歧义结果挂到任一调用，读写工具不渲染参数")
  const plan = [{ step: "核对代码", status: "completed" }, { step: "验证计划", status: "in_progress" }, { step: "交付", status: "pending" }]
  const planCount = () => evaluate("document.querySelector('.session-plan-count')?.textContent ?? null")
  /**
   * 向页面提交一次计划调用，保留结果供测试按时序提交。
   * @param turn 轮次。
   * @param step 步骤编号。
   * @param steps 本次完整计划。
   * @returns 对应调用的成功结果事件。
   */
  async function pushPlanCall(turn, step, steps) {
    const id = `plan-${turn}-${step}`
    const eventIndex = mergedToolHistory.length
    await pushToolEvents(assistantReply(turn, step, id, [{ type: "tool_call", toolCallId: id, name: "update_plan", arguments: { plan: steps } }]))
    const call = mergedToolHistory[eventIndex]
    return { ...toolResult(turn, step, id, "Plan updated."), toolCallEventId: call.eventId, blockId: call.blockId }
  }
  const firstPlan = await pushPlanCall(4, 2, plan)
  assert.equal(await planCount(), null, "收到计划调用时先等待结果")
  await pushToolEvents([firstPlan])
  await until(async () => await planCount() === "1/3")
  await evaluate("document.querySelector('.session-plan > summary').focus()")
  for (const type of ["keyDown", "keyUp"]) window.webContents.sendInputEvent({ type, keyCode: "Space" })
  await until(() => evaluate("document.querySelector('.session-plan').open"))
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.session-plan-steps > li')].map(li => [li.firstElementChild.textContent, li.lastElementChild.textContent])"),
    [["核对代码", "已完成"], ["验证计划", "进行中"], ["交付", "待处理"]])
  window.setContentSize(640, 760)
  await until(() => evaluate("innerWidth === 640"))
  assert.equal(await evaluate("(() => { const panel = document.querySelector('.session-plan'); return panel.scrollWidth <= panel.clientWidth && panel.getBoundingClientRect().bottom < document.querySelector('.composer').getBoundingClientRect().top })()"),
    true, "窄窗口任务列表保持在输入框上方且没有横向溢出")
  window.setContentSize(1200, 800)
  await until(() => evaluate("innerWidth === 1200"))
  const failedPlan = await pushPlanCall(4, 3, [])
  await pushToolEvents([{ ...failedPlan, result: { status: "error", content: [], error: { source: "tool", code: "TEST", message: "失败" } } }])
  await pushToolEvents([{ type: "turn/end", turn: 4, reason: "stopped" }])
  assert.equal(await planCount(), "1/3", "失败调用保留旧计划")
  const planHistorySession = "plan-history"
  const toolHistoryFixture = historyFixtures.get(historySession)
  historyFixtures.set(planHistorySession, { ...toolHistoryFixture, sessionId: planHistorySession,
    summary: { ...toolHistoryFixture.summary, sessionId: planHistorySession },
    events: mergedToolHistory.map(event => ({ ...event, sessionId: planHistorySession })),
    latestSeq: mergedToolHistory.length,
    control: { ...toolHistoryFixture.control, currentTurn: 4, throughSeq: mergedToolHistory.length } })
  await evaluate("location.hash = " + JSON.stringify(route.replace(originalSession, planHistorySession)))
  await until(async () => await planCount() === "1/3")
  await evaluate("location.hash = " + JSON.stringify(route))
  await until(() => evaluate("document.querySelector('.chat-page')?.dataset.sessionId === " + JSON.stringify(originalSession)))
  assert.equal(await planCount(), null, "计划按会话隔离")
  await evaluate("location.hash = " + JSON.stringify(route.replace(originalSession, mergedToolSession)))
  await until(async () => await planCount() === "1/3")
  await pushToolEvents([{ type: "turn/start", turn: 5, model }])
  await pushToolEvents([await pushPlanCall(5, 1, [plan[0]])])
  await until(async () => await planCount() === "1/1")
  await pushToolEvents([await pushPlanCall(5, 2, [])])
  await until(async () => await planCount() === null)
  const editSamplePatch = "Index: /project/main.ts\n===================================================================\n--- /project/main.ts\n+++ /project/main.ts\n@@ -1,1 +1,1 @@\n-const before = 1\n+const after = 2\n"
  const mappedCalls = [
    ["read", { path: "/project/main.ts", offset: 3, limit: 2 }, "/project/main.ts\n\n3 | first\n4 | second", "读取了main.ts · 第 3–4 行"],
    ["glob", { path: "/project", pattern: "*.ts" }, "/project/main.ts\n/project/other.ts", "查找了*.ts"],
    ["grep", { path: "/project", pattern: "TODO" }, "/project/main.ts\n> 3 | TODO one\n\n/project/main.ts\n> 5 | TODO two", "搜索了TODO"],
    ["write", { path: "/project/main.ts" }, "/project/main.ts\n\nOverwritten successfully.\nBytes written: 8", "写入了main.ts完成"],
    ["edit", { path: "/project/main.ts" }, "/project/main.ts\n\nEdited successfully.\nReplacements: 1", "编辑了main.ts完成", { diff: editSamplePatch }],
    ["write", { path: "/project/readonly.ts" }, "写入权限被拒绝", "写入readonly.ts失败", { error: true }],
    ["web_search", { query: "Electron" }, "1. Electron 文档\nhttps://www.electronjs.org/\n示例摘要", "搜索网页Electron完成"],
    ["web_fetch", { url: "https://www.electronjs.org/" }, "网页正文", "读取网页https://www.electronjs.org/完成"],
    ["skill_load", { name: "pdf" }, "Skill: pdf\nScope: project\n\n正文", "加载了技能pdf完成"],
    ["request_permissions", { path: { write: ["/project/main.ts"] }, network: true }, '{"approved":1,"rejected":1}', "申请权限文件写入、网络访问完成"],
    ["ask_user", { question: "选哪个？" }, '{"status":"answered","selected":["继续"],"customInput":""}', "向你提问选哪个？完成"],
    ["tool_search", { query: "lookup" }, "Loaded 1 tools.", "查找 MCP 工具lookup完成"],
    ["mcp__fixture__lookup", {}, "<b>原样显示</b>", "调用 MCP 工具fixture · lookup完成"],
    ["issue_list", { type: "task", status: "todo" }, '{"issues":[{"id":12,"title":"验证任务","status":"todo"}]}', "查看任务 · todo完成"],
    ["issue_read", { ids: [12] }, '{"details":[{"id":12,"issue":{"id":12,"title":"验证任务","content":"任务正文"}}]}', "读取任务或通知#12完成"],
    ["issue_create", { type: "notification", title: "更新通知" }, '{"id":13}', "发布通知更新通知完成"],
    ["issue_update_task", { taskId: 12, status: "in_progress" }, '{"id":12,"status":"in_progress"}', "更新任务状态#12 · 进行中完成"],
    ["issue_manage_task", { taskId: 12, action: "reassign", assignee: "Reviewer" }, '{"id":12}', "调整任务指派#12 → Reviewer完成"],
    ["team_member_list", {}, '{"members":[{"name":"Reviewer","description":"复核","status":"idle"}]}', "查看团队成员完成"],
    ["team_member_manage", { action: "close", name: "Reviewer" }, '{"name":"Reviewer","status":"closed"}', "关闭成员Reviewer完成"],
  ]
  for (const [[name, args, output, , extra], index] of mappedCalls.map((call, index) => [call, index])) {
    const step = index + 3
    const id = "mapped-" + step
    const eventIndex = mergedToolHistory.length
    await pushToolEvents(assistantReply(5, step, id, [{ type: "tool_call", toolCallId: id, name, arguments: args }]))
    const call = mergedToolHistory[eventIndex]
    const baseResult = toolResult(5, step, id, output)
    const result = extra?.error
      ? { ...baseResult, toolCallEventId: call.eventId, result: { status: "error", content: [{ type: "text", text: output }], error: { source: "tool", code: "EACCES", message: output } } }
      : extra?.diff
        ? { ...baseResult, toolCallEventId: call.eventId, result: { status: "success", content: [{ type: "text", text: output }, { type: "diff", diff: extra.diff }] } }
        : { ...baseResult, toolCallEventId: call.eventId }
    const added = name === "tool_search" ? [{
      type: "mcp/tools_added", turn: 5, step, toolCallEventId: call.eventId,
      tools: [{ entry: { name: "mcp__fixture__lookup", serverId: "fixture", originalToolName: "lookup" },
        definition: { name: "mcp__fixture__lookup", inputSchema: { type: "object" } } }],
    }] : []
    await pushToolEvents([...added, result])
  }
  await pushToolEvents([{ type: "turn/file_changes", turn: 5, files: [{
    path: "/project/main.ts", changeType: "modified", stats: { additions: 1, deletions: 0 }, hunks: [],
  }] }, { type: "turn/end", turn: 5, reason: "stopped" }])
  const mappedCards = "[...document.querySelectorAll('[data-turn=\"5\"] .tool-detail')].slice(-" + mappedCalls.length + ")"
  await until(() => evaluate(`${mappedCards}.length === ${mappedCalls.length}`))
  assert.deepEqual(await evaluate(`${mappedCards}.map(card => card.querySelector('summary, .tool-summary-row').textContent)`), mappedCalls.map((call) => call[3]))
  const mappedResult = (index, css) => evaluate(`${mappedCards}[${index}].querySelector(${JSON.stringify(css)})?.textContent ?? null`)
  assert.equal(await mappedResult(1, ".tool-result-list > li + li"), "/project/other.ts")
  assert.equal(await mappedResult(2, ".tool-result-list pre"), "> 3 | TODO one\n> 5 | TODO two")
  assert.deepEqual(await evaluate(`[1, 2, 6, 11].map(index => {
    const card = (${mappedCards})[index]
    return { labels: card.querySelectorAll('.tool-section-label').length, hasArgBlock: Boolean(card.querySelector(':scope > .process-content:not(.tool-result-content)')) }
  })`), [
    { labels: 0, hasArgBlock: false },
    { labels: 0, hasArgBlock: false },
    { labels: 0, hasArgBlock: false },
    { labels: 0, hasArgBlock: false },
  ], "搜索工具（glob/grep/web_search/tool_search）不渲染调用参数，只渲染工具结果")
  assert.deepEqual(await evaluate(`(() => {
    const cards = ${mappedCards}
    return {
      read: { tag: cards[0].tagName, labels: cards[0].querySelectorAll('.tool-section-label').length, blocks: cards[0].querySelectorAll('.process-content').length, result: cards[0].querySelector('.tool-result-content code')?.textContent ?? null },
      writeNoDiff: { tag: cards[3].tagName, staticRow: cards[3].classList.contains('tool-detail-static'), blocks: cards[3].querySelectorAll('.process-content, .tool-diff-card').length },
      editWithDiff: { tag: cards[4].tagName, textBlocks: cards[4].querySelectorAll('.tool-result-content').length },
      writeError: { tag: cards[5].tagName, labels: cards[5].querySelectorAll('.tool-section-label').length, errorText: cards[5].querySelector('.tool-result-content code')?.textContent ?? null },
    }
  })()`), {
    read: { tag: "DETAILS", labels: 0, blocks: 1, result: "/project/main.ts\n\n3 | first\n4 | second" },
    writeNoDiff: { tag: "DIV", staticRow: true, blocks: 0 },
    editWithDiff: { tag: "DETAILS", textBlocks: 0 },
    writeError: { tag: "DETAILS", labels: 0, errorText: "写入权限被拒绝" },
  }, "读工具直接渲染结果；写工具无 diff 不渲染详情、有 diff 不渲染纯文本说明、报错时渲染错误")
  await evaluate(`(() => {
    document.querySelector('[data-turn="5"] > .turn-process').open = true
    document.querySelector('[data-turn="5"] .process-group').open = true
    const editCard = (${mappedCards})[4]
    editCard.open = true
    editCard.dispatchEvent(new Event('toggle'))
  })()`)
  await until(() => evaluate(`(${mappedCards})[4].querySelector('.tool-diff-card diffs-container')?.shadowRoot?.textContent.includes('const after = 2')`))
  assert.equal(await mappedResult(6, ".tool-result-link"), "Electron 文档")
  assert.equal(await mappedResult(7, ".tool-result-link"), "打开来源网页")
  assert.equal(await mappedResult(9, ".tool-result-note"), "已批准 1 项 · 未批准 1 项")
  assert.equal((await mappedResult(10, ".tool-result-note"))?.trim(), "继续")
  assert.equal(await mappedResult(11, ".tool-result-list > li"), "fixture · lookup")
  assert.equal(await mappedResult(12, ".tool-result-content"), "<b>原样显示</b>")
  assert.equal(await mappedResult(14, ".tool-result-list li > div"), "任务正文")
  assert.equal(await mappedResult(19, ".tool-result-note"), "Reviewer · closed")
  const finalOnlySession = "final-only-display"
  const finalOnlyEvents = [
    { type: "turn/start", turn: 1, model },
    { type: "user/message", turn: 1, message: { id: "u", role: "user", content: [{ type: "text", text: "直接回答" }] } },
    ...assistantReply(1, 1, "a", [{ type: "text", text: "只有最终正文" }]),
    { type: "turn/end", turn: 1, reason: "completed" },
  ]
  for (const [index, event] of finalOnlyEvents.entries()) window.webContents.send(channels.update, { kind: "event", projectId: "default", sessionId: finalOnlySession,
    event: { ...event, eventId: finalOnlySession + index, sessionId: finalOnlySession, seq: index + 1, createdAt: "2026-10-24T00:00:00.000Z" } })
  await evaluate("new Promise(resolve => requestAnimationFrame(resolve))")
  await evaluate("location.hash = " + JSON.stringify(route.replace(originalSession, finalOnlySession)))
  await until(() => evaluate("document.querySelector('.final-answer')?.textContent === '只有最终正文'"))
  assert.equal(await evaluate("document.querySelectorAll('.turn-process, .turn-status').length"), 0, "只有最终正文时不显示空执行过程或结束提示")
  assert.equal(await evaluate("document.querySelector('.assistant-entry[data-turn=\"1\"] > .message-label [data-turn-duration=\"completed\"]')?.textContent"), "工作了 < 1s", "没有执行过程时保留顶部静态耗时标签")
  assert.equal(await evaluate("document.querySelectorAll('[aria-label=\"复制AI回复\"]').length"), 1, "删除结束提示不影响最终回答的识别与复制入口")
  const changes = [
    { path: "src/example.ts", changeType: "modified", stats: { additions: 1, deletions: 1 },
      hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-const before = 1", "+const after = 2", "\\ No newline at end of file"] }] },
    { path: "empty.txt", changeType: "created", stats: { additions: 0, deletions: 0 }, hunks: [] },
    { path: "created.txt", changeType: "created", stats: { additions: 1, deletions: 0 },
      hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: ["+new fixture text"] }] },
    { path: "deleted.txt", changeType: "deleted", stats: { additions: 0, deletions: 1 },
      hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 0, lines: ["-old fixture text"] }] },
    { path: "extra.txt", changeType: "created", stats: { additions: 1, deletions: 0 },
      hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: ["+overflow fixture text"] }] },
  ]
  window.webContents.send(channels.update, { kind: "event", projectId: "default", sessionId: finalOnlySession,
    event: { type: "turn/file_changes", turn: 1, files: changes, eventId: "browser-file-event", sessionId: finalOnlySession, seq: finalOnlyEvents.length + 1, createdAt: "2026-10-24T00:00:00.000Z" } })
  await until(() => evaluate("document.querySelectorAll('.turn-file-changes button').length === 5"))
  assert.equal(await evaluate("document.querySelector('.final-answer').nextElementSibling.querySelector('.turn-file-changes') !== null"), true)
  assert.equal(await evaluate("document.querySelector('.turn-file-changes-heading').textContent"), "5 个已更改的文件+3−2")
  assert.equal(await evaluate("document.querySelector('.turn-file-name').textContent"), "example.ts")
  assert.equal(await evaluate("document.querySelector('.turn-file-directory').textContent"), "src/")
  const visibleFileCount = () => evaluate("[...document.querySelectorAll('.turn-file-changes button')].filter(button => button.checkVisibility()).length")
  assert.equal(await evaluate("document.querySelector('.turn-file-overflow').open"), false)
  assert.equal(await visibleFileCount(), 4)
  assert.equal(await evaluate("document.querySelector('.turn-file-overflow summary').innerText"), "显示更多")
  await evaluate("document.querySelector('.turn-file-overflow summary').click()")
  assert.equal(await visibleFileCount(), 5)
  assert.equal(await evaluate("document.querySelector('.turn-file-overflow summary').innerText"), "收起")
  await evaluate("document.querySelector('.turn-file-overflow summary').click()")
  assert.equal(await visibleFileCount(), 4)
  await evaluate("document.querySelector('.turn-file-changes button').click()")
  await until(() => evaluate("document.querySelector('.chat-browser-diff diffs-container')?.shadowRoot?.textContent.includes('const after')"))
  await evaluate("document.querySelector('.turn-file-changes button').click()")
  assert.equal(await evaluate("document.querySelectorAll('.chat-browser-tab').length"), 1)
  await evaluate("document.querySelectorAll('.turn-file-changes button')[1].click()")
  await until(() => evaluate("document.querySelector('.chat-browser-diff')?.textContent.includes('无文本差异')"))
  for (const [index, expected] of [[2, "new fixture text"], [3, "old fixture text"]]) {
    await evaluate("document.querySelectorAll('.turn-file-changes button')[" + index + "].click()")
    await until(() => evaluate("document.querySelector('.chat-browser-diff diffs-container')?.shadowRoot?.textContent.includes(" + JSON.stringify(expected) + ")"))
  }
  await evaluate("document.querySelector('.turn-file-overflow summary').click(); document.querySelector('.turn-file-overflow button').click()")
  await until(() => evaluate("document.querySelector('.chat-browser-diff diffs-container')?.shadowRoot?.textContent.includes('overflow fixture text')"))

  const server = createServer((request, response) => {
    if (request.url === "/retry" && !allowRetry) {
      request.socket.destroy()
      return
    }
    response.setHeader("Content-Type", "text/html; charset=utf-8")
    response.end("<title>本机网页" + request.url + "</title><a href='/next'>Next</a>")
  })
  let allowRetry = false
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  try {
    const base = "http://127.0.0.1:" + server.address().port
    const views = () => window.contentView.children.filter((view) => view.webContents && view.webContents !== window.webContents)
    const linkedReply = [
      { type: "turn/start", turn: 2, model },
      ...assistantReply(2, 1, "links", [
        { type: "text", text: `[**网页**](${base}/from-chat)\n\n${base}/auto-link` },
      ]),
      { type: "turn/end", turn: 2, reason: "completed" },
    ]
    for (const [index, event] of linkedReply.entries()) window.webContents.send(channels.update, {
      kind: "event", projectId: "default", sessionId: finalOnlySession,
      event: { ...event, eventId: "browser-link-" + index, sessionId: finalOnlySession, seq: finalOnlyEvents.length + 2 + index, createdAt: "2026-10-24T00:00:00.000Z" },
    })
    await until(() => evaluate("document.querySelectorAll('.final-answer .markdown-content a').length === 2"))
    const mainUrl = window.webContents.getURL()
    await evaluate("document.querySelector('.browser-toggle[aria-expanded=true]').click()")
    await until(() => evaluate("document.querySelector('#chat-browser-pane').hidden"))
    await evaluate("document.querySelector('.final-answer .markdown-content a strong').click()")
    await until(() => views().some((view) => view.getVisible() && view.webContents.getURL() === base + "/from-chat"))
    await evaluate("document.querySelector('.final-answer .markdown-content a:last-child[href$=auto-link]').click()")
    await until(() => views().some((view) => view.getVisible() && view.webContents.getURL() === base + "/auto-link"))
    assert.equal(views().length, 2, "链接新建标签并保留原网页")
    assert.equal(window.webContents.getURL(), mainUrl, "聊天主窗口保持原路由")
    assert.equal(await evaluate("document.querySelectorAll('.chat-browser-tab').length"), changes.length + 2)
    for (let i = 0; i < 2; i++) await evaluate("document.querySelector('.chat-browser-tab:last-child button:last-child').click()")
    await until(() => views().length === 0)
    const linkedHistorySession = "browser-link-history-session"
    const linkedHistoryBase = historyFixtures.get(historySession)
    const linkedHistoryEvents = [
      { type: "turn/start", turn: 1, model },
      ...assistantReply(1, 1, "second-link", [{ type: "text", text: "[第二段对话的链接](" + base + "/from-history)" }]),
      { type: "turn/end", turn: 1, reason: "completed" },
    ].map((event, index) => ({ ...event, eventId: "second-browser-link-" + index, sessionId: linkedHistorySession,
      seq: index + 1, createdAt: "2026-10-24T00:00:00.000Z" }))
    historyFixtures.set(linkedHistorySession, { ...linkedHistoryBase, sessionId: linkedHistorySession,
      summary: { ...linkedHistoryBase.summary, sessionId: linkedHistorySession },
      events: linkedHistoryEvents, latestSeq: linkedHistoryEvents.length,
      control: { ...linkedHistoryBase.control, throughSeq: linkedHistoryEvents.length, currentTurn: 1 } })
    await evaluate("location.hash = " + JSON.stringify(route.replace(originalSession, linkedHistorySession)))
    await until(() => evaluate("document.querySelector('.final-answer a')?.textContent === '第二段对话的链接'"))
    assert.equal(await evaluate("document.querySelectorAll('.chat-browser-tab').length"), 0)
    await evaluate("document.querySelector('.final-answer a').click()")
    await until(() => views().some((view) => view.getVisible() && view.webContents.getURL() === base + "/from-history"))
    assert.equal(await evaluate("document.querySelectorAll('.chat-browser-tab').length"), 1, "切换会话后 Markdown 历史链接只打开在当前会话")
    await evaluate("document.querySelector('.chat-browser-tab button:last-child').click()")
    await until(() => views().length === 0)
    await evaluate("location.hash = " + JSON.stringify(route.replace(originalSession, finalOnlySession)))
    await until(() => evaluate("document.querySelectorAll('.final-answer .markdown-content a').length === 2"))
    assert.equal(await evaluate("document.querySelectorAll('.chat-browser-tab').length"), changes.length)
    console.log("聊天链接：收起时自动展开、Markdown 链接、自动链接、切换会话后的历史链接、标签隔离与主窗口路由通过")
    const enterAddress = async (url) => {
      await evaluate(`(() => {
        const input = document.querySelector('.chat-browser-address')
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(url)})
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })()`)
      await evaluate("document.querySelector('.chat-browser-toolbar').requestSubmit()")
    }
    await evaluate("document.querySelector('[aria-label=新建网页]').click()")
    await enterAddress(base)
    await until(() => views().some((view) => view.getVisible() && view.webContents.getTitle() === "本机网页/"))
    const first = views()[0]
    const contents = first.webContents
    assert.equal(await contents.executeJavaScript("typeof window.minouBrowser"), "undefined")
    assert.equal(await contents.executeJavaScript("window.open('file:///blocked') === null", true), true)
    assert.equal(await contents.executeJavaScript("window.open('/popup') !== null", true), true)
    await until(() => views().some((view) => view !== first && view.webContents.getTitle() === "本机网页/popup"))
    const popup = views().find((view) => view !== first)
    await until(() => evaluate("document.querySelector('.chat-browser-tab:last-child button')?.title === '本机网页/popup'"))
    if (!popup.getVisible()) await evaluate("document.querySelector('.chat-browser-tab:last-child button').click()")
    await until(() => popup.getVisible())
    assert.equal(await popup.webContents.executeJavaScript("window.opener.location.pathname"), "/")
    assert.equal(await popup.webContents.executeJavaScript("typeof window.minouBrowser"), "undefined")
    await popup.webContents.executeJavaScript("setTimeout(() => window.close(), 100); true")
    await until(() => views().length === 1 && first.getVisible())
    await contents.executeJavaScript(`(() => {
      const link = document.querySelector('a')
      link.target = '_blank'
      link.click()
    })()`, true)
    await until(() => views().some((view) => view !== first && view.getVisible() && view.webContents.getTitle() === "本机网页/next"))
    await evaluate("document.querySelector('.chat-browser-tab:last-child button:last-child').click()")
    await until(() => views().length === 1 && first.getVisible())
    await contents.executeJavaScript("document.cookie = 'browser=shared'; localStorage.setItem('browser','shared')")
    await enterAddress(base + "/next")
    await until(async () => contents.getURL().endsWith("/next") && await evaluate("!document.querySelector('[aria-label=后退]')?.disabled"))
    await evaluate("document.querySelector('[aria-label=后退]').click()")
    await until(() => contents.getURL() === base + "/")
    await enterAddress(base + "/retry")
    await until(() => evaluate("document.querySelector('.chat-browser-slot [role=alert]')?.textContent.includes('网页加载失败')"))
    await until(() => !first.getVisible())
    allowRetry = true
    await evaluate("document.querySelector('[aria-label=刷新]').click()")
    await until(() => first.getVisible() && contents.getTitle() === "本机网页/retry")
    await evaluate("document.querySelector('.chat-browser-tab button').click()")
    await until(() => !first.getVisible())
    await evaluate("document.querySelectorAll('.chat-browser-tab:last-child button')[0].click()")
    await until(() => first.getVisible())
    await evaluate("document.querySelector('[aria-label=搜索工作区]').click()")
    await until(() => !first.getVisible())
    await evaluate("document.querySelector('.search-dialog').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
    await until(() => first.getVisible())
    await evaluate("document.querySelector('.sidebar-more').click()")
    await until(() => evaluate("Boolean(document.querySelector('.sidebar-action-menu'))"))
    await until(() => !first.getVisible())
    await evaluate("document.querySelector('.sidebar-action-menu button').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
    await until(() => first.getVisible())
    for (const zoom of [1, 1.25, 1.5]) {
      window.webContents.setZoomFactor(zoom)
      await evaluate("window.dispatchEvent(new Event('resize'))")
      await until(async () => {
        const [x, y, width, height] = await evaluate("(() => { const {x,y,width,height} = document.querySelector('.chat-browser-slot').getBoundingClientRect(); return [x,y,width,height] })()")
        const rect = first.getBounds()
        return Math.abs(rect.x - x * zoom) <= 1 && Math.abs(rect.y - y * zoom) <= 1
          && Math.abs(rect.width - width * zoom) <= 1 && Math.abs(rect.height - height * zoom) <= 1
      })
    }
    window.webContents.setZoomFactor(1)
    await evaluate("document.querySelector('.chat-browser-tabs .browser-toggle').click()")
    await until(async () => !first.getVisible() && await evaluate("!document.querySelector('#chat-browser-pane').hidden"))
    await until(() => evaluate("document.querySelector('#chat-browser-pane').hidden"))
    await evaluate("document.querySelector('.panel-header .browser-toggle').click()")
    await until(() => first.getVisible())
    const secondSession = "browser-second-session"
    const historyFixture = historyFixtures.get(historySession)
    historyFixtures.set(secondSession, { ...historyFixture, sessionId: secondSession,
      summary: { ...historyFixture.summary, sessionId: secondSession },
      events: [], latestSeq: 0, control: { ...historyFixture.control, throughSeq: 0, currentTurn: undefined, currentModel: { ...model, modelId: "missing-model" } } })
    await evaluate("location.hash = " + JSON.stringify(route.replace(originalSession, secondSession)))
    await until(() => !first.getVisible())
    await until(() => evaluate("document.querySelector('.chat-page')?.dataset.sessionId === 'browser-second-session'"))
    await until(async () => (await readUsage())[2] === "轮数 0")
    assert.deepEqual(await readUsage(), ["上下文 — / — Token", "缓存命中率 —", "轮数 0", "工具调用 0"], "空历史显示零计数，缺失模型配置显示占位")
    assert.equal(await evaluate("document.querySelectorAll('.chat-browser-tab').length"), 0)
    await evaluate("document.querySelector('.browser-toggle[aria-expanded=false]').click()")
    await until(() => evaluate("Boolean(document.querySelector('[aria-label=\"关闭 新标签页\"]'))"))
    await evaluate("document.querySelector('[aria-label=\"关闭 新标签页\"]').click()")
    await until(() => evaluate("document.querySelector('#chat-browser-pane').hidden && !document.querySelector('.chat-browser-tab')"))
    await evaluate("document.querySelector('.browser-toggle[aria-expanded=false]').click()")
    await enterAddress(base)
    await until(() => views().length === 2 && views()[1].getVisible() && views()[1].webContents.getTitle() === "本机网页/")
    assert.equal(await views()[1].webContents.executeJavaScript("document.cookie + ' ' + localStorage.getItem('browser')"), "browser=shared shared")
    await evaluate("document.querySelector('.chat-browser-tab button:last-child').click()")
    await until(() => views().length === 1)
    await until(() => evaluate("document.querySelector('.browser-toggle').getAttribute('aria-expanded') === 'false'"))
    await evaluate("location.hash = " + JSON.stringify(route.replace(originalSession, finalOnlySession)))
    await until(() => first.getVisible())
    await evaluate("document.querySelector('.chat-browser-tab:last-child button:last-child').click()")
    await until(() => contents.isDestroyed())
    assert.equal(await evaluate("document.querySelector('.browser-toggle').getAttribute('aria-expanded')"), "true")
    while (await evaluate("document.querySelectorAll('.chat-browser-tab').length > 1")) {
      await evaluate("document.querySelector('.chat-browser-tab button:last-child').click()")
    }
    await evaluate("document.querySelector('.chat-browser-tab button:last-child').click()")
    await until(() => evaluate("document.querySelector('#chat-browser-pane').hidden"))
    console.log("内置浏览器：Diff、导航、视图复用、对话隔离、共享存储、布局缩放与销毁通过")
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
  const markdownSession = "markdown-display"
  const thinkingMarkdown = "**规划**\n\n- 检查 `src`\n- 验证渲染"
  const codeText = 'const value = "' + "x".repeat(180) + '"\n  console.log(value)'
  const finalMarkdown = ["**流式**", "## 验证结果", "正文含有 **粗体**、*斜体* 和 `inlineCode`。",
    "1. 第一步\n2. 第二步", "> 引用内容", "~~~ts\n" + codeText + "\n~~~",
    "| 项目 | 状态 |\n| --- | --- |\n| 渲染 | 通过 |", "- [x] 已验证\n- [ ] 待处理", "~~删除线~~",
    "[文档](https://example.com/docs)", "[无效链接](javascript:alert%281%29)", "<script>alert('raw-html')</script>"].join("\n\n")
  const markdownFixtures = [
    { type: "turn/start", turn: 1, model },
    { type: "user/message", turn: 1, message: { id: "u", role: "user", content: [{ type: "text", text: "Markdown 渲染验证" }, { type: "text", text: "保留第二段与换行" }] } },
    { type: "assistant/block_start", turn: 1, step: 1, blockId: "thinking", index: 0, blockType: "thinking" },
    { type: "assistant/block_delta", turn: 1, step: 1, blockId: "thinking", delta: { type: "thinking", text: thinkingMarkdown } },
    { type: "assistant/block_start", turn: 1, step: 1, blockId: "text", index: 1, blockType: "text" },
    { type: "assistant/block_delta", turn: 1, step: 1, blockId: "text", delta: { type: "text", text: "**流式" } },
    { type: "assistant/block_delta", turn: 1, step: 1, blockId: "text", delta: { type: "text", text: "**" } },
    { type: "assistant/block_delta", turn: 1, step: 1, blockId: "text", delta: { type: "text", text: finalMarkdown.slice("**流式**".length) } },
    { type: "assistant/block_end", turn: 1, step: 1, blockId: "text", index: 1, block: { type: "text", text: finalMarkdown } },
    { type: "assistant/block_end", turn: 1, step: 1, blockId: "thinking", index: 0, block: { type: "thinking", text: thinkingMarkdown } },
    ...assistantReply(1, 1, "a", []),
    { type: "turn/end", turn: 1, reason: "completed" },
  ]
  /**
   * 沿用实际 preload 订阅通道推送指定片段，不写入用户数据。
   * @param start 首个夹具事件的数组索引。
   * @param end 片段的结束索引，不包含该事件。
   */
  function pushMarkdownEvents(start, end) {
    for (let index = start; index < end; index++) window.webContents.send(channels.update, { kind: "event", projectId: "default",
      sessionId: markdownSession, event: { ...markdownFixtures[index], eventId: markdownSession + index,
        sessionId: markdownSession, seq: index + 1, createdAt: "2026-10-08T00:00:00.000Z" } })
  }
  pushMarkdownEvents(0, 5)
  await evaluate(`new Promise(resolve => requestAnimationFrame(resolve))`)
  await evaluate("location.hash = " + JSON.stringify(route.replace(originalSession, markdownSession)))
  await until(() => evaluate(`document.querySelector('.chat-page')?.dataset.sessionId === 'markdown-display' && document.querySelectorAll('.markdown-content').length === 1`))
  assert.equal(await evaluate(`document.querySelector('.assistant-entry > .assistant-text .markdown-content').innerHTML`), "", "空流式块应正常显示")
  assert.equal(await evaluate("document.querySelector('.assistant-entry > .message-actions')"), null, "空正文和纯思考不显示复制按钮")
  assert.equal(await evaluate("document.querySelector('.thinking-detail .process-content code').textContent"), thinkingMarkdown, "思考保留 Markdown 标记与换行作为纯文本")
  assert.equal(await evaluate("document.querySelectorAll('.thinking-detail strong, .thinking-detail li, .thinking-detail .markdown-content').length"), 0, "思考详情不会再次解析成嵌套 Markdown 内容")
  pushMarkdownEvents(5, 6)
  await until(() => evaluate(`document.querySelector('.assistant-entry > .assistant-text .markdown-content p')?.textContent === '**流式'`))
  assert.equal(await evaluate(`document.querySelector('.assistant-entry > .assistant-text strong') === null`), true)
  assert.equal(await evaluate("document.querySelector('[aria-label=\"复制AI回复\"]')"), null, "未完成的 Markdown 正文不显示复制入口")
  pushMarkdownEvents(6, 7)
  await until(() => evaluate(`document.querySelector('.assistant-entry > .assistant-text strong')?.textContent === '流式'`))
  assert.equal(await evaluate(`document.querySelector('.turn-process') === null`), true, "Markdown 更新不应提前结束 Turn")
  assert.equal(await evaluate("document.querySelector('[aria-label=\"复制AI回复\"]')"), null, "流式更新不会提前显示复制入口")
  pushMarkdownEvents(7, markdownFixtures.length)
  await until(() => evaluate(`document.querySelector('.final-answer .markdown-content h2')?.textContent === '验证结果'`))
  assert.deepEqual(await evaluate(`(() => {
    const node = document.querySelector('.final-answer .markdown-content')
    return { heading: node.querySelector('h2')?.textContent, strong: Array.from(node.querySelectorAll('strong')).map(item => item.textContent),
      emphasis: node.querySelector('em')?.textContent, inlineCode: node.querySelector('p code')?.textContent,
      ordered: Array.from(node.querySelectorAll('ol li')).map(item => item.textContent), quote: node.querySelector('blockquote')?.textContent.trim(),
      code: node.querySelector('pre code')?.textContent, language: node.querySelector('pre code')?.className,
      cells: Array.from(node.querySelectorAll('td')).map(item => item.textContent),
      tasks: Array.from(node.querySelectorAll('input[type="checkbox"]')).map(item => ({ checked: item.checked, disabled: item.disabled })),
      deleted: node.querySelector('del')?.textContent, link: node.querySelector('a')?.getAttribute('href'),
      unsafeLink: Array.from(node.querySelectorAll('a')).find(item => item.textContent === '无效链接')?.getAttribute('href'),
      scriptCount: node.querySelectorAll('script').length, escapedHtml: node.textContent.includes("<script>alert('raw-html')</script>"),
      markdownCount: document.querySelectorAll('.markdown-content').length }
  })()`), { heading: "验证结果", strong: ["流式", "粗体"], emphasis: "斜体", inlineCode: "inlineCode", ordered: ["第一步", "第二步"],
    quote: "引用内容", code: codeText + "\n", language: "language-ts", cells: ["渲染", "通过"],
    tasks: [{ checked: true, disabled: true }, { checked: false, disabled: true }], deleted: "删除线", link: "https://example.com/docs",
    unsafeLink: "", scriptCount: 0, escapedHtml: true, markdownCount: 1 })
  await evaluate("document.querySelector('.assistant-entry[data-turn] > .message-actions .message-copy-button').click()")
  await until(() => evaluate(`window.copiedMessages.at(-1) === ${JSON.stringify(finalMarkdown)}`))
  await evaluate("document.querySelector('.user-message .message-copy-button').click()")
  await until(() => evaluate("window.copiedMessages.at(-1) === 'Markdown 渲染验证\\n保留第二段与换行'"))
  await evaluate(`document.querySelector('.turn-process > summary').click(); document.querySelector('.turn-process details > summary').click()`)
  await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
  assert.equal(await evaluate("document.querySelector('.message-jump-rail')"), null, "仅 1 条用户消息时不显示右侧快速跳转条")
  assert.deepEqual(await evaluate(`({
    codeWhitespace: getComputedStyle(document.querySelector('.final-answer pre')).whiteSpace,
    codeScrolls: document.querySelector('.final-answer pre').scrollWidth > document.querySelector('.final-answer pre').clientWidth,
    pageFits: document.querySelector('.chat-scroll').scrollWidth <= document.querySelector('.chat-scroll').clientWidth,
    thinking: document.querySelector('.turn-process .process-content code')?.textContent })`),
    { codeWhitespace: "pre", codeScrolls: true, pageFits: true, thinking: thinkingMarkdown })
  await writeFile(join(process.cwd(), "dist/electron-markdown-preview.png"), (await window.webContents.capturePage()).toPNG())

  const jumpSession = "message-jump-rail-session"
  const longParagraph = (label) => Array.from({ length: 14 }, (_, i) => `${label} 第 ${i + 1} 段正文内容，用于拉开滚动容器高度以便验证快速跳转。`).join("\n\n")
  const jumpEvents = [
    { type: "turn/start", turn: 1, model },
    { type: "user/message", turn: 1, message: { id: "jump-u1", role: "user", content: [{ type: "text", text: "第一条用户消息：了解项目结构" }] } },
    { type: "assistant/block_end", turn: 1, step: 1, blockId: "j1", index: 0, block: { type: "text", text: "**Minou** 是一个本地运行的 Coding Agent 应用。\n\n" + longParagraph("首轮回答") } },
    { type: "assistant/message", turn: 1, step: 1, model, message: { id: "jump-a1", role: "assistant" } },
    { type: "turn/end", turn: 1, reason: "completed" },
    { type: "turn/start", turn: 2, model },
    { type: "user/message", turn: 2, message: { id: "jump-u2", role: "user", content: [{ type: "text", text: "第二条用户消息：中途停止" }] } },
    { type: "assistant/block_end", turn: 2, step: 1, blockId: "j2", index: 0, block: { type: "text", text: "中断前的半截输出" } },
    { type: "assistant/message", turn: 2, step: 1, model, message: { id: "jump-a2", role: "assistant" } },
    { type: "turn/end", turn: 2, reason: "stopped" },
    { type: "turn/start", turn: 3, model },
    { type: "user/message", turn: 3, origin: "team_issue", message: { id: "jump-u3", role: "user", content: [{ type: "text", text: "第三条消息：团队协作通知" }] } },
    { type: "assistant/block_end", turn: 3, step: 1, blockId: "j3", index: 0, block: { type: "text", text: "协作任务已处理完成。\n\n" + longParagraph("第三轮回答") } },
    { type: "assistant/message", turn: 3, step: 1, model, message: { id: "jump-a3", role: "assistant" } },
    { type: "turn/end", turn: 3, reason: "completed" },
    { type: "turn/start", turn: 4, model },
    { type: "user/message", turn: 4, message: { id: "jump-u4", role: "user", content: [{ type: "text", text: "第四条用户消息：尚在运行中" }] } },
    { type: "assistant/block_end", turn: 4, step: 1, blockId: "j4", index: 0, block: { type: "text", text: "运行中的临时正文" } },
  ].map((item, index) => ({ ...item, eventId: `${jumpSession}-${index + 1}`, sessionId: jumpSession, seq: index + 1, createdAt: "2026-10-08T00:00:00.000Z" }))
  historyFixtures.set(jumpSession, {
    projectId: "default", sessionId: jumpSession, kind: "ordinary", events: jumpEvents, streamEvents: [], latestSeq: jumpEvents.length,
    summary: { sessionId: jumpSession, name: "快速跳转验证", updatedAt: "2026-10-08T00:00:00.000Z" },
    control: { revision: 1, throughSeq: jumpEvents.length, currentModel: model, sandboxMode: "sandbox-full-access", phase: "running", currentTurn: 4, pendingMessages: [], discardedMessages: [] },
  })
  window.setContentSize(1200, 800)
  await until(() => evaluate("innerWidth === 1200"))
  await evaluate("location.hash = " + JSON.stringify(route.replace(originalSession, jumpSession)))
  await until(() => evaluate("document.querySelectorAll('.message-jump-tick').length === 4"))
  await until(() => evaluate("document.querySelector('.chat-scroll').scrollHeight > document.querySelector('.chat-scroll').clientHeight + 200"))
  assert.equal(await evaluate("document.querySelector('.chat-scroll').scrollWidth <= document.querySelector('.chat-scroll').clientWidth"), true, "快速跳转条不导致滚动区横向溢出")
  /** 滚到底部验证最后一条消息高亮，再通过点击首条刻度验证跳回顶部。 */
  await evaluate("const s = document.querySelector('.chat-scroll'); s.scrollTop = s.scrollHeight")
  await until(() => evaluate("document.querySelector('.message-jump-tick[data-active=\"true\"]')?.dataset.jumpEventId === 'message-jump-rail-session-17'"))

  /** 悬浮首条刻度：通过真实鼠标移动验证波浪渐进宽度与预览卡片内容（含 Markdown 去标记后的 finalAnswer）。 */
  const moveToTick = async (index) => {
    const point = await evaluate(`(() => { const rect = document.querySelectorAll('.message-jump-tick')[${index}].getBoundingClientRect(); return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) } })()`)
    window.webContents.sendInputEvent({ type: "mouseMove", ...point })
  }
  await moveToTick(0)
  await until(() => evaluate("document.querySelector('.message-jump-preview')?.dataset.previewEventId === 'message-jump-rail-session-2'"))
  const firstHover = await evaluate(`(() => {
    const widths = [...document.querySelectorAll('.message-jump-bar')].map(node => parseFloat(node.style.getPropertyValue('--tick-width')))
    return {
      widths,
      user: document.querySelector('.message-jump-preview-user')?.textContent,
      answer: document.querySelector('.message-jump-preview-answer')?.textContent,
    }
  })()`)
  assert.equal(firstHover.user, "第一条用户消息：了解项目结构")
  assert.match(firstHover.answer, /^Minou 是一个本地运行的 Coding Agent 应用。/)
  assert.ok(firstHover.widths[0] > firstHover.widths[1] && firstHover.widths[1] > firstHover.widths[2] && firstHover.widths[2] > firstHover.widths[3], "悬浮时波浪刻度按距离递减: " + JSON.stringify(firstHover.widths))
  await copyScreenshot("message-jump-rail-light")

  /** 悬浮中断轮次和运行中轮次：仅显示用户消息，不显示 finalAnswer。 */
  await moveToTick(1)
  await until(() => evaluate("document.querySelector('.message-jump-preview')?.dataset.previewEventId === 'message-jump-rail-session-7'"))
  assert.equal(await evaluate("document.querySelector('.message-jump-preview-user')?.textContent"), "第二条用户消息：中途停止")
  assert.equal(await evaluate("document.querySelector('.message-jump-preview-answer')"), null, "stopped 轮次不显示回答预览")

  await moveToTick(3)
  await until(() => evaluate("document.querySelector('.message-jump-preview')?.dataset.previewEventId === 'message-jump-rail-session-17'"))
  assert.equal(await evaluate("document.querySelector('.message-jump-preview-answer')"), null, "未完成轮次不显示回答预览")

  /** 点击首条刻度：跳转到第一条用户消息并更新高亮与回到底部入口。 */
  await evaluate("document.querySelectorAll('.message-jump-tick')[0].click()")
  await until(() => evaluate("document.querySelector('.chat-scroll').scrollTop < 60 && document.querySelector('.message-jump-tick[data-active=\"true\"]')?.dataset.jumpEventId === 'message-jump-rail-session-2'"))
  assert.equal(await evaluate("Boolean(document.querySelector('.scroll-to-bottom'))"), true, "向上跳转后暂停底部跟随并显示回到底部按钮")

  /** 移出索引条关闭预览，键盘方向键与 Escape 可用。 */
  window.webContents.sendInputEvent({ type: "mouseMove", x: 100, y: 100 })
  await until(() => evaluate("document.querySelector('.message-jump-preview') === null"))
  window.webContents.focus()
  await evaluate("document.querySelectorAll('.message-jump-tick')[0].focus()")
  await until(() => evaluate("document.querySelector('.message-jump-preview')?.dataset.previewEventId === 'message-jump-rail-session-2'"))
  await evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))")
  await until(() => evaluate("document.querySelector('.message-jump-preview')?.dataset.previewEventId === 'message-jump-rail-session-7'"))
  await evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
  await until(() => evaluate("document.querySelector('.message-jump-preview') === null"))

  /** 深色主题截图与窄窗自动隐藏验证。 */
  await evaluate("document.querySelector('[aria-label=\"切换深色外观\"]')?.click()")
  await until(() => evaluate("document.documentElement.dataset.theme === 'dark'"))
  await moveToTick(2)
  await until(() => evaluate("document.querySelector('.message-jump-preview')?.dataset.previewEventId === 'message-jump-rail-session-12'"))
  await copyScreenshot("message-jump-rail-dark")
  window.webContents.sendInputEvent({ type: "mouseMove", x: 100, y: 100 })
  await until(() => evaluate("document.querySelector('.message-jump-preview') === null"))
  window.setContentSize(640, 760)
  await until(() => evaluate("innerWidth === 640 && getComputedStyle(document.querySelector('.message-jump-rail')).display === 'none'"))
  window.setContentSize(1200, 800)
  await until(() => evaluate("innerWidth === 1200 && getComputedStyle(document.querySelector('.message-jump-rail')).display !== 'none'"))
  await evaluate("document.querySelector('[aria-label=\"切换浅色外观\"]')?.click()")
  await until(() => evaluate("document.documentElement.dataset.theme === 'light'"))
  console.log("快速跳转索引条：显示阈值、波浪悬浮、预览内容、点击跳转、键盘导航与窄窗隐藏通过")
  await evaluate("location.hash = " + JSON.stringify(route))
  await until(() => evaluate(`document.querySelectorAll('.turn-process').length === 3`))
  assert.equal(historyQueries, beforeReturn, "终态展示夹具与返回已有对话均应命中缓存")
  assert.equal(await evaluate(`Boolean(window.minou.onSessionUpdate) && typeof require === 'undefined'`), true)
  await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
  const screenshotPath = join(process.cwd(), "dist/electron-session-preview.png")
  await writeFile(screenshotPath, (await window.webContents.capturePage()).toPNG())
  await evaluate("document.querySelector('.chat-scroll').scrollTop = document.querySelector('.chat-scroll').scrollHeight; document.activeElement.blur()")
  const finalUserPoint = await evaluate("(() => { const rect = document.querySelectorAll('.user-bubble').item(2).getBoundingClientRect(); return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) } })()")
  window.webContents.sendInputEvent({ type: "mouseMove", ...finalUserPoint })
  await until(() => evaluate("getComputedStyle(document.querySelectorAll('.user-message-actions').item(2)).opacity === '1'"))
  await copyScreenshot("electron-message-copy-light")
  await evaluate("document.querySelector('.chat-footer .composer-editor').focus()")
  await copyScreenshot("electron-composer-selectors-focus-light")
  await evaluate("document.querySelector('[aria-label=\"切换深色外观\"]').click()")
  await until(() => evaluate("document.documentElement.dataset.theme === 'dark'"))
  await copyScreenshot("electron-message-copy-dark")
  await evaluate("document.activeElement.blur()")
  const restingDarkSelectors = await evaluate(sessionSelectorAppearance)
  await evaluate("document.querySelector('.chat-footer .composer-editor').focus()")
  await copyScreenshot("electron-composer-selectors-focus-dark")
  assert.deepEqual(await evaluate(sessionSelectorAppearance), restingDarkSelectors, "深色输入框聚焦也不改变权限与模型外观")
  window.setContentSize(640, 760)
  await until(() => evaluate("innerWidth === 640"))
  window.webContents.debugger.attach("1.3")
  try {
    await window.webContents.debugger.sendCommand("Emulation.setTouchEmulationEnabled", { enabled: true })
    await until(() => evaluate("matchMedia('(pointer: coarse)').matches && [...document.querySelectorAll('.user-message-actions')].every(node => getComputedStyle(node).opacity === '1')"))
    await until(() => evaluate("[...document.querySelectorAll('.chat-detail > summary')].every(node => getComputedStyle(node, '::after').opacity === '1')"))
    assert.equal(await evaluate("document.querySelector('.chat-scroll').scrollWidth <= document.querySelector('.chat-scroll').clientWidth"), true, "窄窗口复制操作不造成横向溢出")
    assert.equal(await evaluate("getComputedStyle(document.querySelector('.chat-permission-select > svg')).display !== 'none'"), true, "窄窗口权限图标与文字一起保留")
    await copyScreenshot("electron-message-copy-touch")
  } finally {
    await window.webContents.debugger.sendCommand("Emulation.setTouchEmulationEnabled", { enabled: false })
    window.webContents.debugger.detach()
  }
  providerSupportsReasoning = false
  await new Promise(resolve => { window.webContents.once('did-finish-load', resolve); window.webContents.reload() })
  await until(() => evaluate("Boolean(document.querySelector('.chat-page .model-trigger:not(:disabled)'))"))
  assert.equal(await evaluate("Boolean(document.querySelector('.composer-model-reasoning'))"), false, '会话隐藏非思考模型等级')
  await evaluate("document.querySelector('.model-trigger').click()")
  await until(() => evaluate("Boolean(document.querySelector('.composer-model-panel:popover-open'))"))
  assert.equal(await evaluate("Boolean(document.querySelector('[aria-label=设置推理等级]'))"), false)
  assert.equal(await evaluate("Boolean(document.querySelector('.model-menu')) && !document.querySelector('.model-menu [aria-haspopup]')"), true)
  await verifyComposerFiles(paths)
  assert.deepEqual(failures, [])
  assert.deepEqual(rendererErrors, [])
  console.log("electron-session.test.cjs: 每 Turn 单一助手标题、多步骤与审批继续运行无 AI 复制入口、仅最终回答复制、停止/失败/无正文、Markdown、用户复制反馈与重试、触屏常显、浅深色、窄窗口、新建、Queue、折叠交互、路由缓存与草稿验证通过；历史查询 " + historyQueries + " 次")
}

/** 验证真实编辑器、文件授权、发送给模型的文本与重载后的预览。
 * @param paths 隔离夹具的数据路径。
 */
async function verifyComposerFiles(paths) {
  const projectId = "d782d218-4419-49b4-ab76-96322ef8f08c"
  const root = join(profile, "引用目录")
  await mkdir(root)
  await mkdir(join(paths.rootDir, "sessions", projectId), { recursive: true })
  await writeFile(join(root, "main.ts"), "export const fixture = true\n")
  await writeFile(join(root, "config.json"), '{"composer":true}')
  insertProjectWorkspace(paths.workspaceDatabasePath, {
    version: 1, id: projectId, name: "文件引用测试", updatedAt: new Date().toISOString(), directories: [root], sessions: [],
  })
  await new Promise((resolve) => { window.webContents.once("did-finish-load", resolve); window.webContents.reload() })
  await evaluate(`location.hash = '#/projects/${projectId}/new-chat'`)
  await until(() => evaluate("document.querySelector('.composer-editor[aria-label=任务描述]') && document.body.innerText.includes('文件引用测试')"))
  window.setContentSize(1200, 800)
  await until(() => evaluate("innerWidth === 1200"))
  await evaluate("document.querySelector('[aria-label=\"切换浅色外观\"]')?.click()")
  const editor = "document.querySelector('.composer-editor')"
  const key = (name, options = {}) => evaluate(`${editor}.dispatchEvent(new KeyboardEvent('keydown', ${JSON.stringify({ key: name, bubbles: true, cancelable: true, ...options })}))`)
  const append = (text) => evaluate(`document.execCommand('insertText', false, ${JSON.stringify(text)})`)
  const count = () => evaluate("document.querySelectorAll('.composer-editor .file-reference-chip').length")
  const result = (name) => evaluate(`document.querySelector('[role=option][aria-selected=true] strong')?.textContent === ${JSON.stringify(name)}`)
  const previewContains = (text) => evaluate(`document.querySelector('.chat-browser-explorer-page:not([hidden]) diffs-container')?.shadowRoot?.querySelector('[data-code]')?.textContent.includes(${JSON.stringify(text)})`)

  await type("任务描述", "@")
  await until(() => evaluate("document.querySelectorAll('.composer-file-menu [role=option]').length === 2"))
  const selected = await evaluate("document.querySelector('.composer-file-menu [aria-selected=true]').id")
  await key("ArrowDown")
  await until(() => evaluate(`document.querySelector('.composer-file-menu [aria-selected=true]')?.id !== ${JSON.stringify(selected)}`))
  await key("Escape")
  await until(() => evaluate("!document.querySelector('.composer-file-menu')"))
  await type("任务描述", "检查 @main")
  try { await until(() => result("main.ts")) }
  catch (error) {
    const editorState = await evaluate(`({ html: ${editor}.innerHTML, focused: document.activeElement === ${editor}, selection: window.getSelection().anchorOffset, menu: document.querySelector('.composer-file-menu')?.innerText })`)
    const files = await evaluate(`window.minouBrowser.searchProjectFiles(${JSON.stringify(projectId)}, 'main')`).catch(String)
    throw new Error(JSON.stringify({ editorState, files }), { cause: error })
  }
  await copyScreenshot("composer-files-menu-light")
  await key("Enter", { isComposing: true })
  assert.equal(await count(), 0, "输入法确认键不选文件也不发送")
  assert.equal(await result("main.ts"), true, "组合输入确认保持当前菜单")
  await key("Enter")
  await until(async () => (await count()) === 1)
  await append("和 @config")
  await until(() => result("config.json"))
  await evaluate("document.querySelector('[role=option][aria-selected=true]').click()")
  await until(async () => (await count()) === 2)
  await new Promise((resolve) => setTimeout(resolve, 550))
  await evaluate(`(() => {
    const instance = ${editor}.editor
    instance.state.doc.descendants((node, pos) => {
      if (node.type.name === 'fileReference' && node.attrs.name === 'config.json') instance.commands.setNodeSelection(pos)
    })
  })()`)
  await key("Backspace")
  await until(async () => (await count()) === 1)
  await key("z", { ctrlKey: true })
  await until(async () => (await count()) === 2)
  await key("y", { ctrlKey: true })
  await until(async () => (await count()) === 1)
  await key("z", { ctrlKey: true })
  await until(async () => (await count()) === 2)

  const copied = await evaluate(`(() => {
    const editor = ${editor}; window.getSelection().selectAllChildren(editor)
    return new Promise(resolve => requestAnimationFrame(() => {
      const data = new DataTransfer()
      editor.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }))
      resolve({ html: data.getData('text/html'), text: data.getData('text/plain') })
    }))
  })()`)
  const mainPath = await realpath(join(root, "main.ts"))
  const configPath = await realpath(join(root, "config.json"))
  assert.equal(copied.text, `检查 ${mainPath} 和 ${configPath} `)
  assert.match(copied.html, /data-file-reference/)
  await evaluate(`(() => {
    const data = new DataTransfer(); data.setData('text/html', ${JSON.stringify(copied.html)})
    const editor = ${editor}; editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    window.getSelection().collapseToEnd()
  })()`)
  await until(async () => (await count()) === 2)
  await key("Enter", { shiftKey: true })
  await append("普通文本 dev@example.test 和 @literal。"); await key("Escape")
  await copyScreenshot("composer-file-chips-light")
  await evaluate("document.querySelector('.composer-editor [aria-label=\"预览 main.ts\"]').click()")
  await until(() => previewContains("export const fixture = true"))
  await evaluate("document.querySelector('.composer-editor [aria-label=\"预览 main.ts\"]').click()")
  assert.equal(await evaluate("document.querySelectorAll('.chat-browser-tab').length"), 1)
  await evaluate("document.querySelector('[aria-label=\"关闭 main.ts\"]').click()")
  await until(() => evaluate("!document.querySelector('.new-chat-composer .send-button').disabled"))
  await evaluate("document.querySelector('.new-chat-composer .send-button').click()")
  await until(() => evaluate("document.querySelectorAll('.user-bubble .file-reference-chip').length === 2"))
  const expected = `检查 ${mainPath} 和 ${configPath} \n普通文本 dev@example.test 和 @literal。`
  const stored = await evaluate(`window.minou.getSessionData(${JSON.stringify(projectId)}, document.querySelector('.chat-page').dataset.sessionId)`)
  const message = stored.events.find((event) => event.type === "user/message").message
  assert.equal(message.content[0].text, expected)
  assert.deepEqual(message.fileReferences.map(({ absolutePath, offset }) => [absolutePath, offset]),
    [[mainPath, expected.indexOf(mainPath)], [configPath, expected.indexOf(configPath)]])
  await until(() => modelUserInputs.some((event) => event.content[0].text === expected))
  assert.deepEqual(Object.keys(modelUserInputs.find((event) => event.content[0].text === expected)).sort(), ["content", "seq", "type"])

  await new Promise((resolve) => { window.webContents.once("did-finish-load", resolve); window.webContents.reload() })
  await until(() => evaluate("document.querySelectorAll('.user-bubble .file-reference-chip').length === 2"))
  window.setContentSize(640, 760)
  await until(() => evaluate("innerWidth === 640"))
  await evaluate("document.querySelector('[aria-label=\"切换深色外观\"]')?.click()")
  await until(() => evaluate("document.documentElement.dataset.theme === 'dark'"))
  await copyScreenshot("composer-file-history-dark-narrow")
  await evaluate("document.querySelector('.user-bubble [aria-label=\"预览 config.json\"]').click()")
  await until(() => previewContains('"composer":true'))
  await evaluate("document.querySelector('.chat-browser-chat-tab').click()")
  await evaluate("document.querySelector('.user-bubble [aria-label=\"预览 config.json\"]').click()")
  await until(() => previewContains('"composer":true'))
  assert.equal(await evaluate("document.querySelectorAll('.chat-browser-tab').length"), 1, "窄窗口内再次打开同一文件仍复用标签")
  await copyScreenshot("composer-file-preview-dark-narrow")
  console.log("Composer 文件引用：菜单导航、键盘与点击插入、IME 守卫、原子删除与撤销重做、复制粘贴、纯文本发送、落盘恢复和标签复用通过")
}
void main().catch((error) => { console.error(error); failed = true }).finally(async () => {
  try {
    if (window && !window.isDestroyed()) window.destroy()
    if (profile) {
      assert.ok(resolve(profile).startsWith(resolve(tmpdir()) + sep))
      await rm(profile, { recursive: true, force: true, maxRetries: 0 })
    }
  } catch (error) {
    if (process.platform === "win32" && ["EBUSY", "EPERM"].includes(error.code)) console.warn("Chromium 临时目录仍占用，Electron 退出后可清理：" + profile)
    else { failed = true; console.error(error) }
  } finally { app.exit(failed ? 1 : 0) }
})
