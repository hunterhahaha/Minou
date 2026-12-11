/** 真实 Electron/preload/IPC/config.json 的 MXC 沙箱环境变量设置验收测试。 */
const assert = require("node:assert/strict")
const { mkdtemp, readFile, rm, writeFile } = require("node:fs/promises")
const { tmpdir } = require("node:os")
const { join, resolve, sep } = require("node:path")
const { app, BrowserWindow, ipcMain } = require("electron")
const { initializeConfigFilesSnapshot } = require("../../dist/src/main/config-files.js")
const { registerStartupDataIpcHandlers } = require("../../dist/src/main/startup-data-ipc.js")
const { registerModelIpcHandlers } = require("../../dist/src/main/provider-ipc.js")
const { registerWindowIpcHandlers } = require("../../dist/src/main/window-ipc.js")
const { SessionRuntimeGlobal } = require("../../dist/src/main/session-runtime-global.js")
const { MXC_ENVIRONMENT_CHANNELS } = require("../../dist/src/preload/session-api.js")
const { ToolRegistry, RenderRegistry } = require("../../dist/runtime/tools/src/tool-registry.js")

let profile, window, runtime, saveGate, releaseSave
let failRead = false, reads = 0, writes = 0

app.disableHardwareAcceleration()
app.on("window-all-closed", () => {})

/**
 * 等待异步条件在限定时间内满足。
 * @param label 超时错误说明。
 * @param condition 返回布尔值的异步检查函数。
 * @returns 条件满足后解析。
 * @throws Error 十秒内未满足条件。
 */
async function until(label, condition) {
  const deadline = Date.now() + 10_000
  while (!(await condition())) {
    if (Date.now() >= deadline) throw new Error("MXC 设置等待超时：" + label)
    await new Promise((done) => setTimeout(done, 20))
  }
}

/** @param script 在渲染进程执行的表达式。 @returns 表达式求值结果。 */
const evaluate = (script) => window.webContents.executeJavaScript(script)

