import { useId, useRef, useState } from "react"
import { IconMessageCircleQuestion } from "@tabler/icons-react"
import type { AskUserResult, PendingAskUser } from "../../runtime/tools/src/ask-user/types.ts"
import { errorMessage } from "./session-state.ts"

/** 当前询问及绑定到其身份的提交操作。 */
interface AskUserCardProps {
  /** 当前会话快照中的问题。 */
  request: PendingAskUser
  /**
   * 向当前 Session 提交回答。
   * @param answer 用户提交的结果。
   * @returns 已接受或已同步结束的询问。
   * @throws Error 提交失败，卡片保留输入供重试。
   */
  onAnswer(answer: AskUserResult): Promise<void>
}

/**
 * 展示普通会话的待答问题，表单状态随询问身份重置。
 * @param props 问题、选项及提交回调。
 * @returns 带原生选项和自由输入的询问表单。
 */
export function AskUserCard({ request, onAnswer }: AskUserCardProps) {
  const titleId = useId()
  const optionsName = useId()
  const [selected, setSelected] = useState<string[]>([])
  const [customInput, setCustomInput] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const submitting = useRef(false)

  /**
   * 提交一次答复，等待成功后的快照移除表单。
   * @param status 用户提交或取消。
   * @returns 提交结束；失败时重新开放表单。
   */
  async function submit(status: AskUserResult["status"]): Promise<void> {
    if (submitting.current || (status === "answered" && !selected.length && !customInput.trim())) return
    submitting.current = true
    setBusy(true)
    setError(undefined)
    try {
      await onAnswer(status === "cancelled" ? { status, selected: [], customInput: "" } : { status, selected, customInput })
    } catch (failure) {
      setError(errorMessage(failure))
      setBusy(false)
      submitting.current = false
    }
  }

  return <form className="ask-user-card" aria-labelledby={titleId} data-request-id={request.requestId}
    onSubmit={(event) => { event.preventDefault(); void submit("answered") }}>
    <div className="ask-user-body">
      <h3 className="ask-user-heading" id={titleId}>
        <span className="ask-user-icon"><IconMessageCircleQuestion size={17} stroke={1.6} aria-hidden="true" /></span>
        <span>{request.question}</span>
      </h3>
      {request.options && <fieldset aria-labelledby={titleId} disabled={busy}>
        {request.options.map(({ label, description }) => <label key={label} className="ask-user-option">
          <input type={request.multiple ? "checkbox" : "radio"} name={optionsName} checked={selected.includes(label)}
            onChange={(event) => {
              const checked = event.currentTarget.checked
              setSelected((previous) => request.multiple
                ? checked ? [...previous, label] : previous.filter((item) => item !== label)
                : [label])
            }} />
          <span>{label}{description && <small>{description}</small>}</span>
        </label>)}
        {!request.multiple && selected.length > 0 && <button type="button" className="settings-secondary-button ask-user-clear" onClick={() => setSelected([])}>清除选择</button>}
      </fieldset>}
      <label className="ask-user-input">{request.options ? "补充说明" : "回答"}
        <textarea rows={2} disabled={busy} value={customInput} onChange={(event) => setCustomInput(event.currentTarget.value)} />
      </label>
      {error && <p className="chat-error" role="alert">{error}</p>}
    </div>
    <div className="ask-user-actions">
      <button type="button" className="settings-secondary-button" disabled={busy} onClick={() => void submit("cancelled")}>取消</button>
      <button type="submit" className="settings-primary-button" disabled={busy || (!selected.length && !customInput.trim())}>{busy ? "正在提交…" : "提交回答"}</button>
    </div>
  </form>
}
