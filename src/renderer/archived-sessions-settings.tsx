import { useEffect, useState } from "react"
import { IconFolder } from "@tabler/icons-react"
import type { ArchivedSessionSummary, ProjectSummary } from "../preload/session-api.ts"

const updatedAtFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "long", timeStyle: "short" })

/** 列出已归档的普通对话和 Router，并将已恢复的分组通知工作区。 */
export function ArchivedSessionsSettings({ projects, onRestored }: { projects: readonly ProjectSummary[]; onRestored: (projectId: string) => Promise<void> }) {
  const [sessions, setSessions] = useState<ArchivedSessionSummary[]>()
  const [attempt, setAttempt] = useState(0)
  const [restoring, setRestoring] = useState(false)
  const [error, setError] = useState("")

  useEffect(() => {
    let current = true
    void window.minou.listArchivedSessions().then(
      (rows) => { if (current) setSessions(rows) },
      (failure: unknown) => { if (current) setError(String(failure)) },
    )
    return () => { current = false }
  }, [attempt])

  /** 恢复指定会话，IPC 提交成功后更新两处列表。 */
  async function restore(session: ArchivedSessionSummary): Promise<void> {
    setRestoring(true)
    setError("")
    try {
      await window.minou.restoreSession(session.projectId, session.sessionId)
      setSessions((rows) => rows?.filter((row) => row.projectId !== session.projectId || row.sessionId !== session.sessionId))
      await onRestored(session.projectId)
    } catch (failure) {
      setError(String(failure))
    } finally {
      setRestoring(false)
    }
  }

  const groups = new Map<string, ArchivedSessionSummary[]>()
  for (const session of sessions ?? []) {
    const group = groups.get(session.projectId) ?? []
    group.push(session)
    groups.set(session.projectId, group)
  }
  const projectIds = [...groups.keys()].filter((id) => id !== "default")
  if (groups.has("default")) projectIds.unshift("default")
  const projectNames = new Map(projects.map((project) => [project.projectId, project.name]))

  return <section className="settings-dialog-content settings-form-page" aria-label="归档对话">
    <div className="archive-content">
      <header className="archive-page-heading"><h2>归档对话</h2></header>
      {error && <div className="settings-state settings-state-error" role="alert">
        {error}
        {sessions === undefined && <button type="button" className="settings-secondary-button" onClick={() => {
          setError("")
          setAttempt((value) => value + 1)
        }}>重试</button>}
      </div>}
      {!error && sessions === undefined && <p className="settings-state" role="status">正在读取归档对话…</p>}
      {sessions?.length === 0 && <p className="settings-state">暂无归档对话</p>}
      {projectIds.length > 0 && <div className="archive-groups">
        {projectIds.map((projectId) => {
          const group = groups.get(projectId)!
          return <section key={projectId}>
            <header className="archive-group-heading">
              <h3><IconFolder size={16} stroke={1.6} aria-hidden="true" />
                <span>{projectId === "default" ? "无项目" : projectNames.get(projectId) ?? projectId}</span>
              </h3>
              <span>{group.length} 个对话</span>
            </header>
            <ul className="archive-list">
              {group.map((session) => <li className="archive-row" key={session.sessionId}>
                <div className="archive-row-copy">
                  <div className="archive-row-title">
                    <span>{session.name}</span>
                    {session.kind === "router" && <span className="archive-meta">团队对话</span>}
                  </div>
                  <div className="archive-meta">最后更新 <time dateTime={session.updatedAt}>
                    {updatedAtFormat.format(new Date(session.updatedAt))}
                  </time></div>
                </div>
                <button type="button" className="settings-secondary-button" aria-label={`恢复 ${session.name}`}
                  disabled={restoring} onClick={() => void restore(session)}>恢复</button>
              </li>)}
            </ul>
          </section>
        })}
      </div>}
    </div>
  </section>
}
