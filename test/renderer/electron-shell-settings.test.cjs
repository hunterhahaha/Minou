/** T28/T29 桌面端：真实设置表单、preload、主进程与配置重新加载。 */
const assert = require("node:assert/strict")
const { copyFile, mkdtemp, readFile, rm, unlink, writeFile } = require("node:fs/promises")
const { tmpdir } = require("node:os")
const { join, resolve, sep } = require("node:path")
const { app, BrowserWindow, ipcMain } = require("electron")
const { initializeConfigFilesSnapshot } = require("../../dist/src/main/config-files.js")
const { registerStartupDataIpcHandlers } = require("../../dist/src/main/startup-data-ipc.js")
const { registerModelIpcHandlers } = require("../../dist/src/main/provider-ipc.js")
const { registerWindowIpcHandlers } = require("../../dist/src/main/window-ipc.js")
const { registerShellSettings } = require("../../dist/src/main/shell-settings.js")
const { SHELL_SETTINGS_CHANNELS } = require("../../dist/src/preload/session-api.js")
const { resolveShell } = require("../../dist/runtime/tools/src/process/pwsh.js")

let profile, window
app.disableHardwareAcceleration()
app.on("window-all-closed", () => {})
const evaluate = (script) => window.webContents.executeJavaScript(script)

async function until(script) {
  const deadline = Date.now() + 10000
  while (!await evaluate(script)) {
    if (Date.now() > deadline) throw new Error("等待超时 " + script)
    await new Promise((done) => setTimeout(done, 30))
  }
}

async function openSettings() {
  await window.loadFile(join(process.cwd(), "dist/src/renderer/index.html"))
  await until("!!document.querySelector('.sidebar-settings')")
  await evaluate("document.querySelector('.sidebar-settings').click()")
  await until("!!document.querySelector('.settings-nav-option')")
  await evaluate("[...document.querySelectorAll('.settings-nav-option')].find(item => item.textContent.trim() === 'Shell').click()")
  await until("!!document.querySelector('[name=shellPath]')")
}

async function fill(name, value, commit = true) {
  await evaluate(`(() => {
    const field = document.querySelector('[name=' + ${JSON.stringify(name)} + ']')
    field.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, ${JSON.stringify(value)})
    field.dispatchEvent(new Event('input', { bubbles: true }))
    if (${commit}) field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })()`)
}

async function waitSaved() {
  await until("document.querySelector('.settings-toast[role=status]')?.textContent === '已保存。'")
}

async function main() {
  profile = await mkdtemp(join(tmpdir(), "minou-shell-settings-"))
  app.setPath("userData", join(profile, "electron-user-data"))
  const init = () => initializeConfigFilesSnapshot(profile, { skipSkills: true })
  const { paths, config } = await init()
  const windows = process.platform === "win32"
  const executable = join(profile, windows ? "cmd.exe" : "sh")
  await copyFile(windows ? join(process.env.SystemRoot, "System32", "cmd.exe") : "/bin/sh", executable)
  registerStartupDataIpcHandlers(ipcMain, paths)
  registerModelIpcHandlers(ipcMain, paths)
  registerWindowIpcHandlers(ipcMain, BrowserWindow)
  registerShellSettings(ipcMain, paths.configPath, config.runtime)
  await app.whenReady()
  window = new BrowserWindow({
    show: false, width: 1024, height: 768,
    webPreferences: {
      preload: join(process.cwd(), "dist/src/preload/index.js"),
      contextIsolation: true, nodeIntegration: false, sandbox: false, backgroundThrottling: false,
    },
  })
  await openSettings()
  assert.equal(await evaluate("document.querySelector('[name=shellTimeoutMs]').value"), "120000")
  await fill("shellPath", executable)
  await waitSaved()
  await fill("shellTimeoutMs", "0")
  await until("document.querySelector('[name=shellTimeoutMs]').value === '120000' && Boolean(document.querySelector('.settings-toast[role=alert]'))")
  await fill("shellTimeoutMs", "3210")
  await waitSaved()
  await until("!document.querySelector('.settings-toast')")
  const expected = { userMessageMode: "queue", shellTimeoutMs: 3210, shellPath: executable }
  assert.deepEqual(config.runtime, expected)
  assert.deepEqual((await init()).config.runtime, expected)
  const snapshot = await readFile(paths.configPath, "utf8")
  const nonExecutable = join(profile, windows ? "pwsh.exe" : "bash")
  await writeFile(nonExecutable, "not executable", { mode: 0o600 })
  for (const invalid of [nonExecutable, process.execPath, executable + " -c", join(profile, "missing", windows ? "cmd.exe" : "sh")]) {
    await fill("shellPath", invalid)
    await until(`Boolean(document.querySelector('.settings-toast[role=alert]')) && document.querySelector('[name=shellPath]').value === ${JSON.stringify(executable)}`)
    assert.equal(await readFile(paths.configPath, "utf8"), snapshot)
    assert.deepEqual(config.runtime, expected)
  }
  await unlink(executable)
  const restarted = (await init()).config.runtime
  assert.deepEqual(restarted, expected)
  assert.throws(() => resolveShell(restarted.shellPath))
  for (const channel of Object.values(SHELL_SETTINGS_CHANNELS)) ipcMain.removeHandler(channel)
  registerShellSettings(ipcMain, paths.configPath, restarted)
  await openSettings()
  assert.equal(await evaluate("document.querySelector('[name=shellPath]').value"), executable)
  assert.ok(await evaluate("document.querySelector('#shell-error').textContent"))
  await fill("shellPath", "")
  await waitSaved()
  await until("!document.querySelector('.settings-toast')")
  assert.deepEqual(restarted, { userMessageMode: "queue", shellTimeoutMs: 3210 })
  assert.deepEqual((await init()).config.runtime, restarted)
  assert.ok(resolveShell(restarted.shellPath).path)
  console.log("Shell 设置自动保存、校验回滚、失效、重载与清除通过")
}

const watchdog = setTimeout(() => app.exit(1), 60000)
void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
}).finally(async () => {
  try {
    window?.destroy()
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
