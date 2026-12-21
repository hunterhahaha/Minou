/** 真实 Electron、preload 与 Runtime 的审批浮窗验证；使用离线工具和隔离临时数据。 */
const assert = require("node:assert/strict")
const { mkdtemp, readFile, rm, unlink, writeFile } = require("node:fs/promises")
const { createServer } = require("node:http")
const { tmpdir } = require("node:os")
const { join, resolve, sep } = require("node:path")
const { app, BrowserWindow, ipcMain } = require("electron")
const { initializeConfigFiles } = require("../../dist/src/main/config-files.js")
const { registerWindowIpcHandlers } = require("../../dist/src/main/window-ipc.js")
const { registerSessionIpcHandlers } = require("../../dist/src/main/session-ipc.js")
const { registerStartupDataIpcHandlers } = require("../../dist/src/main/startup-data-ipc.js")
const { registerProjectIpcHandlers } = require("../../dist/src/main/project-ipc.js")
const { SessionRuntimeGlobal } = require("../../dist/src/main/session-runtime-global.js")
const { ToolRegistry, RenderRegistry } = require("../../dist/runtime/tools/src/index.js")
const { SessionRuntime } = require("../../dist/runtime/agent/src/session-runtime.js")
const { PROJECT_COMMAND_PERMISSIONS_UPDATED, SESSION_IPC_CHANNELS: channels, STARTUP_DATA_IPC_CHANNELS } = require("../../dist/src/preload/session-api.js")
const model = { providerId: "approval-provider", protocol: "responses", modelId: "approval-model", name: "离线审批模型", reasoningLevel: "medium" }
let window, profile, failed = false, toolCount = 2, failDecision = false, decisionCalls = 0
let processTools, mcpServer, mcpNames
let mcpCalls = 0
let autoReviews = 0
let holdUpdates = false
const heldUpdates = []
const failures = [], rendererErrors = []
app.on("window-all-closed", () => {})
/** @param predicate 页面观察条件。 @returns 条件在十秒内满足。 @throws Error 当观察超时。 */
async function until(predicate) {
  const deadline = Date.now() + 10000
  while (!(await predicate())) {
    if (Date.now() > deadline) {
      const state = window && !window.isDestroyed() ? await evaluate("document.querySelector('main')?.innerText") : ""
      throw new Error(`审批浮窗验证等待超时：${state ?? ""}\n${failures.map(String).join("\n")}\n${rendererErrors.join("\n")}`)
    }
    await new Promise(done => setTimeout(done, 20))
  }
}
/** @param script Renderer 主世界脚本。 @returns 实际页面执行结果。 */
const evaluate = script => window.webContents.executeJavaScript(script)
/** @param label 输入框名称。 @param text 当前输入。 @returns React 输入更新完成。 */
async function type(label, text) {
  await evaluate(`(() => { const node = document.querySelector('.composer-editor[aria-label=' + ${JSON.stringify(JSON.stringify(label))} + ']');
    node.focus()
    window.getSelection().selectAllChildren(node)
    document.execCommand('insertText', false, ${JSON.stringify(text)}) })()`)
}
/** @param name 输出截图名。 @returns 当前动画与布局稳定后的窗口截图已写入 dist。 */
async function screenshot(name) {
  await evaluate("document.getAnimations().forEach(animation => { if (animation.effect?.getComputedTiming().endTime !== Infinity) animation.finish() })")
  await evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))")
  await new Promise(done => setTimeout(done, 100))
  await writeFile(join(process.cwd(), "dist", name + ".png"), (await window.webContents.capturePage()).toPNG())
}
/** @returns 新对话已经到达真实 Runtime 的审批等待点。 */
async function startApproval(waitForApproval = true) {
  await until(() => evaluate("Boolean(document.querySelector('.new-chat'))"))
  await evaluate("document.querySelector('.new-chat').click()")
  await until(() => evaluate("Boolean(document.querySelector('[aria-label=\"任务描述\"]'))"))
  await type("任务描述", "检查工具审批")
  await until(() => evaluate("document.querySelector('[aria-label=\"发送消息\"]')?.disabled === false"))
  await evaluate("document.querySelector('[aria-label=\"发送消息\"]').click()")
  if (waitForApproval) await until(() => evaluate("Boolean(document.querySelector('.approval-popover')) && !document.querySelector('.approval-actions .settings-primary-button').disabled"))
}

