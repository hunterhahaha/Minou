import { Component, lazy, Suspense, useLayoutEffect, useRef, useState, useCallback, useSyncExternalStore, type PointerEvent, type ReactNode } from "react"
import { IconArrowLeft, IconArrowRight, IconFile, IconFileDiff, IconFolderOpen, IconMaximize, IconMessage, IconMinimize, IconPlus, IconRefresh, IconUsers, IconWorld, IconX } from "@tabler/icons-react"
import type { FileChange, FileReference } from "../../runtime/session/src/events.ts"
import type { BrowserPresentation, WebTagRef, WebTagState } from "../preload/browser-api.ts"
import type { ProjectSummary } from "../preload/session-api.ts"
import { SessionTranscript } from "./session-page.tsx"
import { sessionKey } from "./session-state.ts"
import type { TeamSessionState, TeamSessionTarget } from "./team-session-state.ts"
import "./chat-browser.css"

const PatchDiff = lazy(async () => ({ default: (await import("@pierre/diffs/react")).PatchDiff }))
const FileExplorerViewer = lazy(() => import("./file-explorer-viewer.tsx"))
const ReferencedFilePreview = lazy(async () => ({ default: (await import("./file-preview.tsx")).ReferencedFilePreview }))
const ReplyFilePreview = lazy(async () => ({ default: (await import("./file-preview.tsx")).ReplyFilePreview }))
const minimumSplitPercent = 25
const maximumSplitPercent = 100 - minimumSplitPercent
const splitFrequency = 18
const splitDividerWidth = 1

/** 分栏拖动的起点和最近一次有效速度采样，位置以百分比表示。 */
interface SplitDrag {
  pointerId: number
  startX: number
  startPercent: number
  percentPerPixel: number
  position: number
  time: number
  velocity: number
}

/** 标签只持有重新渲染所需的数据。 */
export type BrowserTag =
  | { kind: "blank"; id: string }
  | { kind: "team-session"; id: string; target: TeamSessionTarget }
  | { kind: "diff"; id: string; eventId: string; file: FileChange }
  | { kind: "file-explorer"; id: string; projectId: string }
  | { kind: "file-reference"; id: string; file: FileReference }
  | { kind: "reply-file"; id: string; projectId: string; href: string; name: string; location?: { line: number } }
  | ({ kind: "web"; id: string } & Omit<WebTagState, "ref" | "opened" | "closed"> & { localFile?: { projectId: string; name: string } })

/** 一个浏览器工作区的标签顺序、选中项和面板可见状态。 */
export interface ConversationBrowserState {
  tags: BrowserTag[]
  activeTagId: string | null
  narrowPanel: "chat" | "browser"
}

const emptyBrowser: ConversationBrowserState = { tags: [], activeTagId: null, narrowPanel: "chat" }

/** 按对话管理 React 标签，布局版本在整个宿主工作台内递增。 */
export class TagManager {
  private readonly bySession = new Map<string, ConversationBrowserState>()
  private revision = 0
  private showingWeb = false

  /** 建立工作台标签缓存。 @param changed 通知 React 状态变化。 */
  constructor(private readonly changed: () => void) {}

  /** 读取对话标签。 @param sessionId 对话身份 @returns 当前标签快照。 */
  get(sessionId: string): ConversationBrowserState {
    return this.bySession.get(sessionId) ?? emptyBrowser
  }

  /** 替换对话标签快照。 @param sessionId 对话身份 @param state 新状态。 */
  set(sessionId: string, state: ConversationBrowserState): void {
    this.bySession.set(sessionId, state)
    this.changed()
  }

  /** 打开或选中已有标签。 @param sessionId 对话身份 @param tag 待打开标签。 */
  open(sessionId: string, tag: BrowserTag): void {
    const state = this.get(sessionId)
    const existing = state.tags.find((item) => item.id === tag.id)
    const tags = !existing ? [...state.tags, tag] : tag.kind === "team-session"
      ? state.tags.map((item) => item === existing ? tag : item)
      : state.tags
    this.set(sessionId, { tags, activeTagId: tag.id, narrowPanel: "browser" })
  }

