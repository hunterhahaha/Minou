import { IconBell, IconCircle, IconCircleCheck, IconCircleHalf2, IconFileCheck, IconGitCommit, IconRefresh } from "@tabler/icons-react"
import { useCallback, useEffect, useRef, useState } from "react"
import type { TeamConsoleEventPage, TeamConsoleIssue, TeamConsoleMember, TeamConsoleSnapshot, TeamEventCategory, TeamEventRecord } from "../../runtime/session/src/team-issue-types.ts"
import { MarkdownContent } from "./markdown-content.tsx"
import "./team-console.css"

const statuses = { idle: "空闲", running: "忙中", interrupted: "异常中断", closed: "关闭" }
const issueTypes = { task: "任务", notification: "通知", submission: "交付", rejection: "打回", acceptance: "验收" }
const taskStatuses = { todo: "待办", in_progress: "处理中", pending_review: "待验收", closed: "已关闭" }
const taskIcons = { todo: IconCircle, in_progress: IconCircleHalf2, pending_review: IconFileCheck, closed: IconCircleCheck }
const priorities = { high: "高", normal: "普通", low: "低" }
const overviewFilters = { all: "全部", task: "任务", notification: "通知", pending_review: "待验收" }
type OverviewFilter = keyof typeof overviewFilters
const memberOrder = { interrupted: 0, running: 1, idle: 2, closed: 3 }
const sections = ["总览", "成员", "Issues", "时间线"] as const
const eventLabels: Record<TeamEventRecord["type"], string> = {
  member_created: "创建成员", member_closed: "关闭成员", task_created: "发布任务", notification_created: "发布通知",
  submission_created: "提交交付", review_accepted: "通过验收", review_rejected: "打回交付",
  task_status_changed: "更新任务状态", task_reassigned: "改派任务", session_started: "启动会话",
  session_idle: "会话空闲", session_interrupted: "会话中断", session_recovered: "恢复会话",
}

/** 当前控制台的 Router 身份及成员联动入口。 */
interface ConsoleProps {
  projectId: string
  routerId: string
  onOpenMember(member: TeamConsoleMember): void
}

/**
 * Mounts the active Router console and owns its Workspace subscription.
 * @param props Active Router identity and member-navigation callback.
 * @returns The control panel with independently mounted event views.
 */
