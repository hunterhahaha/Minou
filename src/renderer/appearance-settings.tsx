/** 外观设置分区：即时调整主题模式、对比度、字体、字号、阅读区宽度、动效及浅深独立配色。 */
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react"
import { IconChevronRight, IconDeviceDesktop, IconMoon, IconSun } from "@tabler/icons-react"
import {
  CODE_FONT_OPTIONS,
  DARK_THEME_PRESETS,
  DEFAULT_APPEARANCE_CONFIG,
  LIGHT_THEME_PRESETS,
  PROSE_FONT_SIZE_OPTIONS,
  UI_FONT_OPTIONS,
  deriveAppearanceCssVars,
  detectPresetId,
  isDefaultAppearance,
  isDefaultPalette,
  normalizeHexColor,
  type AppearanceConfig,
  type AppearanceContrast,
  type ChatWidthMode,
  type CodeFontPresetId,
  type ProseFontSize,
  type ReducedMotionMode,
  type ThemeMode,
  type ThemePalette,
  type UiFontPresetId,
} from "./appearance.ts"

/** 外观设置组件的输入属性。 */
export interface AppearanceSettingsProps {
  /** 当前完整外观配置。 */
  config: AppearanceConfig
  /** 当前实际生效的明暗主题。 */
  effectiveTheme: "light" | "dark"
  /** 用户修改任一外观配置项后的即时更新回调。 */
  onChange: (next: AppearanceConfig) => void
  /** 顶部轻量提示回调（用于重置成功或非法色值提示）。 */
  onNotify: (message: string, tone?: "success" | "error") => void
}

/** 分段单选按钮的选项定义。 */
interface SegmentedOption<Value extends string> {
  /** 选项值。 */
  value: Value
  /** 展示内容（文本或图标）。 */
  label: ReactNode
  /** 无障碍名称与悬停提示。 */
  ariaLabel: string
}

/**
 * 胶囊式分段单选控件，支持鼠标点击与左右方向键切换。
 * @param props 控件标签、选项、当前值与变更回调。
 * @returns 带 `role="radiogroup"` 的分段按钮组。
 */
function SegmentedControl<Value extends string>({
  label,
  value,
  options,
  onChange,
  compact = false,
  iconOnly = false,
  className = "",
}: {
  label: string
  value: Value
  options: readonly SegmentedOption<Value>[]
  onChange: (next: Value) => void
  compact?: boolean
  iconOnly?: boolean
  className?: string
}) {
  /**
   * 支持左右方向键、Home 与 End 在同组选项间循环切换。
   * @param event 选项按钮的键盘事件。
   * @param index 当前聚焦选项下标。
   */
  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    let nextIndex: number | null = null
    if (event.key === "ArrowRight") nextIndex = (index + 1) % options.length
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + options.length) % options.length
    else if (event.key === "Home") nextIndex = 0
    else if (event.key === "End") nextIndex = options.length - 1
    if (nextIndex === null) return
    event.preventDefault()
    const nextOption = options[nextIndex]
    onChange(nextOption.value)
    const buttons = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>("button")
    buttons?.[nextIndex]?.focus()
  }

  const classes = [
    "appearance-segmented",
    compact ? "appearance-segmented-compact" : "",
    iconOnly ? "appearance-segmented-icon" : "",
    className,
  ].filter(Boolean).join(" ")

  return <div className={classes} role="radiogroup" aria-label={label}>
    {options.map((option, index) => {
      const checked = option.value === value
      return <button
        key={option.value}
        type="button"
        role="radio"
        aria-checked={checked}
        aria-label={option.ariaLabel}
        title={option.ariaLabel}
        tabIndex={checked ? 0 : -1}
        onKeyDown={(event) => handleKeyDown(event, index)}
        onClick={() => { if (!checked) onChange(option.value) }}
      >
        {option.label}
      </button>
    })}
  </div>
}

/**
 * 单个配色色值编辑行：左侧标题，右侧圆形色块选择器与十六进制文本输入组合。
 * 文本输入合法的 6 位色值时即时生效；Enter / 失焦时支持 3 位展开并校验，非法值回滚并提示错误。
 * @param props 颜色名称、已保存色值、更新回调与错误提示回调。
 * @returns 可与设置卡片行复用的配色输入行。
 */
