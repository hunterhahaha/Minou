/** 以隐藏 Electron 窗口、真实 IPC 与离线模型验证 Team 桌面链路。 */
const assert = require("node:assert/strict")
const { mkdtemp, readFile, rm, writeFile } = require("node:fs/promises")
const { tmpdir } = require("node:os")
const { dirname, join, resolve, sep } = require("node:path")
const { readFileSync } = require("node:fs")
const { app, BrowserWindow, ipcMain } = require("electron")
const { initializeConfigFilesSnapshot } = require("../../dist/src/main/config-files.js")
const { createTrustedIpcMain } = require("../../dist/src/main/electron-windows.js")
const { startElectronApp } = require("../../dist/src/main/index.js")
const { saveModel, saveProvider } = require("../../dist/src/main/provider-store.js")
const { SessionRuntimeGlobal } = require("../../dist/src/main/session-runtime-global.js")
const { registerWindowIpcHandlers } = require("../../dist/src/main/window-ipc.js")
const { SESSION_IPC_CHANNELS, STARTUP_DATA_IPC_CHANNELS, START_TEAM_SESSION_CHANNEL, TEAM_SESSION_CHANNELS, TEAM_CONSOLE_CHANNELS } = require("../../dist/src/preload/session-api.js")
const { SessionRuntime } = require("../../dist/runtime/agent/src/session-runtime.js")
const { TeamStore, teamSessionDirectory } = require("../../dist/runtime/session/src/team-store.js")
const { ToolRegistry, RenderRegistry } = require("../../dist/runtime/tools/src/tool-registry.js")

const offlineModel = { providerId: "offline", modelId: "team-test", protocol: "responses", name: "离线模型", reasoningLevel: "medium" }
const memberName = "离线审阅"
const memberDescription = "审阅桌面团队回归"
const memberIdentityPrompt = "Electron Team 离线审阅夹具"
let window, profile
let failed = false
app.on("window-all-closed", () => {})

/** 等待由 IPC、路由或流式模型驱动的真实状态。 */
async function until(label, predicate) {
  const deadline = Date.now() + 10_000
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("等待超时：" + label)
    await new Promise((done) => setTimeout(done, 20))
  }
}

const evaluate = (code) => window.webContents.executeJavaScript(code)
const click = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`)
const clickText = (selector, text) => evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})]
  .find((node) => node.textContent.trim() === ${JSON.stringify(text)}).click()`)
/** Opens the Router console and waits for its members section. */
async function openMembers() {
  await click('.panel-header [aria-label="团队控制台"]')
  await until("控制台加载", () => evaluate("!!document.querySelector('.team-console-nav')"))
  await click('.team-console-nav [aria-label="成员"]')
}
const draftKind = (kind) => evaluate(`(() => {
  if (document.querySelector('.workspace-mode') || document.querySelector('.composer-context-mode')) return false
  const expected = ${JSON.stringify(kind)} === 'work' ? '团队对话' : '标准对话'
  const trigger = document.querySelector('.context-mode-trigger .context-trigger-label')?.textContent.trim()
  if (trigger !== expected) return false
  if (location.hash.includes('/default/new-chat') || location.hash === '' || location.hash === '#/') {
    const activeSelector = ${JSON.stringify(kind)} === 'work' ? '.new-team-chat' : '.new-chat'
    return document.querySelector(activeSelector)?.getAttribute('aria-current') === 'page'
  }
  return true
})()`)
const sessionKind = (kind) => evaluate(`(() => {
  if (!document.querySelector('.chat-page')) return false
  const hasMembers = Boolean(document.querySelector('.panel-header [aria-label="团队控制台"]'))
  return ${JSON.stringify(kind)} === 'router' ? hasMembers : !hasMembers
})()`)
const selectDefaultCreate = async (selector, kind) => {
  await click(selector)
  await until("侧栏切换至" + (kind === "work" ? "团队会话" : "普通聊天"), () => draftKind(kind))
}
const editorText = () => evaluate("document.querySelector('.composer-editor')?.textContent")

/** 输入普通文本，经过真实 Composer 的编辑事件。 */
async function type(text) {
  await evaluate(`(() => {
    const editor = document.querySelector('.composer-editor')
    editor.focus()
    getSelection().selectAllChildren(editor)
    document.execCommand('insertText', false, ${JSON.stringify(text)})
  })()`)
}

/** 发送新会话并验证真实角色和复用的消息渲染。 */
async function send(projectId, kind, checkStreaming) {
  await until("发送可用", () => evaluate("document.querySelector('.new-chat-composer .send-button')?.disabled === false"))
  await click(".new-chat-composer .send-button")
  await until("显示离线回复", () => evaluate("document.querySelector('.chat-page')?.textContent.includes('离线回复')"))
  const sessionId = await evaluate("document.querySelector('.chat-page').dataset.sessionId")
  const data = await evaluate(`window.minou.getSessionData(${JSON.stringify(projectId)}, ${JSON.stringify(sessionId)})`)
  assert.equal(data.kind, kind)
  await until("会话头部角色就绪", () => sessionKind(kind))
  await checkStreaming?.(data)
  return sessionId
}

