/**
 * Renderer 外观设置的数据结构、预设表、色彩派生与持久化辅助函数。
 *
 * 本模块会被无 DOM lib 的 TypeScript 工程与 Node 测试直接引用，因此不直接访问
 * window / document / localStorage 等浏览器全局对象，而是通过最小结构接口注入。
 */

/** 主题模式：跟随系统、固定浅色或固定深色。 */
export type ThemeMode = "system" | "light" | "dark"

/** 对比度增强档位。 */
export type AppearanceContrast = "default" | "strong"

/** 界面与正文字体预设标识。 */
export type UiFontPresetId = "default" | "system" | "sans-cjk" | "serif" | "mono"

/** 代码与等宽信息字体预设标识。 */
export type CodeFontPresetId = "default" | "jetbrains" | "fira" | "consolas" | "system-mono"

/** 对话正文字号（px）。 */
export type ProseFontSize = 13 | 14 | 15 | 16

/** 对话阅读区宽度模式。 */
export type ChatWidthMode = "standard" | "wide" | "full"

/** 动效减弱策略：跟随系统或始终关闭过渡动画。 */
export type ReducedMotionMode = "system" | "reduce"

/** 单个明暗主题的核心三色定义，值均为大写 `#RRGGBB`。 */
export interface ThemePalette {
  /** 主画布背景色。 */
  background: string
  /** 主文本前景色。 */
  foreground: string
  /** 强调色（主操作、链接、选中高亮等）。 */
  accent: string
}

/** 内置主题配色预设条目。 */
export interface ThemePreset {
  /** 预设唯一标识。 */
  id: string
  /** 面向用户展示的中文名称。 */
  label: string
  /** 预设对应的三色配置。 */
  palette: ThemePalette
}

/** 字体下拉预设条目。 */
export interface FontPresetOption<Id extends string> {
  /** 预设唯一标识。 */
  id: Id
  /** 面向用户展示的名称。 */
  label: string
  /** 覆盖 CSS 变量时的字体回退栈；默认项为 undefined，保持样式表原值。 */
  stack?: string
}

/** 持久化在浏览器本地存储中的完整外观配置。 */
export interface AppearanceConfig {
  /** 主题模式。 */
  themeMode: ThemeMode
  /** 对比度档位。 */
  contrast: AppearanceContrast
  /** 界面与正文字体预设。 */
  fontFamily: UiFontPresetId
  /** 代码字体预设。 */
  codeFontFamily: CodeFontPresetId
  /** 对话正文字号（px）。 */
  fontSize: ProseFontSize
  /** 对话阅读区宽度模式。 */
  chatWidth: ChatWidthMode
  /** 减少动效策略。 */
  reducedMotion: ReducedMotionMode
  /** 浅色主题定制配色。 */
  light: ThemePalette
  /** 深色主题定制配色。 */
  dark: ThemePalette
}

/** localStorage 兼容的最小读写接口。 */
export interface StorageLike {
  /**
   * 读取指定键的值。
   * @param key 存储键名。
   * @returns 对应的字符串值；不存在时返回 null。
   */
  getItem(key: string): string | null
  /**
   * 写入指定键的字符串值。
   * @param key 存储键名。
   * @param value 待保存的字符串。
   */
  setItem(key: string, value: string): void
}

/** HTML 根元素最小结构接口，供应用主题属性与行内 CSS 变量。 */
export interface DocumentRootLike {
  /** 根元素 data-* 属性映射。 */
  dataset: Record<string, string | undefined>
  /** 根元素行内样式声明操作接口。 */
  style: {
    /**
     * 设置指定 CSS 变量或属性。
     * @param name 属性名。
     * @param value 属性值。
     */
    setProperty(name: string, value: string): void
    /**
     * 移除指定 CSS 变量或属性。
     * @param name 属性名。
     * @returns 被移除的旧值。
     */
    removeProperty(name: string): string
  }
}

/** 兼容旧版与现有测试的生效主题存储键（仅存 `"light" | "dark"`）。 */
export const LEGACY_THEME_STORAGE_KEY = "minou.appearance"

/** 完整外观配置 JSON 的本地存储键。 */
export const APPEARANCE_STORAGE_KEY = "minou.appearance.config"