function AppearanceColorRow({
  label,
  hint,
  value,
  onChange,
  onInvalid,
}: {
  label: string
  hint: string
  value: string
  onChange: (nextHex: string) => void
  onInvalid: (message: string) => void
}) {
  const [draft, setDraft] = useState(value)
  /** 按 Escape 触发主动 blur 时跳过随后的 onBlur 提交逻辑，避免撤销操作误保存草稿。 */
  const cancellingRef = useRef(false)

  useEffect(() => {
    setDraft(value)
  }, [value])

  /**
   * 提交并校验当前草稿色值；非法输入恢复原值并触发错误提示。
   * @param raw 待提交的原始字符串。
   */
  function commitDraft(raw: string): void {
    const normalized = normalizeHexColor(raw)
    if (!normalized) {
      setDraft(value)
      onInvalid("请输入有效的十六进制颜色值，例如 #2F75C3。")
      return
    }
    setDraft(normalized)
    if (normalized !== value.toUpperCase()) onChange(normalized)
  }

  return <div className="settings-field settings-row settings-row-inline">
    <div className="appearance-row-heading settings-row-copy">
      <span>{label}</span>
      <span className="settings-field-hint">{hint}</span>
    </div>
    <div className="appearance-color-pill settings-row-control">
      <span className="appearance-color-swatch" style={{ backgroundColor: value }}>
        <input
          type="color"
          aria-label={`选择${label}`}
          value={value}
          onChange={(event) => {
            const normalized = normalizeHexColor(event.currentTarget.value)
            if (!normalized) return
            setDraft(normalized)
            onChange(normalized)
          }}
        />
      </span>
      <input
        type="text"
        aria-label={`${label}色值`}
        value={draft}
        maxLength={7}
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => {
          const next = event.currentTarget.value
          setDraft(next)
          if (/^#?[0-9a-fA-F]{6}$/.test(next.trim())) {
            const normalized = normalizeHexColor(next)
            if (normalized && normalized !== value.toUpperCase()) onChange(normalized)
          }
        }}
        onBlur={() => {
          if (cancellingRef.current) {
            cancellingRef.current = false
            setDraft(value)
            return
          }
          commitDraft(draft)
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return
          if (event.key === "Enter") {
            event.preventDefault()
            commitDraft(draft)
          } else if (event.key === "Escape") {
            event.preventDefault()
            event.stopPropagation()
            cancellingRef.current = true
            setDraft(value)
            event.currentTarget.blur()
          }
        }}
      />
    </div>
  </div>
}

/**
 * 渲染设置页「外观」分区，所有修改即时应用到工作区并同步持久化至本地存储。
 * @param props 当前外观配置、生效主题、更新与提示回调。
 * @returns 包含基础外观、浅/深配色定制及实时效果预览的设置页内容。
 */
