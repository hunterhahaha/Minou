import { resolveShell } from "../../runtime/tools/src/process/pwsh.ts"
import { requireShellSettings, SHELL_SETTINGS_CHANNELS, type ShellSettingsConfig, type ShellSettingsResult } from "../preload/session-api.ts"
import { writeShellSettings } from "./config-files.ts"
import type { IpcMainHandlePort } from "./session-ipc.ts"

/**
 * 保留失效路径及具体原因，允许设置页修复；不向窗口暴露其他 Runtime 配置。
 * @param config 当前快照或待保存的设置。
 * @returns 路径检查结果，清除路径时无需本机存在自动候选。
 */
function inspectShell({ shellPath, shellTimeoutMs }: ShellSettingsConfig): ShellSettingsResult {
  if (shellPath === undefined) return { shellTimeoutMs }
  try {
    resolveShell(shellPath)
    return { shellPath, shellTimeoutMs }
  } catch (error) {
    return { shellPath, shellTimeoutMs, pathError: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 注册设置读写，在原子提交成功后同步新进程使用的启动偏好。
 * @param ipcMain 已检查发送者身份的 IPC 端口。
 * @param configPath V2 配置文件路径。
 * @param runtime 与桌面 Runtime 共用的启动配置对象。
 */
export function registerShellSettings(ipcMain: IpcMainHandlePort, configPath: string, runtime: ShellSettingsConfig): void {
  ipcMain.handle(SHELL_SETTINGS_CHANNELS.read, () => inspectShell(runtime))
  ipcMain.handle(SHELL_SETTINGS_CHANNELS.update, async (_event, input) => {
    const checked = inspectShell(requireShellSettings(input))
    if (checked.pathError) return checked
    const saved = await writeShellSettings(configPath, checked)
    runtime.shellTimeoutMs = saved.shellTimeoutMs
    if (saved.shellPath === undefined) delete runtime.shellPath
    else runtime.shellPath = saved.shellPath
    return checked
  })
}