/** 内置浅色主题配色预设表；首项为 Minou 默认冷白主题。 */
export const LIGHT_THEME_PRESETS: readonly ThemePreset[] = [
  { id: "default", label: "默认冷白", palette: { background: "#FFFFFF", foreground: "#27272A", accent: "#18181B" } },
  { id: "warm-paper", label: "暖纸米白", palette: { background: "#FAF7F2", foreground: "#2C2825", accent: "#8C4A27" } },
  { id: "soft-mist", label: "柔和灰白", palette: { background: "#F5F7FA", foreground: "#1F2937", accent: "#2563EB" } },
  { id: "sage-light", label: "青灰浅绿", palette: { background: "#F4F7F4", foreground: "#1F2A24", accent: "#166534" } },
]

/** 内置深色主题配色预设表；首项为 Minou 默认炭灰主题。 */
export const DARK_THEME_PRESETS: readonly ThemePreset[] = [
  { id: "default", label: "默认炭灰", palette: { background: "#151515", foreground: "#E5E5E5", accent: "#F4F4F5" } },
  { id: "obsidian", label: "深邃纯黑", palette: { background: "#0A0A0C", foreground: "#ECECEF", accent: "#60A5FA" } },
  { id: "midnight", label: "午夜深蓝", palette: { background: "#111622", foreground: "#E2E8F0", accent: "#38BDF8" } },
  { id: "warm-charcoal", label: "暖炭黑", palette: { background: "#1A1715", foreground: "#EAE4DC", accent: "#E09F5A" } },
]

/** 界面与正文字体预设列表。 */
export const UI_FONT_OPTIONS: readonly FontPresetOption<UiFontPresetId>[] = [
  { id: "default", label: "默认 (Inter / 思源黑体)" },
  {
    id: "system",
    label: "系统界面",
    stack: "system-ui, -apple-system, BlinkMacSystemFont, \"Segoe UI Variable Text\", \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei UI\", sans-serif",
  },
  {
    id: "sans-cjk",
    label: "中文无衬线",
    stack: "\"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei UI\", \"Microsoft YaHei\", \"Noto Sans SC\", sans-serif",
  },
  {
    id: "serif",
    label: "衬线阅读",
    stack: "\"Noto Serif SC\", \"Songti SC\", \"STSong\", \"SimSun\", Georgia, serif",
  },
  { id: "mono", label: "等宽风格", stack: "var(--font-code)" },
]

