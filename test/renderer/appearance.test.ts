/** 无框架断言覆盖外观设置纯逻辑：色值校验、对比度选色、派生变量、持久化与根元素清理。 */
import assert from "node:assert/strict"
import {
  APPEARANCE_STORAGE_KEY,
  DARK_THEME_PRESETS,
  DEFAULT_APPEARANCE_CONFIG,
  LEGACY_THEME_STORAGE_KEY,
  LIGHT_THEME_PRESETS,
  MANAGED_APPEARANCE_CSS_VARS,
  applyAppearanceToRoot,
  deriveAppearanceCssVars,
  derivePaletteCssVars,
  detectPresetId,
  isDefaultAppearance,
  loadAppearanceConfig,
  normalizeHexColor,
  pickOnAccentColor,
  resolveEffectiveTheme,
  saveAppearanceConfig,
  type DocumentRootLike,
  type StorageLike,
} from "../../src/renderer/appearance.ts"

/** 构造内存版 StorageLike，用于隔离测试持久化读写与回退。 */
function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial))
  return {
    data,
    getItem(key) { return data.has(key) ? (data.get(key) ?? null) : null },
    setItem(key, value) { data.set(key, value) },
  }
}

/** 构造内存版 DocumentRootLike，验证行内变量写入与回退默认时的清理行为。 */
function createMockRoot(): DocumentRootLike & { props: Map<string, string> } {
  const props = new Map<string, string>()
  return {
    dataset: {},
    props,
    style: {
      setProperty(name, value) { props.set(name, value) },
      removeProperty(name) {
        const previous = props.get(name) ?? ""
        props.delete(name)
        return previous
      },
    },
  }
}

/** 验证十六进制颜色规范化与非法值拒绝。 */
function testNormalizeHexColor(): void {
  assert.equal(normalizeHexColor("#2f75c3"), "#2F75C3")
  assert.equal(normalizeHexColor(" 2f75c3 "), "#2F75C3")
  assert.equal(normalizeHexColor("#0aF"), "#00AAFF")
  assert.equal(normalizeHexColor("abc"), "#AABBCC")
  assert.equal(normalizeHexColor(""), null)
  assert.equal(normalizeHexColor("#12"), null)
  assert.equal(normalizeHexColor("#12345"), null)
  assert.equal(normalizeHexColor("#GGGGGG"), null)
  assert.equal(normalizeHexColor("blue"), null)
}

/** 验证强调色前景文字按亮度自动选择高对比色。 */
function testPickOnAccentColor(): void {
  assert.equal(pickOnAccentColor("#18181B"), "#FFFFFF")
  assert.equal(pickOnAccentColor("#2F75C3"), "#FFFFFF")
  assert.equal(pickOnAccentColor("#F4F4F5"), "#151515")
  assert.equal(pickOnAccentColor("#E09F5A"), "#151515")
}

/** 验证预设识别、主题解析及默认/自定义配色 CSS 变量派生。 */
function testDerivation(): void {
  assert.equal(resolveEffectiveTheme("light", true), "light")
  assert.equal(resolveEffectiveTheme("dark", false), "dark")
  assert.equal(resolveEffectiveTheme("system", true), "dark")
  assert.equal(resolveEffectiveTheme("system", false), "light")

  assert.equal(detectPresetId("light", LIGHT_THEME_PRESETS[0].palette), "default")
  assert.equal(detectPresetId("light", LIGHT_THEME_PRESETS[1].palette), "warm-paper")
  assert.equal(detectPresetId("dark", DARK_THEME_PRESETS[2].palette), "midnight")
  assert.equal(detectPresetId("light", { background: "#FAF7F2", foreground: "#2C2825", accent: "#2F75C3" }), "custom")

  assert.deepEqual(derivePaletteCssVars("light", DEFAULT_APPEARANCE_CONFIG.light, "default"), {})
  assert.deepEqual(derivePaletteCssVars("dark", DEFAULT_APPEARANCE_CONFIG.dark, "strong"), {})
  assert.deepEqual(deriveAppearanceCssVars(DEFAULT_APPEARANCE_CONFIG, "light"), {})

  const customVars = derivePaletteCssVars("light", { background: "#FAF7F2", foreground: "#2C2825", accent: "#2F75C3" }, "default")
  const strongVars = derivePaletteCssVars("light", { background: "#FAF7F2", foreground: "#2C2825", accent: "#2F75C3" }, "strong")
  assert.equal(customVars["--canvas"], "#FAF7F2")
  assert.equal(customVars["--text"], "#2C2825")
  assert.equal(customVars["--accent"], "#2F75C3")
  assert.equal(customVars["--on-accent"], "#FFFFFF")
  assert.notEqual(customVars["--sidebar"], customVars["--canvas"], "派生侧栏底色应与画布存在明度阶梯")
  assert.notEqual(customVars["--muted"], strongVars["--muted"], "高对比度应进一步拉高次要文字对比")
  assert.notEqual(customVars["--border"], strongVars["--border"], "高对比度应加深边界色")

  const darkVars = derivePaletteCssVars("dark", { background: "#0A0A0C", foreground: "#ECECEF", accent: "#60A5FA" }, "default")
  assert.equal(darkVars["--canvas"], "#0A0A0C")
  assert.equal(darkVars["--on-accent"], "#151515")

  const fullVars = deriveAppearanceCssVars({
    ...DEFAULT_APPEARANCE_CONFIG,
    fontFamily: "serif",
    codeFontFamily: "jetbrains",
    fontSize: 16,
    chatWidth: "wide",
  }, "light")
  assert.match(fullVars["--font-ui"], /Noto Serif SC/)
  assert.match(fullVars["--font-code"], /JetBrains Mono/)
  assert.equal(fullVars["--font-size-prose"], "16px")
  assert.equal(fullVars["--chat-max-width"], "980px")
}

