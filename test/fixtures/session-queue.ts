import { randomUUID } from "node:crypto"
import type { UserMessageContent } from "../../runtime/session/src/events.ts"
import type { QueuedMessage } from "../../runtime/session/src/message-queue.ts"

/**
 * 模拟持久队列及已提交消息的清理。
 * @returns 可替换 Runtime 队列的夹具，以及日志写入时的出队入口。
 */
export function fakeSessionQueue() {
  const pending: QueuedMessage[] = []
  let paused = false
  return {
    enqueue(input: UserMessageContent, resume = false): string {
      if (resume) paused = false
      const messageId = randomUUID()
      pending.push({ ...structuredClone(input), messageId })
      return messageId
    },
    read(headOnly = false): QueuedMessage[] {
      return structuredClone(headOnly ? paused ? [] : pending.slice(0, 1) : pending)
    },
    pause(): void { paused = true },
    removeCommitted(ids: readonly string[]): void {
      const committed = new Set(ids)
      for (let index = pending.length - 1; index >= 0; index--) {
        if (committed.has(pending[index].messageId)) pending.splice(index, 1)
      }
    },
  }
}
