/** 设置弹窗内的 Team 轮询配置。 */
import { type FormEvent, useEffect, useRef, useState } from "react"
import { isTeamWakeupConfig, MIN_TEAM_POLLING_INTERVAL, type TeamWakeupConfig } from "../../runtime/session/src/team-wakeup-config.ts"

/**
 * 编辑全局 Team 轮询间隔，以主进程保存结果为准。
 * @param props.onBusyChange 保存期间保护页面返回和分区切换。
 * @param props.onNotify 保存成功后的轻量提示回调。
 * @returns 团队协作设置内容。
 */
export function TeamSettings({ onBusyChange, onNotify }: { onBusyChange: (busy: boolean) => void; onNotify: (message: string) => void }) {
  const [config, setConfig] = useState<TeamWakeupConfig>()
  const [draft, setDraft] = useState<string>()
  const [loadError, setLoadError] = useState(false)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [saveStatus, setSaveStatus] = useState<"saving" | "saved" | "error">()
  const savingRef = useRef(false)

  useEffect(() => {
    let active = true
    void window.minou.getTeamWakeupConfig().then((value) => {
      if (active) setConfig(value)
    }).catch(() => {
      if (active) setLoadError(true)
    })
    return () => { active = false }
  }, [loadAttempt])

  const parsed = { pollingInterval: draft === undefined ? config?.pollingInterval : Number(draft) }
  const valid = isTeamWakeupConfig(parsed)
  const changed = valid && parsed.pollingInterval !== config?.pollingInterval
  const saving = saveStatus === "saving"

  /**
   * 提交有效草稿，保存失败时保留输入。
   * @param event 表单提交事件。
   * @returns 保存结果已反映到表单后解析。
   */
  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (!valid || !changed || savingRef.current) return
    savingRef.current = true
    onBusyChange(true)
    setSaveStatus("saving")
    try {
      const saved = await window.minou.setTeamWakeupConfig(parsed)
      setConfig(saved)
      setDraft(undefined)
      setSaveStatus(undefined)
      onNotify("已保存并应用。")
    } catch {
      setSaveStatus("error")
    } finally {
      savingRef.current = false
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
    {config && <form className="desktop-settings-form" onSubmit={(event) => void save(event)}>
      <div className="settings-card">
        <label className="settings-field settings-row settings-row-inline">
          <span className="settings-row-copy">轮询间隔（秒）</span>
          <input className="settings-row-control" name="pollingInterval" type="number" min={MIN_TEAM_POLLING_INTERVAL} max={Number.MAX_SAFE_INTEGER} step={1} required disabled={saving}
            aria-describedby="team-wakeup-pollingInterval" value={draft ?? String(config.pollingInterval)}
            onChange={(event) => {
              setDraft(event.currentTarget.value)
              setSaveStatus(undefined)
            }} />
          <span id="team-wakeup-pollingInterval" className="settings-field-hint">空闲的 Router 和成员按此间隔检查未读 Issue，至少 {MIN_TEAM_POLLING_INTERVAL} 秒。</span>
        </label>
      </div>
      {!valid && <p className="project-dialog-error" role="alert">请输入不少于 {MIN_TEAM_POLLING_INTERVAL} 秒的安全整数。</p>}
      {saveStatus === "error" && <p className="project-dialog-error" role="alert">无法保存团队唤醒设置，请重试。</p>}
      <div className="settings-form-footer">
        <button className="settings-primary-button" type="submit" disabled={saving || !changed}>{saving ? "保存中…" : "保存"}</button>
      </div>
    </form>}
  </section>
}
