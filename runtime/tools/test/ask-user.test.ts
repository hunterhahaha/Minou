import assert from "node:assert/strict"
import { registerAskUserTool } from "../src/ask-user/index.ts"
import type { AskUserResult } from "../src/ask-user/types.ts"
import { createExecuteToolCall } from "../src/tool-executor.ts"
import { RenderRegistry, ToolRegistry } from "../src/tool-registry.ts"
import { toolScheduleGroup } from "../src/tool-scheduler.ts"

/** 验证工具注册、真实执行入口的参数校验及用户结果序列化。 */
async function main(): Promise<void> {
  const tools = new ToolRegistry(), renders = new RenderRegistry()
  registerAskUserTool(tools, renders)
  assert.equal(toolScheduleGroup("ask_user"), "exclusive")
  const execute = createExecuteToolCall(tools, renders)
  const context = { turn: 1, step: 1, blockId: "ask", toolCallId: "call", signal: new AbortController().signal }
  let calls = 0
  const askUser = async (): Promise<AskUserResult> => {
    calls++
    return { status: "cancelled", selected: [], customInput: "" }
  }
  for (const [options, message] of [
    [[{ label: "A" }, { label: "B", description: true }], /options\/1\/description must be string/],
    [[{ label: "A" }, { label: " A " }], /options\[1\]\.label must be unique/],
  ] as const) {
    const result = await execute("ask_user", { question: "Pick one", options }, { ...context, askUser })
    assert.equal(result.status, "error")
    if (result.status === "error") assert.match(result.error.message, message)
  }
  for (const args of [
    { question: " " }, { question: 1 }, { question: "问", multiple: "true" },
    { question: "问", options: [] }, { question: "问", options: [{ label: "A" }] },
    { question: "问", options: ["A", "B", "C", "D", "E"].map((label) => ({ label })) },
    { question: "问", options: [{ label: "A" }, { label: " A " }] },
    { question: "问", options: [{ label: " " }, { label: "B" }] },
    { question: "问", options: [{ label: "A" }, { label: "B", description: true }] },
  ]) {
    const result = await execute("ask_user", args, { ...context, askUser })
    assert.equal(result.status === "error" && result.error.code, "INVALID_TOOL_ARGUMENTS")
  }
  assert.equal(calls, 0)
  const answered: AskUserResult = { status: "answered", selected: ["A", "B"], customInput: "补充" }
  const options = [" A ", "B", "C", "D"].map((label) => ({ label }))
  const result = await execute("ask_user", { question: " 选哪项？ ", options, multiple: true }, {
    ...context,
    askUser: async (input, signal) => {
      assert.equal(signal, context.signal)
      assert.deepEqual(input, { question: "选哪项？", options: ["A", "B", "C", "D"].map((label) => ({ label })), multiple: true })
      return answered
    },
  })
  assert.deepEqual(result, { status: "success", content: [{ type: "text", text: JSON.stringify(answered) }] })
  const cancelled = await execute("ask_user", { question: "请说明" }, {
    ...context,
    askUser: (input) => {
      assert.deepEqual(input, { question: "请说明", multiple: false })
      return askUser()
    },
  })
  assert.deepEqual(cancelled, { status: "success", content: [{ type: "text", text: '{"status":"cancelled","selected":[],"customInput":""}' }] })
  const unavailable = await execute("ask_user", { question: "请说明" }, context)
  assert.equal(unavailable.status === "error" && unavailable.error.code, "ASK_USER_UNAVAILABLE")
  assert.equal(calls, 1)
  console.log("ask-user.test.ts: 参数边界、独占调度和结果回填通过")
}

main().catch((error: unknown) => { console.error(error); process.exitCode = 1 })
