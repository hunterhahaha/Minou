/** 设置页面内的 Team 轮询配置。 */
import { useEffect, useRef, useState } from "react"
import { isTeamWakeupConfig, MIN_TEAM_POLLING_INTERVAL, type TeamWakeupConfig } from "../../runtime/session/src/team-wakeup-config.ts"

/**
 * 编辑全局 Team 轮询间隔，按回车或失焦时自动校验并保存，校验或写入失败恢复原值。
 * @param props.onBusyChange 保存期间保护页面返回和分区切换。
 * @param props.onNotify 保存成功后的轻量提示回调。
 * @returns 团队协作设置内容。
 */
export function TeamSettings({ onBusyChange, onNotify }: { onBusyChange: (busy: boolean) => void; onNotify: (message: string) => void }) {
  const [config, setConfig] = useState<TeamWakeupConfig>()
  const [draft, setDraft] = useState<string>()
  const [loadError, setLoadError] = useState(false)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [saving, setSaving] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const savingRef = useRef(false)
  const skipBlurRef = useRef(false)

  useEffect(() => {
    let active = true
    void window.minou.getTeamWakeupConfig().then((value) => {
      if (active) setConfig(value)
    }).catch(() => {
      if (active) setLoadError(true)
    })
    return () => { active = false }
  }, [loadAttempt])

  /**
   * 失焦或回车时校验当前输入并提交主进程；无效或保存失败时恢复为原值并提示原因。
   * @param rawValue 触发失焦时的输入框原文。
   * @returns 校验回滚或主进程保存完成后解析。
   */
  async function commit(rawValue: string): Promise<void> {
    if (!config || savingRef.current) return
    const trimmed = rawValue.trim()
    if (trimmed === String(config.pollingInterval)) {
      setDraft(undefined)
      setErrorMessage(null)
      return
    }
    const parsed = { pollingInterval: trimmed === "" ? Number.NaN : Number(trimmed) }
    if (!isTeamWakeupConfig(parsed)) {
      setDraft(undefined)
      setErrorMessage(`请输入不少于 ${MIN_TEAM_POLLING_INTERVAL} 秒的安全整数，已恢复原值。`)
      return
    }
    savingRef.current = true
    onBusyChange(true)
    setSaving(true)
    setErrorMessage(null)
    try {
      const saved = await window.minou.setTeamWakeupConfig(parsed)
      setConfig(saved)
      setDraft(undefined)
      onNotify("已保存并应用。")
    } catch {
      setDraft(undefined)
      setErrorMessage("无法保存团队唤醒设置，已恢复原值，请重试。")
    } finally {
      savingRef.current = false
      setSaving(false)
      onBusyChange(false)
    }
  }

  return <section className="settings-dialog-content settings-form-page" aria-label="团队协作设置" aria-busy={saving || (!config && !loadError)}>
    <div className="settings-page-heading">
      <div><h3>团队协作</h3><p>轮询间隔适用于所有团队会话。</p></div>
    </div>
    {loadError && <div className="settings-state settings-state-error" role="alert">
      <span>无法读取团队唤醒设置。</span>
      <button className="settings-secondary-button" type="button" onClick={() => { setLoadError(false); setLoadAttempt((attempt) => attempt + 1) }}>重试</button>
    </div>}
    {!config && !loadError && <p className="settings-state" role="status">正在读取团队唤醒设置…</p>}
    {config && <div className="desktop-settings-form">
      <div className="settings-card">
        <label className="settings-field settings-row settings-row-inline">
          <span className="settings-row-copy">轮询间隔（秒）</span>
          <input className="settings-row-control" name="pollingInterval" type="number" min={MIN_TEAM_POLLING_INTERVAL} max={Number.MAX_SAFE_INTEGER} step={1} required disabled={saving}
            aria-describedby="team-wakeup-pollingInterval" value={draft ?? String(config.pollingInterval)}
            onChange={(event) => {
              setDraft(event.currentTarget.value)
              setErrorMessage(null)
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === "Enter") {
                event.preventDefault()
                skipBlurRef.current = true
                void commit(event.currentTarget.value)
                event.currentTarget.blur()
              } else if (event.key === "Escape") {
                event.preventDefault()
                event.stopPropagation()
                skipBlurRef.current = true
                setDraft(undefined)
                setErrorMessage(null)
                event.currentTarget.blur()
              }
            }}
            onBlur={(event) => {
              if (skipBlurRef.current) { skipBlurRef.current = false; return }
              void commit(event.currentTarget.value)
            }} />
          <span id="team-wakeup-pollingInterval" className="settings-field-hint">空闲的 Router 和成员按此间隔检查未读 Issue，至少 {MIN_TEAM_POLLING_INTERVAL} 秒。按回车或失焦自动保存。</span>
        </label>
      </div>
      {errorMessage && <p className="project-dialog-error" role="alert">{errorMessage}</p>}
    </div>}
  </section>
}
