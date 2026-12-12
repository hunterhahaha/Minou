import type { ProcessOutputResult } from "../process/types.ts"
/** 一次性 PowerShell 命令；cwd 由 Runtime 提供。 */
export interface ShellInput {
  /** 原始 PowerShell 命令。 */
  command: string
  /** 命令超时毫秒数，限 1 至 600000 的整数，默认 120000。 */
  timeout_ms?: number
}
/** 正常结束的命令结果；非零退出码仍属于成功结果。 */
export interface ShellResult extends ProcessOutputResult {
  /** 实际 PowerShell 进程退出码。 */
  exitCode: number
}
