/** 全局 MXC 进程的环境策略，配置只包含模式和变量名称。 */
export interface MxcEnvironmentConfig {
  /** 过滤后继承当前进程环境，或使用 SDK 后端的默认环境。 */
  mode: "inherit-filtered" | "sdk-default"
  /** 在继承模式中追加的完整变量名，以大写保存。 */
  excludedVariables: string[]
}

/** 缺少 MXC 环境配置时使用的默认策略。 */
export const DEFAULT_MXC_ENVIRONMENT_CONFIG = Object.freeze({
  mode: "sdk-default",
  excludedVariables: Object.freeze([]),
} as const)

/**
 * 检查排除项是否为完整大写名称，允许 Windows 使用的圆括号等标点。
 * @param value 来自配置文件、IPC 或表单的值。
 * @returns 名称是否非空且不含空白、控制字符、等号或通配符。
 */
export function isMxcExcludedVariableName(value: unknown): boolean {
  return typeof value === "string" && value.length > 0 && value === value.toUpperCase() &&
    !/[\s\p{Cc}=*?]/u.test(value)
}

/**
 * 检查 MXC 环境配置的字段和名称，重复项由写入入口去重。
 * @param value 来自配置文件、IPC 或表单的值。
 * @returns 是否为完整且仅含模式和排除项的配置。
 */
export function isMxcEnvironmentConfig(value: unknown): value is MxcEnvironmentConfig {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const config = value as Record<string, unknown>
  if (Object.keys(config).length !== 2 || !Object.hasOwn(config, "mode") || !Object.hasOwn(config, "excludedVariables") ||
      (config.mode !== "inherit-filtered" && config.mode !== "sdk-default") || !Array.isArray(config.excludedVariables)) return false
  for (const name of config.excludedVariables) {
    if (!isMxcExcludedVariableName(name)) return false
  }
  return true
}