/** 确认已移除切换器与底边线，页头位于聊天内容上方且控件互不遮挡、顶栏保持简洁。 */
async function assertCleanHeader() {
  const diagnostic = await evaluate(`(() => {
    if (document.querySelector('.workspace-mode')) return { ok: false, reason: 'workspace-mode present' }
    if (document.querySelector('.titlebar-search > span, .titlebar-search kbd')) return { ok: false, reason: 'titlebar search text present' }
    const panel = document.querySelector('.main-panel')
    const header = document.querySelector('.panel-header')
    if (!panel) return { ok: false, reason: 'missing main-panel' }
    if (!document.querySelector('.chat-page')) {
      if (header) return { ok: false, reason: 'new-chat page should not show panel-header' }
      return { ok: true }
    }
    if (!header) return { ok: false, reason: 'missing header' }
    const body = document.querySelector('.chat-browser-chat:not([hidden]) .chat-page') ||
      document.querySelector('.chat-browser-pane:not([hidden]) .chat-browser-tabs')
    if (!body || !panel.contains(header) || header.getBoundingClientRect().bottom > body.getBoundingClientRect().top + 0.5) {
      return { ok: false, reason: 'header overlaps the chat content' }
    }
    if (getComputedStyle(header).borderBottomWidth !== '0px') return { ok: false, reason: 'header border: ' + getComputedStyle(header).borderBottomWidth }
    const items = [...document.querySelectorAll('.panel-header-context, .panel-header-actions, .panel-header-actions button, .browser-toggle')]
      .map((element) => ({ element, tag: element.className || element.getAttribute('aria-label'), rect: element.getBoundingClientRect() }))
      .filter(({ rect }) => rect.width > 0 && rect.height > 0)
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        if (items[i].element.contains(items[j].element) || items[j].element.contains(items[i].element)) continue
        const a = items[i].rect, b = items[j].rect
        if (a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5) {
          return { ok: false, reason: 'overlap: ' + items[i].tag + ' vs ' + items[j].tag, a, b }
        }
      }
    }
    return { ok: true }
  })()`)
  assert.equal(diagnostic.ok, true, "页头布局异常：" + JSON.stringify(diagnostic))
}

/** 保存通过页头布局断言的窗口截图。 */
async function capture(name) {
  await assertCleanHeader()
  await evaluate("document.getAnimations().forEach(animation => { if (animation.effect?.getComputedTiming().endTime !== Infinity) animation.finish() })")
  await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
  await writeFile(join(process.cwd(), "dist", name + ".png"), (await window.webContents.capturePage()).toPNG())
}

/** 发出一次离线模型工具调用，让下一步读取实际工具结果。 */
function* toolReply(name, toolCallId, args) {
  yield { type: "block_start", index: 0, blockType: "tool_call" }
  yield { type: "block_end", index: 0, block: { type: "tool_call", name, toolCallId, arguments: args } }
  yield { type: "stream_end", completion: "tool_calls" }
}

/** 从 Router 页面走完整恢复链路，验证真实日志错误及同项目的团队隔离。 */
async function assertMemberRecovery({ projectMember, projectChat, store, databasePath, recoveryRequests }) {
  const { projectId, routerId, sessionId } = projectMember
  const recoverArgs = [projectId, routerId, sessionId]
  const openDialog = async () => {
    await openMembers()
    await until("中断成员恢复按钮", () => evaluate("!!document.querySelector('.team-member-recover')"))
    assert.deepEqual(await evaluate(`(() => {
      const row = document.querySelector('.team-member-row')
      const status = row.querySelector('[data-status]')
      return [row.querySelector('.team-member-info h3').textContent, row.querySelector('.team-member-info p').textContent,
        status.dataset.status, status.textContent, row.querySelector('.team-member-recover').getAttribute('aria-label')]
    })()`), [memberName, memberDescription, "interrupted", "异常中断", `恢复成员 ${memberName}`])
  }
  assert.equal(store.transitionStatus(projectMember, "idle", { status: "interrupted", reason: "桌面恢复夹具" }), true)
  await openDialog()
  await capture("team-member-recovery-ready")

  const originalRepair = SessionRuntime.prototype.repairSession
  let releaseRepair
  const holdRepair = new Promise((done) => { releaseRepair = done })
  let repairs = 0
  SessionRuntime.prototype.repairSession = async function () {
    if (this.sessionId === sessionId) {
      repairs++
      await holdRepair
    }
    return originalRepair.call(this)
  }
  const requestsBefore = recoveryRequests.length
  try {
    await evaluate(`(() => {
      const button = document.querySelector('.team-member-recover')
      button.focus()
      button.click()
      button.click()
    })()`)
    await until("恢复请求已进入实际 Runtime 且按钮忙碌", async () => repairs === 1 &&
      await evaluate(`(() => {
        const button = document.querySelector('.team-member-recover')
        return button.getAttribute('aria-busy') === 'true' && button.getAttribute('aria-disabled') === 'true' &&
          button.textContent === '恢复中…'
      })()`))
    await click(".team-member-recover")
    await evaluate(`window.minou.listTeamMembers(${JSON.stringify(projectId)}, ${JSON.stringify(routerId)})`)
    assert.deepEqual(recoveryRequests.slice(requestsBefore), [recoverArgs])
    assert.equal(store.status(projectMember), "interrupted")
    releaseRepair()
    await until("恢复成功后移除按钮并把焦点交给成员入口", () => evaluate(`
      document.querySelector('.team-member-row [data-status="idle"]')?.textContent === '空闲' &&
      !document.querySelector('.team-member-recover') && document.activeElement?.classList.contains('team-member-open')`))
    assert.equal(repairs, 1)
    assert.equal(store.status(projectMember), "idle")
    assert.equal(store.interruption(projectMember), undefined)
  } finally {
    releaseRepair()
    SessionRuntime.prototype.repairSession = originalRepair
  }
  await click('[aria-label="关闭 团队控制台"]')

  assert.equal(store.transitionStatus(projectMember, "idle", { status: "interrupted", reason: "日志损坏夹具" }), true)
  const logPath = join(teamSessionDirectory(join(dirname(databasePath), "sessions"), projectMember), "events.jsonl")
  const logText = await readFile(logPath, "utf8")
  try {
    assert.ok(logText.endsWith("\n"), "失败场景使用已有的真实成员历史")
    await writeFile(logPath, "{\n" + logText.slice(logText.indexOf("\n") + 1))
    await openDialog()
    await click(".team-member-recover")
    await until("恢复失败显示具体日志原因并允许重试", () => evaluate(`(() => {
      const error = document.querySelector('.team-member-row [role=alert]')?.textContent ?? ''
      return /恢复失败.*Invalid session event/.test(error) && !error.includes('Error invoking remote method') &&
        document.querySelector('.team-member-recover')?.getAttribute('aria-disabled') === 'false' &&
        document.querySelector('.team-member-row [data-status="interrupted"]')?.textContent === '异常中断'
    })()`))
    assert.equal(store.status(projectMember), "interrupted")
    const originalSize = window.getContentSize()
    window.setContentSize(480, 680)
    try {
      await until("窄窗恢复错误与操作完整可见", () => evaluate(`(() => {
        const dialog = document.querySelector('.team-console')
        const error = dialog.querySelector('[role=alert]')
        const action = dialog.querySelector('.team-member-recover')
        return innerWidth === 480 && error.scrollWidth <= error.clientWidth + 1 &&
          action.getBoundingClientRect().right < dialog.getBoundingClientRect().right
      })()`))
      await capture("team-member-recovery-error")
    } finally { window.setContentSize(...originalSize) }
    await click('[aria-label="关闭 团队控制台"]')
  } finally {
    await writeFile(logPath, logText)
  }

  const navigateToSession = async (id, kind) => {
    const hash = `#/sessions/${encodeURIComponent(projectId)}/${encodeURIComponent(id)}`
    await evaluate(`location.hash = ${JSON.stringify(hash)}`)
    await until("切到参与恢复权限检查的会话", async () => await sessionKind(kind) &&
      await evaluate(`location.hash === ${JSON.stringify(hash)} &&
        document.querySelector('.chat-page')?.dataset.sessionId === ${JSON.stringify(id)}`))
  }
  await navigateToSession(projectChat, "ordinary")
  await assert.rejects(evaluate(`window.minou.recoverTeamMember(...${JSON.stringify(recoverArgs)})`), /所属 Router 页面/)

  const { sessionId: otherRouter } = await evaluate(`window.minou.startTeamSession(${JSON.stringify(projectId)},
    ${JSON.stringify({ model: offlineModel, content: [{ type: "text", text: "同项目团队隔离验证" }] })})`)
  await navigateToSession(otherRouter, "router")
  const otherIdentity = store.identity(projectId, otherRouter)
  assert.notEqual(otherIdentity.workspaceId, projectMember.workspaceId)
  await assert.rejects(evaluate(`window.minou.recoverTeamMember(${JSON.stringify(projectId)},
    ${JSON.stringify(otherRouter)}, ${JSON.stringify(sessionId)})`), /成员不属于当前团队/)
  assert.equal(store.status(projectMember), "interrupted")
  await until("隔离场景 Router 已完成", () => store.status(otherIdentity) === "idle")
}

