/** 真实 Electron 页面、preload 与文件读写 IPC 的项目文件回归。 */
const assert = require("node:assert/strict")
const { mkdir, mkdtemp, readFile, rm, writeFile } = require("node:fs/promises")
const { createServer } = require("node:http")
const { pathToFileURL } = require("node:url")
const { tmpdir } = require("node:os")
const { join, resolve, sep } = require("node:path")
const { app, BrowserWindow, ipcMain, nativeImage } = require("electron")
const { initializeConfigFiles } = require("../../dist/src/main/config-files.js")
const { registerStartupDataIpcHandlers } = require("../../dist/src/main/startup-data-ipc.js")
const { insertProjectWorkspace } = require("../../dist/src/main/workspace-store.js")
const { createTrustedIpcMain } = require("../../dist/src/main/electron-windows.js")
const { registerFileExplorerIpc } = require("../../dist/src/main/file-explorer-ipc.js")
const { registerWindowIpcHandlers } = require("../../dist/src/main/window-ipc.js")
const { TagManager } = require("../../dist/src/main/tag-manager.js")
const { FILE_EXPLORER_CHANNELS: channels } = require("../../dist/src/preload/browser-api.js")
const { SESSION_IPC_CHANNELS } = require("../../dist/src/preload/session-api.js")
app.on("window-all-closed", () => {})

