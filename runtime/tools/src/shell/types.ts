import type { ExecutionPermission } from "../security/permissions.ts"

/** 两个入口共享的单次读取窗口。 */
export interface ShellWindow {
  /** 单次最多消费的 UTF-8 字节。 */ maxBytes: number
  /** 本次最长等待毫秒数。 */ yieldTimeMs: number
}
/** 校验并补全默认值后的创建请求。 */
export interface ShellInput extends ShellWindow {
  /** 桌面非交互命令立即返回，退出后通知所属会话。 */ background?: boolean
  /** 原始命令。 */ command: string
  /** 是否创建交互终端。 */ tty: boolean
  /** 从顶层权限字段解析的启动策略。 */ execution: ExecutionPermission
}
/** 已有进程的交互请求。 */
export interface ShellInteraction extends ShellWindow {
  /** 四位进程编号。 */ sessionId: number
  /** 原样写入的文本，空串只读。 */ chars: string
}
/** 模型可见内容，只有创建调用携带编号。 */
export interface ShellResult {
  /** 创建时分配的编号。 */ sessionId?: number
  /** 本次输出和必要的 Runtime 提示。 */ output: string
}
/** 新进程读取的可信设置。 */
export interface ShellSettings {
  /** 手动选择的解释器。 */ shellPath?: string
  /** 仅普通进程适用。 */ shellTimeoutMs: number
}