  /** 打开网页标签，创建失败时将错误保留在对应标签中。
   * @param sessionId 浏览器所属对话。
   * @param url 已校验的绝对 HTTP(S) 地址。
   * @param blankId 地址栏提交时转换的空白标签，省略时新建标签并展开浏览器。
   */
  openWeb(sessionId: string, url: string, blankId?: string): void {
    const id = blankId ?? crypto.randomUUID()
    const ref = { sessionId, tagId: id }
    const tag: BrowserTag = { kind: "web", id, url, title: "", status: "loading", canGoBack: false, canGoForward: false }
    if (blankId === undefined) this.open(sessionId, tag)
    else {
      const state = this.get(sessionId)
      this.set(sessionId, { ...state, tags: state.tags.map((item) => item.id === blankId ? tag : item) })
    }
    void window.minouBrowser.createWebTag(ref, url).catch((cause: unknown) => this.receive({
      ref, url, title: "", status: "error", canGoBack: false, canGoForward: false,
      error: cause instanceof Error ? cause.message : String(cause),
    }))
  }

  /**
   * 打开或选中当前对话中对应项目的文件查看器标签。
   * @param sessionId 浏览器所属对话。
   * @param projectId 项目身份，目录选择由查看器管理。
   */
  openFileExplorer(sessionId: string, projectId: string): void {
    const tag = this.get(sessionId).tags.find((item) => item.kind === "file-explorer" && item.projectId === projectId)
    this.open(sessionId, tag ?? { kind: "file-explorer", id: crypto.randomUUID(), projectId })
  }

  /**
   * 按项目与已解析路径打开文件预览或选中现有标签。
   * @param sessionId 浏览器所属对话。
   * @param file Composer 或历史消息里的文件引用。
   */
  openFileReference(sessionId: string, file: FileReference): void {
    const id = JSON.stringify(["file", file.projectId, file.absolutePath])
    const state = this.get(sessionId)
    const tag: BrowserTag = { kind: "file-reference", id, file }
    const tags = state.tags.some((item) => item.id === id) ? state.tags.map((item) => item.id === id ? tag : item) : [...state.tags, tag]
    this.set(sessionId, { tags, activeTagId: id, narrowPanel: "browser" })
  }

  /** 打开助手正文链接对应的文件标签。 @param sessionId 所属对话。 @param projectId 当前项目。 @param href 原始文件链接。 */
  openReplyFile(sessionId: string, projectId: string, href: string): void {
    const suffix = /^(?:[a-z]:[\\/]|\/)/i.test(href) ? /:([1-9]\d*)(?::[1-9]\d*)?$/.exec(href) : null
    const line = suffix ? Number(suffix[1]) : undefined
    const location = line !== undefined && Number.isSafeInteger(line) ? { line } : undefined
    if (suffix && location) href = href.slice(0, suffix.index)
    const path = /^file:/i.test(href) ? URL.parse(href)?.pathname ?? href : href
    const segment = path.split(/[\\/]/).at(-1) || href
    let name = segment
    try { name = decodeURIComponent(segment) } catch { /* 读取时由主进程报告无效链接。 */ }
    const id = JSON.stringify(["reply-file", projectId, href])
    if (location || !/\.html?$/i.test(name)) {
      const state = this.get(sessionId)
      const tag: BrowserTag = { kind: "reply-file", id: JSON.stringify(["reply-source", projectId, href]), projectId, href, name, location }
      const tags = state.tags.some((item) => item.id === tag.id)
        ? state.tags.map((item) => item.id === tag.id ? tag : item)
        : [...state.tags, tag]
      this.set(sessionId, { tags, activeTagId: tag.id, narrowPanel: "browser" })
      return
    }
    const existing = this.get(sessionId).tags.find((tag) => tag.id === id)
    if (existing?.kind === "web" && existing.status !== "error") {
      this.open(sessionId, existing)
      return
    }
    if (existing) this.remove(sessionId, id)
    this.open(sessionId, { kind: "web", id, url: href, title: name, status: "loading",
      canGoBack: false, canGoForward: false, localFile: { projectId, name } })
    const ref = { sessionId, tagId: id }
    void window.minouBrowser.createLocalHtmlTag(ref, href).catch((cause: unknown) => this.receive({
      ref, url: href, title: name, status: "error", canGoBack: false, canGoForward: false,
      error: cause instanceof Error ? cause.message : String(cause),
    }))
  }

