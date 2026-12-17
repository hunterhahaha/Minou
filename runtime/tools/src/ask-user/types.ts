/** 模型发给当前用户的一个问题。 */
export interface AskUserParams {
  /** 非空的问题正文。 */
  question: string
  /** 可选的 2～4 个选项，使用唯一标签标识。 */
  options?: {
    /** 回传给模型的选项标签。 */
    label: string
    /** 供用户阅读的选项说明。 */
    description?: string
  }[]
  /** 是否允许选择多项，省略时为单选。 */
  multiple?: boolean
}

/** 用户提交或取消后回填给模型的结果。 */
export interface AskUserResult {
  /** 主动提交或取消本次询问。 */
  status: "answered" | "cancelled"
  /** 选中的原始选项标签。取消时为空数组。 */
  selected: string[]
  /** 单独或随选项提交的自由文本。取消时为空字符串。 */
  customInput: string
}

/** 供桌面界面展示的活动询问，随当前 Session 控制快照发送。 */
export interface PendingAskUser extends AskUserParams {
  /** 当前询问的唯一提交身份。 */
  requestId: string
}
