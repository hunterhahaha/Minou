/** Team 的全局轮询设置。 */
export interface TeamWakeupConfig {
  /** 空闲 Router 和成员检查未读的间隔，以秒计。 */
  pollingInterval: number
}

/** 缺省的 Team 轮询设置。 */
export const DEFAULT_TEAM_WAKEUP_CONFIG: Readonly<TeamWakeupConfig> = Object.freeze({
  pollingInterval: 60,
})

/** Team 空闲轮询的最小秒数，供文件、IPC 和表单校验使用。 */
export const MIN_TEAM_POLLING_INTERVAL = 30

/**
 * 校验公开的 Team 轮询设置，拒绝额外字段。
 * @param value 来自配置文件、IPC 或表单的值。
 * @returns 是否仅包含合法的轮询间隔，单位为秒。
 */
export function isTeamWakeupConfig(value: unknown): value is TeamWakeupConfig {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const keys = Object.keys(value)
  if (keys.length !== 1 || keys[0] !== "pollingInterval") return false
  const { pollingInterval } = value as Record<string, unknown>
  return typeof pollingInterval === "number" && Number.isSafeInteger(pollingInterval) &&
    pollingInterval >= MIN_TEAM_POLLING_INTERVAL
}
