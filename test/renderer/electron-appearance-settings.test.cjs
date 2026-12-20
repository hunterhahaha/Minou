/** 真实 Electron 页面外观设置验收测试：覆盖全部基础选项、浅深独立配色、非法校验、预览、持久化与默认重置。 */
const assert = require("node:assert/strict")
const { mkdtemp, rm, writeFile } = require("node:fs/promises")
const { tmpdir } = require("node:os")
const { join, resolve, sep } = require("node:path")
const { app, BrowserWindow, ipcMain } = require("electron")
const { initializeConfigFilesSnapshot } = require("../../dist/src/main/config-files.js")
const { registerStartupDataIpcHandlers } = require("../../dist/src/main/startup-data-ipc.js")
const { registerModelIpcHandlers } = require("../../dist/src/main/provider-ipc.js")
const { registerWindowIpcHandlers } = require("../../dist/src/main/window-ipc.js")

let profile, window

app.disableHardwareAcceleration()
app.on("window-all-closed", () => {})

/**
 * 等待异步条件在限定时间内满足。
 * @param label 超时错误说明。
 * @param condition 返回布尔值的异步检查函数。
 * @returns 条件满足后解析。
 */
async function until(label, condition) {
  const deadline = Date.now() + 10_000
  while (!(await condition())) {
    if (Date.now() >= deadline) throw new Error("外观设置等待超时：" + label)
    await new Promise((done) => setTimeout(done, 20))
  }
}

/** @param script 在渲染进程执行的表达式。 @returns 执行结果。 */
const evaluate = (script) => window.webContents.executeJavaScript(script)