/** @param selector 目标控件选择器。 @returns 点击完成。 */
async function click(selector) {
  await evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node || node.disabled) throw new Error('控件不可用 ' + ${JSON.stringify(selector)})
    node.click()
  })()`)
}

/** @param text 目标按钮的完整文本。 @returns 点击完成。 */
async function clickButtonText(text) {
  await evaluate(`(() => {
    const node = [...document.querySelectorAll('button')].find((item) => item.textContent.trim() === ${JSON.stringify(text)})
    if (!node || node.disabled) throw new Error('按钮不可用 ' + ${JSON.stringify(text)})
    node.click()
  })()`)
}

/** @param value 目标模式值。 @returns 下拉框受控变更完成。 */
async function selectMode(value) {
  await evaluate(`(() => {
    const node = document.querySelector('[aria-label="环境变量模式"]')
    if (!node || node.disabled) throw new Error('模式选择器不可用')
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(node, ${JSON.stringify(value)})
    node.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
}

/** @param value 待输入的环境变量名草稿。 @returns 受控输入完成。 */
async function fillVariable(value) {
  await evaluate(`(() => {
    const node = document.querySelector('[aria-label="新增排除变量名"]')
    if (!node || node.disabled) throw new Error('变量名输入框不可用')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(node, ${JSON.stringify(value)})
    node.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
}

/** @returns 当前页面展示的自定义排除变量名数组。 */
const renderedVariables = () => evaluate(`[...document.querySelectorAll('.mxc-variable-name')].map((node) => node.textContent.trim())`)

/** @returns 页面已结束加载或保存状态。 */
const idle = () => until("页面空闲", () => evaluate(`document.querySelector('[aria-label="MXC 沙箱设置"]')?.getAttribute('aria-busy') === 'false'`))

/**
 * 校验保存期间弹窗关闭、分区切换及 Escape 关闭均被阻止。
 * @returns 忙碌保护断言全部通过。
 */
async function assertBusyProtection() {
  assert.equal(await evaluate(`(() => {
    const section = document.querySelector('[aria-label="MXC 沙箱设置"]')
    const close = document.querySelector('[aria-label="关闭设置"]')
    const navs = [...document.querySelectorAll('.settings-nav-option')]
    const submit = section?.querySelector('button[type="submit"]')
    return section?.getAttribute('aria-busy') === 'true' &&
      Boolean(close?.disabled) &&
      navs.every((node) => node.disabled) &&
      submit?.textContent.trim() === '保存中…'
  })()`), true, "保存中应锁定外层关闭和分区导航")
  await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
  assert.equal(await evaluate(`Boolean(document.querySelector('.settings-dialog'))`), true, "保存中按 Escape 不应关闭设置")
}

/**
 * 运行完整 MXC 沙箱设置页面验收：加载重试、模式切换、规则增删、去重、拒绝小写、保存失败恢复、忙碌保护、重开回读与主题缩放。
 * @returns 全部验收断言通过。
 * @throws Error 任一断言或超时失败。
 */
async function main() {
  profile = await mkdtemp(join(tmpdir(), "minou-mxc-settings-"))
  app.setPath("userData", join(profile, "electron-user-data"))
  const { paths, config } = await initializeConfigFilesSnapshot(profile, { skipSkills: true })
  runtime = new SessionRuntimeGlobal(paths, new ToolRegistry(), new RenderRegistry(), null, config.mxcEnvironment)

  registerWindowIpcHandlers(ipcMain, BrowserWindow)
  registerStartupDataIpcHandlers(ipcMain, paths)
  registerModelIpcHandlers(ipcMain, paths)
  ipcMain.handle(MXC_ENVIRONMENT_CHANNELS.read, async () => {
    reads += 1
    if (failRead) {
      failRead = false
      throw new Error("注入 MXC 读取失败")
    }
    return runtime.getMxcEnvironmentConfig()
  })
  ipcMain.handle(MXC_ENVIRONMENT_CHANNELS.update, async (_event, input) => {
    writes += 1
    if (saveGate) await saveGate
    return runtime.setMxcEnvironmentConfig(input)
  })

  await app.whenReady()
  window = new BrowserWindow({
    show: false,
    width: 1200,
    height: 900,
    webPreferences: {
      preload: join(process.cwd(), "dist/src/preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  })
  await window.loadFile(join(process.cwd(), "dist/src/renderer/index.html"))
  await until("主界面就绪", () => evaluate(`Boolean(document.querySelector('.sidebar-settings'))`))
  assert.equal(reads, 0, "未打开 MXC 沙箱设置前不应提前读取")

  await click(".sidebar-settings")
  await until("设置弹窗打开", () => evaluate(`Boolean(document.querySelector('.settings-dialog'))`))

  failRead = true
  await clickButtonText("MXC 沙箱")
  await until("首次读取失败告警", () => evaluate(`Boolean(document.querySelector('[aria-label="MXC 沙箱设置"] [role="alert"]')) && document.querySelector('[aria-label="MXC 沙箱设置"]')?.getAttribute('aria-busy') === 'false'`))
  assert.match(await evaluate(`document.querySelector('[aria-label="MXC 沙箱设置"] [role="alert"]')?.textContent ?? ''`), /无法读取/)

  await clickButtonText("重试")
  await until("重试后加载完成", () => evaluate(`Boolean(document.querySelector('[aria-label="环境变量模式"]')) && document.querySelector('[aria-label="MXC 沙箱设置"]')?.getAttribute('aria-busy') === 'false'`))
  assert.equal(await evaluate(`document.querySelector('[aria-label="环境变量模式"]')?.value`), "sdk-default")
  assert.deepEqual(await renderedVariables(), [])
  assert.equal(await evaluate(`document.querySelector('[aria-label="MXC 沙箱设置"] button[type="submit"]')?.disabled`), true)
  assert.match(await evaluate(`document.querySelector('[aria-label="MXC 沙箱设置"]')?.textContent ?? ''`), /新启动的 MXC 进程/)

  // 切换至继承过滤模式
  await selectMode("inherit-filtered")
  assert.equal(await evaluate(`document.querySelector('[aria-label="环境变量模式"]')?.value`), "inherit-filtered")
  assert.equal(await evaluate(`document.querySelector('[aria-label="MXC 沙箱设置"] button[type="submit"]')?.disabled`), false)

  // 拒绝小写、通配符、空白与空输入
  await fillVariable("openai_api_key")
  assert.match(await evaluate(`document.querySelector('.settings-inline-error')?.textContent ?? ''`), /大写/)
  await clickButtonText("添加")
  assert.deepEqual(await renderedVariables(), [], "包含小写字母的变量名不能加入名单")

  await fillVariable("API_KEY*")
  await evaluate(`(() => {
    const node = document.querySelector('[aria-label="新增排除变量名"]')
    node.focus()
    node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })()`)
  assert.match(await evaluate(`document.querySelector('.settings-inline-error')?.textContent ?? ''`), /通配符/)
  assert.deepEqual(await renderedVariables(), [], "包含通配符的变量名不能加入名单")

  await fillVariable("BAD KEY")
  await clickButtonText("添加")
  assert.deepEqual(await renderedVariables(), [], "包含空白的变量名不能加入名单")

  await fillVariable("")
  await clickButtonText("添加")
  assert.match(await evaluate(`document.querySelector('.settings-inline-error')?.textContent ?? ''`), /请输入/)

  // 添加合法大写变量名（含首尾空白规范化与 Windows 标点）并验证去重
  await fillVariable("OPENAI_API_KEY")
  await clickButtonText("添加")
  assert.deepEqual(await renderedVariables(), ["OPENAI_API_KEY"])
  assert.equal(await evaluate(`document.querySelector('[aria-label="新增排除变量名"]')?.value`), "")

  await fillVariable("  MY_CUSTOM_TOKEN  ")
  await evaluate(`(() => {
    const node = document.querySelector('[aria-label="新增排除变量名"]')
    node.focus()
    node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })()`)
  assert.deepEqual(await renderedVariables(), ["OPENAI_API_KEY", "MY_CUSTOM_TOKEN"])

  await fillVariable("PROGRAMFILES(X86)")
  await clickButtonText("添加")
  assert.deepEqual(await renderedVariables(), ["OPENAI_API_KEY", "MY_CUSTOM_TOKEN", "PROGRAMFILES(X86)"])

  await fillVariable("OPENAI_API_KEY")
  assert.match(await evaluate(`document.querySelector('.settings-inline-error')?.textContent ?? ''`), /已在排除名单中/)
  await clickButtonText("添加")
  assert.deepEqual(await renderedVariables(), ["OPENAI_API_KEY", "MY_CUSTOM_TOKEN", "PROGRAMFILES(X86)"], "重复变量名应被去重拒绝")
  await fillVariable("")

  // 删除规则并检查焦点保持在交互控件内
  await click('[aria-label="移除环境变量 MY_CUSTOM_TOKEN"]')
  assert.deepEqual(await renderedVariables(), ["OPENAI_API_KEY", "PROGRAMFILES(X86)"])
  await evaluate(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
  assert.equal(await evaluate(`document.activeElement?.getAttribute('aria-label')`), "移除环境变量 PROGRAMFILES(X86)")

  // 切换模式保留自定义名单
  await selectMode("sdk-default")
  assert.deepEqual(await renderedVariables(), ["OPENAI_API_KEY", "PROGRAMFILES(X86)"], "切回默认环境模式应保留自定义名单")
  await selectMode("inherit-filtered")
  assert.deepEqual(await renderedVariables(), ["OPENAI_API_KEY", "PROGRAMFILES(X86)"], "切回继承过滤模式应保留自定义名单")

  // 保存失败保留草稿且不改写主进程配置
  const originalConfig = await readFile(paths.configPath, "utf8")
  await writeFile(paths.configPath, "{")
  await click('[aria-label="MXC 沙箱设置"] button[type="submit"]')
  await until("保存失败告警", () => evaluate(`document.querySelector('[aria-label="MXC 沙箱设置"] [role="alert"]')?.textContent.includes('无法保存')`))
  assert.equal(await evaluate(`document.querySelector('[aria-label="环境变量模式"]')?.value`), "inherit-filtered")
  assert.deepEqual(await renderedVariables(), ["OPENAI_API_KEY", "PROGRAMFILES(X86)"])
  assert.deepEqual(runtime.getMxcEnvironmentConfig(), { mode: "sdk-default", excludedVariables: [] })
  await writeFile(paths.configPath, originalConfig)

  // 保存中忙碌保护与真实持久化成功
  saveGate = new Promise((done) => { releaseSave = done })
  const beforeWrites = writes
  await click('[aria-label="MXC 沙箱设置"] button[type="submit"]')
  await until("进入保存请求", () => writes === beforeWrites + 1)
  await assertBusyProtection()
  releaseSave()
  saveGate = undefined
  await until("保存成功反馈", () => evaluate(`document.querySelector('[aria-label="MXC 沙箱设置"] [role="status"]')?.textContent.includes('已保存')`))
  await idle()
  assert.equal(await evaluate(`document.querySelector('[aria-label="MXC 沙箱设置"] button[type="submit"]')?.disabled`), true)
  assert.deepEqual(JSON.parse(await readFile(paths.configPath, "utf8")).mxcEnvironment, {
    mode: "inherit-filtered",
    excludedVariables: ["OPENAI_API_KEY", "PROGRAMFILES(X86)"],
  })

  // 关闭并重新打开回读
  await click('[aria-label="关闭设置"]')
  await until("设置弹窗关闭", () => evaluate(`!document.querySelector('.settings-dialog')`))
  await click(".sidebar-settings")
  await until("设置弹窗重开", () => evaluate(`Boolean(document.querySelector('.settings-dialog'))`))
  await clickButtonText("MXC 沙箱")
  await until("重开后读取完成", () => evaluate(`Boolean(document.querySelector('[aria-label="环境变量模式"]')) && document.querySelector('[aria-label="MXC 沙箱设置"]')?.getAttribute('aria-busy') === 'false'`))
  assert.equal(await evaluate(`document.querySelector('[aria-label="环境变量模式"]')?.value`), "inherit-filtered")
  assert.deepEqual(await renderedVariables(), ["OPENAI_API_KEY", "PROGRAMFILES(X86)"])

  // 在 sdk-default 下保存同样保留自定义名单，重开可回读
  await selectMode("sdk-default")
  await click('[aria-label="MXC 沙箱设置"] button[type="submit"]')
  await until("默认模式保存成功", () => evaluate(`document.querySelector('[aria-label="MXC 沙箱设置"] [role="status"]')?.textContent.includes('已保存')`))
  await click('[aria-label="关闭设置"]')
  await until("第二次关闭设置", () => evaluate(`!document.querySelector('.settings-dialog')`))
  await click(".sidebar-settings")
  await until("第二次重开设置", () => evaluate(`Boolean(document.querySelector('.settings-dialog'))`))
  await clickButtonText("MXC 沙箱")
  await until("重开后读取完成", () => evaluate(`Boolean(document.querySelector('[aria-label="环境变量模式"]')) && document.querySelector('[aria-label="MXC 沙箱设置"]')?.getAttribute('aria-busy') === 'false'`))
  assert.equal(await evaluate(`document.querySelector('[aria-label="环境变量模式"]')?.value`), "sdk-default")
  assert.deepEqual(await renderedVariables(), ["OPENAI_API_KEY", "PROGRAMFILES(X86)"])

  // 浅深主题、宽窄窗口与缩放不横向溢出
  for (const theme of ["light", "dark"]) {
    await evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`)
    for (const [width, height] of [[1200, 900], [480, 680]]) {
      window.setContentSize(width, height)
      for (const zoom of [1, 1.25, 1.5]) {
        window.webContents.setZoomFactor(zoom)
        await evaluate(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
        assert.equal(
          await evaluate(`(() => { const node = document.querySelector('[aria-label="MXC 沙箱设置"]'); return Boolean(node) && node.scrollWidth <= node.clientWidth + 1 })()`),
          true,
          `横向溢出 ${theme}/${width}/${zoom}`,
        )
      }
      window.webContents.setZoomFactor(1)
    }
  }

  assert.equal(await evaluate(`typeof require`), "undefined")
  console.log("electron-mxc-settings: 加载重试、模式切换、规则增删、去重、拒绝小写、保存失败恢复、忙碌保护、重开回读与主题缩放通过")
}

const watchdog = setTimeout(() => { console.error("MXC 设置 Electron 验收超时"); app.exit(1) }, 60_000)
void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
}).finally(async () => {
  releaseSave?.()
  try {
    if (window && !window.isDestroyed()) window.destroy()
    if (runtime) await runtime.disposeProcessTools()
    if (profile) {
      assert.ok(resolve(profile).startsWith(resolve(tmpdir()) + sep))
      await rm(profile, { recursive: true, force: true })
    }
  } catch (error) {
    if (process.platform === "win32" && ["EPERM", "EBUSY"].includes(error.code)) console.warn("Electron 临时目录仍被占用")
    else { console.error(error); process.exitCode = 1 }
  } finally {
    clearTimeout(watchdog)
    app.exit(process.exitCode ?? 0)
  }
})