/** @returns 本机 MCP 夹具地址，供真实 Runtime 发现和调用工具。 */
async function startMcpServer() {
  mcpServer = createServer((request, response) => {
    void (async () => {
      if (request.method !== "POST") { response.writeHead(405).end(); return }
      const chunks = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const message = JSON.parse(Buffer.concat(chunks).toString())
      if (message.id === undefined) { response.writeHead(202).end(); return }
      let result
      if (message.method === "initialize") {
        result = { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} },
          serverInfo: { name: "approval-fixture", version: "1" } }
      } else if (message.method === "tools/list") {
        result = { tools: ["sample", "sibling"].map(name => ({
          name, description: "Approval fixture", inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
        })) }
      } else if (message.method === "tools/call") {
        mcpCalls++
        result = { content: [{ type: "text", text: "MCP fixture called" }] }
      }
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }))
    })().catch(() => { if (!response.headersSent) response.writeHead(500); response.end() })
  })
  await new Promise((resolve) => mcpServer.listen(0, "127.0.0.1", resolve))
  return `http://127.0.0.1:${mcpServer.address().port}/mcp`
}
/** @returns 浮窗保持在输入框上方，内容和操作均没有溢出。 */
async function fits() {
  await evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))")
  const bounds = await evaluate(`(() => {
    const box = node => { const r = node.getBoundingClientRect(); return { top: r.top, right: r.right, bottom: r.bottom, left: r.left } }
    const dialog = document.querySelector('.approval-popover')
    return { dialog: box(dialog), composer: box(document.querySelector('.composer-anchor')), page: box(document.querySelector('.chat-page')),
      actions: box(document.querySelector('.approval-actions')), fits: dialog.scrollWidth <= dialog.clientWidth }
  })()`)
  assert.ok(bounds.dialog.bottom <= bounds.composer.top - 7, JSON.stringify(bounds))
  assert.ok(bounds.dialog.top >= bounds.page.top - 1 && bounds.actions.bottom <= bounds.dialog.bottom, JSON.stringify(bounds))
  assert.ok(bounds.dialog.left >= bounds.composer.left - 1 && bounds.dialog.right <= bounds.composer.right + 1 && bounds.fits, JSON.stringify(bounds))
}
/** @returns 审批浮窗、结果记录、重试、停止和对话恢复验证完成。 */
async function main() {
  profile = await mkdtemp(join(tmpdir(), "minou-approval-electron-"))
  app.setPath("userData", join(profile, "electron"))
  const paths = await initializeConfigFiles(profile)
  const permissionFile = join(paths.rootDir, "sessions", "default", "permissions.json")
  const pristine = await readFile(permissionFile, "utf8")
  processTools = new SessionRuntimeGlobal(paths, new ToolRegistry(), new RenderRegistry(), null)
  const permissionStore = processTools.commandPermissions
  const locations = []
  await app.whenReady()
  registerWindowIpcHandlers(ipcMain, BrowserWindow)
  const global = {
    commandPermissions: permissionStore,
    resolveProjectContext: () => ({ workspaceInfo: "offline", resolveCurrentBaseline: async () => ({
      agentsmd: { path: join(profile, "AGENTS.md"), hash: "test", content: "offline test" },
      memorymd: { path: join(profile, "MEMORY.md"), hash: "memory-test", content: "" },
      skills: { content: "", entries: [], descriptions: {} }, mcp: [],
    }) }),
    estimateSkillTokens: () => 0, listToolDefinitions: () => [], interruptTerminals: () => [], disposeProcessTools: async () => {},
    createTurnModelAdapter: async () => {
      let requests = 0
      const count = toolCount
      return {  contextWindow: 256000, maxOutputTokens: 32000, stream: async function* (_request, _signal, options) {
        if (options?.retry === false) {
          const approved = ++autoReviews === 1
          yield { type: "block_start", index: 0, blockType: "text" }
          yield { type: "block_end", index: 0, block: { type: "text", text: JSON.stringify({ riskLevel: "medium", approved }) } }
          yield { type: "stream_end", completion: "finished" }
          return
        }
        if (options?.timeoutMs !== undefined) return
        if (count === 4 && ++requests <= 2) {
          const call = requests === 1
            ? { name: "tool_search", arguments: { query: "local-ui" } }
            : { name: mcpNames[0], arguments: { value: "MCP 参数\n".repeat(28) } }
          yield { type: "block_start", index: 0, blockType: "tool_call" }
          yield { type: "block_end", index: 0, block: { type: "tool_call", toolCallId: "mcp-" + requests, ...call } }
          yield { type: "stream_end", completion: "tool_calls" }
        } else if (count !== 4 && ++requests === 1) {
          const longPath = join(profile, "长参数与路径".repeat(40))
          const call = count === 2
            ? { name: "request_permissions", arguments: { path: { read: [longPath], write: [] }, network: true } }
            : { name: "shell", arguments: { command: count === 3 ? "pwd && git push origin main" : "检查 " + "长参数与路径/".repeat(40) } }
          yield { type: "block_start", index: 0, blockType: "tool_call" }
          yield { type: "block_end", index: 0, block: { type: "tool_call", toolCallId: "offline-0", ...call } }
          yield { type: "stream_end", completion: "tool_calls" }
        } else {
          yield { type: "block_start", index: 0, blockType: "text" }
          yield { type: "block_end", index: 0, block: { type: "text", text: "审批后的最终回答" } }
          yield { type: "stream_end", completion: "finished" }
        }
      } }
    },
    executeTool: async (name, args, context) => {
      if (name === "tool_search" || name.startsWith("mcp__")) return processTools.executeTool(name, args, context)
      const execution = { ...context, validatedArguments: args }
      if (name === "request_permissions") {
        await context.toolPermissions.approve(name, "persistent", { type: "read", path: args.path.read[0] }, execution)
        await context.toolPermissions.approve(name, "persistent", { type: "network" }, execution)
        return { status: "success", content: [{ type: "text", text: "逐项审批完成" }] }
      }
      const longPattern = "$paths = @(" + "'C:\\Program Files\\Git\\cmd\\git.exe',".repeat(12) + "); Get-Command git"
      const decision = args.command.startsWith("pwd &&")
        ? await context.processRuntime.requestApproval(name, "待批准 git push", execution, {
          command: args.command, shell: "bash", executionScope: "sandbox", autoAllowedCount: 1, degradedToFullCommand: false,
          candidates: [
            { shell: "bash", matchType: "prefix", pattern: "git push", entry: "Bash(git push)" },
            { shell: "bash", matchType: "exact", pattern: longPattern, entry: `Bash(${longPattern})` },
          ],
        })
        : await context.toolPermissions.approve(name, "temporary", { command: args.command }, execution)
      return decision === "approved" || decision === "approved_and_persist" ? { status: "success", content: [{ type: "text", text: "离线工具完成" }] }
        : { status: "error", content: [{ type: "text", text: decision }], error: { source: "tool", code: decision, message: decision } }
    },
  }
  const port = { handle(channel, listener) {
    ipcMain.handle(channel, (event, ...args) => {
      if (channel === channels.decideSessionApproval) {
        decisionCalls++
        if (failDecision) { failDecision = false; throw new Error("注入审批提交失败") }
      }
      return listener(event, ...args)
    })
  } }
  registerSessionIpcHandlers(port, (projectId, sessionId, onStateChanged) => new SessionRuntime({
    sessionId, projectGroupId: projectId, sessionDirectory: join(paths.rootDir, "sessions", projectId, sessionId),
    databasePath: join(paths.rootDir, "session-runtime.sqlite"), metaDatabasePath: paths.metaDatabasePath, global, systemPrompt: "offline", onStateChanged,
  }), error => failures.push(error), { sendSessionUpdateToRenderer: update => {
    if (holdUpdates) { heldUpdates.push(update); return }
    if (window && !window.isDestroyed()) window.webContents.send(channels.update, update)
  } }, paths)
  registerStartupDataIpcHandlers(port, paths)
  registerProjectIpcHandlers(port, { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    paths, permissionStore, path => locations.push(path))
  permissionStore.subscribe(status => {
    if (window && !window.isDestroyed()) window.webContents.send(PROJECT_COMMAND_PERMISSIONS_UPDATED, status)
  })
  ipcMain.removeHandler(STARTUP_DATA_IPC_CHANNELS.listProviders)
  ipcMain.handle(STARTUP_DATA_IPC_CHANNELS.listProviders, () => [{ providerId: model.providerId, name: "离线测试", type: "custom", protocol: model.protocol,
    models: [{ supportsReasoning: true, modelId: model.modelId, name: model.name, isDefault: true, contextWindow: 256000, maxOutputTokens: 32000,
      reasoningLevels: ["low", "medium", "high"], reasoningField: { path: ["reasoning", "effort"] } }] }])
  window = new BrowserWindow({ show: false, width: 1200, height: 800, minWidth: 480, minHeight: 400, webPreferences: {
    preload: join(process.cwd(), "dist/src/preload/index.js"), contextIsolation: true, nodeIntegration: false, sandbox: false, backgroundThrottling: false,
  } })
  window.webContents.on("console-message", details => { if (details.level === "error") rendererErrors.push(details.message) })
  await window.loadFile(join(process.cwd(), "dist/src/renderer/index.html"))
  await until(() => evaluate("Boolean(document.querySelector('.new-chat'))"))
  await startApproval()
  const route = await evaluate("location.hash")
  const firstId = await evaluate("document.querySelector('.approval-popover').dataset.approvalId")
  await assert.rejects(evaluate(`window.minou.decideSessionApproval('default', document.querySelector('.chat-page').dataset.sessionId, ${JSON.stringify(firstId)}, 'approved_and_persist')`), /不支持所选持久化范围/)
  decisionCalls--
  assert.equal(await evaluate("document.querySelectorAll('.chat-messages .approval-actions, .chat-messages .approval-card').length"), 0, "请求不在执行过程内渲染")
  assert.equal(await evaluate("document.querySelectorAll('.approval-popover').length"), 1)
  assert.equal(await evaluate("document.querySelector('.approval-actions [role=status]').textContent"), "对此对话持续有效")
  await screenshot("electron-approval-light")
  await fits()
  window.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" })
  window.webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" })
  assert.equal(decisionCalls, 0, "Escape 不隐式批准或拒绝")
  await type("消息内容", "保留待发送草稿")
  await evaluate("document.querySelector('.new-chat').click()")
  await until(() => evaluate("!document.querySelector('.approval-popover') && Boolean(document.querySelector('[aria-label=\"任务描述\"]'))"))
  await evaluate("location.hash = " + JSON.stringify(route))
  await until(() => evaluate("Boolean(document.querySelector('.approval-popover'))"))
  assert.equal(await evaluate("document.querySelector('[aria-label=\"消息内容\"]').textContent"), "保留待发送草稿")
  await evaluate("document.querySelector('[aria-label=\"切换深色外观\"]').click()")
  await screenshot("electron-approval-dark")
  await fits()
  await evaluate("document.querySelector('[aria-label=\"切换浅色外观\"]').click()")
  window.setContentSize(640, 540)
  await type("消息内容", Array(25).fill("较长的待发送草稿").join("\n"))
  await screenshot("electron-approval-narrow")
  await fits()
  assert.equal(await evaluate(`(() => {
    const probe = document.createElement('span'); document.body.appendChild(probe)
    const color = token => { probe.style.color = 'var(' + token + ')'; return getComputedStyle(probe).color }
    const primary = getComputedStyle(document.querySelector('.approval-actions .settings-primary-button')).backgroundColor
    const secondary = getComputedStyle(document.querySelector('.approval-actions .settings-secondary-button')).backgroundColor
    const valid = primary === color('--accent') && secondary === color('--surface-muted'); probe.remove(); return valid
  })()`), true, "审批主次按钮使用已确认的操作层级")
  await evaluate("document.querySelector('.approval-actions .settings-primary-button').click(); document.querySelector('.approval-actions .settings-primary-button')?.click()")
  await until(() => evaluate(`document.querySelector('.approval-popover')?.dataset.approvalId !== ${JSON.stringify(firstId)} && Boolean(document.querySelector('.approval-popover'))`))
  assert.equal(decisionCalls, 1, "连点只提交一次决定")
  assert.equal(await evaluate("document.querySelectorAll('.approval-popover').length"), 1, "后续审批逐个呈现")
  await evaluate("document.querySelector('.approval-actions .settings-secondary-button').click()")
  await until(() => evaluate("!document.querySelector('.approval-popover') && document.querySelector('.session-phase').textContent === '准备就绪'"))
  await evaluate("document.querySelector('.turn-process > summary').click()")
  assert.equal(await evaluate("document.querySelector('.tool-detail .tool-result-content')?.textContent"), "逐项审批完成")
  assert.equal(await evaluate("document.querySelectorAll('.tool-detail .tool-approval').length"), 0, "权限结果保留汇总，工具详情省略逐项审批说明")
  assert.equal(await evaluate("document.querySelectorAll('.turn-process .approval-actions, .turn-process .approval-popover').length"), 0)
  const data = await evaluate("window.minou.getSessionData('default', document.querySelector('.chat-page').dataset.sessionId)")
  const requests = data.events.filter(event => event.type === "approval/request")
  assert.equal(requests.length, 2)
  assert.equal(requests[0].toolCallEventId, requests[1].toolCallEventId)
  assert.deepEqual(requests.map(event => event.arguments.type), ["read", "network"])
  assert.deepEqual(data.events.filter(event => event.type === "approval/result").map(event => event.decision), ["approved", "denied"], "实际决定已经持久化")
  window.setContentSize(1200, 800)
  toolCount = 1
  await startApproval()
  failDecision = true
  await evaluate("document.querySelector('.approval-actions .settings-primary-button').click()")
  await until(() => evaluate("document.querySelector('.approval-popover [role=\"alert\"]')?.textContent.includes('注入审批提交失败') && !document.querySelector('.approval-actions .settings-primary-button').disabled"))
  await evaluate("document.querySelector('.approval-actions .settings-primary-button').click()")
  await until(() => evaluate("!document.querySelector('.approval-popover') && document.querySelector('.session-phase').textContent === '准备就绪'"))
  await startApproval()
  holdUpdates = true
  assert.deepEqual(await evaluate("window.minou.decideSessionApproval('default', document.querySelector('.chat-page').dataset.sessionId, document.querySelector('.approval-popover').dataset.approvalId, 'denied')"), { accepted: true })
  await until(() => heldUpdates.some(update => update.kind === "state" && update.control.phase === "idle"))
  await evaluate("document.querySelector('.approval-actions .settings-primary-button').click()")
  await until(() => evaluate("!document.querySelector('.approval-popover') && document.querySelector('.session-phase').textContent === '准备就绪'"))
  assert.equal(await evaluate("document.querySelector('.chat-footer > .chat-error')?.textContent"), "这项审批已结束。", "失效决定通过历史查询同步已完成结果")
  await evaluate("document.querySelector('.turn-process > summary').click()")
  assert.equal(await evaluate("document.querySelector('.tool-detail .tool-summary-status')?.textContent"), "审批已拒绝", "失效请求不会覆盖真实审批结果")
  holdUpdates = false
  for (const update of heldUpdates.splice(0)) window.webContents.send(channels.update, update)
  const callsBeforeStop = decisionCalls
  await startApproval()
  await until(() => evaluate("document.querySelector('[aria-label=\"停止\"]')?.disabled === false"))
  await evaluate("document.querySelector('[aria-label=\"停止\"]').click()")
  await until(() => evaluate("!document.querySelector('.approval-popover') && document.querySelector('.session-phase').textContent === '准备就绪'"))
  await evaluate("document.querySelector('.turn-process > summary').click()")
  assert.equal(await evaluate("document.querySelector('.tool-detail .tool-summary-status')?.textContent"), "审批已取消", "工具摘要使用配对的取消结果")
  assert.match(await evaluate("document.querySelector('.tool-detail .tool-result-content')?.textContent"), /取消|CANCELLED/i)
  assert.equal(await evaluate("document.querySelectorAll('.tool-detail .tool-approval, .tool-detail .chat-error').length"), 0, "取消状态与结果框之外省略重复说明")
  assert.equal(await evaluate("document.querySelectorAll('.approval-result').length"), 0, "已完成的审批没有独立折叠块")
  assert.equal(decisionCalls, callsBeforeStop, "停止由 Runtime 取消，前端不伪造拒绝")
  assert.equal(await evaluate("document.querySelector('.chat-footer > .chat-error')"), null, "停止流程不产生操作错误")
  await screenshot("electron-approval-result")
  await evaluate("document.querySelector('.new-chat').click()")
  await until(() => evaluate("Boolean(document.querySelector('[aria-label=\"权限\"]'))"))
  await evaluate("document.querySelector('[aria-label=\"权限\"]').click()")
  await evaluate("[...document.querySelectorAll('.permission-menu button')].find(button => button.textContent === '自动审核').click()")
  await type("任务描述", "检查自动审核")
  await until(() => evaluate("document.querySelector('[aria-label=\"发送消息\"]')?.disabled === false"))
  await evaluate("document.querySelector('[aria-label=\"发送消息\"]').click()")
  await until(() => autoReviews === 1 && evaluate("document.querySelector('.session-phase')?.textContent === '准备就绪'"))
  assert.equal(await evaluate("document.querySelector('[aria-label=\"对话权限\"]').value"), "auto")
  assert.equal(await evaluate("Boolean(document.querySelector('.approval-popover'))"), false)
  const readSession = () => evaluate("window.minou.getSessionData('default', document.querySelector('.chat-page').dataset.sessionId)")
  const approvedData = await readSession()
  assert.equal(approvedData.events.some(event => event.type.startsWith("approval/")), false)
  assert.equal(approvedData.events.find(event => event.type === "tool/result").result.status, "success")

  for (const mode of ["sandbox-full-access", "auto"]) {
    await evaluate(`(() => {
      const select = document.querySelector('[aria-label="对话权限"]')
      select.value = ${JSON.stringify(mode)}
      select.dispatchEvent(new Event("change", { bubbles: true }))
    })()`)
    await until(async () => (await readSession()).control?.sandboxMode === mode)
  }
  const reloaded = new Promise(done => window.webContents.once("did-finish-load", done))
  window.webContents.reload()
  await reloaded
  await until(() => evaluate("document.querySelector('[aria-label=\"对话权限\"]')?.value === 'auto'"))
  await type("消息内容", "复核已有会话的自动审核")
  await until(() => evaluate("document.querySelector('[aria-label=\"发送消息\"]')?.disabled === false"))
  await evaluate("document.querySelector('[aria-label=\"发送消息\"]').click()")
  await until(() => autoReviews === 2 && evaluate("document.querySelector('.session-phase')?.textContent === '准备就绪'"))
  const deniedData = await readSession()
  assert.equal(deniedData.events.some(event => event.type.startsWith("approval/")), false)
  assert.equal(deniedData.events.filter(event => event.type === "tool/result").at(-1).result.error.code, "denied")
  assert.equal(decisionCalls, callsBeforeStop)

  toolCount = 3
  await startApproval()
  const commandId = await evaluate("document.querySelector('.approval-popover').dataset.approvalId")
  assert.equal(await evaluate("document.querySelector('.approval-body pre').textContent"), "pwd && git push origin main")
  assert.equal(await evaluate("document.querySelector('.command-approval-options input').checked"), true)
  assert.match(await evaluate("document.querySelector('.approval-popover').textContent"), /1 条子命令将自动放行/)
  assert.equal(await evaluate("document.querySelectorAll('.command-approval-candidates small').length"), 0, "候选规则不显示前缀或精确标签")
  assert.equal(await evaluate("(() => { const box = document.querySelector('.command-approval-candidates'); return box.scrollHeight > box.clientHeight && box.clientHeight <= 85 })()"), true, "长候选规则在限高滑动窗口内滚动")
  const expandedHeight = await evaluate("document.querySelector('.approval-popover').getBoundingClientRect().height")
  await evaluate("document.querySelector('.approval-collapse-button').click()")
  await until(() => evaluate("document.querySelector('.approval-popover')?.dataset.collapsed === 'true'"))
  assert.equal(await evaluate("document.querySelector('.approval-collapse-button').getAttribute('aria-expanded')"), "false")
  const collapsedHeight = await evaluate("document.querySelector('.approval-popover').getBoundingClientRect().height")
  assert.ok(collapsedHeight < expandedHeight / 2, `收起后高度应显著缩小: ${collapsedHeight} vs ${expandedHeight}`)
  await evaluate("document.querySelector('.approval-collapse-button').click()")
  await until(() => evaluate("document.querySelector('.approval-popover')?.dataset.collapsed === undefined"))
  assert.equal(await evaluate("document.querySelector('.approval-collapse-button').getAttribute('aria-expanded')"), "true")
  window.setContentSize(640, 540)
  await screenshot("electron-command-approval")
  await fits()
  await evaluate(`(() => {
    const selected = document.querySelector('.command-approval-options input:checked')
    selected.focus()
    selected.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, isComposing: true }))
  })()`)
  assert.equal(await evaluate("document.querySelector('.command-approval-options input').checked"), true)
  await evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowDown', bubbles:true}))")
  assert.equal(await evaluate("[...document.querySelectorAll('.command-approval-options input')][1].checked"), true)
  await evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true}))")
  await until(() => evaluate("!document.querySelector('.approval-popover') && document.querySelector('.session-phase').textContent === '准备就绪'"))
  const commandData = await readSession()
  assert.equal(commandData.events.find(event => event.type === "approval/result").decision, "approved_and_persist")
  assert.deepEqual(await evaluate(`window.minou.decideSessionApproval('default', document.querySelector('.chat-page').dataset.sessionId, ${JSON.stringify(commandId)}, 'approved_and_persist')`), { accepted: false })
  assert.equal(await evaluate("document.activeElement.matches('.composer-editor')"), true)
  window.setContentSize(1200, 800)
  await startApproval()
  const beforeEscape = decisionCalls
  await evaluate(`(() => {
    const composer = document.querySelector('.composer-editor')
    composer.focus()
    composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })()`)
  assert.equal(decisionCalls, beforeEscape)
  await evaluate(`(() => {
    const option = document.querySelector('.command-approval-options input:checked')
    option.focus()
    option.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })()`)
  await until(() => evaluate("!document.querySelector('.approval-popover') && document.querySelector('.session-phase').textContent === '准备就绪'"))
  assert.equal((await readSession()).events.find(event => event.type === "approval/result").decision, "denied")

  await writeFile(permissionFile, "{\n  \"version\": 1,\n  broken\n}")
  const dialog = "document.querySelector('[aria-labelledby=command-permissions-title]')"
  await until(() => evaluate(`Boolean(${dialog})`))
  assert.match(await evaluate(`${dialog}.querySelector('#command-permissions-title').textContent`), /JSON 语法错误/)
  assert.match(await evaluate(`${dialog}.textContent`), /第 3 行/)
  assert.match(await evaluate(`${dialog}.querySelector('.command-permissions-detail')?.textContent ?? ''`), /\^/)
  assert.match(await evaluate(`${dialog}.textContent`), /permissions.json.bak/)
  await evaluate(`[...${dialog}.querySelectorAll('button')].find(button => button.textContent === '打开所在目录').click()`)
  await until(() => locations.length === 1)
  assert.equal(locations[0], permissionFile)
  await evaluate(`${dialog}.querySelector('[data-dialog-autofocus]').click()`)
  await until(() => evaluate(`!${dialog} && Boolean(document.querySelector('.command-permissions-warning'))`))
  await evaluate("document.querySelector('.new-chat').click()")
  await until(() => evaluate("Boolean(document.querySelector('[aria-label=\"任务描述\"]'))"))
  assert.equal(await evaluate(`Boolean(${dialog})`), false)
  await evaluate("document.querySelector('.command-permissions-warning').click()")
  await until(() => evaluate(`Boolean(${dialog})`))
  await evaluate(`[...${dialog}.querySelectorAll('button')].find(button => button.textContent === '从备份恢复').click()`)
  await until(() => evaluate(`!${dialog} && !document.querySelector('.command-permissions-warning')`))
  await writeFile(permissionFile, "[]")
  await until(() => evaluate(`Boolean(${dialog})`))
  assert.match(await evaluate(`${dialog}.querySelector('#command-permissions-title').textContent`), /格式错误/)
  assert.match(await evaluate(`${dialog}.textContent`), /根节点 必须是 JSON 对象/)
  await evaluate(`${dialog}.querySelector('[data-dialog-autofocus]').dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}))`)
  await until(() => evaluate(`!${dialog} && Boolean(document.querySelector('.command-permissions-warning'))`))
  await writeFile(permissionFile, pristine)
  await until(() => evaluate("!document.querySelector('.command-permissions-warning')"))

  await unlink(permissionFile)
  await until(() => evaluate(`Boolean(${dialog})`))
  assert.match(await evaluate(`${dialog}.querySelector('#command-permissions-title').textContent`), /权限表缺失/)
  assert.equal(await evaluate(`${dialog}.querySelector('[data-dialog-autofocus]').textContent`), "从备份恢复")
  await evaluate(`${dialog}.querySelector('[data-dialog-autofocus]').click()`)
  await until(() => evaluate(`!${dialog} && !document.querySelector('.command-permissions-warning')`))

  await unlink(permissionFile)
  await unlink(permissionFile + ".bak")
  await until(() => evaluate(`Boolean(${dialog}) && ${dialog}.querySelector('[data-dialog-autofocus]')?.textContent === '新建权限表'`))
  await evaluate(`${dialog}.querySelector('[data-dialog-autofocus]').click()`)
  await until(() => evaluate(`!${dialog} && !document.querySelector('.command-permissions-warning')`))

  await processTools.mcpManager.initialize([{ name: "local-ui", enabled: true, transport: "streamable-http", url: await startMcpServer() }])
  mcpNames = processTools.mcpManager.listTools().map(tool => tool.name)
  toolCount = 4
  await startApproval()
  assert.match(await evaluate("document.querySelector('.approval-heading').textContent"), /local-ui.*sample/)
  assert.match(await evaluate("document.querySelector('.mcp-approval-choices pre').textContent"), /MCP 参数/)
  assert.equal(await evaluate("(() => { const box = document.querySelector('.mcp-approval-choices pre'); return box.scrollHeight > box.clientHeight || box.scrollWidth > box.clientWidth })()"), true)
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.mcp-approval-choices input')].map(node => node.value)"),
    ["approved", "approved_and_persist", "approved_and_persist_server", "denied"])
  assert.match(await evaluate("document.querySelector('.mcp-approval-choices small').textContent"), /2 个工具/)
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.mcp-approval-choices .command-approval-candidates code')].map(node => node.textContent)"), ["sample", "sibling"])
  await screenshot("electron-mcp-approval")
  await fits()
  window.setContentSize(640, 540)
  await fits()
  await evaluate("document.querySelector('.approval-collapse-button').click()")
  assert.equal(await evaluate("document.querySelector('.approval-collapse-button').getAttribute('aria-expanded')"), "false")
  await evaluate("document.querySelector('.approval-collapse-button').click()")
  const choose = (key, isComposing = false) => evaluate(`(() => {
    const option = document.querySelector('.mcp-approval-choices input:checked')
    option.focus()
    option.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, isComposing: ${isComposing} }))
  })()`)
  await choose("ArrowUp", true)
  assert.equal(await evaluate("document.querySelector('.mcp-approval-choices input:checked').value"), "approved")
  await choose("ArrowUp")
  assert.equal(await evaluate("document.querySelector('.mcp-approval-choices input:checked').value"), "denied")
  await choose("ArrowUp")
  assert.equal(await evaluate("document.querySelector('.mcp-approval-choices input:checked').value"), "approved_and_persist_server")
  await choose("Enter")
  await until(() => mcpCalls === 1 && evaluate("!document.querySelector('.approval-popover') && document.querySelector('.session-phase')?.textContent === '准备就绪'"))
  assert.equal((await readSession()).events.find(event => event.type === "approval/result").decision, "approved_and_persist_server")
  const approvedMcp = JSON.parse(await readFile(permissionFile, "utf8")).mcp.approved["local-ui"]
  assert.deepEqual(Object.keys(approvedMcp), ["sample", "sibling"])
  assert.match(approvedMcp.sample, /^[0-9a-f]{64}$/)
  assert.equal(await evaluate("document.activeElement.matches('.composer-editor')"), true)

  window.setContentSize(1200, 800)
  await startApproval(false)
  await until(() => mcpCalls === 2 && evaluate("document.querySelector('.session-phase')?.textContent === '准备就绪'"))
  assert.equal((await readSession()).events.some(event => event.type === "approval/request"), false)

  await writeFile(permissionFile, "{broken MCP permissions")
  await until(() => evaluate(`Boolean(${dialog})`))
  await evaluate(`${dialog}.querySelector('[data-dialog-autofocus]').dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}))`)
  await until(() => evaluate(`!${dialog}`))
  await startApproval()
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.mcp-approval-choices input')].map(node => node.value)"), ["approved", "denied"])
  assert.match(await evaluate("document.querySelector('.mcp-approval-choices').textContent"), /权限配置不可持久化/)
  await choose("Escape")
  await until(() => evaluate("!document.querySelector('.approval-popover') && document.querySelector('.session-phase')?.textContent === '准备就绪'"))
  assert.equal((await readSession()).events.find(event => event.type === "approval/result").decision, "denied")
  assert.equal(mcpCalls, 2)
  assert.equal(await readFile(permissionFile, "utf8"), "{broken MCP permissions")
  assert.deepEqual(failures, [])
  assert.deepEqual(rendererErrors, [])
  console.log("electron-approval: Shell 审批与自动审核、MCP 四选项、快照、键盘、免审批和损坏降级通过")
}
void main().catch(error => { console.error(error); failed = true }).finally(async () => {
  try {
    await processTools?.disposeProcessTools()
    if (mcpServer) {
      mcpServer.closeAllConnections()
      await new Promise(resolve => mcpServer.close(resolve))
    }
    if (window && !window.isDestroyed()) window.destroy()
    if (profile) { assert.ok(resolve(profile).startsWith(resolve(tmpdir()) + sep)); await rm(profile, { recursive: true, force: true, maxRetries: 0 }) }
  } catch (error) {
    if (process.platform === "win32" && ["EBUSY", "EPERM"].includes(error.code)) console.warn("Chromium 临时目录仍占用，Electron 退出后可清理：" + profile)
    else { failed = true; console.error(error) }
  } finally { app.exit(failed ? 1 : 0) }
})