export function TeamConsole({ projectId, routerId, onOpenMember }: ConsoleProps) {
  const [snapshot, setSnapshot] = useState<TeamConsoleSnapshot>()
  const [error, setError] = useState("")
  const [section, setSection] = useState<typeof sections[number]>("总览")
  const [refreshVersion, setRefreshVersion] = useState(0)
  const [latest, setLatest] = useState(0)
  const [subscriptionAttempt, setSubscriptionAttempt] = useState(0)
  const [overviewFilter, setOverviewFilter] = useState<OverviewFilter>("all")
  const [selectedIssue, setSelectedIssue] = useState<number>()
  const detailOrigin = useRef<"总览" | "Issues">("Issues")
  const originIssue = useRef<number | undefined>(undefined)
  const body = useRef<HTMLDivElement>(null)
  const subscribed = useRef(false)
  const requestRefresh = useRef<() => Promise<void>>(async () => {})
  const refresh = useCallback(() => requestRefresh.current(), [])
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let inFlight: Promise<void> | undefined
    let pendingRefresh = false
    requestRefresh.current = () => {
      if (!active || !subscribed.current) return Promise.resolve()
      pendingRefresh = true
      if (inFlight) return inFlight
      setRefreshVersion((version) => version + 1)
      inFlight = Promise.resolve().then(async () => {
        try {
          while (active && pendingRefresh) {
            pendingRefresh = false
            try {
              const value = await window.minou.getTeamConsoleSnapshot(projectId, routerId)
              if (!active) return
              setSnapshot(value)
              setLatest((current) => Math.max(current, value.latestEventSeq))
              setError("")
            } catch (cause) {
              if (active) setError(String(cause))
            }
            if (active && pendingRefresh) setRefreshVersion((version) => version + 1)
          }
        } finally { inFlight = undefined }
      })
      return inFlight
    }
    const detach = window.minou.onTeamConsoleUpdate((update) => {
      if (update.projectId !== projectId || update.routerId !== routerId) return
      clearTimeout(timer)
      timer = setTimeout(() => {
        setLatest((current) => Math.max(current, update.latestEventSeq))
        void refresh()
      }, 100)
    })
    void window.minou.subscribeTeamConsole(projectId, routerId).then(() => {
      if (active) {
        subscribed.current = true
        void refresh()
      }
    }, (cause) => {
      if (active) setError(String(cause))
    })
    return () => {
      active = false
      subscribed.current = false
      clearTimeout(timer)
      detach()
      void window.minou.unsubscribeTeamConsole(projectId, routerId).catch(() => {})
    }
  }, [projectId, routerId, refresh, subscriptionAttempt])
  const reload = () => {
    if (!subscribed.current) {
      setError("")
      setSubscriptionAttempt((value) => value + 1)
      return
    }
    void refresh()
  }
  const chooseSection = (next: typeof sections[number]) => {
    setSelectedIssue(undefined)
    setSection(next)
    body.current?.scrollTo(0, 0)
  }
  const showIssue = (id: number) => {
    if (selectedIssue === undefined) {
      detailOrigin.current = section === "总览" ? "总览" : "Issues"
      originIssue.current = id
    }
    setSelectedIssue(id)
    setSection("Issues")
    body.current?.scrollTo(0, 0)
  }
  const closeIssue = () => {
    chooseSection(detailOrigin.current)
    requestAnimationFrame(() => body.current?.querySelector<HTMLButtonElement>(`[data-issue-id="${originIssue.current}"]`)?.focus())
  }
  const members = snapshot?.members
  const previewMembers = members?.slice().sort((left, right) => memberOrder[left.status] - memberOrder[right.status]).slice(0, 4)
  const previewIssues = snapshot?.issues.filter((issue) => {
    if (overviewFilter === "pending_review") return issue.status === "pending_review"
    if (overviewFilter === "all") return issue.type === "task" || issue.type === "notification"
    return issue.type === overviewFilter
  }).slice(0, 5)
  const memberActions = { projectId, routerId, onOpenMember, refresh }
  return <section className="team-console" aria-label="团队控制台">
    <header className="team-console-header">
      {snapshot && <div className="team-console-status">
        <strong className="team-console-router" data-status={snapshot.routerStatus}>Router · {statuses[snapshot.routerStatus]}</strong>
        <span className="team-console-code">{snapshot.routerSandboxMode}</span>
        <span>轮询 <span className="team-console-code">{snapshot.pollingInterval}</span> 秒</span>
        {snapshot.routerUnreadCount > 0 && <span className="team-console-count">未读 {snapshot.routerUnreadCount}</span>}
      </div>}
      <button type="button" className="team-console-refresh" aria-label="刷新控制台" title="刷新控制台" onClick={reload}><IconRefresh size={16} /></button>
    </header>
    {error && <p className="team-console-error" role="alert">{error} <button type="button" onClick={reload}>重试</button></p>}
    {snapshot ? <>
      <nav className="team-console-nav" aria-label="控制台视图">
        {sections.map((item) => <button type="button" key={item} aria-label={item} aria-pressed={section === item} onClick={() => chooseSection(item)}>
          {item}{item === "成员" && <span className="team-console-count" aria-hidden="true">{snapshot.members.length}</span>}
          {item === "Issues" && <span className="team-console-count" aria-hidden="true">{snapshot.issues.length}</span>}
        </button>)}
      </nav>
      <div className="team-console-body" ref={body}>
        {section === "总览" && <>
          {snapshot.routerInterruption && <p className="team-console-error">{snapshot.routerInterruption.reason}</p>}
          <section className="team-console-overview-block" aria-label="成员状态">
            <header><h3>成员状态</h3><button type="button" aria-label="查看全部成员" onClick={() => chooseSection("成员")}>查看全部</button></header>
            <div className="team-console-members">
              {!previewMembers?.length && <p>当前团队暂无成员</p>}
              {previewMembers?.map((member) => <MemberCard key={member.sessionId} member={member} {...memberActions} compact />)}
            </div>
          </section>
          <section className="team-console-overview-block" aria-label="协作 Issues">
            <header>
              <h3>协作 Issues</h3>
              <div className="team-console-chips" role="group" aria-label="协作 Issues 筛选">
                {(Object.keys(overviewFilters) as OverviewFilter[]).map((filter) => <button type="button" key={filter}
                  aria-pressed={overviewFilter === filter} onClick={() => setOverviewFilter(filter)}>{overviewFilters[filter]}</button>)}
              </div>
            </header>
            {previewIssues?.length ? <ul className="team-console-issue-list">{previewIssues.map((issue) =>
              <li key={issue.id}><IssueButton issue={issue} onSelect={showIssue} /></li>)}</ul> : <p>没有符合条件的 Issues</p>}
          </section>
          <section className="team-console-overview-block" aria-label="实时事件">
            <header><h3>实时事件</h3><button type="button" aria-label="查看全部事件" onClick={() => chooseSection("时间线")}>查看全部</button></header>
            <EventList events={snapshot.overviewEvents} />
          </section>
        </>}
        {section === "成员" && <div className="team-console-members">
          {!snapshot.members.length && <p>当前团队暂无成员</p>}
          {snapshot.members.map((member) => <MemberCard key={member.sessionId} member={member} {...memberActions} />)}
        </div>}
        {section === "Issues" && <IssuesView snapshot={snapshot} refreshVersion={refreshVersion} latest={latest}
          selected={selectedIssue} origin={detailOrigin.current} onSelect={showIssue} onClose={closeIssue} />}
        {section === "时间线" && <EventPager projectId={projectId} routerId={routerId} members={snapshot.members}
          latest={latest} refreshVersion={refreshVersion} />}
      </div>
    </> : !error && <p role="status" className="team-console-body">正在加载控制台…</p>}
  </section>
}

