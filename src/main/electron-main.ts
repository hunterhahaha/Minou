import { registerShellSettings } from "./shell-settings.ts"
/**
 * Minou 的真实 Electron 主进程入口。
 *
 * 本文件直接构造 `startElectronApp` 的完整参数。启动期只初始化配置路径、Dispatcher、
 * Project Context、全局 MCPManager、工具执行器和 BrowserWindow；Adapter 由每个 Turn 的工厂按磁盘状态创建。
 */

import { join } from "node:path"
import { homedir } from "node:os"

import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, shell } from "electron"

import { SYSTEM_PROMPT } from "../../runtime/agent/src/index.ts"
import { initNetworkDispatcher } from "../../runtime/network/src/dispatcher.ts"
import {
  detectMxcBackend,
  registerFileTools,
  registerWebSearchTool,
  registerWebFetchTool,
  WEB_SEARCH_DATABASE_FILE,
  bundledRipgrepPath,
  RenderRegistry,
  ToolRegistry,
} from "../../runtime/tools/src/index.ts"
import { initializeConfigFilesSnapshot } from "./config-files.ts"
import { TagManager } from "./tag-manager.ts"
import { estimateLocalTokens } from "./token-estimator.ts"
import { createElectronWindowManager, createTrustedIpcMain, type ElectronWindowManager } from "./electron-windows.ts"
import { startElectronApp } from "./index.ts"
import { SessionRuntimeGlobal } from "./session-runtime-global.ts"
import { loadFileAccessState } from "./file-access.ts"
import { registerWindowIpcHandlers } from "./window-ipc.ts"
import { registerFileExplorerIpc } from "./file-explorer-ipc.ts"
import { DesktopSettings } from "./desktop-settings.ts"
import { ElectronTray } from "./electron-tray.ts"
import { MXC_ENVIRONMENT_CHANNELS } from "../preload/session-api.ts"

/**
 * 初始化进程级资源，并以真实实现逐字段调用 `startElectronApp`。
 *
 * @returns Electron ready、IPC 注册和首个 BrowserWindow 创建完成后解析的 Promise。
 * @throws Error 当启动配置、窗口端口或 Electron 生命周期初始化失败时抛出。
 */
async function main(): Promise<void> {
  let activateMainWindow: (() => void) | undefined
  // 监听必须早于异步启动。首窗尚未创建时，正常启动会显示它。
  app.on("second-instance", () => activateMainWindow?.())
  const userProfile = process.env.USERPROFILE ?? (process.platform === "win32" ? undefined : homedir())
  const { paths, config } = await initializeConfigFilesSnapshot(userProfile)
  const desktopSettings = new DesktopSettings(join(paths.rootDir, "desktop-settings.json"))
  await desktopSettings.load()

  initNetworkDispatcher()
  const toolRegistry = new ToolRegistry()
  const renderRegistry = new RenderRegistry()
  const rgPath = bundledRipgrepPath(join(__dirname, "../../.."))
  const sandbox = await detectMxcBackend()
  registerFileTools(toolRegistry, renderRegistry, {
    rgPath,
    sandbox,
    loadAccess: (projectId, sessionId) => loadFileAccessState(paths, projectId, sessionId),
  })
  registerWebSearchTool(toolRegistry, renderRegistry, join(paths.rootDir, WEB_SEARCH_DATABASE_FILE), estimateLocalTokens)
  registerWebFetchTool(toolRegistry, renderRegistry)
  const sessionRuntimeGlobal = new SessionRuntimeGlobal(paths, toolRegistry, renderRegistry, sandbox, config.mxcEnvironment, () => config.runtime)
  let windows: ElectronWindowManager | undefined
  const trustedIpcMain = createTrustedIpcMain(ipcMain, (event) => windows?.isTrustedSender(event) ?? false)
  registerShellSettings(trustedIpcMain, paths.configPath, config.runtime)
  const iconPath = join(__dirname, "../../../resources/minou.png")
  windows = createElectronWindowManager(BrowserWindow, {
    browserTags: new TagManager(trustedIpcMain),
    preloadPath: join(__dirname, "../preload/index.js"),
    iconPath,
    rendererHtmlPath: join(__dirname, "../renderer/index.html"),
    rendererUrl: process.env.MINOU_RENDERER_URL,
    onWindowCreated: (window) => tray.attachWindow(window),
    openExternal: (url) => {
      void shell.openExternal(url).catch((error: unknown) => console.error("无法打开外部链接。", error))
    },
    onWindowLoadFailure: (error) => {
      console.error("Minou 主窗口页面装载失败。", error)
    },
  })
  const tray = new ElectronTray(windows, desktopSettings)
  registerWindowIpcHandlers(trustedIpcMain, BrowserWindow, tray)
  registerFileExplorerIpc(trustedIpcMain, paths.workspaceDatabasePath, rgPath, paths.rootDir, {
    pick: (sender, actions) => new Promise((resolve) => {
      const window = BrowserWindow.fromWebContents(sender)
      if (!window || window.isDestroyed()) return resolve(undefined)
      Menu.buildFromTemplate([...actions].map(([action, label]) => ({
        label,
        click: () => resolve(action),
      }))).popup({ window, callback: () => { setImmediate(() => resolve(undefined)) } })
    }),
    async show(path, kind) {
      if (kind === "file") {
        shell.showItemInFolder(path)
      } else {
        const error = await shell.openPath(path)
        if (error) throw new Error(error)
      }
    },
    copy: (path) => clipboard.writeText(path),
  })
  trustedIpcMain.handle(MXC_ENVIRONMENT_CHANNELS.read, () => sessionRuntimeGlobal.getMxcEnvironmentConfig())
  trustedIpcMain.handle(MXC_ENVIRONMENT_CHANNELS.update, (_event, input) => sessionRuntimeGlobal.setMxcEnvironmentConfig(input))
  await startElectronApp({
    app,
    ipcMain: trustedIpcMain,
    dialog,
    windows,
    showItemInFolder: (path) => shell.showItemInFolder(path),
    sendCommandPermissionsStatus: (status) => windows?.sendCommandPermissionsStatus(status),
    tray,
    configPaths: paths,
    teamWakeup: config.teamWakeup,
    mcpServers: config.mcpServers,
    sessionRuntime: {
      systemPrompt: SYSTEM_PROMPT,
      global: sessionRuntimeGlobal,
    },
    onSessionCompletionFailure: ({ sessionId, turn, error }) => {
      console.error(`Session ${sessionId} 的 Turn ${turn} 在后台失败。`, error)
    },
  })
  app.dock?.setIcon(iconPath)
  // 启动装配完成后才允许第二实例触发窗口创建。
  activateMainWindow = () => tray.showMainWindow()
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  void main().catch((error: unknown) => {
    console.error("Minou 启动失败。", error)
    process.exitCode = 1
    app.quit()
  })
}
