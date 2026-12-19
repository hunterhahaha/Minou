import { useEffect, useRef, useState } from "react"
import type { ShellSettingsConfig } from "../preload/session-api.ts"

/**
 * 编辑全局 Shell 偏好，按回车或失焦时自动校验并保存；无效输入或保存失败恢复原值并提示原因。
 * @param props 保存期间锁定设置页面的切换和返回，并在保存成功时触发轻量提示。
 * @returns Shell 路径、普通命令超时和主进程校验反馈。
 */
export function ShellSettings({ onBusyChange, onNotify }: { onBusyChange: (busy: boolean) => void; onNotify: (message: string) => void }) {
  const [config, setConfig] = useState<ShellSettingsConfig>()
  const [loadError, setLoadError] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [path, setPath] = useState("")
  const [timeout, setTimeoutText] = useState("")
  const [pathError, setPathError] = useState<string>()
  const [timeoutError, setTimeoutError] = useState<string>()
  const [saveError, setSaveError] = useState(false)
  const [saving, setSaving] = useState(false)
  const pending = useRef(false)
  const skipPathBlur = useRef(false)
  const skipTimeoutBlur = useRef(false)

  useEffect(() => {
    let active = true
    window.minou.getShellSettings().then((saved) => {
      if (!active) return
      setConfig(saved)
      setPath(saved.shellPath ?? "")
      setTimeoutText(String(saved.shellTimeoutMs))
      setPathError(saved.pathError)
      setTimeoutError(undefined)
      setSaveError(false)
    }).catch(() => { if (active) setLoadError(true) })
    return () => { active = false }
  }, [attempt])

  /**
   * 提交单个字段变更到主进程；路径校验失败或写入失败时恢复为原已保存值。
   * @param nextPath 待保存的 Shell 路径（空串表示恢复自动选择）。
   * @param nextTimeoutMs 待保存的命令超时毫秒数。
   * @param field 本次触发提交的字段，用于失败回滚。
   * @returns 主进程响应处理完成。
   */
  async function persist(nextPath: string, nextTimeoutMs: number, field: "path" | "timeout"): Promise<void> {
    if (!config || pending.current) return
    pending.current = true
    onBusyChange(true)
    setSaving(true)
    setSaveError(false)
    try {
      const saved = await window.minou.setShellSettings({ ...(nextPath ? { shellPath: nextPath } : {}), shellTimeoutMs: nextTimeoutMs })
      setPathError(saved.pathError)
      if (saved.pathError) {
        setPath(config.shellPath ?? "")
      } else {
        setConfig(saved)
        setPath(saved.shellPath ?? "")
        setTimeoutText(String(saved.shellTimeoutMs))
        setTimeoutError(undefined)
        onNotify("已保存。")
      }
    } catch {
      if (field === "path") setPath(config.shellPath ?? "")
      else setTimeoutText(String(config.shellTimeoutMs))
      setSaveError(true)
    } finally {
      pending.current = false
      setSaving(false)
      onBusyChange(false)
    }
  }

  /**
   * 失焦或回车时提交 Shell 路径；直接读取输入框当前值避免同帧失焦读到旧状态。
   * @param rawValue 触发失焦时的输入框原文。
   */
  function commitPath(rawValue: string): void {
    if (!config || pending.current) return
    if (rawValue === (config.shellPath ?? "")) return
    void persist(rawValue, config.shellTimeoutMs, "path")
  }

  /**
   * 失焦或回车时校验并提交普通命令超时；非法值立即恢复原值并提示原因。
   * @param rawValue 触发失焦时的输入框原文。
   */
  function commitTimeout(rawValue: string): void {
    if (!config || pending.current) return
    const trimmed = rawValue.trim()
    if (trimmed === String(config.shellTimeoutMs)) {
      setTimeoutText(String(config.shellTimeoutMs))
      setTimeoutError(undefined)
      return
    }
    const parsed = trimmed === "" ? Number.NaN : Number(trimmed)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 600000) {
      setTimeoutText(String(config.shellTimeoutMs))
      setTimeoutError("请输入 1 到 600000 之间的整数，已恢复原值。")
      return
    }
    setTimeoutError(undefined)
    void persist(config.shellPath ?? "", parsed, "timeout")
  }

  return <section className="settings-dialog-content settings-form-page" aria-label="Shell 设置" aria-busy={saving || (!config && !loadError)}>
    <div className="settings-page-heading"><div>
      <h3>Shell</h3>
      <p>更改仅影响保存后新启动的 Shell。按回车或失焦自动保存。</p>
    </div></div>
    {loadError && <div className="settings-state settings-state-error" role="alert">
      <span>无法读取 Shell 设置。</span>
      <button className="settings-secondary-button" type="button" onClick={() => { setLoadError(false); setAttempt(attempt + 1) }}>重试</button>
    </div>}
    {!config && !loadError && <p className="settings-state" role="status">正在读取 Shell 设置…</p>}
    {config && <div className="desktop-settings-form">
      <div className="settings-card">
        <label className="settings-field settings-row settings-row-stack">
          <span>Shell 可执行文件</span>
          <input name="shellPath" value={path} disabled={saving} autoComplete="off" spellCheck={false}
            placeholder="自动选择" aria-invalid={!!pathError} aria-describedby={pathError ? "shell-hint shell-error" : "shell-hint"}
            onChange={(event) => { setPath(event.currentTarget.value); setPathError(undefined); setSaveError(false) }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === "Enter") {
                event.preventDefault()
                skipPathBlur.current = true
                commitPath(event.currentTarget.value)
                event.currentTarget.blur()
              } else if (event.key === "Escape") {
                event.preventDefault()
                event.stopPropagation()
                skipPathBlur.current = true
                setPath(config.shellPath ?? "")
                setPathError(undefined)
                event.currentTarget.blur()
              }
            }}
            onBlur={(event) => {
              if (skipPathBlur.current) { skipPathBlur.current = false; return }
              commitPath(event.currentTarget.value)
            }} />
          <span className="settings-field-hint" id="shell-hint">输入绝对路径，不含命令行参数。清空后失焦或回车可恢复自动选择。</span>
          {pathError && <span className="settings-inline-error" role="alert" id="shell-error">{pathError}</span>}
        </label>
        <label className="settings-field settings-row settings-row-inline">
          <span className="settings-row-copy">普通命令超时（毫秒）</span>
          <input className="settings-row-control" name="shellTimeoutMs" type="number" min="1" max="600000" step="1" disabled={saving}
            value={timeout} aria-invalid={!!timeoutError} aria-describedby="shell-timeout-hint"
            onChange={(event) => { setTimeoutText(event.currentTarget.value); setTimeoutError(undefined); setSaveError(false) }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === "Enter") {
                event.preventDefault()
                skipTimeoutBlur.current = true
                commitTimeout(event.currentTarget.value)
                event.currentTarget.blur()
              } else if (event.key === "Escape") {
                event.preventDefault()
                event.stopPropagation()
                skipTimeoutBlur.current = true
                setTimeoutText(String(config.shellTimeoutMs))
                setTimeoutError(undefined)
                event.currentTarget.blur()
              }
            }}
            onBlur={(event) => {
              if (skipTimeoutBlur.current) { skipTimeoutBlur.current = false; return }
              commitTimeout(event.currentTarget.value)
            }} />
          <span id="shell-timeout-hint" className={timeoutError ? "settings-inline-error" : "settings-field-hint"} role={timeoutError ? "alert" : undefined}>
            {timeoutError ?? "默认 120000 毫秒，交互式终端不受此限制。"}
          </span>
        </label>
      </div>
      {saveError && <p className="project-dialog-error" role="alert">无法保存 Shell 设置，已恢复原值，请重试。</p>}
    </div>}
  </section>
}
