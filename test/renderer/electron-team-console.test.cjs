/** Real Electron Team Console regression, using the existing offline desktop fixture. */
const assert = require("node:assert/strict")
const { writeFile } = require("node:fs/promises")
const { join } = require("node:path")
const { TEAM_CONSOLE_CHANNELS } = require("../../dist/src/preload/session-api.js")
const { run } = require("./electron-team-mode.test.cjs")

/** Runs console-specific checks after the desktop Team workflow. */
async function verifyConsole({ window, evaluate, click, clickText, until, store, projectMember, consoleCalls, rejectNextSnapshot, holdNextSnapshot, clampNextEventsPage }) {
  const { projectId, routerId, workspaceId } = projectMember
  await evaluate(`location.hash = ${JSON.stringify(`#/sessions/${projectId}/${routerId}`)}`)
  await until("返回控制台测试 Router", () => evaluate(`document.querySelector('.chat-page')?.dataset.sessionId === ${JSON.stringify(routerId)}`))
  const router = store.identity(projectId, routerId)
  assert.ok(router)
  assert.ok(store.transitionStatus(projectMember, "idle", { status: "interrupted", reason: "控制台恢复夹具", turn: 1 }))
  const id = store.createMember(router, { name: "多任务成员", description: "同时处理两项任务", identityPrompt: "" },
    { sandboxMode: router.sandboxMode, currentModel: projectMember.initialModel })
  const member = store.identity(projectId, id)
  assert.ok(member)
  store.ackUnread(member, store.peekUnread(member, 10))
  const task = (title) => store.publishIssue(router, {
    type: "task", title, content: "**完整正文**", assignee: member.name,
  }).id
  const completed = task("已交付任务")
  store.updateTaskStatus(member, completed, "in_progress")
  const submission = store.createIssueResult(member, {
    type: "submission", title: "交付内容", content: "交付正文", taskId: completed,
  }).id
  store.createIssueResult(router, {
    type: "acceptance", title: "验收确认", content: "验收正文", taskId: completed, submissionId: submission,
  })
  for (let index = 0; index < 24; index++) {
    store.publishIssue(router, { type: "notification", title: "历史填充", content: "历史信息", mentions: [member.name] })
  }
  while (store.hasUnread(member)) store.ackUnread(member, store.peekUnread(member, 10))
  const ids = [task("工作一"), task("工作二")]
  for (const taskId of ids) store.updateTaskStatus(member, taskId, "in_progress")
  store.publishIssue(router, { type: "notification", title: "第三条未读", content: "通知", mentions: [member.name] })

  for (const name of ["交付复核", "任务协调", "归档成员"]) {
    store.createMember(router, { name, description: "监控近期协作进展", identityPrompt: "" },
      { sandboxMode: router.sandboxMode, currentModel: projectMember.initialModel })
  }
  store.closeMember(router, "归档成员")

  const nav = (text) => click(`.team-console-nav [aria-label="${text}"]`)
  const eventSeqs = () => evaluate("[...document.querySelectorAll('.team-console-events [data-event-seq]')].map(row => Number(row.dataset.eventSeq))")
  await click('.panel-header [aria-label="团队控制台"]')
  await until("控制台快照", () => evaluate("!!document.querySelector('.team-console-nav')"))
  const snapshot = await evaluate(`window.minou.getTeamConsoleSnapshot(${JSON.stringify(projectId)}, ${JSON.stringify(routerId)})`)
  const previewNames = await evaluate(`[...document.querySelectorAll('[aria-label="成员状态"] .team-member-row h3')].map(node => node.textContent)`)
  assert.equal(previewNames.length, 4)
  assert.equal(previewNames[0], projectMember.name)
  assert.ok(!previewNames.includes("归档成员"))
  assert.equal(await evaluate("document.querySelectorAll('[aria-label=实时事件] [data-event-seq]').length"), 5)
  assert.equal(await evaluate(`document.querySelectorAll('[aria-label="协作 Issues"] [data-issue-id]').length`), 5)
  await clickText(".team-console-chips button", "任务")
  await click(`[data-issue-id="${completed}"]`)
  await until("总览直达 Issue", () => evaluate("document.querySelector('.team-console-issue-detail h3')?.textContent.includes('已交付任务')"))
  await clickText(".team-console-issue-detail button", "返回 总览")
  await clickText(".team-console-chips button", "全部")
  window.setContentSize(1280, 800)
  await until("总览半屏截图视口", () => evaluate(`innerWidth === 1280 && innerHeight === 800 &&
    document.querySelector('.team-console').clientWidth >= 500 && document.querySelector('.team-console').clientWidth <= 680`))
  await evaluate(`(() => {
    const style = document.createElement('style')
    style.id = 'console-capture-motion'
    style.textContent = '*, *::before, *::after { transition: none !important; animation: none !important; }'
    document.head.append(style)
  })()`)
  for (const theme of ["light", "dark"]) {
    if (await evaluate("document.documentElement.dataset.theme") !== theme) {
      await click(`[aria-label="切换${theme === "light" ? "浅色" : "深色"}外观"]`)
    }
    await until(`截图主题 ${theme}`, () => evaluate(`document.documentElement.dataset.theme === '${theme}'`))
    await evaluate(`new Promise(resolve => {
      document.querySelector('.team-console-body').scrollTop = 0
      setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(resolve)), 250)
    })`)
    assert.ok(await evaluate(`(() => {
      const panel = document.querySelector('.team-console')
      const row = panel.querySelector('.team-console-issue')
      const recovery = panel.querySelector('.team-member-recover')
      const style = getComputedStyle(panel)
      const token = document.createElement('span')
      token.style.backgroundColor = 'var(--error-bg)'
      panel.append(token)
      const expected = getComputedStyle(token).backgroundColor
      token.remove()
      return getComputedStyle(row).color === style.color && getComputedStyle(recovery).backgroundColor === expected
    })()`), "截图使用当前主题完成后的文字和恢复按钮配色")
    const screenshot = await window.webContents.capturePage()
    assert.ok(!screenshot.isEmpty())
    await writeFile(join(process.cwd(), "dist", `team-console-${theme}.png`), screenshot.toPNG())
    const layout = await evaluate(`(() => {
      const body = document.querySelector('.team-console-body')
      const sections = [...body.querySelectorAll('.team-console-overview-block')].map(node => ({
        name: node.getAttribute('aria-label'), height: node.offsetHeight, bottom: node.getBoundingClientRect().bottom,
      }))
      return { bottom: body.getBoundingClientRect().bottom, sections }
    })()`)
    assert.ok(layout.sections.at(-1).bottom <= layout.bottom + 1, "1280×800 半屏总览应显示完整最近事件 " + JSON.stringify(layout))
  }
  await evaluate("document.querySelector('#console-capture-motion').remove()")
  const row = snapshot.members.find(({ sessionId }) => sessionId === id)
  assert.deepEqual(new Set(row.inProgressTaskIds), new Set(ids))
  assert.equal(row.unreadCount, 3)
  await nav("成员")
  await until("TC-06 多任务与未读", () => evaluate(`[...document.querySelectorAll('.team-member-row')]
    .some(row => row.textContent.includes('多任务成员') && row.textContent.includes('#${ids[1]} 等 2 项') && row.textContent.includes('未读 3'))`))

  await click(".team-console-member-details summary")
  assert.ok(await evaluate("document.querySelector('details[open] .team-console-fields')?.textContent.includes('继承模型')"))
  await click('.team-member-recover')
  await until("TC-10 恢复后刷新成员状态", async () => store.status(projectMember) === "idle" &&
    await evaluate("!document.querySelector('.team-member-recover')"))
  await click(`[aria-label="查看对话 ${projectMember.name}"]`)
  await until("TC-10 打开只读成员历史", () => evaluate(`(() => {
    const page = document.querySelector('.chat-browser-pane .chat-page[data-session-id="${projectMember.sessionId}"]')
    return !!page?.querySelector('.final-answer') && !page.querySelector('.composer')
  })()`))
  await click('.panel-header [aria-label="团队控制台"]')
  await until("重新打开控制台", () => evaluate("!!document.querySelector('.team-console-nav')"))

  await nav("时间线")
  await until("第一页事件", async () => (await eventSeqs()).length === 20)
  await clickText(".team-console-page-actions button", "下一页")
  await until("第二页事件", () => evaluate("document.querySelector('.team-console-page-actions').textContent.includes('第 2 页 /')"))
  const historical = await eventSeqs()
  assert.ok(historical.length > 0 && historical.length <= 20)
  const snapshotCount = consoleCalls.snapshots
  const eventCount = consoleCalls.events.length
  for (let index = 0; index < 10; index++) {
    store.publishIssue(router, { type: "notification", title: "新活动", content: "刷新", mentions: [member.name] })
    window.webContents.send(TEAM_CONSOLE_CHANNELS.update, { projectId, routerId, workspaceId, latestEventSeq: store.latestConsoleEventSeq(router) })
  }
  await until("TC-08 历史页新事件提示", () => evaluate("!!document.querySelector('.team-console-new-events')"))
  await until("防抖刷新完成", () => consoleCalls.snapshots === snapshotCount + 1)
  assert.equal(consoleCalls.events.length, eventCount)
  assert.deepEqual(await eventSeqs(), historical)
  await clickText(".team-console-new-events button", "回到最新")
  await until("只显示最新一页", async () => (await eventSeqs()).length === 20 && (await eventSeqs())[0] === store.latestConsoleEventSeq(router))

  let releaseSnapshot
  holdNextSnapshot(() => new Promise((resolve) => { releaseSnapshot = resolve }))
  const beforeHeld = consoleCalls.snapshots
  await click('[aria-label="刷新控制台"]')
  await until("首个快照仍在途", () => releaseSnapshot)
  store.publishIssue(router, { type: "notification", title: "在途刷新后的最新更新", content: "更新", mentions: [member.name] })
  window.webContents.send(TEAM_CONSOLE_CHANNELS.update, { projectId, routerId, workspaceId, latestEventSeq: store.latestConsoleEventSeq(router) })
  await new Promise((resolve) => setTimeout(resolve, 250))
  assert.equal(consoleCalls.snapshots, beforeHeld + 1, "在途时合并更新，不并发读取快照")
  releaseSnapshot()
  await until("在途后补读最后一次快照", () => consoleCalls.snapshots === beforeHeld + 2)
  await until("补读后最新活动可见", async () => (await eventSeqs())[0] === store.latestConsoleEventSeq(router))
  clampNextEventsPage()
  await clickText(".team-console-page-actions button", "下一页")
  await until("越界事件页回落", async () => consoleCalls.events.at(-1)?.page === 1 &&
    (await eventSeqs()).length === 20 &&
    await evaluate("document.querySelector('.team-console-page-actions').textContent.includes('第 1 页 /')"))

  rejectNextSnapshot()
  await click('[aria-label="刷新控制台"]')
  await until("TC-09 保留快照并提供重试", () => evaluate(`document.querySelector('.team-console > [role=alert]')?.textContent.includes('控制台刷新夹具错误') &&
    document.querySelector('.team-console-status')?.textContent.includes('Router')`))
  await clickText(".team-console > [role=alert] button", "重试")
  await until("重试恢复", () => evaluate("!document.querySelector('.team-console > [role=alert]')"))
  await nav("Issues")
  assert.deepEqual(await eventSeqs(), [])
  await evaluate(`(() => {
    const select = document.querySelector('.team-console-filters label:last-child select')
    select.value = ${JSON.stringify(id)}
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
  assert.ok(await evaluate(`!!document.querySelector('[data-issue-id="${completed}"]') &&
    document.querySelector('.team-console-issue-list').textContent.includes('@多任务成员')`))
  await click(`[data-issue-id="${completed}"]`)
  await until("TC-10 详情正文、交付与验收链及独立事件", async () =>
    await evaluate(`document.querySelector('.team-console-issue-detail strong')?.textContent === '完整正文' &&
      document.querySelector('.team-console-issue-detail').textContent.includes('交付内容') &&
      document.querySelector('.team-console-issue-detail').textContent.includes('验收确认')`) && (await eventSeqs()).length === 4)
  assert.ok(await evaluate(`(() => {
    const panel = document.querySelector('.team-console')
    const buttons = [...panel.querySelectorAll('button:not(:disabled)')]
    return getComputedStyle(panel.querySelector('.team-console-nav [aria-pressed=true]')).borderBottomWidth === '2px' &&
      buttons.every((button) => { button.focus(); return document.activeElement === button })
  })()`), "选中视图有下划线，控制台所有可用按钮均能获取键盘焦点")
  assert.equal(consoleCalls.events.at(-1).issueId, completed)
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.team-console-issue-detail [data-event-type]')].map(row => row.dataset.eventType)"),
    ["review_accepted", "submission_created", "task_status_changed", "task_created"])
  await click(`.team-console-chain [data-issue-id="${submission}"]`)
  await until("关联交付可查看正文", () => evaluate("document.querySelector('.team-console-issue-detail .markdown-content')?.textContent.includes('交付正文')"))
  for (const theme of ["dark", "light"]) {
    window.setContentSize(1280, 800)
    await until("宽窗视口", () => evaluate("innerWidth === 1280"))
    const current = await evaluate("document.documentElement.dataset.theme")
    if (current !== theme) await click(`[aria-label="切换${theme === "light" ? "浅色" : "深色"}外观"]`)
    await until(`主题 ${theme}`, () => evaluate(`document.documentElement.dataset.theme === '${theme}'`))
    for (const [width, height] of [[1280, 800], [1440, 900], [640, 800]]) {
      window.setContentSize(width, height)
      await until(`控制台无横向溢出 ${width}×${height} ${theme}`, () => evaluate(`innerWidth === ${width} &&
        [...document.querySelectorAll('.team-console, .team-console-body, .team-console-issue-detail')]
          .every(el => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 1)`))
    }
  }
  await clickText(".team-console-issue-detail button", "返回 Issues")
  assert.deepEqual(await eventSeqs(), [])
  const unsubscribes = consoleCalls.unsubscribe
  await click('[aria-label="关闭 团队控制台"]')
  await until("关闭控制台取消 Workspace 订阅", () => consoleCalls.unsubscribe > unsubscribes)
  console.log("electron-team-console: TC-06, TC-08, TC-09, TC-10 passed")
}

run(verifyConsole)
