import type { AssistantContentBlock, ModelHistory, ModelHistoryEvent, ModelTextBlock } from "../../model/src/types.ts"
import type { McpToolChangeInput, SessionEvent } from "../../session/src/events.ts"
import type { MCPLoadResult } from "../../mcp/src/manager.ts"

/**
 * 以最近成功的 Summary 为起点裁剪历史，恢复其覆盖范围之外的当前轮消息。
 * @param system 当前 Step 使用的固定系统提示。
 * @param events 宿主按持久化顺序读取的已提交事件。
 * @returns 按模型回放顺序排列的事件及固定基线，保留各消息的持久化序号。
 */
export function modelHistory(system: string, events: readonly SessionEvent[]): ModelHistory {
  const summary = events.filter((event) => event.type === "summary/end").at(-1)
  const tail = summary === undefined ? events : events.filter((event) => event.seq > summary.seq || (
    event.type === "user/message" && event.turn === summary.turn && event.seq > summary.throughEventSeq
  ))
  const history: ModelHistoryEvent[] = []
  if (summary !== undefined) {
    /** 摘要替换已覆盖历史；有消息先于摘要提交时，以覆盖截止序号作为投影位置。 */
    const seq = tail[0] !== undefined && tail[0].seq < summary.seq ? summary.throughEventSeq : summary.seq
    history.push({ seq, type: summary.type, summary: summary.summary })
  }
  const callsByEventId = new Map<string, Extract<AssistantContentBlock, { type: "tool_call" }>>()
  const searchIdsByStep = new Map<string, string>()
  for (const event of tail) {
    const { seq } = event
    switch (event.type) {
      case "context_update": history.push({ seq, type: event.type, content: event.content }); break
      case "user/message": history.push({
        seq, type: event.type,
        content: event.origin === "team_issue"
          ? [{ type: "text", text: "【宿主协作消息】" }, ...event.message.content]
          : event.message.content,
      }); break
      case "assistant/block_end": {
        const { block } = event
        if (block.type !== "tool_call") break
        if (block.replay) callsByEventId.set(event.eventId, block)
        if (block.name === "tool_search") searchIdsByStep.set(`${event.turn}/${event.step}/${block.toolCallId}`, event.eventId)
        break
      }
      case "assistant/message": {
        const content = event.message.content
        const toolCallEventIds: Record<number, string> = {}
        for (const [index, block] of content.entries()) {
          if (block.type !== "tool_call" || block.name !== "tool_search") continue
          const id = searchIdsByStep.get(`${event.turn}/${event.step}/${block.toolCallId}`)
          if (id !== undefined) toolCallEventIds[index] = id
        }
        history.push({ seq, type: event.type, content, finishReason: event.finishReason,
          ...(Object.keys(toolCallEventIds).length > 0 ? { toolCallEventIds } : {}),
        })
        break
      }
      case "tool/result": history.push({
        seq, type: event.type, turn: event.turn, step: event.step,
        toolCallEventId: event.toolCallEventId, toolCallId: event.toolCallId,
        content: event.result.content.filter((block): block is ModelTextBlock => block.type === "text"),
        isError: event.result.status === "error",
      }); break
      case "mcp/tools_added": {
        const { turn, step, toolCallEventId } = event
        const block = callsByEventId.get(toolCallEventId)
        const replay = block?.replay
        history.push({ seq, type: event.type, turn, step, definitions: event.tools.map(({ definition }) => definition),
          ...(block && replay ? { extension: {
            name: replay.name, protocol: replay.protocol,
            payloadJson: JSON.stringify({ toolCallEventId, toolCallId: block.toolCallId }),
          } } : {}),
        })
        break
      }
      case "mcp/tools_removed": history.push({ seq, type: event.type, turn: event.turn, step: event.step, toolNames: event.toolNames }); break
    }
  }
  return { system, mcpBaseline: summary?.baseline.mcp ?? [], events: history }
}

/**
 * 为一次实际载入构造按提交顺序排列的增量事件。
 * @param change MCPManager 计算的本次载入结果。
 * @param turn 工具调用所属 Turn。
 * @param step 工具调用所属 Step。
 * @param toolCallEventId 对应工具调用块的已提交事件 ID。
 * @returns 先移除后新增的事件输入，省略空变化。
 * @throws Error 集合有变化却缺少原调用身份时抛出。
 */
export function mcpToolChanges(change: MCPLoadResult, turn: number, step: number, toolCallEventId: string | undefined): McpToolChangeInput[] {
  if (change.added.length === 0 && change.removed.length === 0) return []
  if (toolCallEventId === undefined) throw new Error("MCP 载入缺少工具调用事件身份")
  const source = { turn, step, toolCallEventId }
  const events: McpToolChangeInput[] = []
  if (change.removed.length > 0) events.push({ ...source, type: "mcp/tools_removed", toolNames: change.removed })
  if (change.added.length > 0) events.push({ ...source, type: "mcp/tools_added", tools: change.added })
  return events
}
