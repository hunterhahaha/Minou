/** 对话区右侧用户消息快速跳转索引条：提供波浪悬浮放大与左侧预览卡片。 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react"
import type { MessageJumpItem } from "./session-state.ts"

/** 按距当前聚焦/悬浮刻度的索引距离映射波浪宽度（px）。 */
const WAVE_WIDTHS = [26, 19, 14, 11] as const
/** 按距当前聚焦/悬浮刻度的索引距离映射波浪透明度。 */
const WAVE_OPACITIES = [1, 0.72, 0.54, 0.44] as const
/** 静止非当前刻度的基础宽度（px）。 */
const RESTING_WIDTH = 8
/** 未悬浮时当前阅读位置刻度的宽度（px）。 */
const ACTIVE_WIDTH = 16
/** 静止非当前刻度的基础透明度。 */
const RESTING_OPACITY = 0.38
/** 未悬浮时当前阅读位置刻度的透明度。 */
const ACTIVE_OPACITY = 0.86

/** 快速跳转索引条的输入属性。 */
export interface MessageJumpRailProps {
  /** 按对话顺序排列的用户消息索引列表。 */
  items: readonly MessageJumpItem[]
  /** 当前视口正在阅读的用户消息事件 ID。 */
  activeEventId: string | null
  /** 点击或键盘确认某条索引时触发的跳转回调。 */
  onJump(eventId: string): void
}

/**
 * 计算单条刻度在当前交互状态下的宽度与透明度。
 * @param index 刻度在列表中的下标。
 * @param focalIndex 当前鼠标悬浮或键盘聚焦的刻度下标；无交互时为 null。
 * @param isActive 是否为当前视口正在阅读的消息。
 * @returns 用于驱动 CSS 自定义属性的宽度与透明度。
 */
function tickMetrics(index: number, focalIndex: number | null, isActive: boolean): { width: number; opacity: number } {
  if (focalIndex === null) {
    return isActive
      ? { width: ACTIVE_WIDTH, opacity: ACTIVE_OPACITY }
      : { width: RESTING_WIDTH, opacity: RESTING_OPACITY }
  }
  const distance = Math.abs(index - focalIndex)
  const waveWidth = WAVE_WIDTHS[distance] ?? RESTING_WIDTH
  const waveOpacity = WAVE_OPACITIES[distance] ?? RESTING_OPACITY
  if (isActive && distance > 0) {
    return { width: Math.max(waveWidth, 12), opacity: Math.max(waveOpacity, 0.65) }
  }
  return { width: waveWidth, opacity: waveOpacity }
}

/**
 * 在对话滚动区右侧渲染用户消息刻度条；悬浮或键盘聚焦时呈现波浪放大并在左侧展示预览卡片。
 * 预览卡片作为滚动列表的兄弟节点定位并按父视口上下边界限幅，避免长对话下被裁切。
 * @param props 用户消息列表、当前阅读消息 ID 与跳转回调。
 * @returns 不少于两条用户消息时的导航控件；不足两条时返回 null。
 */