  /**
   * 取出仍打开的资源查看器，供工作区跨标签、对话保留页面实例。
   * @returns 所有打开的查看器标签。
   */
  fileExplorers(): Extract<BrowserTag, { kind: "file-explorer" }>[] {
    return [...this.bySession.values()].flatMap(({ tags }) => tags.filter((tag) => tag.kind === "file-explorer"))
  }

  /** 移除标签，选中邻项，并在最后一个标签关闭时收起面板。
   * @param sessionId 浏览器所属工作区。
   * @param tagId 要移除的标签身份。
   */
  remove(sessionId: string, tagId: string): void {
    const state = this.get(sessionId)
    const index = state.tags.findIndex((tag) => tag.id === tagId)
    if (index === -1) return
    const tags = state.tags.filter((tag) => tag.id !== tagId)
    this.set(sessionId, {
      tags,
      activeTagId: state.activeTagId === tagId ? (tags[index] ?? tags[index - 1])?.id ?? null : state.activeTagId,
      narrowPanel: tags.length === 0 ? "chat" : state.narrowPanel,
    })
  }

  /** 将主进程状态合并到仍存在的网页标签。
   * @param update 网页实例的导航状态
   */
  receive({ ref, opened, closed, ...update }: WebTagState): void {
    const state = this.get(ref.sessionId)
    const index = state.tags.findIndex((tag) => tag.kind === "web" && tag.id === ref.tagId)
    if (closed && index !== -1) {
      this.remove(ref.sessionId, ref.tagId)
      return
    }
    if (index === -1) {
      if (!opened || closed) return
      const tag: BrowserTag = { kind: "web", id: ref.tagId, ...update }
      if (opened === "foreground") this.open(ref.sessionId, tag)
      else this.set(ref.sessionId, { ...state, tags: [...state.tags, tag] })
      return
    }
    this.set(ref.sessionId, { ...state, tags: state.tags.map((tag) =>
      tag.kind === "web" && tag.id === ref.tagId ? { ...tag, ...update } : tag) })
  }

  /** 上报当前布局意图。 @param active 唯一应展示的网页及其坐标，或隐藏意图。 */
  present(active: BrowserPresentation["active"]): void {
    if (active === null && !this.showingWeb) return
    this.showingWeb = active !== null
    void window.minouBrowser?.present({ revision: ++this.revision, active }).catch(console.error)
  }
}

/** 将事件里的单个文件还原为 unified patch。
 * @param file 会话事件保存的净变化
 * @returns 包含文件头和原始 hunk 行的 patch。
 */
export function fileChangePatch(file: FileChange): string {
  const path = file.path.replace(/[\r\n\t]/g, " ")
  const oldPath = file.changeType === "created" ? "/dev/null" : path
  const newPath = file.changeType === "deleted" ? "/dev/null" : path
  const hunks = file.hunks.flatMap((hunk) => {
    // Unified diff anchors an empty range to the preceding line.
    const oldStart = hunk.oldLines === 0 ? hunk.oldStart - 1 : hunk.oldStart
    const newStart = hunk.newLines === 0 ? hunk.newStart - 1 : hunk.newStart
    return ["@@ -" + oldStart + "," + hunk.oldLines + " +" + newStart + "," + hunk.newLines + " @@", ...hunk.lines]
  })
  return ["--- " + oldPath, "+++ " + newPath, ...hunks, ""].join("\n")
}

/** 将页面渲染错误限制在当前标签。 */
class BrowserPageBoundary extends Component<{ children: ReactNode; message: string }, { failed: boolean }> {
  state = { failed: false }
  /** 渲染失败后切换为标签内错误。 @returns 错误状态。 */
  static getDerivedStateFromError() { return { failed: true } }
  /** 输出页面或错误。 @returns 标签内容。 */
  render() {
    return this.state.failed ? <p role="alert">{this.props.message}</p> : this.props.children
  }
}

/**
 * 挂载时只观察当前成员的缓存，将同一帧内的变更合并为一次渲染通知。
 * @param props 成员身份、缓存与打开其他标签的管理器。
 * @returns 无输入区的共用对话记录。
 */
