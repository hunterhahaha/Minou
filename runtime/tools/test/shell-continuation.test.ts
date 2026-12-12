import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { ShellRouter } from "../src/shell/router.ts"
import { resolveShell } from "../src/process/pwsh.ts"

/** 用真实解释器执行 30 秒分段输出，验证后台收集、日志字节交接和独立超时。 */
async function main() {
  const cwd = await mkdtemp(join(tmpdir(), "minou-continue-"))
  const runtime = { projectId: "p", sessionId: "s", outputDirectory: cwd, requestApproval: async () => "approved" as const }
  let shellTimeoutMs = 60000
  const router = new ShellRouter(() => ({ shellTimeoutMs }))
  const signal = new AbortController().signal
  const command = (script: string) => resolveShell().kind === "cmd" ? "node " + script : "node ./" + script
  const open = (script: string, id: string, yieldTimeMs: number) => router.execute({
    command: command(script), tty: false, execution: { mode: "default" }, maxBytes: 16384, yieldTimeMs,
  }, { runtime, cwd }, id, signal)
  const read = (sessionId: number) => router.input({ sessionId, chars: "", maxBytes: 16384, yieldTimeMs: 5000 }, runtime, signal, () => true)
  try {
    await writeFile(join(cwd, "slow.cjs"), "let n=0;const t=setInterval(()=>{process.stdout.write(String(++n)+',');if(n===30)clearInterval(t)},1000)")
    const early = await open("slow.cjs", "slow", 10000)
    assert.match(early.output, /^1,2,/)
    assert.ok(!early.output.includes("30,"))
    await delay(23000)
    const end = await read(early.sessionId!)
    assert.equal(early.output + end.output, Array.from({ length: 30 }, (_, i) => i + 1).join(",") + ",\nexit 0")
    await writeFile(join(cwd, "log.cjs"), "process.stdout.write('a'.repeat(4194304))")
    const first = await open("log.cjs", "large", 5000)
    await delay(1500)
    const last = first.output.includes("call_large.log") ? first : await read(first.sessionId!)
    const offset = Number(/偏移 (\d+)/.exec(last.output)![1])
    assert.equal(offset, first === last ? 16384 : 32768)
    await writeFile(join(cwd, "tail.cjs"), "const fs=require('node:fs');const tail=fs.readFileSync('call_large.log').subarray(" + offset + ");console.log(tail.length,tail.every(b=>b===97))")
    assert.match((await open("tail.cjs", "verify", 5000)).output, new RegExp((4194304 - offset) + " true"))
    shellTimeoutMs = 2500
    const timed = await open("slow.cjs", "timed", 100)
    await delay(3000)
    assert.match((await read(timed.sessionId!)).output, /超时.*2500 ms/)
    console.log("Real Shell continuation, handoff and timeout passed", resolveShell())
  } finally { await router.dispose(); await rm(cwd, { recursive: true, force: true }) }
}
void main().catch(error => { console.error(error); process.exitCode = 1 })