/** 代码字体预设列表。 */
export const CODE_FONT_OPTIONS: readonly FontPresetOption<CodeFontPresetId>[] = [
  { id: "default", label: "默认 (Cascadia Code)" },
  { id: "jetbrains", label: "JetBrains Mono", stack: "\"JetBrains Mono\", \"Cascadia Code\", Consolas, ui-monospace, monospace" },
  { id: "fira", label: "Fira Code", stack: "\"Fira Code\", \"Cascadia Code\", Consolas, ui-monospace, monospace" },
  { id: "consolas", label: "Consolas / SF Mono", stack: "Consolas, \"SF Mono\", Menlo, ui-monospace, monospace" },
  { id: "system-mono", label: "系统等宽", stack: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace" },
]

/** 可选的对话正文字号列表（px）。 */
export const PROSE_FONT_SIZE_OPTIONS: readonly ProseFontSize[] = [13, 14, 15, 16]

/** 非默认字号档位对应的正文、输入与代码字号及行高覆盖值。 */
const FONT_SIZE_TOKENS: Record<Exclude<ProseFontSize, 14>, Record<string, string>> = {
  13: {
    "--font-size-prose": "13px",
    "--line-height-prose": "22px",
    "--font-size-input": "13px",
    "--line-height-input": "20px",
    "--font-size-code": "12px",
    "--line-height-code": "19px",
  },
  15: {
    "--font-size-prose": "15px",
    "--line-height-prose": "25px",
    "--font-size-input": "15px",
    "--line-height-input": "23px",
    "--font-size-code": "14px",
    "--line-height-code": "21px",
  },
  16: {
    "--font-size-prose": "16px",
    "--line-height-prose": "27px",
    "--font-size-input": "16px",
    "--line-height-input": "24px",
    "--font-size-code": "14px",
    "--line-height-code": "22px",
  },
}

/** 非默认阅读区宽度档位对应的最大宽度 CSS 值。 */
const CHAT_WIDTH_VALUES: Record<Exclude<ChatWidthMode, "standard">, string> = {
  wide: "980px",
  full: "100%",
}

/** 默认外观配置；首次启动保持浅色纯白画布以兼容现有设计契约与测试。 */
export const DEFAULT_APPEARANCE_CONFIG: AppearanceConfig = {
  themeMode: "light",
  contrast: "default",
  fontFamily: "default",
  codeFontFamily: "default",
  fontSize: 14,
  chatWidth: "standard",
  reducedMotion: "system",
  light: { ...LIGHT_THEME_PRESETS[0].palette },
  dark: { ...DARK_THEME_PRESETS[0].palette },
}

/** 所有由外观设置动态写入或清理的根元素行内 CSS 变量名。 */
export const MANAGED_APPEARANCE_CSS_VARS: readonly string[] = [
  "--canvas",
  "--surface",
  "--sidebar",
  "--surface-muted",
  "--surface-focus",
  "--popover",
  "--field",
  "--field-focus",
  "--hover",
  "--selected",
  "--code-background",
  "--code-text",
  "--text",
  "--text-strong",
  "--secondary",
  "--muted",
  "--border",
  "--border-subtle",
  "--border-strong",
  "--accent",
  "--accent-hover",
  "--accent-soft",
  "--on-accent",
  "--focus-ring",
  "--selection-bg",
  "--shadow-focus",
  "--font-ui",
  "--font-code",
  "--font-size-prose",
  "--line-height-prose",
  "--font-size-input",
  "--line-height-input",
  "--font-size-code",
  "--line-height-code",
  "--chat-max-width",
]

/** RGB 三通道分量（0–255 整数）。 */
interface RgbColor {
  r: number
  g: number
  b: number
}

/**
 * 将十六进制颜色字符串规范化为大写 `#RRGGBB`。
 * 兼容前导/尾随空白、可选 `#` 前缀以及 3 位或 6 位十六进制形式。
 * @param input 待校验的颜色字符串。
 * @returns 规范化后的 `#RRGGBB`；格式非法时返回 null。
 */
export function normalizeHexColor(input: string): string | null {
  const cleaned = input.trim().replace(/^#/, "")
  if (/^[0-9a-fA-F]{3}$/.test(cleaned)) {
    const expanded = cleaned.split("").map((char) => char + char).join("")
    return `#${expanded.toUpperCase()}`
  }
  if (/^[0-9a-fA-F]{6}$/.test(cleaned)) {
    return `#${cleaned.toUpperCase()}`
  }
  return null
}

/**
 * 解析合法的 `#RRGGBB` 字符串为 RGB 分量。
 * @param hex 已规范化或合法的十六进制颜色。
 * @returns 对应的 RGB 分量对象。
 * @throws Error 输入不是合法的十六进制颜色时抛出。
 */
function parseRgb(hex: string): RgbColor {
  const normalized = normalizeHexColor(hex)
  if (!normalized) throw new Error(`Invalid hex color: ${hex}`)
  return {
    r: Number.parseInt(normalized.slice(1, 3), 16),
    g: Number.parseInt(normalized.slice(3, 5), 16),
    b: Number.parseInt(normalized.slice(5, 7), 16),
  }
}

/**
 * 将 RGB 分量格式化为大写 `#RRGGBB`。
 * @param color RGB 数值对象，各通道会被裁剪到 0–255 并四舍五入。
 * @returns 规范化的大写十六进制颜色。
 */
function formatRgb({ r, g, b }: RgbColor): string {
  const clamp = (value: number) => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, "0")
  return `#${clamp(r)}${clamp(g)}${clamp(b)}`.toUpperCase()
}

/**
 * 计算 sRGB 颜色按 WCAG 2.1 定义的相对亮度。
 * @param hex 十六进制颜色值。
 * @returns 区间 [0, 1] 内的相对亮度。
 */
function relativeLuminance(hex: string): number {
  const { r, g, b } = parseRgb(hex)
  const channel = (value: number) => {
    const s = value / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

/**
 * 计算两种颜色之间的 WCAG 2.1 对比度。
 * @param a 第一个十六进制颜色。
 * @param b 第二个十六进制颜色。
 * @returns 不小于 1 的对比度比值。
 */
function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a)
  const lb = relativeLuminance(b)
  const lighter = Math.max(la, lb)
  const darker = Math.min(la, lb)
  return (lighter + 0.05) / (darker + 0.05)
}

/**
 * 为指定强调色自动选择对比度更高的前景色（纯白或深炭）。
 * @param accentHex 强调色十六进制值。
 * @returns `"#FFFFFF"` 或 `"#151515"`。
 */
export function pickOnAccentColor(accentHex: string): "#FFFFFF" | "#151515" {
  const whiteContrast = contrastRatio(accentHex, "#FFFFFF")
  const darkContrast = contrastRatio(accentHex, "#151515")
  return whiteContrast >= darkContrast ? "#FFFFFF" : "#151515"
}

/**
 * 在两个十六进制颜色之间执行线性 RGB 混色。
 * @param baseHex 基准色。
 * @param targetHex 目标混合色。
 * @param weight 目标色所占权重（会被裁剪到 [0, 1]）。
 * @returns 混合后的大写 `#RRGGBB`。
 */
export function mixHex(baseHex: string, targetHex: string, weight: number): string {
  const t = Math.max(0, Math.min(1, weight))
  const a = parseRgb(baseHex)
  const b = parseRgb(targetHex)
  return formatRgb({
    r: a.r + (b.r - a.r) * t,
    g: a.g + (b.g - a.g) * t,
    b: a.b + (b.b - a.b) * t,
  })
}

/**
 * 将十六进制颜色转换为 `rgba(r, g, b, alpha)` 字符串。
 * @param hex 十六进制颜色。
 * @param alpha 透明度（会被裁剪到 [0, 1]）。
 * @returns 可直接用于 CSS 的 `rgba(...)` 字符串。
 */
export function rgbaHex(hex: string, alpha: number): string {
  const { r, g, b } = parseRgb(hex)
  const clamped = Math.max(0, Math.min(1, alpha))
  return `rgba(${r}, ${g}, ${b}, ${clamped})`
}

/**
 * 判断两套三色配色是否完全一致（忽略大小写差异）。
 * @param left 左侧配色。
 * @param right 右侧配色。
 * @returns 三色全部相等时返回 true。
 */
function palettesEqual(left: ThemePalette, right: ThemePalette): boolean {
  return left.background.toUpperCase() === right.background.toUpperCase()
    && left.foreground.toUpperCase() === right.foreground.toUpperCase()
    && left.accent.toUpperCase() === right.accent.toUpperCase()
}

/**
 * 判断指定明暗主题的配色是否仍为 Minou 默认值。
 * @param mode 目标明暗主题。
 * @param palette 当前配色。
 * @returns 与默认预设一致时返回 true。
 */
export function isDefaultPalette(mode: "light" | "dark", palette: ThemePalette): boolean {
  return palettesEqual(palette, DEFAULT_APPEARANCE_CONFIG[mode])
}

/**
 * 判断整份外观配置是否处于完全默认状态。
 * @param config 当前外观配置。
 * @returns 所有选项及浅/深配色均为默认时返回 true。
 */
export function isDefaultAppearance(config: AppearanceConfig): boolean {
  return config.themeMode === DEFAULT_APPEARANCE_CONFIG.themeMode
    && config.contrast === DEFAULT_APPEARANCE_CONFIG.contrast
    && config.fontFamily === DEFAULT_APPEARANCE_CONFIG.fontFamily
    && config.codeFontFamily === DEFAULT_APPEARANCE_CONFIG.codeFontFamily
    && config.fontSize === DEFAULT_APPEARANCE_CONFIG.fontSize
    && config.chatWidth === DEFAULT_APPEARANCE_CONFIG.chatWidth
    && config.reducedMotion === DEFAULT_APPEARANCE_CONFIG.reducedMotion
    && isDefaultPalette("light", config.light)
    && isDefaultPalette("dark", config.dark)
}

/**
 * 根据三色配置识别匹配的内置预设 ID。
 * @param mode 目标明暗主题。
 * @param palette 当前配色。
 * @returns 命中的预设 ID；未命中任何预设时返回 `"custom"`。
 */
export function detectPresetId(mode: "light" | "dark", palette: ThemePalette): string {
  const presets = mode === "light" ? LIGHT_THEME_PRESETS : DARK_THEME_PRESETS
  return presets.find((preset) => palettesEqual(preset.palette, palette))?.id ?? "custom"
}

/**
 * 结合用户主题模式与系统深浅偏好计算最终生效的明暗主题。
 * @param themeMode 用户设置的主题模式。
 * @param systemDark 当前操作系统是否处于深色模式。
 * @returns 最终生效的 `"light"` 或 `"dark"`。
 */
export function resolveEffectiveTheme(themeMode: ThemeMode, systemDark: boolean): "light" | "dark" {
  if (themeMode === "system") return systemDark ? "dark" : "light"
  return themeMode
}

/**
 * 从自定义三色配色派生工作区所需的完整 CSS 变量阶梯。
 * 当配色等于默认预设时返回空对象，以完全保留 `workspace.css` 中的原生设计 Token。
 * @param mode 目标明暗主题。
 * @param palette 该主题的三色配置。
 * @param contrast 对比度档位。
 * @returns 需要覆盖到根元素或预览容器的 CSS 变量表。
 */
export function derivePaletteCssVars(
  mode: "light" | "dark",
  palette: ThemePalette,
  contrast: AppearanceContrast,
): Record<string, string> {
  if (isDefaultPalette(mode, palette)) return {}
  const bg = normalizeHexColor(palette.background) ?? DEFAULT_APPEARANCE_CONFIG[mode].background
  const fg = normalizeHexColor(palette.foreground) ?? DEFAULT_APPEARANCE_CONFIG[mode].foreground
  const accent = normalizeHexColor(palette.accent) ?? DEFAULT_APPEARANCE_CONFIG[mode].accent
  const isStrong = contrast === "strong"
  const isDark = mode === "dark"
  const onAccent = pickOnAccentColor(accent)

  if (!isDark) {
    const textStrong = isStrong ? mixHex(fg, "#000000", 0.45) : mixHex(fg, "#000000", 0.16)
    const secondary = isStrong ? mixHex(fg, bg, 0.14) : mixHex(fg, bg, 0.24)
    const muted = isStrong ? mixHex(fg, bg, 0.28) : mixHex(fg, bg, 0.40)
    const border = isStrong ? mixHex(bg, fg, 0.26) : mixHex(bg, fg, 0.11)
    const borderSubtle = isStrong ? mixHex(bg, fg, 0.18) : mixHex(bg, fg, 0.07)
    const borderStrong = isStrong ? mixHex(bg, fg, 0.42) : mixHex(bg, fg, 0.20)
    return {
      "--canvas": bg,
      "--surface": bg,
      "--sidebar": mixHex(bg, fg, 0.025),
      "--surface-muted": mixHex(bg, fg, 0.055),
      "--surface-focus": mixHex(bg, fg, 0.02),
      "--popover": mixHex(bg, "#FFFFFF", 0.65),
      "--field": mixHex(bg, fg, 0.045),
      "--field-focus": mixHex(bg, "#FFFFFF", 0.7),
      "--hover": mixHex(bg, fg, 0.075),
      "--selected": mixHex(bg, fg, 0.11),
      "--code-background": mixHex(bg, fg, 0.045),
      "--code-text": fg,
      "--text": fg,
      "--text-strong": textStrong,
      "--secondary": secondary,
      "--muted": muted,
      "--border": border,
      "--border-subtle": borderSubtle,
      "--border-strong": borderStrong,
      "--accent": accent,
      "--accent-hover": mixHex(accent, "#000000", 0.14),
      "--accent-soft": mixHex(bg, accent, 0.10),
      "--on-accent": onAccent,
      "--focus-ring": isStrong ? accent : mixHex(fg, bg, 0.24),
      "--selection-bg": rgbaHex(accent, 0.20),
      "--shadow-focus": `0 0 0 3px ${rgbaHex(accent, 0.16)}, 0 4px 14px rgba(0, 0, 0, 0.06)`,
    }
  }

  const textStrong = isStrong ? mixHex(fg, "#FFFFFF", 0.65) : mixHex(fg, "#FFFFFF", 0.35)
  const secondary = isStrong ? mixHex(fg, bg, 0.12) : mixHex(fg, bg, 0.22)
  const muted = isStrong ? mixHex(fg, bg, 0.24) : mixHex(fg, bg, 0.36)
  const border = isStrong ? mixHex(bg, fg, 0.28) : mixHex(bg, fg, 0.14)
  const borderSubtle = isStrong ? mixHex(bg, fg, 0.20) : mixHex(bg, fg, 0.09)
  const borderStrong = isStrong ? mixHex(bg, fg, 0.42) : mixHex(bg, fg, 0.22)
  return {
    "--canvas": bg,
    "--surface": mixHex(bg, "#FFFFFF", 0.04),
    "--sidebar": mixHex(bg, "#FFFFFF", 0.085),
    "--surface-muted": mixHex(bg, "#FFFFFF", 0.075),
    "--surface-focus": mixHex(bg, "#FFFFFF", 0.055),
    "--popover": mixHex(bg, "#FFFFFF", 0.07),
    "--field": mixHex(bg, "#FFFFFF", 0.065),
    "--field-focus": mixHex(bg, "#FFFFFF", 0.025),
    "--hover": mixHex(bg, "#FFFFFF", 0.12),
    "--selected": mixHex(bg, "#FFFFFF", 0.15),
    "--code-background": mixHex(bg, "#FFFFFF", 0.03),
    "--code-text": fg,
    "--text": fg,
    "--text-strong": textStrong,
    "--secondary": secondary,
    "--muted": muted,
    "--border": border,
    "--border-subtle": borderSubtle,
    "--border-strong": borderStrong,
    "--accent": accent,
    "--accent-hover": mixHex(accent, "#FFFFFF", 0.14),
    "--accent-soft": mixHex(bg, accent, 0.18),
    "--on-accent": onAccent,
    "--focus-ring": isStrong ? "#FFFFFF" : mixHex(fg, "#FFFFFF", 0.12),
    "--selection-bg": rgbaHex(accent, 0.30),
    "--shadow-focus": `0 0 0 3px ${rgbaHex(accent, 0.22)}, 0 4px 16px rgba(0, 0, 0, 0.36)`,
  }
}

/**
 * 汇总完整外观配置在指定明暗主题下需要覆盖的 CSS 变量集合。
 * @param config 完整外观配置。
 * @param effectiveTheme 目标明暗主题（根元素为当前生效主题，预览区可传入待编辑主题）。
 * @returns 待写入的 CSS 变量键值对。
 */
export function deriveAppearanceCssVars(
  config: AppearanceConfig,
  effectiveTheme: "light" | "dark",
): Record<string, string> {
  const vars: Record<string, string> = {
    ...derivePaletteCssVars(effectiveTheme, config[effectiveTheme], config.contrast),
  }
  const uiFont = UI_FONT_OPTIONS.find((option) => option.id === config.fontFamily)?.stack
  if (uiFont) vars["--font-ui"] = uiFont
  const codeFont = CODE_FONT_OPTIONS.find((option) => option.id === config.codeFontFamily)?.stack
  if (codeFont) vars["--font-code"] = codeFont
  if (config.fontSize !== 14) {
    Object.assign(vars, FONT_SIZE_TOKENS[config.fontSize])
  }
  if (config.chatWidth !== "standard") {
    vars["--chat-max-width"] = CHAT_WIDTH_VALUES[config.chatWidth]
  }
  return vars
}

/**
 * 将外观配置同步应用到文档根元素，并清除已不再需要的覆盖变量。
 * @param root 目标根元素（通常为 `document.documentElement`）。
 * @param config 完整外观配置。
 * @param effectiveTheme 当前生效的明暗主题。
 */
export function applyAppearanceToRoot(
  root: DocumentRootLike,
  config: AppearanceConfig,
  effectiveTheme: "light" | "dark",
): void {
  root.dataset.theme = effectiveTheme
  if (config.contrast === "strong") root.dataset.contrast = "strong"
  else delete root.dataset.contrast
  if (config.reducedMotion === "reduce") root.dataset.reducedMotion = "reduce"
  else delete root.dataset.reducedMotion
  const vars = deriveAppearanceCssVars(config, effectiveTheme)
  for (const name of MANAGED_APPEARANCE_CSS_VARS) {
    const value = vars[name]
    if (value !== undefined) root.style.setProperty(name, value)
    else root.style.removeProperty(name)
  }
}

/**
 * 校验并规范化存储中的单套三色对象。
 * @param value 未知来源的 JSON 字段。
 * @param fallback 默认回退配色。
 * @returns 合法的 `ThemePalette`。
 */
function parsePalette(value: unknown, fallback: ThemePalette): ThemePalette {
  if (!value || typeof value !== "object") return { ...fallback }
  const record = value as Record<string, unknown>
  return {
    background: typeof record.background === "string" ? (normalizeHexColor(record.background) ?? fallback.background) : fallback.background,
    foreground: typeof record.foreground === "string" ? (normalizeHexColor(record.foreground) ?? fallback.foreground) : fallback.foreground,
    accent: typeof record.accent === "string" ? (normalizeHexColor(record.accent) ?? fallback.accent) : fallback.accent,
  }
}

/**
 * 从本地存储读取并字段级校验外观配置。
 * 若新版键不存在但旧键 `minou.appearance` 为 `"dark"`，则初始化 `themeMode: "dark"`；
 * 存储不可用或内容损坏时安全回退到默认配置。
 * @param storage 可选的存储对象（如 `window.localStorage`）。
 * @returns 可直接用于初始化状态的完整 `AppearanceConfig`。
 */
export function loadAppearanceConfig(storage: StorageLike | null | undefined): AppearanceConfig {
  const base: AppearanceConfig = {
    ...DEFAULT_APPEARANCE_CONFIG,
    light: { ...DEFAULT_APPEARANCE_CONFIG.light },
    dark: { ...DEFAULT_APPEARANCE_CONFIG.dark },
  }
  if (!storage) return base
  let raw: string | null = null
  try {
    raw = storage.getItem(APPEARANCE_STORAGE_KEY)
  } catch {
    return base
  }
  if (!raw) {
    try {
      if (storage.getItem(LEGACY_THEME_STORAGE_KEY) === "dark") base.themeMode = "dark"
    } catch {
      return base
    }
    return base
  }
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object") return base
    const record = parsed as Record<string, unknown>
    return {
      themeMode: record.themeMode === "system" || record.themeMode === "light" || record.themeMode === "dark"
        ? record.themeMode
        : base.themeMode,
      contrast: record.contrast === "default" || record.contrast === "strong"
        ? record.contrast
        : base.contrast,
      fontFamily: UI_FONT_OPTIONS.some((item) => item.id === record.fontFamily)
        ? (record.fontFamily as UiFontPresetId)
        : base.fontFamily,
      codeFontFamily: CODE_FONT_OPTIONS.some((item) => item.id === record.codeFontFamily)
        ? (record.codeFontFamily as CodeFontPresetId)
        : base.codeFontFamily,
      fontSize: record.fontSize === 13 || record.fontSize === 14 || record.fontSize === 15 || record.fontSize === 16
        ? record.fontSize
        : base.fontSize,
      chatWidth: record.chatWidth === "standard" || record.chatWidth === "wide" || record.chatWidth === "full"
        ? record.chatWidth
        : base.chatWidth,
      reducedMotion: record.reducedMotion === "system" || record.reducedMotion === "reduce"
        ? record.reducedMotion
        : base.reducedMotion,
      light: parsePalette(record.light, DEFAULT_APPEARANCE_CONFIG.light),
      dark: parsePalette(record.dark, DEFAULT_APPEARANCE_CONFIG.dark),
    }
  } catch {
    return base
  }
}

/**
 * 将完整外观配置及当前生效明暗主题同步写入本地存储。
 * 存储不可用或写入失败时静默忽略，外观仍在本次窗口内保持生效。
 * @param config 当前外观配置。
 * @param effectiveTheme 当前生效的明暗主题，会同步写入旧键 `minou.appearance`。
 * @param storage 可选的存储对象（如 `window.localStorage`）。
 */
export function saveAppearanceConfig(
  config: AppearanceConfig,
  effectiveTheme: "light" | "dark",
  storage: StorageLike | null | undefined,
): void {
  if (!storage) return
  try {
    storage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(config))
    storage.setItem(LEGACY_THEME_STORAGE_KEY, effectiveTheme)
  } catch {
    /** 存储不可用时外观仍在本次窗口内生效。 */
  }
}