/** @param selector 目标控件选择器。 @returns 点击完成。 */
async function click(selector) {
  await evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node || node.disabled) throw new Error('控件不可用 ' + ${JSON.stringify(selector)})
    node.click()
  })()`)
}

/** @param label 下拉控件的 aria-label。 @param value 目标值。 @returns change 事件派发完成。 */
async function selectOption(label, value) {
  await evaluate(`(() => {
    const node = document.querySelector('select[aria-label=' + ${JSON.stringify(JSON.stringify(label))} + ']')
    if (!node || node.disabled) throw new Error('下拉框不可用 ' + ${JSON.stringify(label)})
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(node, ${JSON.stringify(value)})
    node.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
}

/** @param label 文本框的 aria-label。 @param value 新值。 @param submitKey 结束按键（Enter / Escape）。 @returns 输入完成。 */
async function fillColorText(label, value, submitKey = "Enter") {
  await evaluate(`(() => {
    const node = document.querySelector('input[type="text"][aria-label=' + ${JSON.stringify(JSON.stringify(label))} + ']')
    if (!node || node.disabled) throw new Error('输入框不可用 ' + ${JSON.stringify(label)})
    node.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(node, ${JSON.stringify(value)})
    node.dispatchEvent(new Event('input', { bubbles: true }))
    node.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(submitKey)}, bubbles: true }))
  })()`)
}

/** @param name 输出到 dist 下的截图名（不含后缀）。 @returns 截图保存完成。 */
async function screenshot(name) {
  await evaluate("document.getAnimations().forEach(animation => { if (animation.effect?.getComputedTiming().endTime !== Infinity) animation.finish() })")
  await evaluate("new Promise(resolve => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(resolve)), 120))")
  await writeFile(join(process.cwd(), "dist", name + ".png"), (await window.webContents.capturePage()).toPNG())
}

/** @returns 完整外观设置交互验收通过。 */
async function main() {
  profile = await mkdtemp(join(tmpdir(), "minou-appearance-settings-"))
  app.setPath("userData", join(profile, "electron"))
  const snapshot = await initializeConfigFilesSnapshot(profile)
  await app.whenReady()
  registerWindowIpcHandlers(ipcMain, BrowserWindow)
  registerStartupDataIpcHandlers(ipcMain, snapshot.paths)
  registerModelIpcHandlers(ipcMain, snapshot.paths)

  window = new BrowserWindow({
    show: false,
    width: 1200,
    height: 800,
    webPreferences: {
      preload: join(process.cwd(), "dist/src/preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  })
  await window.loadFile(join(process.cwd(), "dist/src/renderer/index.html"))
  await until("首页加载", () => evaluate("Boolean(document.querySelector('.sidebar-settings'))"))
  assert.equal(await evaluate("document.documentElement.dataset.theme"), "light")
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.main-panel')).backgroundColor"), "rgb(255, 255, 255)")

  await click(".sidebar-settings")
  await until("设置页打开", () => evaluate("Boolean(document.querySelector('.settings-nav-option'))"))
  await evaluate("[...document.querySelectorAll('.settings-nav-option')].find(node => node.textContent.trim() === '外观').click()")
  await until("外观分区渲染", () => evaluate("Boolean(document.querySelector('[aria-label=\"外观设置\"]'))"))
  assert.equal(await evaluate("document.querySelector('.settings-dialog-content').scrollWidth <= document.querySelector('.settings-dialog-content').clientWidth + 1"), true, "宽窗无横向溢出")

  await click('[role="radio"][aria-label="高对比度"]')
  await until("高对比度生效", () => evaluate("document.documentElement.dataset.contrast === 'strong'"))

  await selectOption("界面与正文字体", "serif")
  await selectOption("代码字体", "jetbrains")
  await selectOption("正文字号", "16")
  await click('[role="radio"][aria-label="宽屏 980px"]')
  await click('[role="radio"][aria-label="始终关闭动效"]')
  await until("基础外观变量生效", () => evaluate(`
    getComputedStyle(document.documentElement).getPropertyValue('--font-ui').includes('Noto Serif SC')
    && getComputedStyle(document.documentElement).getPropertyValue('--font-code').includes('JetBrains Mono')
    && getComputedStyle(document.documentElement).getPropertyValue('--font-size-prose').trim() === '16px'
    && getComputedStyle(document.documentElement).getPropertyValue('--chat-max-width').trim() === '980px'
    && document.documentElement.dataset.reducedMotion === 'reduce'
  `))

  await selectOption("主题预设", "warm-paper")
  await until("暖纸米白预设生效", () => evaluate("getComputedStyle(document.documentElement).getPropertyValue('--canvas').trim().toUpperCase() === '#FAF7F2'"))

  window.webContents.focus()
  await fillColorText("强调色色值", "#2f75c3", "Enter")
  await until("自定义强调色生效", () => evaluate(`
    getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().toUpperCase() === '#2F75C3'
    && document.querySelector('select[aria-label="主题预设"]').value === 'custom'
  `))

  await fillColorText("背景色色值", "invalid", "Enter")
  await until("非法色值提示并回滚", () => evaluate(`
    document.querySelector('.settings-toast[data-tone="error"]')?.textContent.includes('十六进制颜色值')
    && document.querySelector('input[type="text"][aria-label="背景色色值"]').value === '#FAF7F2'
  `))

  await fillColorText("强调色色值", "#0a0", "Escape")
  assert.equal(await evaluate("document.querySelector('input[type=\"text\"][aria-label=\"强调色色值\"]').value"), "#2F75C3", "Escape 撤销未提交草稿")

  await fillColorText("强调色色值", "#0a0", "Enter")
  await until("三位 Hex 展开提交", () => evaluate("getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().toUpperCase() === '#00AA00'"))
  await fillColorText("强调色色值", "#2F75C3", "Enter")
  await until("恢复强调色", () => evaluate("getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().toUpperCase() === '#2F75C3'"))

  await evaluate("document.querySelector('.appearance-preview-disclosure > summary').click()")
  await until("效果预览展开", () => evaluate("Boolean(document.querySelector('.appearance-preview-disclosure[open] .appearance-preview-canvas'))"))
  await evaluate("document.querySelector('.settings-dialog-content').scrollTop = 0")
  await screenshot("appearance-settings-light")
  await evaluate("document.querySelector('.settings-dialog-content').scrollTop = document.querySelector('.settings-dialog-content').scrollHeight")
  await screenshot("appearance-settings-light-preview")

  await click('[role="radio"][aria-label="深色"]')
  await until("深色模式生效", () => evaluate("document.documentElement.dataset.theme === 'dark'"))
  await selectOption("主题预设", "midnight")
  await until("午夜深蓝预设生效", () => evaluate("getComputedStyle(document.documentElement).getPropertyValue('--canvas').trim().toUpperCase() === '#111622'"))
  await evaluate("const s = document.querySelector('.appearance-preview-disclosure'); if (!s.open) s.querySelector('summary').click()")
  await screenshot("appearance-settings-dark")

  window.setContentSize(640, 760)
  await until("窄窗生效", () => evaluate("innerWidth === 640"))
  assert.equal(await evaluate("document.querySelector('.settings-dialog-content').scrollWidth <= document.querySelector('.settings-dialog-content').clientWidth + 1"), true, "窄窗无横向溢出")
  window.setContentSize(1200, 800)
  await until("恢复宽窗", () => evaluate("innerWidth === 1200"))

  await new Promise((done) => { window.webContents.once("did-finish-load", done); window.webContents.reload() })
  await until("重载后配置完整恢复", () => evaluate(`
    document.documentElement.dataset.theme === 'dark'
    && document.documentElement.dataset.contrast === 'strong'
    && document.documentElement.dataset.reducedMotion === 'reduce'
    && localStorage.getItem('minou.appearance') === 'dark'
    && getComputedStyle(document.documentElement).getPropertyValue('--canvas').trim().toUpperCase() === '#111622'
    && getComputedStyle(document.documentElement).getPropertyValue('--font-size-prose').trim() === '16px'
    && getComputedStyle(document.documentElement).getPropertyValue('--chat-max-width').trim() === '980px'
  `))

  await click(".sidebar-settings")
  await until("重开设置", () => evaluate("Boolean(document.querySelector('.settings-nav-option'))"))
  await evaluate("[...document.querySelectorAll('.settings-nav-option')].find(node => node.textContent.trim() === '外观').click()")
  await until("重开外观分区", () => evaluate("Boolean(document.querySelector('[aria-label=\"外观设置\"]'))"))
  await evaluate("[...document.querySelectorAll('button')].find(node => node.textContent.trim() === '恢复全部默认').click()")
  await until("恢复全部默认", () => evaluate(`
    document.documentElement.dataset.theme === 'light'
    && !document.documentElement.dataset.contrast
    && !document.documentElement.dataset.reducedMotion
    && document.documentElement.style.getPropertyValue('--canvas') === ''
    && getComputedStyle(document.querySelector('.main-panel')).backgroundColor === 'rgb(255, 255, 255)'
    && localStorage.getItem('minou.appearance') === 'light'
  `))

  await click('[role="radio"][aria-label="深色"]')
  await until("默认深色炭灰", () => evaluate(`
    document.documentElement.dataset.theme === 'dark'
    && document.documentElement.style.getPropertyValue('--canvas') === ''
    && getComputedStyle(document.querySelector('.main-panel')).backgroundColor === 'rgb(21, 21, 21)'
  `))

  console.log("electron-appearance-settings: 外观设置基础项、浅深独立配色、校验回滚、预览、窄窗、持久化与恢复默认均通过")
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
}).finally(async () => {
  if (window && !window.isDestroyed()) window.destroy()
  if (profile) {
    assert.ok(resolve(profile).startsWith(resolve(tmpdir()) + sep))
    await rm(profile, { recursive: true, force: true }).catch(() => {})
  }
  app.exit(process.exitCode ?? 0)
})
