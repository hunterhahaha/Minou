/** 设置页面内的桌面关闭偏好表单。 */
import { useEffect, useRef, useState } from "react"
import { isCloseBehavior, type CloseBehavior, type CloseSettings } from "../preload/window-api.ts"

/**
 * 读取并即时保存桌面关闭偏好，保存失败后恢复原选项并展示错误提示。
 * @param props.onBusyChange 保存期间保护外层页面返回和分区切换。
 * @param props.onNotify 保存成功后的轻量提示回调。
 * @returns 通用设置分区内容。
 */
export function DesktopSettings({ onBusyChange, onNotify }: { onBusyChange: (busy: boolean) => void; onNotify: (message: string) => void }) {
  const [settings, setSettings] = useState<CloseSettings | null>(null)
  const [behavior, setBehavior] = useState<CloseBehavior>("tray")
  const [loadError, setLoadError] = useState(false)
  const [saveError, setSaveError] = useState(false)
  const [loadingAttempt, setLoadingAttempt] = useState(0)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)

  useEffect(() => {
    let active = true
    void window.minouWindow.getCloseSettings().then((value) => {
      if (!active) return
      setSettings(value)
      setBehavior(value.behavior)
    }).catch(() => {
      if (active) setLoadError(true)
    })
    return () => { active = false }
  }, [loadingAttempt])

  /**
   * 选项变动时立即提交主进程持久化；失败时恢复为已保存选项并提示错误。
   * @param nextBehavior 用户新选择的关闭窗口行为。
   * @returns 保存或回滚完成后的 Promise。
   */
  async function saveBehavior(nextBehavior: CloseBehavior): Promise<void> {
    if (!settings || nextBehavior === settings.behavior || savingRef.current) return
    const previous = settings.behavior
    savingRef.current = true
    onBusyChange(true)
    setSaving(true)
    setBehavior(nextBehavior)
    setSaveError(false)
    try {
      const value = await window.minouWindow.setCloseBehavior(nextBehavior)
      setSettings(value)
      setBehavior(value.behavior)
      onNotify("已保存。")
    } catch {
      setBehavior(previous)
      setSaveError(true)
    } finally {
      savingRef.current = false
      setSaving(false)
      onBusyChange(false)
    }
  }

  return <section className="settings-dialog-content settings-form-page" aria-label="通用设置" aria-busy={saving || (!settings && !loadError)}>
    <div className="settings-page-heading"><h3>通用</h3></div>
    {loadError && <div className="settings-state settings-state-error" role="alert">
      <span>无法读取窗口关闭设置。</span>
      <button className="settings-secondary-button" type="button" onClick={() => { setLoadError(false); setLoadingAttempt((attempt) => attempt + 1) }}>重试</button>
    </div>}
    {!settings && !loadError && <p className="settings-state" role="status">正在读取窗口关闭设置…</p>}
    {settings && <div className="desktop-settings-form">
      <div className="settings-card">
        <label className="settings-field settings-row settings-row-inline">
          <span className="settings-row-copy">关闭窗口时</span>
          <select className="settings-row-control" value={behavior} disabled={saving} aria-describedby="desktop-close-hint" onChange={(event) => {
            if (isCloseBehavior(event.currentTarget.value)) void saveBehavior(event.currentTarget.value)
          }}>
            <option value="tray">关闭到托盘</option>
            <option value="quit">退出 Minou</option>
          </select>
          <span id="desktop-close-hint" className="settings-field-hint">
            {behavior === "quit" ? "关闭窗口时结束 Minou 及后台任务。"
              : settings.backgroundAction === "hide" ? "关闭窗口后仍在后台运行，可从系统托盘恢复。"
                : "当前环境会最小化窗口，保留任务栏入口。"}
          </span>
        </label>
      </div>
      {saveError && <p className="project-dialog-error" role="alert">无法保存窗口关闭设置，请重试。</p>}
    </div>}
  </section>
}