export function MessageJumpRail({ items, activeEventId, onJump }: MessageJumpRailProps) {
  const railRef = useRef<HTMLElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const previewRef = useRef<HTMLDivElement>(null)
  const tickRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null)
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null)
  const [listScrollTick, setListScrollTick] = useState(0)

  const safeHovered = hoveredIndex !== null && hoveredIndex < items.length ? hoveredIndex : null
  const safeFocused = focusedIndex !== null && focusedIndex < items.length ? focusedIndex : null
  const focalIndex = safeHovered ?? safeFocused
  const previewItem = focalIndex !== null ? items[focalIndex] : null

  /** 对话很长导致索引条内部滚动时，保持当前阅读刻度在列表可视范围内。 */
  useEffect(() => {
    if (!activeEventId || safeHovered !== null) return
    const list = listRef.current
    const button = tickRefs.current.get(activeEventId)
    if (!list || !button || list.scrollHeight <= list.clientHeight) return
    const buttonTop = button.offsetTop
    const buttonBottom = buttonTop + button.offsetHeight
    if (buttonTop < list.scrollTop) list.scrollTop = Math.max(0, buttonTop - 8)
    else if (buttonBottom > list.scrollTop + list.clientHeight) {
      list.scrollTop = buttonBottom - list.clientHeight + 8
    }
  }, [activeEventId, items.length, safeHovered])

  /** 将悬浮卡片垂直对齐至目标刻度中心，并限制在父级 `.chat-viewport` 上下安全边距内。 */
  useLayoutEffect(() => {
    if (!previewItem) return
    const rail = railRef.current
    const preview = previewRef.current
    const button = tickRefs.current.get(previewItem.eventId)
    const viewport = rail?.parentElement
    if (!rail || !preview || !button || !viewport) return
    const viewportRect = viewport.getBoundingClientRect()
    const railRect = rail.getBoundingClientRect()
    const buttonRect = button.getBoundingClientRect()
    const cardHeight = preview.offsetHeight
    const padding = 8
    const minTop = viewportRect.top + padding
    const maxTop = Math.max(minTop, viewportRect.bottom - cardHeight - padding)
    const desiredTop = buttonRect.top + buttonRect.height / 2 - cardHeight / 2
    const clampedTop = Math.max(minTop, Math.min(desiredTop, maxTop))
    preview.style.top = `${Math.round(clampedTop - railRect.top)}px`
  }, [previewItem, items.length, listScrollTick])

  if (items.length < 2) return null

  /**
   * 支持方向键、Home / End 在刻度间移动焦点，按 Escape 收起预览。
   * @param event 刻度按钮的键盘事件。
   * @param index 当前聚焦刻度下标。
   */
  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    if (event.key === "Escape") {
      event.preventDefault()
      setHoveredIndex(null)
      setFocusedIndex(null)
      event.currentTarget.blur()
      return
    }
    let nextIndex: number | null = null
    if (event.key === "ArrowDown") nextIndex = Math.min(items.length - 1, index + 1)
    else if (event.key === "ArrowUp") nextIndex = Math.max(0, index - 1)
    else if (event.key === "Home") nextIndex = 0
    else if (event.key === "End") nextIndex = items.length - 1
    if (nextIndex === null || nextIndex === index) return
    event.preventDefault()
    const target = items[nextIndex]
    if (target) tickRefs.current.get(target.eventId)?.focus()
  }

  return <nav className="message-jump-rail" ref={railRef} aria-label="对话消息快速跳转"
    onPointerLeave={() => setHoveredIndex(null)}>
    <div className="message-jump-list" ref={listRef} onScroll={() => setListScrollTick((tick) => tick + 1)}>
      {items.map((item, index) => {
        const isActive = item.eventId === activeEventId
        const isFocal = focalIndex === index
        const { width, opacity } = tickMetrics(index, focalIndex, isActive)
        const labelText = item.userText || "用户消息"
        return <button
          key={item.eventId}
          ref={(node) => {
            if (node) tickRefs.current.set(item.eventId, node)
            else tickRefs.current.delete(item.eventId)
          }}
          type="button"
          className="message-jump-tick"
          data-jump-event-id={item.eventId}
          data-active={isActive ? "true" : undefined}
          data-focal={isFocal ? "true" : undefined}
          aria-current={isActive ? "location" : undefined}
          aria-label={`跳转到第 ${index + 1} 条消息：${labelText}`}
          onPointerEnter={() => setHoveredIndex(index)}
          onFocus={() => setFocusedIndex(index)}
          onBlur={(event) => {
            if (!railRef.current?.contains(event.relatedTarget as Node | null)) setFocusedIndex(null)
          }}
          onKeyDown={(event) => handleKeyDown(event, index)}
          onClick={() => onJump(item.eventId)}
        >
          <span
            className="message-jump-bar"
            aria-hidden="true"
            style={{ "--tick-width": `${width}px`, "--tick-opacity": String(opacity) } as CSSProperties}
          />
        </button>
      })}
    </div>
    {previewItem && <div
      ref={previewRef}
      className="message-jump-preview"
      role="tooltip"
      data-preview-event-id={previewItem.eventId}
    >
      <div className={previewItem.finalAnswerText ? "message-jump-preview-user" : "message-jump-preview-user message-jump-preview-user-only"}>
        {previewItem.userText || "用户消息"}
      </div>
      {previewItem.finalAnswerText && <div className="message-jump-preview-answer">
        {previewItem.finalAnswerText}
      </div>}
    </div>}
  </nav>
}