/**
 * @param props Member state, Router identity and action handlers.
 * @returns One member card with local recovery status.
 */
function MemberCard({ member, projectId, routerId, onOpenMember, refresh, compact }: ConsoleProps & {
  member: TeamConsoleMember; refresh(): Promise<void>; compact?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const recovering = useRef(false)
  const [error, setError] = useState("")
  const open = useRef<HTMLButtonElement>(null)
  const recover = useRef<HTMLButtonElement>(null)
  const [first, ...remaining] = member.inProgressTaskIds
  const tasks = first !== undefined ? remaining.length ? `#${first} 等 ${remaining.length + 1} 项` : `#${first} 处理中`
    : member.status === "running" ? "运行中 · 处理通知" : member.status === "idle" ? "等待分配" : "无进行中任务"
  const run = async () => {
    if (recovering.current) return
    recovering.current = true
    setBusy(true)
    setError("")
    try {
      await window.minou.recoverTeamMember(projectId, routerId, member.sessionId)
      if (document.activeElement === recover.current) open.current?.focus()
      await refresh()
    } catch (cause) {
      setError("恢复失败。" + (cause instanceof Error ? cause.message : String(cause))
        .replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, ""))
    } finally { recovering.current = false; setBusy(false) }
  }
  return <article className="team-member-row" data-compact={compact || undefined}>
    <div className="team-member-info"><h3>{member.name}</h3>{!compact && <p>{member.description}</p>}</div>
    <div className="team-console-member-status"><span data-status={member.status}>{statuses[member.status]}</span><span>未读 {member.unreadCount}</span></div>
    {!compact && <p>{tasks}</p>}
    {!compact && member.interruption && <p className="team-console-error">{member.interruption.reason}
      {member.interruption.turn !== undefined && ` · 第 ${member.interruption.turn} 轮`}
      {" · "}{new Date(member.interruption.at).toLocaleString()}</p>}
    <div className="team-console-member-actions">
      {compact && <p className="team-console-compact-task">{tasks}</p>}
      <button type="button" ref={open} className="team-member-open" title={member.name}
        aria-label={`查看对话 ${member.name}`} onClick={() => onOpenMember(member)}>查看对话</button>
      {member.status === "interrupted" && <button type="button" ref={recover} className="team-member-recover"
        aria-label={`恢复成员 ${member.name}`} aria-disabled={busy} aria-busy={busy} onClick={() => void run()}>{busy ? "恢复中…" : "恢复"}</button>}
    </div>
    {!compact && <details className="team-console-member-details">
      <summary>成员详情</summary>
      <dl className="team-console-fields">
        <div><dt>继承模型</dt><dd>{member.initialModel.name}{member.initialModel.reasoningLevel && ` · ${member.initialModel.reasoningLevel}`}</dd></div>
        <div><dt>沙箱模式</dt><dd className="team-console-code">{member.sandboxMode}</dd></div>
        <div><dt>身份提示词</dt><dd className="team-console-prompt">{member.identityPrompt.trim() ? member.identityPrompt : "无附加提示词"}</dd></div>
      </dl>
    </details>}
    {error && <p role="alert" className="team-console-error">{error}</p>}
  </article>
}

