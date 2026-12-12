import { type FormEvent, useEffect, useRef, useState } from "react"
import type { ShellSettingsConfig } from "../preload/session-api.ts"

/**
 * 编辑全局 Shell 偏好。无效路径保留在草稿中，允许清除后再次保存。
 * @param props 保存期间锁定设置弹窗的切换和关闭。
 * @returns Shell 路径、普通命令超时和主进程校验反馈。
 */
export function ShellSettings({ onBusyChange }: { onBusyChange: (busy: boolean) => void }) {
  const [config, setConfig] = useState<ShellSettingsConfig>()
  const [loadError, setLoadError] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [path, setPath] = useState("")
  const [timeout, setTimeoutText] = useState("")
  const [pathError, setPathError] = useState<string>()
  const [status, setStatus] = useState<"saving" | "saved" | "error">()
  const pending = useRef(false)

  useEffect(() => {
    let active = true
    window.minou.getShellSettings().then((saved) => {
      if (!active) return
      setConfig(saved)
      setPath(saved.shellPath ?? "")
      setTimeoutText(String(saved.shellTimeoutMs))
      setPathError(saved.pathError)
    }).catch(() => { if (active) setLoadError(true) })
    return () => { active = false }
  }, [attempt])

  const saving = status === "saving"
  const shellTimeoutMs = Number(timeout)
  const valid = Number.isInteger(shellTimeoutMs) && shellTimeoutMs >= 1 && shellTimeoutMs <= 600000
  const changed = path !== (config?.shellPath ?? "") || shellTimeoutMs !== config?.shellTimeoutMs

  /**
   * 提交草稿并按主进程反馈区分路径错误和写入错误。
   * @param event 表单提交事件。
   * @returns 保存请求处理完毕后完成。
   */
  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (!config || !valid || pending.current || (!changed && !pathError)) return
    pending.current = true
    onBusyChange(true)
    setStatus("saving")
    try {
      const saved = await window.minou.setShellSettings({ ...(path ? { shellPath: path } : {}), shellTimeoutMs })
      setPathError(saved.pathError)
      if (!saved.pathError) setConfig(saved)
      setStatus(saved.pathError ? undefined : "saved")
    } catch {
      setStatus("error")
    } finally {
      pending.current = false
      onBusyChange(false)
    }
  }

  return <section className="settings-dialog-content settings-form-page" aria-label="Shell 设置" aria-busy={saving || (!config && !loadError)}>
    <div className="settings-page-heading"><div>
      <h3>Shell</h3>
      <p>更改仅影响保存后新启动的 Shell。</p>
    </div></div>
    {loadError && <div className="settings-state settings-state-error" role="alert">
      <span>无法读取 Shell 设置。</span>
      <button className="settings-secondary-button" type="button" onClick={() => { setLoadError(false); setAttempt(attempt + 1) }}>重试</button>
    </div>}
    {!config && !loadError && <p className="settings-state" role="status">正在读取 Shell 设置…</p>}
    {config && <form className="desktop-settings-form" onSubmit={save} noValidate>
      <div className="settings-card">
        <label className="settings-field settings-row settings-row-stack">
          <span>Shell 可执行文件</span>
          <input name="shellPath" value={path} disabled={saving} autoComplete="off" spellCheck={false}
            placeholder="自动选择" aria-invalid={!!pathError} aria-describedby={pathError ? "shell-hint shell-error" : "shell-hint"}
            onChange={(event) => { setPath(event.currentTarget.value); setPathError(undefined); setStatus(undefined) }} />
          <span className="settings-field-hint" id="shell-hint">输入绝对路径，不含命令行参数。清空并保存可恢复自动选择。</span>
          {pathError && <span className="settings-inline-error" role="alert" id="shell-error">{pathError}</span>}
        </label>
        <label className="settings-field settings-row settings-row-inline">
          <span className="settings-row-copy">普通命令超时（毫秒）</span>
          <input className="settings-row-control" name="shellTimeoutMs" type="number" min="1" max="600000" step="1" disabled={saving}
            value={timeout} aria-invalid={!valid} aria-describedby="shell-timeout-hint"
            onChange={(event) => { setTimeoutText(event.currentTarget.value); setStatus(undefined) }} />
          <span id="shell-timeout-hint" className={valid ? "settings-field-hint" : "settings-inline-error"}>
            {valid ? "默认 120000 毫秒，交互式终端不受此限制。" : "请输入 1 到 600000 之间的整数。"}
          </span>
        </label>
      </div>
      {status === "error" && <p className="project-dialog-error" role="alert">无法保存 Shell 设置，请重试。</p>}
      {status === "saved" && <p className="settings-field-hint" role="status">已保存。</p>}
      <div className="settings-form-footer">
        <button type="submit" className="settings-primary-button" disabled={saving || !valid || (!changed && !pathError)}>
          {saving ? "保存中…" : "保存"}
        </button>
      </div>
    </form>}
  </section>
}