async function main(verifyConsole) {
  profile = await mkdtemp(join(tmpdir(), "minou-electron-team-"))
  app.setPath("userData", join(profile, "electron"))
  const { paths, config } = await initializeConfigFilesSnapshot(profile)
  saveProvider(paths.providerDatabasePath, { id: "offline", name: "离线", type: "custom", protocol: "responses" })
  saveModel(paths.providerDatabasePath, { providerId: "offline", modelId: "team-test", name: "离线模型",
    supportsReasoning: true, reasoningLevels: ["medium"], contextWindow: 128000, maxOutputTokens: 4096 })
  const failures = []
  const delivered = []
  const recoveryRequests = []
  const gatedMembers = new Map()
  let releaseRouterReply
  let indexQueries = 0
  let delayedHistory
  let memberListOverride
  const runtime = new SessionRuntimeGlobal(paths, new ToolRegistry(), new RenderRegistry())
  runtime.createTurnModelAdapter = async () => ({
    contextWindow: 128000,
    maxOutputTokens: 4096,
    async *stream(request) {
      const history = request.context.history
      const latestUser = history?.events.filter((event) => event.type === "user/message").at(-1)
      const userText = latestUser?.content[0]?.text ?? ""
      const issueText = latestUser?.content.find(({ text }) => text.startsWith("工作区 Issue 通知"))?.text
      const create = userText === "独立工作，创建成员" || userText === "项目工作，创建成员"
      const assignment = /^成员续跑 (\S+) (.+)$/.exec(userText)
      if (create || assignment) {
        assert.ok(request.tools.some(({ name }) => name === "team_member_manage"), "离线 Router 可用成员管理工具")
        assert.ok(request.tools.some(({ name }) => name === "issue_create"), "离线 Router 可用 Issue 发布工具")
        const results = history.events.filter(({ seq, type }) => seq > latestUser.seq && type === "tool/result")
        if (create) {
          const createId = "member-create-" + latestUser.seq
          const created = results.find(({ toolCallId }) => toolCallId === createId)
          if (!created) {
            yield* toolReply("team_member_manage", createId, { action: "create", name: memberName, description: memberDescription, identityPrompt: memberIdentityPrompt })
            return
          }
          assert.equal(created.isError, false, JSON.stringify(created.content))
        }
        const notifyId = "member-notify-" + latestUser.seq
        const published = results.find(({ toolCallId }) => toolCallId === notifyId)
        if (!published) {
          yield* toolReply("issue_create", notifyId, { type: "notification", title: "离线任务",
            content: assignment?.[2] ?? "离线成员任务", mentions: [assignment?.[1] ?? memberName] })
          return
        }
        assert.equal(published.isError, false, JSON.stringify(published.content))
      }
      if (issueText !== undefined) {
        assert.ok(history.system.includes(memberIdentityPrompt), "成员模型收到持久化身份提示词")
        const preview = /^预览：[ \t]*(.+)$/m.exec(issueText)
        assert.ok(preview, "离线成员场景来自 Issue 正文预览")
        const task = preview[1].trim()
        if (task !== "离线成员任务") await new Promise((done) => gatedMembers.set(task, done))
        const fragments = task === "可见成员压力" ? 600 : 200
        yield { type: "block_start", index: 0, blockType: "text" }
        for (let i = 0; i < fragments; i++) {
          if (i === 300) await new Promise((done) => gatedMembers.set(task + "后半段", done))
          if (task === "首屏交错" && (i === 50 || i === 100)) {
            await new Promise((done) => gatedMembers.set(task + i, done))
          }
          yield { type: "block_delta", index: 0, delta: { type: "text", text: i === 0 ? "**" + task + "**流" : "流" } }
        }
        yield { type: "block_end", index: 0, block: { type: "text", text: "**" + task + "**" + "流".repeat(fragments) } }
        yield { type: "stream_end", completion: "finished" }
        return
      }
      yield { type: "block_start", index: 0, blockType: "text" }
      if (userText === "独立工作，创建成员") {
        yield { type: "block_delta", index: 0, delta: { type: "text", text: "离线回复" } }
        await new Promise((done) => { releaseRouterReply = done })
      }
      yield { type: "block_end", index: 0, block: { type: "text", text: history ? "离线回复" : '{"title":"离线会话"}' } }
      yield { type: "stream_end", completion: "finished" }
    },
  })
  let rejectFirstTeamStart = true
  const consoleCalls = { snapshots: 0, events: [], subscribe: 0, unsubscribe: 0 }
  let failSnapshot = false
  let holdSnapshot
  let clampNextPage = false
  const trusted = createTrustedIpcMain(ipcMain, (event) => event.sender === window?.webContents && event.senderFrame === window.webContents.mainFrame)
  registerWindowIpcHandlers(trusted, BrowserWindow)
  let loaded
  await startElectronApp({
    app,
    ipcMain: { handle(channel, handler) {
      trusted.handle(channel, async (event, ...args) => {
        if (channel === START_TEAM_SESSION_CHANNEL && rejectFirstTeamStart) {
          rejectFirstTeamStart = false
          throw new Error("预期的首发失败")
        }
        if (channel === TEAM_CONSOLE_CHANNELS.snapshot) {
          consoleCalls.snapshots++
          if (holdSnapshot) {
            const hold = holdSnapshot
            holdSnapshot = undefined
            const result = await handler(event, ...args)
            await hold()
            return result
          }
          if (failSnapshot) {
            failSnapshot = false
            throw new Error("控制台刷新夹具错误")
          }
        }
        if (channel === TEAM_CONSOLE_CHANNELS.events) {
          consoleCalls.events.push(args[2])
          if (clampNextPage) {
            clampNextPage = false
            const result = await handler(event, ...args)
            return { ...result, totalPages: 1, totalCount: 1, events: [] }
          }
        }
        if (channel === TEAM_CONSOLE_CHANNELS.subscribe) consoleCalls.subscribe++
        if (channel === TEAM_CONSOLE_CHANNELS.unsubscribe) consoleCalls.unsubscribe++
        if (channel === TEAM_CONSOLE_CHANNELS.snapshot && memberListOverride) {
          const override = memberListOverride
          memberListOverride = undefined
          if (override === "error") throw new Error("成员列表夹具错误")
          return { ...(await handler(event, ...args)), members: [] }
        }
        if (channel === TEAM_SESSION_CHANNELS.recover) recoveryRequests.push(args)
        if ([STARTUP_DATA_IPC_CHANNELS.listProjects, STARTUP_DATA_IPC_CHANNELS.listDefaultSessions].includes(channel)) indexQueries++
        if (channel === SESSION_IPC_CHANNELS.getSessionData && delayedHistory?.id === args[1]) {
          const hold = delayedHistory
          delayedHistory = undefined
          const snapshot = await handler(event, ...args)
          await new Promise((done) => { hold.release = done })
          return snapshot
        }
        return handler(event, ...args)
      })
    } },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    windows: {
      createMainWindow() {
        window = new BrowserWindow({ show: false, width: 1200, height: 820, webPreferences: {
          preload: join(process.cwd(), "dist/src/preload/index.js"), contextIsolation: true,
          nodeIntegration: false, sandbox: false, backgroundThrottling: false,
        } })
        loaded = window.loadFile(join(process.cwd(), "dist/src/renderer/index.html"))
      },
      hasOpenWindows: () => window && !window.isDestroyed(),
      sendSessionUpdate(update, recipients) {
        if (recipients && !recipients.has(window.webContents.id)) return
        delivered.push(update)
        window.webContents.send(recipients ? TEAM_SESSION_CHANNELS.update : SESSION_IPC_CHANNELS.update, update)
      },
    },
    configPaths: paths, teamWakeup: config.teamWakeup, sessionRuntime: { global: runtime, systemPrompt: "离线夹具" },
    onSessionCompletionFailure: (failure) => failures.push(failure),
  })
  await loaded
  await until("默认普通对话草稿", () => draftKind("chat"))
  await assertCleanHeader()
  await type("模式选择器迁移")
  await click(".context-mode-trigger")
  await until("模式菜单展开", () => evaluate("Boolean(document.querySelector('.context-mode-menu'))"))
  await clickText(".context-mode-menu [role=menuitemradio] strong", "团队对话")
  await until("模式选择器切换为团队对话并迁移草稿", async () => (await draftKind("work")) && (await editorText()) === "模式选择器迁移")
  await evaluate("(() => { const editor = document.querySelector('.composer-editor'); editor.focus(); getSelection().selectAllChildren(editor); document.execCommand('delete') })()")
  assert.equal(await editorText(), "")
  await selectDefaultCreate(".new-chat", "chat")
  await type("独立普通会话")
  await selectDefaultCreate(".new-team-chat", "work")
  assert.equal(await editorText(), "")
  await type("独立工作，创建成员")
  await selectDefaultCreate(".new-chat", "chat")
  assert.equal(await editorText(), "独立普通会话")
  const chat = await send("default", "ordinary")
  await assertCleanHeader()
  await click(".browser-toggle")
  await until("聊天与浏览器分栏", () => evaluate("!!document.querySelector('.chat-browser-divider')"))
  await assertCleanHeader()
  assert.ok(await evaluate("!!document.querySelector('.chat-browser-address') && !document.querySelector('.team-console')"))
  await click(".browser-toggle")
  await selectDefaultCreate(".new-team-chat", "work")
  assert.equal(await editorText(), "独立工作，创建成员")
  await capture("team-mode-work-light")
  await click(".new-chat-composer .send-button")
  await until("首发失败提示", () => evaluate("document.querySelector('.chat-error')?.textContent.includes('预期的首发失败')"))
  assert.equal(await editorText(), "独立工作，创建成员")
  const databasePath = join(paths.rootDir, "session-runtime.sqlite")
  const durableEvents = (sessionId, projectId = "default") => {
    const identity = new TeamStore(databasePath).identity(projectId, sessionId)
    assert.ok(identity)
    const text = readFileSync(join(teamSessionDirectory(join(paths.rootDir, "sessions"), identity), "events.jsonl"), "utf8")
    const rows = text.trimEnd().split("\n").map((line) => JSON.parse(line))
    assert.deepEqual(rows.map(({ seq }) => seq), rows.map((_, index) => index + 1))
    assert.ok(rows.every(({ type }) => type !== "assistant/block_start" && type !== "assistant/block_delta"))
    return rows
  }
  const router = await send("default", "router", (data) => {
    assert.equal(data.streamEvents.at(-1)?.delta?.text, "离线回复")
    assert.equal(durableEvents(data.sessionId).at(-1)?.type, "step/start")
    releaseRouterReply()
  })
  await until("Router 完整回复已提交", () => durableEvents(router).some(
    ({ type, block }) => type === "assistant/block_end" && block.type === "text" && block.text === "离线回复"))
  const store = new TeamStore(databasePath)
  const findMember = (routerId) => store.identities().find((identity) => identity.routerId === routerId && identity.role === "member")
  const waitForInitialMemberTurn = async (routerId) => {
    await until("成员首次定向通知 Turn 执行完成", () => {
      const identity = findMember(routerId)
      return identity && store.status(identity) === "idle" &&
        durableEvents(identity.sessionId, identity.projectId).some(({ type }) => type === "turn/end")
    })
  }
  await waitForInitialMemberTurn(router)
  await click('[aria-label="展开内置浏览器"]')
  await until("Router 默认打开控制台", () => evaluate("!!document.querySelector('.team-console-nav')"))
  await click('.panel-header [aria-label="团队控制台"]')
  assert.equal(await evaluate("document.querySelectorAll('.chat-browser-tab-item button[title=团队控制台]').length"), 1)
  await click('[aria-label="关闭 团队控制台"]')
  assert.deepEqual(new Set((await evaluate("window.minou.listDefaultSessions()")).map((session) => session.sessionId)), new Set([chat, router]))

  const member = findMember(router)
  if (verifyConsole) {
    await click(".sidebar-toggle")
    await verifyConsole({ window, evaluate, click, clickText, until, store, projectMember: member, consoleCalls,
      rejectNextSnapshot: () => { failSnapshot = true },
      holdNextSnapshot: (hold) => { holdSnapshot = hold },
      clampNextEventsPage: () => { clampNextPage = true } })
    assert.deepEqual(failures, [])
    return
  }
  const memberUpdates = () => delivered.filter((update) => update.sessionId === member.sessionId)
  const deltaCount = (updates) => updates.flatMap((update) => update.streamEvents ?? [])
    .filter((event) => event.type === "assistant/block_delta").length
  const memberPage = '.chat-browser-pane .chat-page[data-session-id="' + member.sessionId + '"]'
  const tab = '.chat-browser-tab-item button[title="' + member.name + '"]'
  const hasMemberPage = () => evaluate("!!document.querySelector(" + JSON.stringify(memberPage) + ")")
  const memberHas = (label) => evaluate("document.querySelector(" + JSON.stringify(memberPage) + ")?.textContent.includes(" + JSON.stringify(label) + ")")
  const listMembers = async () => {
    await openMembers()
    await until("成员选择按钮", () => evaluate("!!document.querySelector('.team-member-open')"))
    assert.equal(await evaluate("document.querySelector('.team-member-info h3').textContent"), member.name)
    assert.equal(await evaluate("document.querySelector('.team-member-open').title"), member.name)
  }
  const openMember = async () => {
    await listMembers()
    await click(".team-member-open")
    await until("只读成员对话已挂载", hasMemberPage)
    assert.equal(await evaluate("document.querySelector(" + JSON.stringify(tab) + ")?.textContent"), member.name)
    assert.equal(await evaluate("!!document.querySelector(" + JSON.stringify(memberPage + " .composer") + ")"), false)
  }
  const runMember = async (task, target = member) => {
    const args = [target.projectId, target.routerId, { content: [{ type: "text", text: `成员续跑 ${target.name} ${task}` }] }]
    await evaluate(`window.minou.continueSession(...${JSON.stringify(args)})`)
    await until("Router 已完成且成员等候流式闸门", async () => gatedMembers.has(task) &&
      await evaluate("document.querySelector('.chat-browser-chat .session-phase')?.classList.contains('phase-idle')"))
  }
  const finishMember = async (task, target = member) => {
    gatedMembers.get(task)()
    await until("成员已完成", () => store.status(target) === "idle")
  }
  assert.equal(memberUpdates().length, 0, "200 个片段的首次后台执行无窗口推送")
  const initialData = await evaluate("window.minou.getSessionData('default'," + JSON.stringify(member.sessionId) + ")")
  assert.deepEqual(initialData.streamEvents, [])
  const initialEvents = durableEvents(member.sessionId)
  assert.ok(initialEvents.some(({ type, origin, message }) => type === "user/message" && origin === "team_issue" &&
    message.content[0]?.text.startsWith("工作区 Issue 通知") && /^预览：[ \t]*离线成员任务$/m.test(message.content[0].text)))
  assert.ok(initialEvents.some(
    ({ type, block }) => type === "assistant/block_end" && block.type === "text" && block.text === "**离线成员任务**" + "流".repeat(200)))
  await listMembers()
  assert.equal(memberUpdates().length, 0)
  await click('[aria-label="关闭 团队控制台"]')
  await until("关闭控制台释放成员卡", () => evaluate("!document.querySelector('.team-console')"))

  await runMember("首屏交错")
  gatedMembers.get("首屏交错")()
  await until("成员输出部分正文后等候", () => gatedMembers.has("首屏交错50"))
  const firstHistory = { id: member.sessionId }
  delayedHistory = firstHistory
  await openMember()
  await until("已截取成员历史快照", () => firstHistory.release)
  const beforeActive = memberUpdates().length
  gatedMembers.get("首屏交错50")()
  await until("历史未返回时已收到后续 50 个片段", () => gatedMembers.has("首屏交错100") &&
    deltaCount(memberUpdates().slice(beforeActive)) === 50)
  firstHistory.release()
  await until("完整块提交前已合并历史前缀和实时片段", () => memberHas("首屏交错" + "流".repeat(100)))
  assert.equal(durableEvents(member.sessionId).at(-1)?.type, "step/start")
  await finishMember("首屏交错100")
  await until("成员完整块已显示", () => memberHas("首屏交错" + "流".repeat(200)))
  await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
  await writeFile(join(process.cwd(), "dist", "team-member-light-wide.png"), (await window.webContents.capturePage()).toPNG())
  await click('[aria-label="新建网页"]')
  await until("切换到其他标签时卸载成员页", async () => !(await hasMemberPage()))
  await click(tab)
  await until("切回标签复用缓存", () => memberHas("首屏交错流"))
  await click('[aria-label="关闭 新标签页"]')
  await openMember()
  assert.equal(await evaluate("document.querySelectorAll(" + JSON.stringify(tab) + ").length"), 1)

  await runMember("后台缓存")
  // Count React DOM prop commits on the existing Router record and Markdown nodes.
  // Verify both hooks directly. A layout-only update may skip memoized transcript nodes.
  await evaluate(`(() => {
    window.routerRenders = { transcript: 0, markdown: 0 }
    const track = (node, counter) => {
      const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"))
      if (!key) throw new Error("React DOM props unavailable")
      let props = node[key]
      Object.defineProperty(node, key, { configurable: true,
        get: () => props,
        set: (value) => { props = value; window.routerRenders[counter]++ },
      })
      node[key] = props
    }
    track(document.querySelector(".chat-browser-chat .chat-page"), "transcript")
    for (const node of document.querySelectorAll(".chat-browser-chat .markdown-content")) track(node, "markdown")
  })()`)
  await click(".browser-toggle")
  await until("收起时卸载成员页", async () => !(await hasMemberPage()))
  await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
  const commitsBefore = await evaluate("window.routerRenders")
  assert.ok(commitsBefore.transcript > 0 && commitsBefore.markdown > 0)
  const queriesBefore = indexQueries
  const backgroundBefore = memberUpdates().length
  await evaluate("window.sampleGaps = []; window.lastSample = performance.now(); window.sampleTimer = setInterval(() => { const now = performance.now(); window.sampleGaps.push(now - window.lastSample); window.lastSample = now }, 10)")
  await finishMember("后台缓存")
  await until("后台成员收到 idle 状态", () => memberUpdates().slice(backgroundBefore).some(
    (update) => update.kind === "state" && update.control.phase === "idle"))
  await evaluate("new Promise(resolve => setTimeout(resolve, 50))")
  const gap = await evaluate("clearInterval(window.sampleTimer); Math.max(0, ...window.sampleGaps)")
  const commits = await evaluate("window.routerRenders")
  assert.deepEqual(commits, commitsBefore, "成员后台流未触发 Router 记录或 Markdown 重绘")
  assert.equal(indexQueries - queriesBefore, 0, "成员后台流未请求工作区摘要")
  assert.equal(await hasMemberPage(), false)
  await click(".browser-toggle")
  await until("重新挂载立即显示后台缓存", () => memberHas("后台缓存流"))
  console.log("member stream: unopened=0, background=" + (memberUpdates().length - backgroundBefore) +
    ", background Router/Markdown commits=0/0, max 10ms timer gap=" + gap.toFixed(1) + "ms")

  await runMember("可见成员压力")
  await evaluate(`(() => {
    const page = document.querySelector(${JSON.stringify(memberPage)})
    window.visibleMemberCommits = { transcript: 0, markdown: 0 }
    for (const [node, counter] of [[page, "transcript"], [page.querySelector(".final-answer .markdown-content"), "markdown"]]) {
      const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"))
      if (!key) throw new Error("React DOM props unavailable")
      let props = node[key]
      Object.defineProperty(node, key, { configurable: true, get: () => props,
        set: (value) => { props = value; window.visibleMemberCommits[counter]++ } })
    }
    window.sampleGaps = []
    window.lastSample = performance.now()
    window.sampleTimer = setInterval(() => {
      const now = performance.now()
      window.sampleGaps.push(now - window.lastSample)
      window.lastSample = now
    }, 10)
  })()`)
  const beforeVisible = memberUpdates().length
  const visibleUpdates = () => memberUpdates().slice(beforeVisible)
  const visibleDeltas = () => deltaCount(visibleUpdates())
  const midpoint = "可见成员压力" + "流".repeat(300)
  gatedMembers.get("可见成员压力")()
  await until("可见成员呈现全部前半段片段", async () => gatedMembers.has("可见成员压力后半段") &&
    await evaluate(`[...document.querySelectorAll(${JSON.stringify(memberPage + " .assistant-entry .markdown-content")})]
      .some(node => node.textContent.trim() === ${JSON.stringify(midpoint)})`))
  const visibleCommits = await evaluate("window.visibleMemberCommits")
  const visibleGap = await evaluate("clearInterval(window.sampleTimer); Math.max(0, ...window.sampleGaps)")
  const streamPackets = visibleUpdates().filter((update) => update.streamEvents?.some((event) => event.type === "assistant/block_delta")).length
  console.log("visible member stream: first " + visibleDeltas() + " fragments in " + streamPackets + " IPC updates, transcript/old Markdown commits=" +
    visibleCommits.transcript + "/" + visibleCommits.markdown + ", max 10ms timer gap=" + visibleGap.toFixed(1) + "ms")
  assert.equal(visibleDeltas(), 300)
  assert.ok(streamPackets > 0 && streamPackets < visibleDeltas(), "高频片段经过批量 IPC 推送")
  assert.equal(durableEvents(member.sessionId).at(-1)?.type, "step/start")
  assert.equal(visibleCommits.markdown, 0, "可见成员流未重绘已完成的 Markdown")
  assert.ok(visibleCommits.transcript > 0 && visibleCommits.transcript < visibleDeltas(), "同帧片段合并为一次记录更新")
  assert.equal(store.status(member), "running")
  await type("成员输出中的输入验证")
  await until("成员仍运行时 Router 输入可用", async () => await editorText() === "成员输出中的输入验证")
  await evaluate(`(() => {
    getSelection().selectAllChildren(document.querySelector('.composer-editor'))
    document.execCommand('delete')
  })()`)
  await until("清除输入验证草稿", async () => await editorText() === "")
  const scrollSelector = JSON.stringify(memberPage + " .chat-scroll")
  await until("成员输出中有可滚动的记录", () => evaluate(`(() => {
    const scroll = document.querySelector(${scrollSelector})
    return scroll.scrollHeight > scroll.clientHeight
  })()`))
  assert.ok(await evaluate(`(() => {
    const scroll = document.querySelector(${scrollSelector})
    scroll.scrollTop = scroll.scrollHeight
    return scroll.scrollTop
  })()`) > 0)
  await evaluate(`document.querySelector(${scrollSelector}).scrollTop = 0`)
  await until("成员输出中的记录可以上滚", () => evaluate(`document.querySelector(${scrollSelector}).scrollTop === 0`))
  const otherSession = ".chats-section .session-name:not([aria-current])"
  await click(otherSession)
  await until("流式过程中切到普通会话并卸载成员页", () => evaluate(`document.querySelector(".chat-browser-chat .chat-page")
    ?.dataset.sessionId === ${JSON.stringify(chat)} && !document.querySelector(${JSON.stringify(memberPage)})`))
  await click(otherSession)
  await until("流式过程中切回团队会话并恢复成员正文", () => memberHas(midpoint))
  await finishMember("可见成员压力后半段")
  const finalText = "可见成员压力" + "流".repeat(600)
  await until("权威成员回复完整且回到就绪", () => evaluate(`(() => {
    const page = document.querySelector(${JSON.stringify(memberPage)})
    return page?.querySelector(".session-phase")?.classList.contains("phase-idle") &&
      [...page.querySelectorAll(".final-answer .markdown-content")].at(-1)?.textContent.trim() === ${JSON.stringify(finalText)}
  })()`))
  assert.equal(visibleDeltas(), 600)

  await runMember("标签已关闭")
  await click(tab + " + button")
  await until("关闭时卸载成员页", async () => !(await hasMemberPage()))
  await evaluate("window.minou.listTeamMembers('default'," + JSON.stringify(router) + ")")
  const closedBefore = memberUpdates().length
  await finishMember("标签已关闭")
  assert.equal(memberUpdates().length, closedBefore)
  await openMember()
  await until("重新订阅时补齐关闭期间历史", () => memberHas("标签已关闭流"))
  await runMember("重载已退订")
  await new Promise((done) => { window.webContents.once("did-finish-load", done); window.webContents.reload() })
  await until("Router 重新加载", () => sessionKind("router"))
  assert.equal(await hasMemberPage(), false)
  const beforeReloadedStream = memberUpdates().length
  await finishMember("重载已退订")
  assert.equal(memberUpdates().length, beforeReloadedStream)

  const project = await evaluate("window.minou.createProject('协作项目')")
  const projectId = project.projectId
  await evaluate(`location.hash = ${JSON.stringify("#/projects/" + projectId + "/new-chat")}`)
  await until("项目聊天草稿页", () => draftKind("chat"))
  await type("项目普通会话")
  const projectChat = await send(projectId, "ordinary")
  await until("侧栏刷新协作项目", () => evaluate("document.querySelector('.project-name')?.textContent === '协作项目'"))
  await click(".project-row .sidebar-more")
  await until("项目更多菜单显示团队创建项", () => evaluate("!!document.querySelector('.sidebar-action-menu')"))
  await clickText(".sidebar-action-menu [role=menuitem]", "新建团队会话")
  await until("从侧栏创建项目团队草稿", () => draftKind("work"))
  assert.ok(await evaluate(`location.hash.includes(${JSON.stringify(projectId)})`))
  assert.equal(await editorText(), "")
  await type("项目工作，创建成员")
  const projectRouter = await send(projectId, "router")
  await waitForInitialMemberTurn(projectRouter)
  const projectMember = findMember(projectRouter)
  await assert.rejects(evaluate("window.minou.subscribeTeamSession(" + JSON.stringify(projectId) + "," +
    JSON.stringify(projectRouter) + "," + JSON.stringify(member.sessionId) + ")"), /不属于/)
  const projects = await evaluate("window.minou.listProjects()")
  assert.deepEqual(new Set(projects.find((item) => item.projectId === projectId).sessions.map((item) => item.sessionId)),
    new Set([projectChat, projectRouter]))
  await evaluate(`window.minou.renameSession(${JSON.stringify(projectId)}, ${JSON.stringify(projectRouter)}, '项目 Router 历史')`)
  await selectDefaultCreate(".new-chat", "chat")
  await click(".titlebar-search")
  await until("对话搜索显示重命名后的项目 Router", () => evaluate(`Array.from(document.querySelectorAll('.search-result strong'))
    .some((result) => result.textContent === '项目 Router 历史')`))
  assert.equal(await evaluate("document.querySelector('.search-category').value"), "sessions", "默认搜索对话")
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('.search-result'),
    (result) => result.querySelector('.search-result-copy small > span')?.textContent ?? null).sort()`),
    ["独立对话", "独立对话", project.name, project.name].sort(), "对话分类列出两条独立对话和两条项目对话")
  await clickText(".search-result strong", "项目 Router 历史")
  await until("搜索回到 Router", () => sessionKind("router"))
  await new Promise((done) => { window.webContents.once("did-finish-load", done); window.webContents.reload() })
  await until("刷新后从持久角色恢复模式", () => sessionKind("router"))
  assert.equal(await evaluate("document.querySelector('.chat-page').dataset.sessionId"), projectRouter)

  await click(".sidebar-settings")
  await clickText(".settings-nav-option", "团队协作")
  const polling = "document.querySelector('input[name=pollingInterval]')"
  await until("只加载轮询间隔设置", () => evaluate(`${polling}?.value === '60' && document.querySelectorAll('[aria-label="团队协作设置"] input').length === 1`))
  assert.deepEqual(await evaluate("window.minou.getTeamWakeupConfig()"), { pollingInterval: 60 })
  const setPolling = (value, commit = true) => evaluate(`(() => {
    const input = ${polling}
    input.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    if (${commit}) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })()`)
  await setPolling("29", true)
  await until("非法轮询间隔恢复原值并提示", () => evaluate(`${polling}.value === '60' && Boolean(document.querySelector('.settings-toast[role=alert]'))`))
  await assert.rejects(evaluate("window.minou.setTeamWakeupConfig({ pollingInterval: 29 })"), /配置无效/)
  await assert.rejects(evaluate("window.minou.setTeamWakeupConfig({ pollingInterval: 30, unreadThreshold: 3 })"), /配置无效/)
  const originalConfig = await readFile(paths.configPath, "utf8")
  await writeFile(paths.configPath, "{")
  await setPolling("45", true)
  await until("保存失败提示并恢复原值", () => evaluate(`document.querySelector('.settings-toast[role=alert]')?.textContent.includes('无法保存') && ${polling}.value === '60'`))
  assert.deepEqual(await evaluate("window.minou.getTeamWakeupConfig()"), { pollingInterval: 60 })
  await writeFile(paths.configPath, originalConfig)
  await setPolling("45", true)
  await until("保存成功反馈", () => evaluate(`document.querySelector('.settings-toast[role="status"]')?.textContent.includes('已保存')`))
  assert.deepEqual(JSON.parse(await readFile(paths.configPath, "utf8")).teamWakeup, { pollingInterval: 45 })
  assert.deepEqual(await evaluate("window.minou.getTeamWakeupConfig()"), { pollingInterval: 45 })
  await click('[aria-label="返回对话"]')
  await runMember("保存设置后立即定向唤醒", projectMember)
  await finishMember("保存设置后立即定向唤醒", projectMember)
  await click('[aria-label="切换深色外观"]')
  await click(".sidebar-toggle")
  window.setContentSize(420, 680)
  await until("深色窄窗", () => evaluate("innerWidth === 420 && document.documentElement.dataset.theme === 'dark'"))
  await capture("team-mode-router-dark-narrow")
  memberListOverride = "empty"
  await openMembers()
  await until("成员列表为空", () => evaluate("document.querySelector('.team-console')?.textContent.includes('当前团队暂无成员')"))
  await click('[aria-label="关闭 团队控制台"]')
  memberListOverride = "error"
  await click('[aria-label="团队控制台"]')
  await until("成员查询失败提供重试", () => evaluate("[...document.querySelectorAll('.team-console button')].some((node) => node.textContent === '重试')"))
  await clickText('.team-console button', "重试")
  await until("控制台重试成功", () => evaluate("!!document.querySelector('.team-console-nav')"))
  await click('.team-console-nav [aria-label="成员"]')
  await until("窄窗成员列表", () => evaluate("!!document.querySelector('.team-member-open')"))
  await click(".team-member-open")
  await until("窄窗成员记录可见", () => evaluate("!!document.querySelector('.chat-browser-pane .chat-page .final-answer')"))
  await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
  await writeFile(join(process.cwd(), "dist", "team-member-dark-narrow.png"), (await window.webContents.capturePage()).toPNG())
  await click(".chat-browser-chat-tab")
  await until("窄窗切回聊天卸载成员页", () => evaluate("!document.querySelector('.chat-browser-pane .chat-page')"))
  await openMembers()
  await until("窄窗再次显示成员列表", () => evaluate("!!document.querySelector('.team-member-open')"))
  await click(".team-member-open")
  await until("窄窗从聊天重开原成员标签", () => evaluate("!!document.querySelector('.chat-browser-pane .chat-page .final-answer')"))
  assert.equal(await evaluate("document.querySelectorAll('.chat-browser-tab-item button[title]:not([title=团队控制台]):not(.chat-browser-chat-tab)').length"), 1)
  window.setContentSize(1200, 820)
  await until("成员恢复截图使用宽窗", () => evaluate("innerWidth >= 900"))
  await assertMemberRecovery({ projectMember, projectChat, store, databasePath, recoveryRequests })
  assert.deepEqual(failures, [])
  console.log("electron-team-mode: 模式、真实首发、成员流与历史、订阅与索引隔离、草稿、轮询设置和成员恢复通过")
}

/** Runs the real Electron fixture, optionally adding console-focused checks. */
function run(verifyConsole) {
  const watchdog = setTimeout(() => { console.error("Team Mode Electron 夹具超过 60 秒"); app.exit(1) }, 60_000)
  void main(verifyConsole).catch((error) => { console.error(error); failed = true }).finally(async () => {
    try {
      if (window && !window.isDestroyed()) window.destroy()
      if (profile) {
        assert.ok(resolve(profile).startsWith(resolve(tmpdir()) + sep))
        await rm(profile, { recursive: true, force: true })
      }
    } catch (error) {
      if (process.platform === "win32" && ["EPERM", "EBUSY"].includes(error.code)) console.warn("Electron 临时目录仍被占用")
      else { console.error(error); failed = true }
    } finally { clearTimeout(watchdog); app.exit(failed ? 1 : 0) }
  })
}
module.exports = { run }
if (!module.parent?.filename.endsWith("electron-team-console.test.cjs")) run()
