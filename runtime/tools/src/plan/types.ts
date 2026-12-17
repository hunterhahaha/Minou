import { isPlainRecord } from "../tool-registry.ts"

/** 一次计划更新允许提交的步骤状态。 */
export const PLAN_STEP_STATUSES = ["pending", "in_progress", "completed"] as const

/** 单个计划步骤及模型报告的当前状态。 */
export interface PlanStep {
  /** 对任务步骤的非空描述。 */
  step: string
  /** 当前状态。整份计划至多有一个进行中步骤。 */
  status: (typeof PLAN_STEP_STATUSES)[number]
}

/** 用完整列表替换当前会话计划的工具参数。 */
export interface UpdatePlanParams {
  /** 按执行顺序排列的步骤。空列表表示清空。 */
  plan: PlanStep[]
}

/**
 * 检查计划结构、步骤文本和进行中步骤的数量。
 * @param input 调用参数，可来自模型或已提交的会话历史。
 * @returns 参数是否符合计划工具契约。
 */
export function isUpdatePlanParams(input: unknown): input is UpdatePlanParams {
  if (!isPlainRecord(input) || Object.keys(input).length !== 1 || !Array.isArray(input.plan)) return false
  let inProgress = 0
  for (const item of input.plan) {
    if (!isPlainRecord(item) || Object.keys(item).length !== 2 ||
        typeof item.step !== "string" || item.step.trim().length === 0 ||
        !PLAN_STEP_STATUSES.some((status) => status === item.status)) return false
    if (item.status === "in_progress" && ++inProgress > 1) return false
  }
  return true
}