function TeamSessionPage({ target, state, manager }: { target: TeamSessionTarget; state: TeamSessionState; manager: TagManager }) {
  const { projectId, routerId, sessionId } = target
  const key = sessionKey(projectId, sessionId)
  const subscribe = useCallback((notify: () => void) => {
    let frame: number | null = null
    const unobserve = state.observe(key, () => {
      if (frame !== null) return
      frame = requestAnimationFrame(() => {
        frame = null
        notify()
      })
    })
    return () => {
      unobserve()
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [state, key])
  useSyncExternalStore(subscribe, () => state.version(key))
  const openWeb = useCallback((url: string) => manager.openWeb(routerId, url), [manager, routerId])
  return <SessionTranscript projectId={projectId} sessionId={sessionId} state={state.history}
    onRetry={() => state.retry(target)}
    onOpenWeb={openWeb}
    onOpenReplyFile={(href) => manager.openReplyFile(routerId, projectId, href)}
    onOpenFile={(file) => manager.openFileReference(routerId, file)}
    onOpenDiff={(eventId, file) => manager.open(routerId, { kind: "diff", id: JSON.stringify([sessionId, eventId, file.path]), eventId, file })} />
}

/** 聊天路由提供身份、弹层可见性和已有聊天节点。 */
interface BrowserWorkspaceProps {
  manager: TagManager
  teamSessions: TeamSessionState
  sessionId: string
  projectId: string
  projects: readonly ProjectSummary[]
  obscured: boolean
  theme: "light" | "dark"
  /** 会话页头，与浏览器标签栏共用分栏宽度。 */
  header: ReactNode
  /** 浏览器展开时位于标签栏末尾的收起控件。 */
  collapseControl: ReactNode
  children: ReactNode
}

/** 保持聊天挂载，并在可见网页的内容区上报布局。
 * @param props 对话、标签状态和聊天节点
 * @returns 聊天与内置浏览器工作区。
 */
export function BrowserWorkspace({ manager, teamSessions, sessionId, projectId, projects, obscured, theme, header, collapseControl, children }: BrowserWorkspaceProps) {
  const browser = manager.get(sessionId)
  const workspace = useRef<HTMLDivElement>(null)
  const split = useRef<HTMLDivElement>(null)
  const [chatPercent, setChatPercent] = useState(50)
  const [dragPercent, setDragPercent] = useState<number | null>(null)
  const [settling, setSettling] = useState(false)
  const drag = useRef<SplitDrag | null>(null)
  const motion = useRef({ sessionId, position: 100, velocity: 0 })
  const [browserMaximized, setBrowserMaximized] = useState(false)
  const [chatTabSelected, setChatTabSelected] = useState(false)
  const slot = useRef<HTMLDivElement>(null)
  const tabList = useRef<HTMLDivElement>(null)
  const unsavedFileExplorers = useRef(new Set<string>())
  const [narrow, setNarrow] = useState(true)
  const [address, setAddress] = useState("")
  const [error, setError] = useState("")
  const project = projects.find((item) => item.projectId === projectId)
  // Draft routes share browser tabs, so project file tabs also require a project match.
  const visibleTags = browser.tags.filter((tag) => {
    if (tag.kind === "team-session") return tag.target.projectId === projectId && tag.target.routerId === sessionId
    if (tag.kind === "file-explorer") return tag.projectId === projectId
    if (tag.kind === "reply-file") return tag.projectId === projectId
    if (tag.kind === "web" && tag.localFile) return tag.localFile.projectId === projectId
    if (tag.kind === "file-reference") return tag.file.projectId === projectId
    return true
  })
  const active = visibleTags.find((tag) => tag.id === browser.activeTagId) ?? visibleTags.at(-1)
  const activeFile = active?.kind === "file-reference" ? active : undefined
  const activeTeam = active?.kind === "team-session" ? active : undefined
  const web = active?.kind === "web" ? active : undefined
  const webId = web?.id
  const webUrl = web?.url
  const showBrowser = browser.narrowPanel === "browser"
  const showDivider = showBrowser && !narrow && !browserMaximized
  const dragging = showDivider && dragPercent !== null
  const moving = dragging || settling
  const browserVisible = showBrowser || settling
  const chatHidden = showBrowser && !showDivider
  const showChatTabContent = chatHidden && chatTabSelected
  const visibleChatPercent = dragPercent ?? chatPercent
  const targetPercent = showDivider ? chatPercent : showBrowser ? 0 : 100
  const maximizeLabel = browserMaximized ? "恢复分栏" : "铺满工作区"
  const api = window.minouBrowser

  const canOpenProjectFiles = Boolean(api && (project || projectId === "default"))
  const projectFilesTitle = canOpenProjectFiles ? "打开项目文件"
    : "项目文件不可用"

  useLayoutEffect(() => {
    setBrowserMaximized(false)
  }, [sessionId, showBrowser])

  useLayoutEffect(() => {
    setChatTabSelected(false)
  }, [sessionId, showBrowser, showDivider, active?.id, activeFile, activeTeam])

  useLayoutEffect(() => {
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)")
    const sessionChanged = motion.current.sessionId !== sessionId
    if (sessionChanged || !showDivider) {
      drag.current = null
      setDragPercent(null)
    }
    if (dragging && !sessionChanged) return

    const initial = motion.current
    const start = performance.now()
    let frame = 0

    if (sessionChanged || reducedMotion.matches ||
      (initial.position === targetPercent && initial.velocity === 0)) {
      writeSplit(targetPercent, 0)
      setSettling(false)
      return
    }

    const displacement = initial.position - targetPercent
    const slope = initial.velocity + splitFrequency * displacement
    setSettling(true)
    /** 使用与导航栏一致的临界阻尼曲线，在目标外沿停止。
     * @param now 当前帧时间，单位为毫秒。
     */
    function animate(now: number): void {
      const time = Math.max(0, now - start) / 1000
      const decay = Math.exp(-splitFrequency * time)
      const offset = (displacement + slope * time) * decay
      const velocity = (initial.velocity - splitFrequency * slope * time) * decay
      const position = targetPercent + offset
      const reachedEdge = (targetPercent === 0 && position <= 0) || (targetPercent === 100 && position >= 100)
      if (reachedEdge || (Math.abs(offset) < 0.12 && Math.abs(velocity) < 2) || reducedMotion.matches) {
        writeSplit(targetPercent, 0)
        setSettling(false)
        return
      }

      writeSplit(Math.max(0, Math.min(100, position)), velocity)
      frame = requestAnimationFrame(animate)
    }
    animate(start)
    return () => cancelAnimationFrame(frame)
  }, [sessionId, targetPercent, dragging, showDivider])

  useLayoutEffect(() => {
    const element = workspace.current
    if (!element) return
    const measure = () => setNarrow(element.getBoundingClientRect().width < 640)
    measure()
    let frame = 0
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(measure)
    })
    observer.observe(element)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [])

  useLayoutEffect(() => {
    setAddress(webUrl ?? "")
    setError("")
  }, [sessionId, active?.id, webId, webUrl])

  useLayoutEffect(() => {
    if (browserVisible) {
      tabList.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" })
    }
  }, [browserVisible, active?.id, showChatTabContent])

  useLayoutEffect(() => {
    const element = slot.current
    if (!webId || !showBrowser || showChatTabContent || obscured || !element || web?.status === "error") {
      manager.present(null)
      return
    }
    const measure = () => {
      const { x, y, width, height } = element.getBoundingClientRect()
      manager.present(width && height ? { ref: { sessionId, tagId: webId }, bounds: { x, y, width, height } } : null)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    if (workspace.current) observer.observe(workspace.current)
    window.addEventListener("resize", measure)
    return () => {
      observer.disconnect()
      window.removeEventListener("resize", measure)
      manager.present(null)
    }
  }, [manager, sessionId, webId, web?.status, showBrowser, showChatTabContent, obscured])

  /** 提交网页操作并展示命令失败。 @param task 已发出的 IPC 请求。 */
  function run(task: Promise<void>): void {
    setError("")
    void task.catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
  }

  /** 关闭标签并选择邻项。 @param tag 要关闭的标签。 */
  function close(tag: BrowserTag): void {
    if (tag.kind === "file-explorer" && unsavedFileExplorers.current.has(tag.id)
      && !window.confirm("项目文件有未保存的修改。关闭标签会丢弃这些修改，确定关闭吗？")) return
    unsavedFileExplorers.current.delete(tag.id)
    manager.remove(sessionId, tag.id)
    if (tag.kind === "web") run(api.closeWebTag({ sessionId, tagId: tag.id }))
    if (tag.kind === "team-session") teamSessions.close(tag.target)
  }

  /** 校验地址并创建或导航网页。 */
  function openAddress(): void {
    const input = address.trim()
    if (!input) return
    const url = URL.parse(input.includes("://") ? input : "https://" + input)
    if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
      setError("请输入有效的 HTTP 或 HTTPS 地址")
      return
    }
    if (web) {
      run(api.navigateWebTag({ sessionId, tagId: web.id }, url.href))
      return
    }
    if (active && active.kind !== "blank") return
    manager.openWeb(sessionId, url.href, active?.id)
  }

  /** 更新聊天区宽度，给两侧保留可操作空间。
   * @param percent 聊天区占分栏的百分比。
   */
  function resizeChat(percent: number): void {
    setChatPercent(Math.min(maximumSplitPercent, Math.max(minimumSplitPercent, Math.round(percent))))
  }

  /** 写入分栏位置和速度，动画逐帧更新布局而无需重新渲染聊天。
   * @param position 聊天所占百分比。
   * @param velocity 聊天比例每秒的变化量。
   */
  function writeSplit(position: number, velocity: number): void {
    motion.current = { sessionId, position, velocity }
    split.current?.style.setProperty("--chat-split-percent", String(position))
    split.current?.style.setProperty("--chat-divider-width", `${Math.min(splitDividerWidth, position * 2, (100 - position) * 2)}px`)
  }

  /** 从正在显示的位置接管分隔线并捕获主指针。
   * @param event 分隔线收到的按下事件。
   */
  function startDrag(event: PointerEvent<HTMLDivElement>): void {
    const width = (split.current?.getBoundingClientRect().width ?? 0) - splitDividerWidth
    if (event.button !== 0 || !event.isPrimary || width <= 0) return
    event.currentTarget.focus()
    event.currentTarget.setPointerCapture(event.pointerId)
    const position = motion.current.position
    drag.current = { pointerId: event.pointerId, startX: event.clientX, startPercent: position,
      percentPerPixel: 100 / width, position, time: event.timeStamp, velocity: 0 }
    setDragPercent(position)
  }

  /** 根据指针位移更新分栏，并采样松手后延续的速度。
   * @param event 捕获的指针移动事件。
   */
  function moveDrag(event: PointerEvent<HTMLDivElement>): void {
    const current = drag.current
    if (!current || current.pointerId !== event.pointerId) return
    const position = current.startPercent + (event.clientX - current.startX) * current.percentPerPixel
    if (position !== current.position) {
      current.velocity = Math.max(-350, Math.min(350, (position - current.position) * 1000 / Math.max(1, event.timeStamp - current.time)))
      current.position = position
      current.time = event.timeStamp
    }
    const bounded = Math.max(0, Math.min(100, position))
    writeSplit(bounded, current.velocity)
    setDragPercent(bounded)
  }

  /** 松手时按原有阈值决定落点，取消捕获时回到已提交的分栏位置。
   * @param event 捕获的指针释放或取消事件。
   */
  function finishDrag(event: PointerEvent<HTMLDivElement>): void {
    const current = drag.current
    if (!current || current.pointerId !== event.pointerId) return
    const released = event.type === "pointerup"
    if (released) moveDrag(event)
    const velocity = released && event.timeStamp - current.time < 80 ? current.velocity : 0
    writeSplit(motion.current.position, velocity)
    drag.current = null
    setDragPercent(null)
    if (!released || current.position === current.startPercent) return
    const percent = Math.round(current.position)
    if (percent < minimumSplitPercent) setBrowserMaximized(true)
    else if (percent > maximumSplitPercent) manager.set(sessionId, { ...browser, narrowPanel: "chat" })
    else resizeChat(percent)
  }

  const ref: WebTagRef | undefined = web && { sessionId, tagId: web.id }
  return <div className="chat-browser-workspace" ref={workspace} data-narrow={narrow} data-expanded={showBrowser}
    data-chat-tab-selected={showChatTabContent} data-session-header={Boolean(header)}>
    <div className="chat-browser-split" ref={split} data-sized={moving || showDivider} data-moving={moving}>
      {header}
      <div id="chat-browser-chat" className="chat-browser-chat" hidden={chatHidden && !showChatTabContent && !settling}
        inert={chatHidden && !showChatTabContent}>{children}</div>
      {(showDivider || moving) && <div className="chat-browser-divider" role="separator" tabIndex={showDivider ? 0 : -1}
        inert={!showDivider}
        aria-label="调整聊天与浏览器宽度" aria-orientation="vertical" aria-controls="chat-browser-pane"
        aria-valuemin={dragPercent === null ? minimumSplitPercent : 0}
        aria-valuemax={dragPercent === null ? maximumSplitPercent : 100} aria-valuenow={visibleChatPercent}
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        onLostPointerCapture={finishDrag}
        onKeyDown={(event) => {
          const percent = { ArrowLeft: chatPercent - 5, ArrowRight: chatPercent + 5, Home: minimumSplitPercent, End: maximumSplitPercent }[event.key]
          if (typeof percent !== "number") return
          event.preventDefault()
          resizeChat(percent)
        }}
      />}
      <section id="chat-browser-pane" className="chat-browser-pane" aria-label="内置浏览器" hidden={!browserVisible}
        inert={!showBrowser}>
        <div className="chat-browser-tabs">
          <div className="chat-browser-tab-list" ref={tabList} aria-label="已打开的标签">
          {chatHidden && <div className="chat-browser-tab-item" data-active={showChatTabContent}>
            <button className="chat-browser-chat-tab" type="button" aria-controls="chat-browser-chat"
            aria-pressed={showChatTabContent} onClick={() => setChatTabSelected(true)}>
            <IconMessage size={15} aria-hidden="true" />
            <span>聊天</span>
          </button></div>}
            {visibleTags.map((tag) => {
              const label = tag.kind === "diff" ? tag.file.path : tag.kind === "web" ? tag.title || tag.localFile?.name || tag.url
                : tag.kind === "team-session" ? tag.target.name
                : tag.kind === "file-explorer" ? "项目文件" : tag.kind === "file-reference" ? tag.file.name : tag.kind === "reply-file" ? tag.name : "新标签页"
              return <div className="chat-browser-tab chat-browser-tab-item" data-active={!showChatTabContent && active?.id === tag.id} key={tag.id}>
                <button type="button" title={tag.kind === "file-reference" ? tag.file.absolutePath : tag.kind === "reply-file" ? tag.href : label} aria-pressed={!showChatTabContent && active?.id === tag.id} onClick={() => {
                  setChatTabSelected(false)
                  manager.open(sessionId, tag)
                }}>
                  {tag.kind === "diff" ? <IconFileDiff size={15} aria-hidden="true" />
                    : tag.kind === "team-session" ? <IconUsers size={15} aria-hidden="true" />
                    : tag.kind === "file-explorer" ? <IconFolderOpen size={15} aria-hidden="true" />
                      : (tag.kind === "file-reference" || tag.kind === "reply-file") ? <IconFile size={15} aria-hidden="true" /> : <IconWorld size={15} aria-hidden="true" />}
                  <span>{label}</span>
                </button>
                <button type="button" aria-label={"关闭 " + label} onClick={() => close(tag)}><IconX size={14} /></button>
              </div>
            })}
          </div>
          <button type="button" aria-label="新建网页" title="新建网页" onClick={() => {
            setChatTabSelected(false)
            manager.open(sessionId, { kind: "blank", id: crypto.randomUUID() })
            setAddress("")
            setError("")
            requestAnimationFrame(() => workspace.current?.querySelector<HTMLInputElement>(".chat-browser-address")?.focus())
          }}><IconPlus size={16} /></button>
          <button type="button" aria-label="打开项目文件" title={projectFilesTitle} disabled={!canOpenProjectFiles}
            onClick={() => manager.openFileExplorer(sessionId, projectId)}><IconFolderOpen size={17} aria-hidden="true" /></button>
          {!narrow && <button className="chat-browser-maximize" type="button"
            aria-label={maximizeLabel} title={maximizeLabel} aria-controls="chat-browser-pane"
            onClick={() => setBrowserMaximized(!browserMaximized)}>
            {browserMaximized ? <IconMinimize size={16} aria-hidden="true" /> : <IconMaximize size={16} aria-hidden="true" />}
          </button>}
          {collapseControl}
        </div>
        {(!active || active.kind === "blank" || active.kind === "web") && <form className="chat-browser-toolbar" onSubmit={(event) => { event.preventDefault(); openAddress() }}>
          {ref && <div className="chat-browser-navigation" role="group" aria-label="网页导航">
            <button type="button" aria-label="后退" disabled={!web?.canGoBack} onClick={() => run(api.goBack(ref))}><IconArrowLeft size={16} /></button>
            <button type="button" aria-label="前进" disabled={!web?.canGoForward} onClick={() => run(api.goForward(ref))}><IconArrowRight size={16} /></button>
            <button type="button" aria-label="刷新" onClick={() => run(api.reload(ref))}><IconRefresh size={16} /></button>
          </div>}
          <input className="chat-browser-address" aria-label="网页地址" placeholder="输入网页地址" value={address} onChange={(event) => setAddress(event.target.value)} />
          <button className="chat-browser-submit" type="submit" aria-label="打开" title="打开网址" disabled={!address.trim() || !api}><IconArrowRight size={16} aria-hidden="true" /></button>
        </form>}
        {error && <p className="chat-browser-message" role="alert">{error}</p>}
        {active?.kind === "team-session" ? showBrowser && !showChatTabContent &&
          <BrowserPageBoundary key={active.id} message="无法显示团队成员对话。">
            <TeamSessionPage target={active.target} state={teamSessions} manager={manager} />
          </BrowserPageBoundary>
        : active?.kind === "diff" ? <div className="chat-browser-diff">
          {active.file.hunks.length === 0
            ? <p className="chat-browser-message">{active.file.path} · {active.file.changeType === "created" ? "新增" : active.file.changeType === "deleted" ? "删除" : "修改"}，无文本差异</p>
            : <BrowserPageBoundary key={active.id} message="无法显示此文件的差异。">
              <Suspense fallback={<p className="chat-browser-message">正在加载差异…</p>}>
                <PatchDiff patch={fileChangePatch(active.file)} options={{ diffStyle: "unified", overflow: "wrap", themeType: theme }} />
              </Suspense>
            </BrowserPageBoundary>}
        </div> : active?.kind === "reply-file" ? <div className="chat-browser-explorer-page" hidden={showChatTabContent}>
          <BrowserPageBoundary key={active.id} message="无法显示此文件的预览。">
            <Suspense fallback={<p className="chat-browser-message" role="status">正在加载文件预览…</p>}>
              <ReplyFilePreview projectId={active.projectId} href={active.href} name={active.name} theme={theme} location={active.location} />
            </Suspense>
          </BrowserPageBoundary>
        </div> : active?.kind === "file-reference" ? <div className="chat-browser-explorer-page" hidden={showChatTabContent}>
          <BrowserPageBoundary key={active.id} message="无法显示此文件的预览。">
            <Suspense fallback={<p className="chat-browser-message" role="status">正在加载文件预览…</p>}>
              {project?.directories.includes(active.file.directoryPath)
                ? <ReferencedFilePreview reference={active.file} theme={theme} />
                : <p className="chat-browser-message" role="alert">此文件的目录未关联到当前项目。</p>}
            </Suspense>
          </BrowserPageBoundary>
        </div> : active?.kind !== "file-explorer" && <div className="chat-browser-slot" ref={slot}>
          {!web && <div className="chat-browser-start">
            <IconWorld size={32} stroke={1.4} aria-hidden="true" />
            <h2>新标签页</h2>
            <p>在上方输入网址，按 Enter 打开。</p>
          </div>}
          {web?.status === "error" && <p className="chat-browser-message" role="alert">网页加载失败。{web.error}</p>}
        </div>}
        {manager.fileExplorers().map((tag) => <div key={tag.id} className="chat-browser-explorer-page"
          hidden={active?.id !== tag.id || showChatTabContent}>
          <BrowserPageBoundary message="无法显示文件资源查看器。">
            <Suspense fallback={<p className="chat-browser-message" role="status">正在加载文件资源查看器…</p>}>
              <FileExplorerViewer projectId={tag.projectId} theme={theme}
                onUnsavedChange={(unsaved) => {
                  if (unsaved) unsavedFileExplorers.current.add(tag.id)
                  else unsavedFileExplorers.current.delete(tag.id)
                }}
                directories={projects.find((item) => item.projectId === tag.projectId)?.directories ?? []} />
            </Suspense>
          </BrowserPageBoundary>
        </div>)}
      </section>
    </div>
  </div>
}
