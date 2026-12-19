/** 设置弹窗内的 MXC 沙箱环境变量配置。 */
import { type FormEvent, useEffect, useId, useRef, useState } from "react"
import { IconPlus, IconX } from "@tabler/icons-react"
import {
  isMxcEnvironmentConfig,
  isMxcExcludedVariableName,
  type MxcEnvironmentConfig,
} from "../../runtime/tools/src/security/mxc-environment-config.ts"

/** MXC 沙箱环境变量传递策略。 */
type MxcEnvironmentMode = MxcEnvironmentConfig["mode"]

/** 单条自定义排除变量名的校验结果。 */
type VariableValidationResult =
  | { value: string; error: null }
  | { value: null; error: string }

/**
 * 校验下拉框值是否为受支持的 MXC 环境变量模式。
 * @param value 下拉框变更事件中的字符串值。
 * @returns 是否为 `"inherit-filtered"` 或 `"sdk-default"`。
 */
function isMxcEnvironmentMode(value: string): value is MxcEnvironmentMode {
  return value === "inherit-filtered" || value === "sdk-default"
}

/**
 * 比较两份自定义排除变量名单是否按顺序完全一致。
 * @param left 当前草稿中的排除变量名列表。
 * @param right 主进程已保存的排除变量名列表。
 * @returns 长度与逐项名称完全一致时返回 true。
 */