/** @returns 自包含的两页 PDF，两页分别绘制红色和绿色矩形。 */
function fixturePdf() {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 5 0 R /Resources << >> >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 6 0 R /Resources << >> >>",
    ...["1 0 0 rg", "0 1 0 rg"].map((color) => {
      const content = color + "\n20 20 160 160 re f\n"
      return `<< /Length ${content.length} >>\nstream\n${content}endstream`
    }),
  ]
  let text = "%PDF-1.4\n"
  const offsets = objects.map((object, index) => {
    const offset = text.length
    text += `${index + 1} 0 obj\n${object}\nendobj\n`
    return offset
  })
  const xref = text.length
  return text + "xref\n0 7\n0000000000 65535 f \n" + offsets.map((offset) =>
    String(offset).padStart(10, "0") + " 00000 n \n").join("")
    + `trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
}

/** 打开真实构建产物，用临时数据库配置项目关联目录。 */
async function main() {
  const profile = await mkdtemp(join(tmpdir(), "minou-electron-explorer-"))
  const workspace = join(profile, "资源样例")
  const second = join(profile, "第二个目录")
  const projectId = "34a683aa-5222-4923-afaa-55e31d8182e9"
  const emptyProjectId = "601c30e6-fb47-4349-9b7d-b45b1bbc3aaf"
  const projectRoute = `#/sessions/${projectId}/shared-session`
  const directory = join(workspace, "子目录")
  const html = join(process.cwd(), "dist/src/renderer/index.html")
  let window
  let webServer
  let releaseSlowFile = () => {}
  try {
    app.setPath("userData", join(profile, "electron"))
    const paths = await initializeConfigFiles(profile)
    await app.whenReady()
    insertProjectWorkspace(paths.workspaceDatabasePath, {
      version: 1, id: projectId, name: "预览项目", updatedAt: new Date().toISOString(), directories: [workspace, second], sessions: [],
    })
    insertProjectWorkspace(paths.workspaceDatabasePath, {
      version: 1, id: emptyProjectId, name: "空项目", updatedAt: new Date().toISOString(), directories: [], sessions: [],
    })
    for (const id of ["default", emptyProjectId, projectId]) {
      const builtin = join(paths.rootDir, "sessions", id, "workspace")
      await mkdir(builtin, { recursive: true })
      await writeFile(join(builtin, "内置.txt"), id)
    }
    await mkdir(join(directory, "空目录"), { recursive: true })
    await mkdir(second)
    await writeFile(join(second, "另一份.txt"), "另一个项目目录的文件")
    const replyHtml = join(directory, "hello.html")
    const replyText = join(directory, "示例.ts").split(sep).map(encodeURI).join("/")
    const pageRequests = []
    webServer = createServer((request, response) => {
      pageRequests.push([request.method, request.url])
      response.setHeader("Access-Control-Allow-Origin", "*")
      switch (request.url) {
        case "/cdn.css": response.writeHead(200, { "Content-Type": "text/css" }).end("html { background: #12693c }"); break
        case "/cdn.js": response.writeHead(200, { "Content-Type": "text/javascript" }).end('window.remoteScript = "CDN 脚本"'); break
        case "/api": response.end("API 返回值"); break
        case "/popup": response.writeHead(200, { "Content-Type": "text/html" }).end("<title>Popup</title><h1>Popup</h1>"); break
        case "/submit":
          request.resume()
          request.on("end", () => response.writeHead(200, { "Content-Type": "text/html" }).end("<title>Submitted</title><h1>Submitted</h1>"))
          break
        default: response.writeHead(404).end()
      }
    })
    await new Promise((resolve) => webServer.listen(0, "127.0.0.1", resolve))
    const origin = `http://127.0.0.1:${webServer.address().port}`
    await writeFile(join(directory, "local.css"), 'button { color: rgb(18, 52, 86) }')
    await writeFile(join(directory, "local.js"), `
      document.querySelector("button").addEventListener("click", async () => {
        const result = await fetch("${origin}/api").then(response => response.text());
        document.querySelector("output").textContent = result + " · " + window.remoteScript;
      });
    `)
    await writeFile(join(directory, "next.html"), `<!doctype html><meta charset="utf-8">
      <title>Next</title><form method="post" action="${origin}/submit"><button type="submit">提交</button></form>`)
    await writeFile(replyHtml, `<!doctype html><meta charset="utf-8"><title>hello.html</title>
      <link rel="stylesheet" href="${origin}/cdn.css"><link rel="stylesheet" href="./local.css">
      <h1>中文页面</h1><button type="button">试一下</button><output></output>
      <a id="popup" target="_blank" href="${origin}/popup">打开弹窗</a>
      <a id="next" href="./next.html">下一页</a>
      <script src="${origin}/cdn.js"></script><script src="./local.js"></script>`)
    const replyModel = { providerId: "fixture", protocol: "responses", modelId: "fixture", name: "测试模型", reasoningLevel: "medium" }
    const replyEvents = [
      { type: "turn/start", turn: 1, model: replyModel },
      { type: "user/message", turn: 1, message: { id: "reply-user", role: "user", content: [{ type: "text", text: "创建页面" }] } },
      { type: "assistant/block_end", turn: 1, step: 1, blockId: "reply", index: 0, block: {
        type: "text", text: `已创建页面：[hello.html](${pathToFileURL(replyHtml).href}) · [代码](${replyText}) · [图片](${pathToFileURL(join(workspace, "图片.png")).href}) · [**相对页面**](./hello.html) · [上级配置](../config.json) · [相对源码](src/main.ts) · [第120行](${replyText}:120) · [第45行](${replyText}:45:3)`,
      } },
      { type: "assistant/message", turn: 1, step: 1, model: replyModel, message: { id: "reply-message", role: "assistant" } },
      { type: "turn/end", turn: 1, reason: "completed" },
    ].map((event, index) => ({ ...event, eventId: `reply-${index}`, sessionId: "shared-session", seq: index + 1, createdAt: new Date().toISOString() }))
    await Promise.all([
      writeFile(join(directory, "示例.ts"), "export const viewer = true\n" + Array.from({ length: 180 }, (_, index) => `// line ${index + 2}\n`).join("")),
      writeFile(join(directory, "慢文件.txt"), "旧预览结果"),
      writeFile(join(workspace, "笔记.txt"), "Minou 纯文本"),
      writeFile(join(workspace, "说明.md"), "# 本地 Markdown\n\n| 功能 | 状态 |\n| --- | --- |\n| 树 | **可用** |\n\n[链接](https://example.test/)\n"),
      writeFile(join(workspace, "文档.pdf"), fixturePdf()),
      writeFile(join(workspace, "损坏.pdf"), "invalid"),
      writeFile(join(workspace, "数据.bin"), Buffer.from([0, 255])),
      writeFile(join(workspace, "图片.png"), nativeImage.createFromBitmap(Buffer.from([0, 0, 255, 255]), { width: 1, height: 1 }).toPNG()),
    ])

    const rendererErrors = []
    const requests = []
    let rejectBranch = true
    const slowFile = new Promise((resolve) => { releaseSlowFile = resolve })
    window = new BrowserWindow({ show: false, width: 1200, height: 800, webPreferences: {
      preload: join(process.cwd(), "dist/src/preload/index.js"),
      contextIsolation: true, nodeIntegration: false, sandbox: false, backgroundThrottling: false,
    } })
    const wc = window.webContents
    const trusted = createTrustedIpcMain(ipcMain, (event) => event.sender === wc && event.senderFrame === wc.mainFrame)
    registerStartupDataIpcHandlers(trusted, paths)
    registerWindowIpcHandlers(trusted, BrowserWindow)
    trusted.handle(SESSION_IPC_CHANNELS.getSessionData, (_event, projectId, sessionId) => ({
      projectId, sessionId, kind: "ordinary", events: projectId === emptyProjectId || projectId === "default" ? [] : replyEvents, streamEvents: [], latestSeq: replyEvents.length,
      summary: { sessionId, name: "另一个对话", updatedAt: new Date().toISOString() },
      control: { revision: 1, throughSeq: replyEvents.length, currentModel: replyModel, sandboxMode: "sandbox-full-access", phase: "idle", currentTurn: 1, pendingMessages: [], discardedMessages: [] },
    }))
    new TagManager(trusted).register(window)
    registerFileExplorerIpc({
      handle(channel, listener) {
        trusted.handle(channel, async (event, ...args) => {
          requests.push([channel, ...args])
          if (channel === channels.list && args[1] === "子目录/" && rejectBranch) {
            rejectBranch = false
            throw new Error("注入分支读取失败")
          }
          const result = await listener(event, ...args)
          if (channel === channels.read && args[1] === "子目录/慢文件.txt") await slowFile
          return result
        })
      },
    }, paths.workspaceDatabasePath, undefined, paths.rootDir, {
      async pick() { return undefined },
      async show() { assert.fail("取消菜单时不应打开资源管理器") },
      copy() { assert.fail("取消菜单时不应写入剪贴板") },
    })
    wc.on("console-message", (details) => { if (details.level === "error") rendererErrors.push(details.message) })
    const remoteRequests = []
    wc.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, ({ url }, callback) => {
      remoteRequests.push(url)
      callback({ cancel: true })
    })
    await window.loadFile(html)

    const evaluate = async (script) => {
      try {
        return await wc.executeJavaScript(script)
      } catch (error) {
        throw new Error(`${script}\n${error.message}\n${rendererErrors.join("\n")}`, { cause: error })
      }
    }
    const visiblePage = ".chat-browser-explorer-page:not([hidden])"
    const tree = `document.querySelector('${visiblePage} .file-explorer-tree')?.shadowRoot`
    const row = (path) => `${tree}?.querySelector(${JSON.stringify(`[data-item-path="${path}"]`)})`
    const preview = `document.querySelector('${visiblePage} .file-explorer-preview')`
    const editable = `${preview}?.querySelector('diffs-container')?.shadowRoot?.querySelector('[contenteditable="true"]')`
    const markdownPreviewButton = `[...${preview}.querySelectorAll('button')].find(button => button.textContent === 'Markdown 预览')`
    const button = (label) => `document.querySelector(${JSON.stringify(`button[aria-label="${label}"]`)})`
    const click = (element) => evaluate(`${element}.click()`)
    const width = () => evaluate("Number(document.querySelector('.file-explorer-divider').getAttribute('aria-valuenow'))")
    const lists = () => requests.filter(([channel]) => channel === channels.list).map((request) => request[2])
    const reads = () => requests.filter(([channel]) => channel === channels.read).map((request) => request[2])

    /** 等待浏览器提交画面。 @param name 截图文件名。 */
    async function capture(name) {
      await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
      await writeFile(join(process.cwd(), "dist", name), (await wc.capturePage()).toPNG())
    }

    /** 等待 React、IPC 或 Chromium 绘制完成。 @param label 断言说明。 @param check 条件。 */
    async function until(label, check) {
      const deadline = Date.now() + 7000
      while (Date.now() < deadline) {
        if (await check()) return
        await new Promise((resolve) => setTimeout(resolve, 30))
      }
      assert.fail(`${label}\n${await evaluate("document.body.innerText")}\n${rendererErrors.join("\n")}`)
    }

    await evaluate("location.hash = '#/sessions/default/shared-session'")
    await until("浏览器入口", () => evaluate(`Boolean(${button("展开内置浏览器")})`))
    await click(button("展开内置浏览器"))
    await click(button("打开项目文件"))
    await until("默认会话显示内置文件", () => evaluate(`Boolean(${row("内置.txt")})`))
    await click(row("内置.txt"))
    await until("默认会话内置文件可直接编辑", () => evaluate(`${editable}?.textContent === "default"`))
    await click(button("关闭 项目文件"))
    await evaluate(`location.hash = '#/sessions/${emptyProjectId}/shared-session'`)
    await until("无关联目录的项目可打开文件树", () => evaluate(`!${button("打开项目文件")}.disabled`))
    await click(button("打开项目文件"))
    await until("无关联目录的项目显示内置文件", () => evaluate(`Boolean(${row("内置.txt")})`))
    await click(button("关闭 项目文件"))
    await evaluate(`location.hash = ${JSON.stringify(projectRoute)}`)
    requests.length = 0
    await until("项目关联目录可打开", () => evaluate(`!${button("打开项目文件")}.disabled`))
    await until("最终回复的文件链接", () => evaluate("document.querySelectorAll('.final-answer a').length === 5"))
    assert.deepEqual(await evaluate(`[...document.querySelectorAll('.final-answer span')]
      .filter(node => ['相对页面', '上级配置', '相对源码'].includes(node.textContent))
      .map(node => node.textContent)`), ["相对页面", "上级配置", "相对源码"])
    const beforeRelativeClick = await evaluate("location.href")
    await evaluate("document.querySelector('.final-answer strong').click()")
    assert.equal(await evaluate("location.href"), beforeRelativeClick)
    assert.equal(await evaluate("Boolean(document.querySelector('[aria-label=文件预览]'))"), false)
    const replyLink = (index) => `document.querySelectorAll('.final-answer a')[${index}]`
    await click(replyLink(0))
    const browserContents = (url) => window.contentView.children.find((view) => view.webContents?.getURL() === url)?.webContents
    const fileUrl = pathToFileURL(replyHtml).href
    await until("HTML 作为顶层网页加载本地和远程 CSS", async () => {
      const contents = browserContents(fileUrl)
      return contents && await contents.executeJavaScript(`window.top === window.self
        && document.querySelector('h1')?.textContent === '中文页面'
        && getComputedStyle(document.documentElement).backgroundColor === 'rgb(18, 105, 60)'
        && getComputedStyle(document.querySelector('button')).color === 'rgb(18, 52, 86)'`)
    })
    const page = browserContents(fileUrl)
    assert.equal(await page.executeJavaScript("typeof window.minou + '/' + typeof window.require"), "undefined/undefined")
    await page.executeJavaScript("document.querySelector('button').click()")
    await until("本地 JS、远程 JS 和 API 请求执行", () => page.executeJavaScript(
      "document.querySelector('output').textContent === 'API 返回值 · CDN 脚本'",
    ))
    await page.executeJavaScript("document.querySelector('#popup').click()")
    await until("允许打开弹出标签", async () => {
      const popup = browserContents(origin + "/popup")
      return popup && await popup.executeJavaScript("document.querySelector('h1')?.textContent") === "Popup"
    })
    const popup = browserContents(origin + "/popup")
    assert.equal(await popup.executeJavaScript("typeof window.minou + '/' + typeof window.require"), "undefined/undefined")
    await until("弹出标签已登记", () => evaluate(`Boolean(${button("关闭 Popup")})`))
    await click(button("关闭 Popup"))
    await page.executeJavaScript("document.querySelector('#next').click()")
    await until("允许跳往相邻本地 HTML", () => page.getTitle() === "Next")
    await page.executeJavaScript("document.querySelector('form').requestSubmit()")
    await until("允许表单 POST 导航", () => page.getTitle() === "Submitted")
    assert.ok(pageRequests.some(([method, url]) => method === "POST" && url === "/submit"))
    await click(replyLink(1))
    await until("绝对路径引用按代码预览", () => evaluate(
      "document.querySelector('[aria-label=文件预览] diffs-container')?.shadowRoot?.textContent.includes('export const viewer')",
    ))
    const tabCount = await evaluate("document.querySelectorAll('.chat-browser-tab').length")
    for (const [index, line] of [[3, 120], [4, 45]]) {
      await click(replyLink(index))
      await until(`滚动并高亮第 ${line} 行`, () => evaluate(`(() => {
        const pane = document.querySelector('[aria-label=文件预览] .file-explorer-preview')
        const row = pane?.querySelector('diffs-container')?.shadowRoot?.querySelector('[data-line="${line}"][data-selected-line]')
        if (!row) return false
        const visible = pane.getBoundingClientRect()
        const target = row.getBoundingClientRect()
        return pane.scrollTop > 0 && target.top >= visible.top && target.bottom <= visible.bottom
      })()`))
      assert.equal(await evaluate("document.querySelectorAll('.chat-browser-tab').length"), tabCount)
    }
    await click(replyLink(2))
    await until("拒绝图片引用并保留当前对话", () => evaluate(
      "document.querySelector('[aria-label=文件预览] [role=alert]')?.textContent.includes('仅支持代码') && !!document.querySelector('.final-answer')",
    ))
    for (const label of ["关闭 图片.png", "关闭 示例.ts", "关闭 Submitted"]) await click(button(label))
    if (await evaluate(`Boolean(${button("展开内置浏览器")})`)) await click(button("展开内置浏览器"))
    await click(button("打开项目文件"))
    await until("根目录列表", () => evaluate(`Boolean(${row("说明.md")})`))
    assert.deepEqual(lists(), [""])
    assert.equal(await evaluate("document.querySelectorAll('.chat-browser-tab').length"), 2)
    assert.equal(await evaluate("Boolean(document.querySelector('.chat-browser-address'))"), false)

    await click(row("说明.md"))
    await until("Markdown 默认打开源码编辑器", () => evaluate(`Boolean(${editable})`))
    await click(markdownPreviewButton)
    await until("Markdown 标题、GFM 表格和静态链接", () => evaluate(`(() => {
      const preview = ${preview};
      return preview.querySelector('h1')?.textContent === '本地 Markdown'
        && !!preview.querySelector('table strong') && !preview.querySelector('a[href]');
    })()`))
    await click(row("子目录/"))
    await until("目录读取失败可重试", () => evaluate(`Boolean(${button("重试读取 子目录/")})`))
    await click(button("重试读取 子目录/"))
    await until("加载子目录的直属条目", () => evaluate(`Boolean(${row("子目录/示例.ts")})`))
    assert.deepEqual(lists(), ["", "子目录/", "子目录/"])
    const menuTargets = () => requests.filter(([channel]) => channel === channels.contextMenu).map((request) => request.slice(2))
    const contextClick = (element) => evaluate(`${element}.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, composed: true, button: 2,
    }))`)
    await contextClick(row("子目录/示例.ts"))
    await until("右键未选中文件", () => menuTargets().length === 1)
    await contextClick(row("子目录/"))
    await until("右键目录", () => menuTargets().length === 2)
    await contextClick(`document.querySelector('${visiblePage} .file-explorer-root')`)
    await until("右键根目录标题", () => menuTargets().length === 3)
    assert.deepEqual(menuTargets(), [["子目录/示例.ts", "file"], ["子目录/", "directory"], ["", "directory"]])
    assert.equal(await evaluate(`${preview}.querySelector('h1')?.textContent`), "本地 Markdown")
    assert.deepEqual(reads(), ["说明.md"])
    await click(row("子目录/示例.ts"))
    await until("代码语法高亮", () => evaluate(`(() => {
      const code = ${preview}.querySelector('diffs-container')?.shadowRoot?.querySelector('[data-code]');
      return code?.textContent.includes('export const viewer') && !!code.querySelector('span[style]');
    })()`))
    const sourcePath = join(directory, "示例.ts")
    const originalSource = await readFile(sourcePath, "utf8")
    await until("打开代码后立即可编辑", () => evaluate(`Boolean(${editable})`))
    const editorPoint = await evaluate(`(() => {
      const line = ${editable}.querySelector('[data-line="1"]')
      line.scrollIntoView({ block: 'center' })
      const rect = line.getBoundingClientRect()
      return { x: Math.round(rect.left + 3), y: Math.round(rect.top + rect.height / 2) }
    })()`)
    wc.sendInputEvent({ type: "mouseDown", ...editorPoint, button: "left", clickCount: 1 })
    wc.sendInputEvent({ type: "mouseUp", ...editorPoint, button: "left", clickCount: 1 })
    await evaluate(`${editable}.focus()`)
    await wc.insertText("/* local edit */")
    await until("直接输入后显示未保存", () => evaluate(`${preview}.querySelector('[role=status]')?.textContent === '未保存'`))
    await evaluate("window.originalConfirm = window.confirm; window.confirm = () => false; void 0")
    await click(button("关闭 项目文件"))
    assert.equal(await evaluate(`${editable}.textContent.includes('local edit')`), true, "取消关闭后保留未保存的修改")
    await evaluate("window.confirm = window.originalConfirm; delete window.originalConfirm")
    await click(row("说明.md"))
    await until("可切换到另一份文件", () => evaluate(`${editable}?.textContent.includes('本地 Markdown')`))
    await click(row("子目录/示例.ts"))
    await until("切回文件恢复草稿", () => evaluate(`${editable}?.textContent.includes('local edit')`))
    const saveShortcut = async () => {
      await evaluate(`${editable}.focus()`)
      for (const type of ["keyDown", "keyUp"]) wc.sendInputEvent({ type, keyCode: "S", modifiers: ["control"] })
    }
    await writeFile(sourcePath, "// external edit\n")
    await saveShortcut()
    await until("外部改动会阻止覆盖", () => evaluate(`${preview}.querySelector('[role=alert]')?.textContent.includes('磁盘上更改')`))
    assert.equal(await readFile(sourcePath, "utf8"), "// external edit\n")
    assert.equal(await evaluate(`${editable}.textContent.includes('local edit')`), true)
    await writeFile(sourcePath, originalSource)
    await saveShortcut()
    await until("Ctrl+S 写回实际文件", async () => (await readFile(sourcePath, "utf8")).includes("/* local edit */"))
    await until("保存成功后保留编辑器并清除未保存", () => evaluate(`Boolean(${editable}) && !${preview}.querySelector('[role=status]')`))
    await click(row("子目录/慢文件.txt"))
    await until("慢读取已开始", () => reads().includes("子目录/慢文件.txt"))
    await click(row("笔记.txt"))
    await until("纯文本可直接编辑", () => evaluate(`${editable}?.textContent === 'Minou 纯文本'`))
    releaseSlowFile()
    await click(row("子目录/"))
    assert.equal(await evaluate(`Boolean(${row("子目录/示例.ts")})`), false)
    assert.equal(await evaluate(`${editable}?.textContent`), "Minou 纯文本")
    await click(row("子目录/"))
    await until("复用已加载分支", () => evaluate(`Boolean(${row("子目录/示例.ts")})`))
    assert.deepEqual(lists(), ["", "子目录/", "子目录/"])
    await click(row("子目录/空目录/"))
    await until("空目录仍可按需读取", () => lists().includes("子目录/空目录/"))

    await click(button("收起文件树"))
    assert.equal(await evaluate("document.querySelector('.file-explorer-sidebar').hidden"), true)
    assert.equal(await evaluate(`${editable}?.textContent`), "Minou 纯文本")
    await click(button("展开文件树"))
    await until("恢复树展开状态", () => evaluate(`Boolean(${row("子目录/示例.ts")})`))
    const divider = "document.querySelector('.file-explorer-divider')"
    await until("分栏测量已完成", () => evaluate(`Number(${divider}.getAttribute('aria-valuemax')) > Number(${divider}.getAttribute('aria-valuemin')) + 40`))
    const minimumWidth = await evaluate(`Number(${divider}.getAttribute('aria-valuemin'))`)
    await evaluate(`${divider}.focus()`)
    for (const type of ["keyDown", "keyUp"]) wc.sendInputEvent({ type, keyCode: "Home" })
    await until("键盘调至最小右栏宽度", async () => await width() === minimumWidth)
    for (const type of ["keyDown", "keyUp"]) wc.sendInputEvent({ type, keyCode: "Left" })
    await until("键盘加宽右栏", async () => await width() === minimumWidth + 16)
    const beforeDrag = await width()
    const point = await evaluate(`(() => {
      const rect = document.querySelector('.file-explorer-divider').getBoundingClientRect()
      return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + 100) }
    })()`)
    wc.sendInputEvent({ type: "mouseMove", ...point })
    wc.sendInputEvent({ type: "mouseDown", ...point, button: "left", clickCount: 1 })
    wc.sendInputEvent({ type: "mouseMove", x: point.x - 20, y: point.y, button: "left" })
    wc.sendInputEvent({ type: "mouseUp", x: point.x - 20, y: point.y, button: "left", clickCount: 1 })
    await until("拖动调宽右栏", async () => await width() > beforeDrag)

    await click(row("图片.png"))
    await until("图片解码", () => evaluate(`${preview}.querySelector('img')?.naturalWidth === 1`))
    await click(row("数据.bin"))
    await until("未知类型元数据", () => evaluate(`${preview}.innerText.includes('2 字节') && ${preview}.innerText.includes('无法预览')`))
    await click(row("损坏.pdf"))
    await until("损坏 PDF 提示", () => evaluate(`${preview}.innerText.includes('无法打开此 PDF')`))
    await click(row("文档.pdf"))
    const pixel = (channel) => `(() => {
      const canvas = ${preview}?.querySelector('canvas:not([hidden])');
      if (!canvas?.getClientRects().length) return false;
      const rgba = canvas.getContext('2d').getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data;
      return rgba[${channel}] === 255 && rgba[${1 - channel}] === 0 && rgba[2] === 0;
    })()`
    await until("PDF 第一页实际绘制", () => evaluate(pixel(0)))
    await evaluate(`[...${preview}.querySelectorAll('button')].find(button => button.textContent === '下一页').click()`)
    await until("PDF 第二页实际绘制", () => evaluate(pixel(1)))

    const explorerHandle = requests.find(([channel]) => channel === channels.list)[1]
    await click(button("新建网页"))
    await until("切到空白网页", () => evaluate("Boolean(document.querySelector('.chat-browser-address'))"))
    await click(`document.querySelector('button[title="项目文件"]')`)
    await until("标签切回保留 PDF 页码", () => evaluate(pixel(1)))
    await evaluate("location.hash = '#/sessions/default/1c49a914-f46e-45ab-9dc7-a9b203a40616'")
    await until("另一个对话隐藏原查看器", () => evaluate(`!document.querySelector('${visiblePage}')`))
    await evaluate(`location.hash = ${JSON.stringify(projectRoute)}`)
    await until("对话切回保留 PDF 页码", () => evaluate(pixel(1)))
    const split = "document.querySelector('.chat-browser-split')"
    wc.debugger.attach()
    await wc.debugger.sendCommand("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
    })
    await until("浏览器分栏已稳定", () => evaluate(`${split}.dataset.moving === 'false'`))
    assert.equal(await evaluate("document.querySelector('.chat-browser-tabs').lastElementChild.matches('.browser-toggle[aria-expanded=true]')"), true)
    assert.equal(await evaluate("Boolean(document.querySelector('.panel-header .browser-toggle, .panel-header [aria-label=\"在当前空间新建聊天\"]'))"), false)
    assert.equal(await evaluate("Boolean(document.querySelector('.chat-browser-tabs [aria-label=\"新建网页\"]'))"), true)
    const alignedHeader = `(() => {
      const header = document.querySelector('.panel-header').getBoundingClientRect()
      const tabs = document.querySelector('.chat-browser-tabs').getBoundingClientRect()
      const divider = document.querySelector('.chat-browser-divider').getBoundingClientRect()
      return Math.abs(header.top - tabs.top) < 1
        && Math.abs(header.right - divider.left) < 1
        && Math.abs(tabs.left - divider.right) < 1
    })()`
    assert.equal(await evaluate(alignedHeader), true, "会话页头与浏览器标签栏共用分栏顶边")
    const thinDivider = `(() => {
      const header = document.querySelector('.panel-header')
      const tabs = document.querySelector('.chat-browser-tabs')
      const line = document.querySelector('.chat-browser-divider')
      return getComputedStyle(header).backgroundColor === getComputedStyle(tabs).backgroundColor &&
        line.getBoundingClientRect().width === 1 &&
        getComputedStyle(line, '::before').width === '8px' && getComputedStyle(line).cursor === 'col-resize'
    })()`
    assert.equal(await evaluate(thinDivider), true, "浅色标题栏之间只留一条 1px 的分隔线")
    const chatDivider = "document.querySelector('.chat-browser-divider')"
    const splitPercent = () => evaluate(`Number(${chatDivider}.getAttribute('aria-valuenow'))`)
    const startPercent = await splitPercent()
    await evaluate(`${chatDivider}.focus()`)
    for (const type of ["keyDown", "keyUp"]) wc.sendInputEvent({ type, keyCode: "Left" })
    await until("方向键调整分栏", async () => await splitPercent() === startPercent - 5)
    await until("调整分栏后页头仍然对齐", () => evaluate(`${split}.dataset.moving === 'false' && ${alignedHeader}`))
    const dragPoint = await evaluate(`(() => {
      const line = ${chatDivider}
      const bounds = line.getBoundingClientRect()
      const x = Math.floor(bounds.left) - 4
      const y = Math.round(bounds.top + 18)
      return { x, y, hitsDivider: document.elementFromPoint(x, y) === line }
    })()`)
    assert.equal(dragPoint.hitsDivider, true, "鼠标可以命中 1px 分隔线左侧的透明拖拽区")
    wc.sendInputEvent({ type: "mouseMove", x: dragPoint.x, y: dragPoint.y })
    wc.sendInputEvent({ type: "mouseDown", x: dragPoint.x, y: dragPoint.y, button: "left", clickCount: 1 })
    wc.sendInputEvent({ type: "mouseMove", x: dragPoint.x + 36, y: dragPoint.y, button: "left" })
    wc.sendInputEvent({ type: "mouseUp", x: dragPoint.x + 36, y: dragPoint.y, button: "left", clickCount: 1 })
    await until("从透明区拖动后分栏变化并保持对齐", async () => await splitPercent() > startPercent - 5 &&
      await evaluate(`${split}.dataset.moving === 'false' && ${alignedHeader}`))
    /** @param opening 要采样的是展开还是收起。 @returns 按帧采样的分栏宽度及最终可见状态。 */
    const sampleBrowserToggle = (opening) => evaluate(`new Promise(resolve => {
      const pane = document.querySelector('#chat-browser-pane')
      const split = ${split}
      const start = Number(split.style.getPropertyValue('--chat-split-percent'))
      const positions = [start]
      const paintedFrames = []
      const content = pane.querySelector('.chat-browser-tabs')
      // 隐藏窗口的原生帧可能每秒只触发一次。用固定的帧步长采样真实组件。
      const requestFrame = window.requestAnimationFrame
      const cancelFrame = window.cancelAnimationFrame
      const pending = new Map()
      let id = 0
      let now = performance.now()
      window.requestAnimationFrame = callback => {
        pending.set(++id, callback)
        return id
      }
      window.cancelAnimationFrame = id => pending.delete(id)
      ${button(opening ? "展开内置浏览器" : "收起内置浏览器")}.click()
      const timer = setInterval(() => {
        now += 1000 / 60
        for (const [id, callback] of [...pending]) {
          if (pending.delete(id)) callback(now)
        }
        positions.push(Number(split.style.getPropertyValue('--chat-split-percent')))
        if (!pane.hidden) paintedFrames.push(content.checkVisibility())
        if ((pane.hidden === ${opening} || split.dataset.moving !== 'false') && positions.length < 120) return
        clearInterval(timer)
        window.requestAnimationFrame = requestFrame
        window.cancelAnimationFrame = cancelFrame
        resolve({ start, positions, hidden: pane.hidden, paintedFrames })
      }, 8)
    })`)
    const closing = await sampleBrowserToggle(false)
    assert.equal(closing.hidden, true)
    assert.ok(closing.positions.some(value => value > closing.start + 5 && value < 95),
      `收起应经过中间宽度，实际采样 ${JSON.stringify(closing)}`)
    assert.equal(closing.positions.at(-1), 100)
    assert.ok(closing.positions.every((value, idx, positions) => value <= 100 && (idx === 0 || value >= positions[idx - 1])),
      "收起宽度单向到达边界，无回弹")
    assert.ok(closing.paintedFrames.length > 0 && closing.paintedFrames.every((visible) => !visible),
      "收起过程中保留分栏宽度动画，标签栏内容全程不可见")
    const opening = await sampleBrowserToggle(true)
    assert.equal(opening.hidden, false)
    assert.equal(opening.positions.at(-1), closing.start)
    assert.equal(opening.paintedFrames.at(-1), true, "重新展开后标签栏内容可见")
    assert.ok(opening.positions.some(value => value < 95 && value > closing.start + 5), "展开应经过中间宽度")
    assert.ok(opening.positions.every((value, idx, positions) => value >= closing.start && (idx === 0 || value <= positions[idx - 1])),
      "展开宽度单向到达保存的分栏位置")
    await until("展开浏览器保留 PDF", () => evaluate(pixel(1)))
    await wc.debugger.sendCommand("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    })
    await click(button("铺满工作区"))
    await until("铺满工作区时仍能从标签栏收起", () => evaluate("Boolean(document.querySelector('.chat-browser-tabs [aria-label=\"恢复分栏\"]') && document.querySelector('.chat-browser-tabs > .browser-toggle'))"))
    await click(button("恢复分栏"))
    await until("恢复分栏", () => evaluate("Boolean(document.querySelector('.chat-browser-divider'))"))
    await evaluate(`${button("收起内置浏览器")}.focus(); ${button("收起内置浏览器")}.click()`)
    assert.equal(await evaluate("document.querySelector('#chat-browser-pane').hidden"), true, "减少动效时立即收起")
    assert.equal(await evaluate("document.activeElement.matches('.panel-header .browser-toggle[aria-expanded=false]')"), true, "收起后焦点回到页头开关")
    assert.equal(await evaluate("Boolean(document.querySelector('.panel-header [aria-label=\"在当前空间新建聊天\"]'))"), true)
    await evaluate(`${button("展开内置浏览器")}.click()`)
    await until("减少动效时展开保留 PDF", () => evaluate(pixel(1)))
    assert.equal(await evaluate("document.activeElement.matches('.chat-browser-tabs .browser-toggle[aria-expanded=true]')"), true, "展开后焦点跟随开关进入标签栏")
    wc.debugger.detach()
    await capture("file-explorer-light.png")

    await click(button("切换深色外观"))
    await until("深色标题栏之间同样只留 1px 分隔线", () => evaluate("document.documentElement.dataset.theme === 'dark' && " + thinDivider))
    window.setContentSize(800, 680)
    await until("窄窗深色布局", () => evaluate(`innerWidth === 800 && document.documentElement.dataset.theme === 'dark'
      && ${preview}.clientWidth > document.querySelector('.file-explorer-sidebar').clientWidth
      && document.querySelector('.file-explorer-sidebar').clientWidth > 100`))
    assert.equal(await evaluate("Boolean(document.querySelector('.chat-browser-tabs > .browser-toggle[aria-expanded=true]'))"), true, "窄窗同样从标签栏收起浏览器")
    await click(row("说明.md"))
    await until("窄窗 Markdown 源码编辑", () => evaluate(`Boolean(${editable})`))
    await click(markdownPreviewButton)
    await until("窄窗 Markdown 预览", () => evaluate(`${preview}.querySelector('h1')?.textContent === '本地 Markdown'`))
    await capture("file-explorer-dark.png")
    const switcher = `document.querySelector('select[aria-label="项目文件夹"]')`
    assert.deepEqual(await evaluate(`[...${switcher}.options].map(option => option.textContent.trim())`), ["资源样例", "第二个目录", "内置工作目录"])
    const beforeSwitch = await width()
    const count = await evaluate("document.querySelectorAll('.chat-browser-tab').length")
    await evaluate(`${switcher}.value = ${JSON.stringify(second)}; ${switcher}.dispatchEvent(new Event("change", { bubbles: true }))`)
    await until("切换到第二个项目目录", () => evaluate(`Boolean(${row("另一份.txt")})`))
    assert.equal(await width(), beforeSwitch)
    assert.equal(await evaluate("document.querySelectorAll('.chat-browser-tab').length"), count)
    assert.equal(await evaluate(`${preview}.innerText`), "从文件树选择要查看的文件")
    await until("切换目录释放旧句柄", () => requests.some(([channel, handle]) => channel === channels.close && handle === explorerHandle))
    await assert.rejects(evaluate(`window.minouBrowser.listExplorerDirectory(${JSON.stringify(explorerHandle)}, "")`), /目录访问已失效/)
    await click(row("另一份.txt"))
    await until("编辑第二个项目目录的文件", () => evaluate(`${editable}?.textContent === "另一个项目目录的文件"`))
    const secondHandle = requests.filter(([channel]) => channel === channels.list).at(-1)[1]
    await evaluate("location.hash = '#/sessions/default/shared-session'")
    await until("共享会话 ID 也按项目隔离项目文件", () => evaluate(`!document.querySelector('${visiblePage}') && !document.querySelector('button[title="项目文件"]')`))
    await evaluate(`location.hash = ${JSON.stringify(projectRoute)}`)
    await until("切回项目保留选中目录", () => evaluate(`${editable}?.textContent === "另一个项目目录的文件"`))
    await click(button("关闭 项目文件"))
    await until("关闭标签释放当前目录", () => requests.some(([channel, handle]) => channel === channels.close && handle === secondHandle))
    assert.deepEqual(remoteRequests, [])
    assert.deepEqual(rendererErrors, [])
    console.log("electron-file-explorer.test.cjs: editing, Ctrl+S, conflict recovery, previews, tree and tab lifecycle passed")
  } finally {
    webServer?.close()
    releaseSlowFile()
    if (window && !window.isDestroyed()) window.destroy()
    assert.ok(resolve(profile).startsWith(resolve(tmpdir()) + sep))
    await rm(profile, { recursive: true, force: true }).catch((error) => {
      if (process.platform !== "win32" || !["EBUSY", "EPERM"].includes(error.code)) throw error
    })
  }
}

const timeout = setTimeout(() => { console.error("File Explorer test timed out"); app.exit(1) }, 45000)
void main().then(() => { clearTimeout(timeout); app.exit(0) }, (error) => {
  console.error(error)
  clearTimeout(timeout)
  app.exit(1)
})