/** 验证根元素应用与恢复默认时的属性、变量完全清理。 */
function testApplyAppearanceToRoot(): void {
  const root = createMockRoot()
  applyAppearanceToRoot(root, {
    ...DEFAULT_APPEARANCE_CONFIG,
    themeMode: "dark",
    contrast: "strong",
    reducedMotion: "reduce",
    fontFamily: "mono",
    codeFontFamily: "fira",
    fontSize: 15,
    chatWidth: "full",
    dark: { background: "#0A0A0C", foreground: "#ECECEF", accent: "#60A5FA" },
  }, "dark")
  assert.equal(root.dataset.theme, "dark")
  assert.equal(root.dataset.contrast, "strong")
  assert.equal(root.dataset.reducedMotion, "reduce")
  assert.equal(root.props.get("--canvas"), "#0A0A0C")
  assert.equal(root.props.get("--font-size-prose"), "15px")
  assert.equal(root.props.get("--chat-max-width"), "100%")

  applyAppearanceToRoot(root, DEFAULT_APPEARANCE_CONFIG, "light")
  assert.equal(root.dataset.theme, "light")
  assert.equal("contrast" in root.dataset, false)
  assert.equal("reducedMotion" in root.dataset, false)
  for (const name of MANAGED_APPEARANCE_CSS_VARS) {
    assert.equal(root.props.has(name), false, `恢复默认后应清理残留行内变量: ${name}`)
  }
}

/** 验证持久化读写、旧版键兼容与损坏 JSON 回退。 */
function testStorage(): void {
  const empty = createMemoryStorage()
  assert.deepEqual(loadAppearanceConfig(empty), DEFAULT_APPEARANCE_CONFIG)
  assert.equal(isDefaultAppearance(DEFAULT_APPEARANCE_CONFIG), true)

  const legacyDark = createMemoryStorage({ [LEGACY_THEME_STORAGE_KEY]: "dark" })
  assert.equal(loadAppearanceConfig(legacyDark).themeMode, "dark")

  const corrupted = createMemoryStorage({ [APPEARANCE_STORAGE_KEY]: "{not-json" })
  assert.deepEqual(loadAppearanceConfig(corrupted), DEFAULT_APPEARANCE_CONFIG)

  const partial = createMemoryStorage({
    [APPEARANCE_STORAGE_KEY]: JSON.stringify({
      themeMode: "invalid",
      fontSize: 99,
      light: { background: "#faf7f2", foreground: "not-a-color", accent: "#0af" },
    }),
  })
  const loadedPartial = loadAppearanceConfig(partial)
  assert.equal(loadedPartial.themeMode, "light")
  assert.equal(loadedPartial.fontSize, 14)
  assert.deepEqual(loadedPartial.light, {
    background: "#FAF7F2",
    foreground: DEFAULT_APPEARANCE_CONFIG.light.foreground,
    accent: "#00AAFF",
  })

  const saved = createMemoryStorage()
  const custom = {
    ...DEFAULT_APPEARANCE_CONFIG,
    themeMode: "dark" as const,
    contrast: "strong" as const,
    fontSize: 16 as const,
    chatWidth: "wide" as const,
    reducedMotion: "reduce" as const,
    dark: { background: "#111622", foreground: "#E2E8F0", accent: "#38BDF8" },
  }
  saveAppearanceConfig(custom, "dark", saved)
  assert.equal(saved.getItem(LEGACY_THEME_STORAGE_KEY), "dark")
  assert.deepEqual(loadAppearanceConfig(saved), custom)
}

/** 执行全部外观纯函数测试。 */
async function main(): Promise<void> {
  testNormalizeHexColor()
  testPickOnAccentColor()
  testDerivation()
  testApplyAppearanceToRoot()
  testStorage()
  console.log("appearance.test.ts: 外观设置纯逻辑、派生阶梯、清理与持久化断言通过")
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