function sameExcludedVariables(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

/**
 * 复用共享名称校验检查待添加的环境变量名，拒绝空值、小写、非法字符及重复项。
 * @param raw 输入框中的原始文本。
 * @param existing 当前草稿中已存在的变量名列表。
 * @returns 校验通过时返回去首尾空白后的变量名；否则返回就地错误说明。
 */
function validateExcludedVariableDraft(raw: string, existing: readonly string[]): VariableValidationResult {
  const candidate = raw.trim()
  if (candidate === "") {
    return { value: null, error: "请输入要排除的大写环境变量名。" }
  }
  const rawCandidate: unknown = candidate
  if (!isMxcExcludedVariableName(rawCandidate)) {
    if (candidate !== candidate.toUpperCase()) {
      return { value: null, error: "环境变量名必须为大写，请使用完整大写名称（例如 OPENAI_API_KEY）。" }
    }
    if (/[*?]/.test(candidate)) {
      return { value: null, error: "不支持通配符，请填写完整的大写环境变量名。" }
    }
    return { value: null, error: "环境变量名不能包含空白、控制字符或等号，请填写完整大写名称。" }
  }
  if (existing.includes(candidate)) {
    return { value: null, error: `变量 ${candidate} 已在排除名单中。` }
  }
  return { value: candidate, error: null }
}

/**
 * 编辑全局 MXC 沙箱环境变量模式及自定义排除名单，以主进程保存返回为准。
 *
 * 仅接触环境变量模式与大写变量名称，不读取或展示任何环境变量值；切换模式保留自定义名单，
 * 保存失败时保留表单草稿以便重试。
 * @param props.onBusyChange 保存期间保护外层页面返回与分区切换。
 * @param props.onNotify 保存成功后的轻量提示回调。
 * @returns MXC 沙箱设置分区内容。
 */
export function MxcSettings({ onBusyChange, onNotify }: { onBusyChange: (busy: boolean) => void; onNotify: (message: string) => void }) {
  const [config, setConfig] = useState<MxcEnvironmentConfig | null>(null)
  const [mode, setMode] = useState<MxcEnvironmentMode>("sdk-default")
  const [excludedVariables, setExcludedVariables] = useState<string[]>([])
  const [variableInput, setVariableInput] = useState("")
  const [variableError, setVariableError] = useState<string | null>(null)
  const [loadError, setLoadError] = useState(false)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [saveStatus, setSaveStatus] = useState<"saving" | "saved" | "error">()
  const savingRef = useRef(false)
  const mountedRef = useRef(true)
  const variableInputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const modeHintId = useId()
  const inputId = useId()
  const listHintId = useId()
  const variableErrorId = useId()

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    let active = true
    void window.minou.getMxcEnvironmentConfig().then((value) => {
      if (!active) return
      setConfig(value)
      setMode(value.mode)
      setExcludedVariables([...value.excludedVariables])
      setVariableInput("")
      setVariableError(null)
      setSaveStatus(undefined)
    }).catch(() => {
      if (active) setLoadError(true)
    })
    return () => { active = false }
  }, [loadAttempt])

  const liveVariableError = variableInput.trim() === ""
    ? null
    : validateExcludedVariableDraft(variableInput, excludedVariables).error
  const inlineVariableError = variableError ?? liveVariableError
  const nextConfig: MxcEnvironmentConfig = { mode, excludedVariables: [...excludedVariables] }
  const valid = isMxcEnvironmentConfig(nextConfig)
  const changed = config !== null && (
    mode !== config.mode || !sameExcludedVariables(excludedVariables, config.excludedVariables)
  )
  const saving = saveStatus === "saving"

  /**
   * 校验并将当前输入的大写变量名加入自定义排除名单。
   */
  function addVariable(): void {
    if (savingRef.current) return
    const result = validateExcludedVariableDraft(variableInput, excludedVariables)
    if (result.value === null) {
      setVariableError(result.error)
      variableInputRef.current?.focus()
      return
    }
    setExcludedVariables((current) => [...current, result.value])
    setVariableInput("")
    setVariableError(null)
    setSaveStatus(undefined)
    variableInputRef.current?.focus()
  }

  /**
   * 从自定义排除名单移除指定变量名，并将键盘焦点平滑移至相邻移除按钮或输入框。
   * @param name 待移除的完整大写变量名。
   * @param index 待移除项当前所在索引，用于计算焦点回落位置。
   */
  function removeVariable(name: string, index: number): void {
    if (savingRef.current) return
    setExcludedVariables((current) => current.filter((item) => item !== name))
    setVariableError(null)
    setSaveStatus(undefined)
    requestAnimationFrame(() => {
      const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>(".mxc-variable-remove")
      if (buttons?.length) buttons[Math.min(index, buttons.length - 1)].focus()
      else variableInputRef.current?.focus()
    })
  }

  /**
   * 提交当前模式与自定义排除名单，等待主进程确认并返回最终生效配置。
   * @param event 表单提交事件。
   * @returns 保存成功同步状态或失败保留草稿后解析。
   */
  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (!config || !valid || !changed || savingRef.current) return
    savingRef.current = true
    onBusyChange(true)
    setSaveStatus("saving")
    try {
      const saved = await window.minou.setMxcEnvironmentConfig(nextConfig)
      if (!mountedRef.current) return
      setConfig(saved)
      setMode(saved.mode)
      setExcludedVariables([...saved.excludedVariables])
      setVariableInput("")
      setVariableError(null)
      setSaveStatus(undefined)
      onNotify("已保存，将在新启动的 MXC 进程中生效。")
    } catch {
      if (mountedRef.current) setSaveStatus("error")
    } finally {
      savingRef.current = false
      onBusyChange(false)
    }
  }

  return <section className="settings-dialog-content settings-form-page" aria-label="MXC 沙箱设置" aria-busy={saving || (!config && !loadError)}>
    <div className="settings-page-heading">
      <div>
        <h3>MXC 沙箱</h3>
        <p>配置 MXC 沙箱进程的环境变量策略。更改仅影响保存后新启动的 MXC 进程。</p>
      </div>
    </div>
    {loadError && <div className="settings-state settings-state-error" role="alert">
      <span>无法读取 MXC 沙箱设置。</span>
      <button className="settings-secondary-button" type="button" onClick={() => { setLoadError(false); setLoadAttempt((attempt) => attempt + 1) }}>重试</button>
    </div>}
    {!config && !loadError && <p className="settings-state" role="status">正在读取 MXC 沙箱设置…</p>}
    {config && <form className="desktop-settings-form" onSubmit={(event) => void save(event)} noValidate>
      <div className="settings-card">
        <label className="settings-field settings-row settings-row-inline">
          <span className="settings-row-copy">环境变量模式</span>
          <select className="settings-row-control"
            name="mxcEnvironmentMode"
            aria-label="环境变量模式"
            value={mode}
            disabled={saving}
            aria-describedby={modeHintId}
            onChange={(event) => {
              if (isMxcEnvironmentMode(event.currentTarget.value)) setMode(event.currentTarget.value)
              setSaveStatus(undefined)
            }}
          >
            <option value="sdk-default">使用 MXC 默认环境</option>
            <option value="inherit-filtered">继承宿主环境并过滤</option>
          </select>
          <span id={modeHintId} className="settings-field-hint">
            {mode === "sdk-default"
              ? "不向 MXC 传入宿主环境变量，Windows 下使用系统生成的默认用户环境块。仅影响新启动的 MXC 进程。"
              : "向新启动的 MXC 进程传入完整宿主环境，并按内置敏感名单与下方自定义名单过滤。"}
          </span>
        </label>

        <div className="settings-field settings-row settings-row-stack">
          <label htmlFor={inputId} className="mxc-field-label">自定义排除变量名</label>
          <div className="mxc-variable-add-row">
            <input
              ref={variableInputRef}
              id={inputId}
              name="excludedVariableInput"
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder="例如：OPENAI_API_KEY"
              aria-label="新增排除变量名"
              aria-describedby={inlineVariableError !== null ? `${listHintId} ${variableErrorId}` : listHintId}
              aria-invalid={inlineVariableError !== null || undefined}
              value={variableInput}
              disabled={saving}
              onChange={(event) => {
                setVariableInput(event.currentTarget.value)
                setVariableError(null)
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  addVariable()
                }
              }}
            />
            <button
              className="settings-secondary-button mxc-variable-add-button"
              type="button"
              disabled={saving}
              onClick={addVariable}
            >
              <IconPlus size={16} stroke={1.7} aria-hidden="true" />
              添加
            </button>
          </div>
          <span id={listHintId} className="settings-field-hint">
            {mode === "inherit-filtered"
              ? "按完整大写变量名精确匹配过滤，仅保存变量名，不读取或展示变量值。"
              : "按完整大写变量名精确匹配过滤，仅在「继承宿主环境并过滤」模式下生效；切换模式会保留当前名单。"}
          </span>
          {inlineVariableError !== null && <p id={variableErrorId} className="settings-inline-error" role="alert">{inlineVariableError}</p>}
          {excludedVariables.length === 0
            ? <p className="settings-empty-note">暂未添加自定义排除变量。</p>
            : <ul ref={listRef} className="mxc-variable-list" aria-label="自定义排除变量名单">
                {excludedVariables.map((name, index) => <li className="mxc-variable-item" key={name}>
                  <code className="mxc-variable-name">{name}</code>
                  <button
                    type="button"
                    className="mxc-variable-remove"
                    aria-label={`移除环境变量 ${name}`}
                    disabled={saving}
                    onClick={() => removeVariable(name, index)}
                  >
                    <IconX size={14} aria-hidden="true" />
                  </button>
                </li>)}
              </ul>}
        </div>
      </div>

      {!valid && <p className="project-dialog-error" role="alert">当前 MXC 沙箱配置无效，请检查模式和排除名单。</p>}
      {saveStatus === "error" && <p className="project-dialog-error" role="alert">无法保存 MXC 沙箱设置，请重试。</p>}
      <div className="settings-form-footer">
        <button className="settings-primary-button" type="submit" disabled={saving || !valid || !changed}>
          {saving ? "保存中…" : "保存"}
        </button>
      </div>
    </form>}
  </section>
}