export function AppearanceSettings({ config, effectiveTheme, onChange, onNotify }: AppearanceSettingsProps) {
  const [editingMode, setEditingMode] = useState<"light" | "dark">(effectiveTheme)

  useEffect(() => {
    setEditingMode(effectiveTheme)
  }, [effectiveTheme])

  const presets = editingMode === "light" ? LIGHT_THEME_PRESETS : DARK_THEME_PRESETS
  const activePalette = config[editingMode]
  const currentPresetId = detectPresetId(editingMode, activePalette)
  const previewStyle = deriveAppearanceCssVars(config, editingMode) as CSSProperties

  /**
   * 更新当前正在编辑的明暗主题三色对象。
   * @param patch 待修改的颜色字段补丁。
   */
  function updatePalette(patch: Partial<ThemePalette>): void {
    onChange({
      ...config,
      [editingMode]: { ...config[editingMode], ...patch },
    })
  }

  /** 将当前编辑的浅/深主题配色重置为默认值。 */
  function resetCurrentPalette(): void {
    onChange({
      ...config,
      [editingMode]: { ...DEFAULT_APPEARANCE_CONFIG[editingMode] },
    })
    onNotify(editingMode === "light" ? "已重置浅色主题配色。" : "已重置深色主题配色。")
  }

  /** 将全部外观设置（含基础选项及浅/深配色）恢复为默认值。 */
  function resetAll(): void {
    onChange({
      ...DEFAULT_APPEARANCE_CONFIG,
      light: { ...DEFAULT_APPEARANCE_CONFIG.light },
      dark: { ...DEFAULT_APPEARANCE_CONFIG.dark },
    })
    onNotify("已恢复默认外观。")
  }

  return <section className="settings-dialog-content settings-form-page" aria-label="外观设置">
    <div className="settings-page-heading">
      <div>
        <h3>外观</h3>
        <p>调整界面明暗、字体字号、阅读宽度与配色方案，修改即时生效。</p>
      </div>
      <button
        type="button"
        className="settings-secondary-button"
        disabled={isDefaultAppearance(config)}
        onClick={resetAll}
      >
        恢复全部默认
      </button>
    </div>

    <div className="desktop-settings-form">
      <div className="settings-card">
        <div className="settings-field settings-row settings-row-inline">
          <div className="appearance-row-heading settings-row-copy">
            <span>主题</span>
            <span className="settings-field-hint">
              {config.themeMode === "system" ? `当前跟随系统（${effectiveTheme === "dark" ? "深色" : "浅色"}）。` : "手动固定浅色或深色界面。"}
            </span>
          </div>
          <SegmentedControl<ThemeMode>
            label="主题模式"
            value={config.themeMode}
            iconOnly
            className="settings-row-control appearance-row-control-end"
            onChange={(themeMode) => onChange({ ...config, themeMode })}
            options={[
              { value: "system", ariaLabel: "跟随系统", label: <IconDeviceDesktop size={15} stroke={1.6} aria-hidden="true" /> },
              { value: "light", ariaLabel: "浅色", label: <IconSun size={15} stroke={1.6} aria-hidden="true" /> },
              { value: "dark", ariaLabel: "深色", label: <IconMoon size={15} stroke={1.6} aria-hidden="true" /> },
            ]}
          />
        </div>

        <div className="settings-field settings-row settings-row-inline">
          <div className="appearance-row-heading settings-row-copy">
            <span>对比度</span>
            <span className="settings-field-hint">高对比度会加强文字层级与 1px 边界清晰度。</span>
          </div>
          <SegmentedControl<AppearanceContrast>
            label="对比度"
            value={config.contrast}
            className="settings-row-control appearance-row-control-end"
            onChange={(contrast) => onChange({ ...config, contrast })}
            options={[
              { value: "default", ariaLabel: "默认对比度", label: "默认" },
              { value: "strong", ariaLabel: "高对比度", label: "高对比度" },
            ]}
          />
        </div>

        <label className="settings-field settings-row settings-row-inline">
          <span className="settings-row-copy">界面与正文字体</span>
          <select
            className="settings-row-control"
            aria-label="界面与正文字体"
            value={config.fontFamily}
            onChange={(event) => onChange({ ...config, fontFamily: event.currentTarget.value as UiFontPresetId })}
          >
            {UI_FONT_OPTIONS.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
          </select>
          <span className="settings-field-hint">应用于菜单、标题、对话正文与输入区。</span>
        </label>

        <label className="settings-field settings-row settings-row-inline">
          <span className="settings-row-copy">代码字体</span>
          <select
            className="settings-row-control"
            aria-label="代码字体"
            value={config.codeFontFamily}
            onChange={(event) => onChange({ ...config, codeFontFamily: event.currentTarget.value as CodeFontPresetId })}
          >
            {CODE_FONT_OPTIONS.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
          </select>
          <span className="settings-field-hint">应用于代码块、路径、参数与色值输入。</span>
        </label>

        <label className="settings-field settings-row settings-row-inline">
          <span className="settings-row-copy">正文字号</span>
          <select
            className="settings-row-control"
            aria-label="正文字号"
            value={String(config.fontSize)}
            onChange={(event) => {
              const parsed = Number(event.currentTarget.value)
              if (parsed === 13 || parsed === 14 || parsed === 15 || parsed === 16) {
                onChange({ ...config, fontSize: parsed as ProseFontSize })
              }
            }}
          >
            {PROSE_FONT_SIZE_OPTIONS.map((size) => <option key={size} value={String(size)}>{size}px{size === 14 ? "（默认）" : ""}</option>)}
          </select>
          <span className="settings-field-hint">按比例同步调整行高、输入框与代码字号。</span>
        </label>

        <div className="settings-field settings-row settings-row-inline">
          <div className="appearance-row-heading settings-row-copy">
            <span>阅读区宽度</span>
            <span className="settings-field-hint">控制对话消息与底部输入框的最大宽度。</span>
          </div>
          <SegmentedControl<ChatWidthMode>
            label="阅读区宽度"
            value={config.chatWidth}
            className="settings-row-control appearance-row-control-end"
            onChange={(chatWidth) => onChange({ ...config, chatWidth })}
            options={[
              { value: "standard", ariaLabel: "标准宽度 820px", label: "标准" },
              { value: "wide", ariaLabel: "宽屏 980px", label: "宽屏" },
              { value: "full", ariaLabel: "铺满窗口", label: "铺满" },
            ]}
          />
        </div>

        <div className="settings-field settings-row settings-row-inline">
          <div className="appearance-row-heading settings-row-copy">
            <span>减少动效</span>
            <span className="settings-field-hint">始终关闭过渡与平滑滚动动画。</span>
          </div>
          <SegmentedControl<ReducedMotionMode>
            label="减少动效"
            value={config.reducedMotion}
            className="settings-row-control appearance-row-control-end"
            onChange={(reducedMotion) => onChange({ ...config, reducedMotion })}
            options={[
              { value: "system", ariaLabel: "跟随系统动效设置", label: "跟随系统" },
              { value: "reduce", ariaLabel: "始终关闭动效", label: "始终关闭" },
            ]}
          />
        </div>
      </div>

      <div className="appearance-section-header">
        <h4>{editingMode === "light" ? "浅色主题" : "深色主题"}</h4>
        <div className="appearance-section-actions">
          <SegmentedControl<"light" | "dark">
            label="编辑配色主题"
            value={editingMode}
            compact
            onChange={setEditingMode}
            options={[
              { value: "light", ariaLabel: "编辑浅色主题", label: "浅色" },
              { value: "dark", ariaLabel: "编辑深色主题", label: "深色" },
            ]}
          />
          <button
            type="button"
            className="settings-text-button"
            disabled={isDefaultPalette(editingMode, activePalette)}
            onClick={resetCurrentPalette}
          >
            重置当前配色
          </button>
        </div>
      </div>

      {editingMode !== effectiveTheme && <p className="appearance-note" role="note">
        正在编辑非当前生效的{editingMode === "light" ? "浅色" : "深色"}配色；展开下方「效果预览」可实时查看，切换主题后应用于整个工作区。
      </p>}

      <div className="settings-card">
        <label className="settings-field settings-row settings-row-inline">
          <span className="settings-row-copy">预设</span>
          <select
            className="settings-row-control"
            aria-label="主题预设"
            value={currentPresetId}
            onChange={(event) => {
              const preset = presets.find((item) => item.id === event.currentTarget.value)
              if (preset) updatePalette({ ...preset.palette })
            }}
          >
            {presets.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
            {currentPresetId === "custom" && <option value="custom" disabled>自定义</option>}
          </select>
          <span className="settings-field-hint">选择内置方案后仍可微调下方三色。</span>
        </label>

        <AppearanceColorRow
          label="背景色"
          hint="自动派生侧栏、卡片、气泡与边框阶梯。"
          value={activePalette.background}
          onChange={(background) => updatePalette({ background })}
          onInvalid={(message) => onNotify(message, "error")}
        />
        <AppearanceColorRow
          label="前景色"
          hint="自动派生标题、正文、次要与提示文字。"
          value={activePalette.foreground}
          onChange={(foreground) => updatePalette({ foreground })}
          onInvalid={(message) => onNotify(message, "error")}
        />
        <AppearanceColorRow
          label="强调色"
          hint="用于按钮、链接与选中高亮，自动适配字色。"
          value={activePalette.accent}
          onChange={(accent) => updatePalette({ accent })}
          onInvalid={(message) => onNotify(message, "error")}
        />

        <details className="appearance-preview-disclosure">
          <summary>
            <span>效果预览</span>
            <IconChevronRight size={15} stroke={1.6} aria-hidden="true" />
          </summary>
          <div className="appearance-preview-canvas" data-theme={editingMode} style={previewStyle}>
            <div className="appearance-preview-user">检查一下当前外观配色和字体可读性。</div>
            <div className="appearance-preview-assistant">
              当前展示的是 <code>{editingMode === "light" ? "浅色" : "深色"}</code> 主题下的正文、行内代码与代码块效果。
            </div>
            <pre className="appearance-preview-code"><code>{`const theme = "${currentPresetId}"\nexport function greet(name: string) {\n  return \`Hello, \${name}\`\n}`}</code></pre>
            <div className="appearance-preview-footer">
              <span className="appearance-preview-link">示例文档链接</span>
              <span className="appearance-preview-accent">强调按钮</span>
            </div>
          </div>
        </details>
      </div>
    </div>
  </section>
}