/**
 * @param props Snapshot and refresh signals for the selected Issue.
 * @returns Filtered list or one Issue detail, with its pager mounted only while open.
 */
function IssuesView({ snapshot, refreshVersion, latest, selected, origin, onSelect, onClose }: {
  snapshot: TeamConsoleSnapshot; refreshVersion: number; latest: number
  selected?: number; origin: "总览" | "Issues"; onSelect(id: number): void; onClose(): void
}) {
  const [type, setType] = useState("all")
  const [status, setStatus] = useState("all")
  const [participant, setParticipant] = useState("")
  const issue = snapshot.issues.find(({ id }) => id === selected)
  const filtered = snapshot.issues.filter((item) => (type === "all" || item.type === type) &&
    (status === "all" || item.status === status) &&
    (!participant || item.authorId === participant || item.assigneeId === participant || item.mentionIds?.includes(participant)))
  const detail = useRef<HTMLElement>(null)
  useEffect(() => { if (selected !== undefined) detail.current?.focus() }, [selected])
  if (issue) {
    const taskId = issue.type === "task" ? issue.id : issue.taskId
    const chain = taskId === undefined ? [] : snapshot.issues.filter((item) =>
      item.id !== issue.id && (item.taskId === taskId || item.id === taskId))
      .sort((left, right) => left.createdAt - right.createdAt || left.id - right.id)
    return <section className="team-console-issue-detail" ref={detail} tabIndex={-1} aria-label="Issue 详情"
      onKeyDown={(event) => { if (event.key === "Escape") onClose() }}>
      <button type="button" onClick={onClose}>返回 {origin}</button>
      <h3><span className="team-console-code">#{issue.id}</span> {issue.title}</h3>
      <dl className="team-console-fields">
        <div><dt>类型</dt><dd>{issueTypes[issue.type]}</dd></div>
        <div><dt>作者</dt><dd>{issue.authorName}</dd></div>
        <div><dt>创建</dt><dd><ConsoleTime at={issue.createdAt} /></dd></div>
        {issue.updatedAt !== undefined && <div><dt>更新</dt><dd><ConsoleTime at={issue.updatedAt} /></dd></div>}
        {issue.status && <div><dt>状态</dt><dd>{taskStatuses[issue.status]}</dd></div>}
        {issue.priority && <div><dt>优先级</dt><dd>{priorities[issue.priority]}</dd></div>}
        {issue.type === "task" && <>
          <div><dt>负责人</dt><dd>{issue.assigneeName ?? "未分配"}</dd></div>
          <div><dt>打回次数</dt><dd>{issue.rejectionCount ?? 0}/2</dd></div>
          {(issue.activeSubmissionId ?? issue.latestSubmissionId) != null && <div>
            <dt>{issue.activeSubmissionId != null ? "当前交付" : "最近交付"}</dt>
            <dd className="team-console-code">#{issue.activeSubmissionId ?? issue.latestSubmissionId}</dd>
          </div>}
        </>}
        {issue.type === "notification" && <div><dt>通知对象</dt><dd>{mentionLabel(issue)}</dd></div>}
        {issue.recipientName && <div><dt>接收人</dt><dd>{issue.recipientName}</dd></div>}
        {issue.submissionId != null && <div><dt>关联交付</dt><dd className="team-console-code">#{issue.submissionId}</dd></div>}
      </dl>
      <MarkdownContent text={issue.content} />
      {!!chain.length && <><h3>关联记录</h3><ol className="team-console-issue-list team-console-chain">
        {chain.map((item) => <li key={item.id}><IssueButton issue={item} onSelect={onSelect} showTime /></li>)}
      </ol></>}
      <h3>Issue 活动</h3>
      <EventPager key={issue.id} projectId={snapshot.projectId} routerId={snapshot.routerId}
        latest={latest} issueId={issue.id} refreshVersion={refreshVersion} />
    </section>
  }
  return <div>
    <div className="team-console-filters">
      <label>类型 <select value={type} onChange={(event) => setType(event.target.value)}>
        <option value="all">全部类型</option>{Object.entries(issueTypes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label>任务状态 <select value={status} onChange={(event) => setStatus(event.target.value)}>
        <option value="all">全部状态</option>{Object.entries(taskStatuses).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label>成员 <select value={participant} onChange={(event) => setParticipant(event.target.value)}>
        <option value="">全部成员</option><option value={snapshot.routerId}>Router</option>
        {snapshot.members.map((member) => <option key={member.sessionId} value={member.sessionId}>{member.name}</option>)}
      </select></label>
    </div>
    {filtered.length ? <ul className="team-console-issue-list">{filtered.map((item) =>
      <li key={item.id}><IssueButton issue={item} onSelect={onSelect} /></li>)}</ul> : <p>没有符合条件的 Issues</p>}
  </div>
}

/**
 * @param issue Notification and resolved mention names.
 * @returns Display label for explicit mentions or a broadcast.
 */
function mentionLabel(issue: TeamConsoleIssue): string {
  return issue.mentionNames?.length ? issue.mentionNames.map((name) => `@${name}`).join(" ") : "全体成员"
}

/**
 * @param props Issue summary, selection handler and optional timestamp.
 * @returns Keyboard-accessible Issue list row.
 */
function IssueButton({ issue, onSelect, showTime }: { issue: TeamConsoleIssue; onSelect(id: number): void; showTime?: boolean }) {
  const Icon = issue.status ? taskIcons[issue.status] : issue.type === "notification" ? IconBell : IconGitCommit
  const submission = issue.activeSubmissionId ?? issue.latestSubmissionId
  return <button type="button" className="team-console-issue" data-issue-id={issue.id} onClick={() => onSelect(issue.id)}>
    <span className="team-console-issue-id team-console-code" data-issue-status={issue.status}>
      <Icon size={15} stroke={1.65} aria-hidden="true" />#{issue.id}
    </span>
    <span className="team-console-issue-copy">
      <strong>{issue.title}</strong>
      <span className="team-console-issue-tags">
        <span className={issue.status === "pending_review" ? "team-console-badge" : undefined} data-tone={issue.status === "pending_review" ? "warning" : undefined}>
          {issue.status ? taskStatuses[issue.status] : issueTypes[issue.type]}
        </span>
        {issue.priority && issue.priority !== "normal" && <span className="team-console-badge" data-tone={issue.priority === "high" ? "error" : undefined}>{priorities[issue.priority]}</span>}
        {issue.type === "task" && <span>{issue.assigneeName ?? "未分配"}</span>}
        {!!issue.rejectionCount && <span className="team-console-badge" data-tone="error">打回 {issue.rejectionCount}/2</span>}
        {submission != null && <span>交付 <span className="team-console-code">#{submission}</span></span>}
        {issue.type === "notification" && <span>{mentionLabel(issue)}</span>}
      </span>
    </span>
    {showTime && <ConsoleTime at={issue.createdAt} />}
  </button>
}

/**
 * @param props Timestamp in milliseconds and optional compact display.
 * @returns Localized time with machine-readable value and a full tooltip.
 */
function ConsoleTime({ at, compact }: { at: number; compact?: boolean }) {
  const date = new Date(at)
  const full = date.toLocaleString()
  const text = compact && date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : full
  return <time className="team-console-code" dateTime={date.toISOString()} title={full}>{text}</time>
}

/**
 * @param props Router identity, optional Issue scope, and update signals.
 * @returns A bounded event page. Unmounting releases the page and invalidates in-flight requests.
 */
function EventPager({ projectId, routerId, issueId, members, refreshVersion, latest }: {
  projectId: string; routerId: string; issueId?: number; members?: TeamConsoleMember[]; refreshVersion: number; latest: number
}) {
  const [page, setPage] = useState(1)
  const [result, setResult] = useState<TeamConsoleEventPage | null>(null)
  const [category, setCategory] = useState<TeamEventCategory>("all")
  const [participantId, setParticipantId] = useState("")
  const [error, setError] = useState("")
  const [retry, setRetry] = useState(0)
  const token = useRef(0)
  const refresh = page === 1 ? refreshVersion : 0
  useEffect(() => {
    const id = ++token.current
    setError("")
    void window.minou.listTeamConsoleEvents(projectId, routerId, { page, category, participantId: participantId || undefined, issueId })
      .then((value) => {
        if (token.current !== id) return
        if (value.totalPages > 0 && page > value.totalPages) {
          setResult(null)
          setPage(value.totalPages)
        } else setResult(value)
      },
        (cause) => { if (token.current === id) setError(String(cause)) })
    return () => { ++token.current }
  }, [projectId, routerId, issueId, category, participantId, page, refresh, retry])
  const go = (next: number) => {
    ++token.current
    setResult(null)
    setPage(next)
  }
  return <div className="team-console-pager">
    {members && <div className="team-console-filters">
      <label>类别 <select value={category} onChange={(event) => {
        if (page !== 1) go(1)
        else { ++token.current; setResult(null) }
        setCategory(event.target.value as TeamEventCategory)
      }}><option value="all">全部事件</option><option value="collaboration">协作</option><option value="dispatch">成员与调度</option></select></label>
      <label>参与者 <select value={participantId} onChange={(event) => {
        if (page !== 1) go(1)
        else { ++token.current; setResult(null) }
        setParticipantId(event.target.value)
      }}><option value="">全部参与者</option><option value={routerId}>Router</option>
        {members.map((member) => <option key={member.sessionId} value={member.sessionId}>{member.name}</option>)}
      </select></label>
    </div>}
    {page > 1 && result && latest > result.latestEventSeq && <p role="status" className="team-console-new-events">
      有新事件 · <button type="button" onClick={() => go(1)}>回到最新</button>
    </p>}
    {error && <p role="alert" className="team-console-error">{error} <button type="button" onClick={() => setRetry((value) => value + 1)}>重试</button></p>}
    {result ? <EventList events={result.events} /> : !error && <p role="status">正在加载第 {page} 页…</p>}
    <div className="team-console-page-actions">
      <button type="button" disabled={page <= 1} onClick={() => go(page - 1)}>上一页</button>
      <span aria-live="polite">第 {page} 页{result ? ` / ${Math.max(1, result.totalPages)}` : ""}</span>
      <button type="button" disabled={!result || page >= result.totalPages} onClick={() => go(page + 1)}>下一页</button>
    </div>
  </div>
}

/**
 * @param props The one visible page or bounded overview records.
 * @returns Timeline rows with persisted event metadata.
 */
function EventList({ events }: { events: TeamEventRecord[] }) {
  if (!events.length) return <p className="team-console-meta">暂无事件</p>
  return <ol className="team-console-events">
    {events.map((event) => {
      const p = event.payload
      const description = "title" in p ? p.title : "name" in p ? p.name : "reason" in p ? p.reason
        : "trigger" in p ? ({ user: "用户发送", directed_wakeup: "定向唤醒", polling: "轮询唤醒" })[p.trigger]
        : "toStatus" in p ? `${taskStatuses[p.fromStatus]} → ${taskStatuses[p.toStatus]}` : undefined
      return <li key={event.seq} data-event-seq={event.seq} data-event-type={event.type}>
        <strong>{eventLabels[event.type]}{event.issueId !== null ? ` #${event.issueId}` : ""}</strong>
        <ConsoleTime at={event.createdAt} compact />
        <div>{[event.actorName, event.targetName].filter(Boolean).join(" → ")}{description && <span> {description}</span>}</div>
      </li>
    })}
  </ol>
}
