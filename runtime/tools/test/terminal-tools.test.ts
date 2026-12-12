import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { ShellRouter, ToolOutputStore, type ShellStart } from "../src/index.ts"

/** 可控进程分别驱动退出、等待、硬限额、并发淘汰和编号复用。 */
async function main() {
  const directory = await mkdtemp(join(tmpdir(), "minou-router-"))
  const owner = { projectId: "p", sessionId: "s", outputDirectory: directory, requestApproval: async () => "approved" as const }
  const events: ShellStart[] = [], kills: string[] = []
  let id = 1000, timeout = 600000, peak = 0
  const live = new Set<ShellStart>()
  const router = new ShellRouter(() => ({ shellTimeoutMs: timeout }), undefined, async options => {
    if (options.command === "fail") throw new Error("startup")
    events.push(options)
    live.add(options)
    peak = Math.max(peak, live.size)
    const exit = options.onExit
    options.onExit = (...args) => { live.delete(options); exit(...args) }
    return { write() {}, async kill() { kills.push(options.command); await delay(2); options.onExit(null, "SIGKILL") } }
  }, () => id++)
  const signal = new AbortController().signal
  const window = { maxBytes: 16384, yieldTimeMs: 100 }
  const open = (command: string, tty = true, runtime = owner, wait = 1) =>
    router.execute({ ...window, yieldTimeMs: wait, tty, command, execution: { mode: "default" } }, { runtime, cwd: directory }, command, signal)
  const read = (sessionId: number, maxBytes = 16384, runtime = owner, abort = signal, yieldTimeMs = 100) =>
    router.input({ ...window, yieldTimeMs, sessionId, maxBytes, chars: "" }, runtime, abort, () => true)
  const original = ToolOutputStore.prototype.read
  const ranges: number[][] = []
  ToolOutputStore.prototype.read = function(offset, max) {
    const data = original.call(this, offset, max)
    ranges.push([offset, data.length])
    return data
  }
  try {
    await assert.rejects(open("fail"), /startup/)
    const stop = new AbortController()
    const initial = router.execute({ ...window, command: "initial", tty: true, execution: { mode: "default" } },
      { runtime: owner, cwd: directory }, "initial", stop.signal)
    await delay(5)
    events.at(-1)!.onData("kept", "pty")
    stop.abort()
    await assert.rejects(initial, new RegExp("sessionId: " + (id - 1)))
    events.at(-1)!.onExit(0)
    assert.equal((await read(id - 1)).output, "kept\nexit 0")
    const broken = (await open("broken")).sessionId!
    events.at(-1)!.onError(new Error("fatal"))
    await assert.rejects(read(broken), /fatal/)
    await assert.rejects(read(broken), /不存在/)
    for (const file of [false, true]) {
      const sessionId = (await open("wait-" + file)).sessionId!
      const event = events.at(-1)!
      if (file) {
        event.onData("x".repeat(1048576 + 1024), "pty")
        for (let i = 0; i < 32; i++) await read(sessionId, 32768)
        await read(sessionId, 1024)
      }
      ranges.length = 0
      const waiting = read(sessionId, 16384, owner, signal, 1000)
      for (const interval of [100, 300, 500]) {
        await delay(interval)
        event.onData("a".repeat(1024), "pty")
        assert.equal(ranges.length, 0)
      }
      assert.equal((await waiting).output.length, 3072)
      assert.deepEqual(ranges, [[file ? 1049600 : 0, 3072]])
      event.onData("a".repeat(8192), "pty")
      const full = read(sessionId)
      event.onData("b".repeat(12288), "pty")
      assert.equal((await full).output.length, 16384)
      const end = read(sessionId)
      event.onData(Buffer.from("你"), "pty")
      event.onExit(0)
      assert.equal((await end).output, "b".repeat(4096) + "你\nexit 0")
      await assert.rejects(read(sessionId), /不存在/)
    }
    const tailId = (await open("tail")).sessionId!
    const tail = events.at(-1)!
    tail.onData("x".repeat(1048576) + "t".repeat(1024), "pty")
    for (let i = 0; i < 32; i++) await read(tailId, 32768)
    tail.onExit(0)
    assert.equal((await read(tailId)).output, "t".repeat(1024) + "\nexit 0")
    assert.equal((await readFile(join(directory, "call_tail.log"))).length, 1049600)
    await assert.rejects(read(tailId), /不存在/)
    const memory = (await open("memory")).sessionId!
    const previous = events.at(-1)!
    previous.onData("x".repeat(102400), "pty")
    previous.onExit(null, "SIGTERM")
    for (let i = 0; i < 6; i++) assert.equal((await read(memory)).output, "x".repeat(16384))
    assert.equal((await read(memory)).output, "x".repeat(4096) + "\n[进程因信号 SIGTERM 终止]")
    id = memory
    const log = (await open("log")).sessionId!
    assert.equal(log, memory)
    previous.onData("stale", "pty")
    const data = Buffer.alloc(4194304, 65)
    events.at(-1)!.onData(data, "pty")
    assert.equal((await read(log, 32768)).output, "A".repeat(32768))
    events.at(-1)!.onExit(0)
    const handoff = await read(log)
    assert.ok(handoff.output.includes(join(directory, "call_log.log")))
    assert.match(handoff.output, /49152/)
    assert.deepEqual(await readFile(join(directory, "call_log.log")), data)
    for (const tty of [false, true]) {
      const limit = (await open("limit-" + tty, tty)).sessionId!
      const current = events.at(-1)!
      const block = Buffer.alloc(1048576, 97)
      for (let i = 0; i < 64; i++) { current.onData(block, "stdout"); await read(limit) }
      assert.ok(!kills.includes(current.command))
      current.onData("你", "stdout")
      current.onData("late", "stdout")
      await delay(20)
      assert.match((await read(limit)).output, /超过 64 MiB/)
      assert.equal(kills.filter(name => name === current.command).length, 1)
    }
    timeout = 25
    const ordinary = (await open("timeout", false)).sessionId!
    id = ordinary
    const tty = (await open("alive")).sessionId!
    assert.notEqual(ordinary, tty)
    await delay(45)
    assert.match((await read(ordinary)).output, /超时.*25 ms/)
    const abort = new AbortController()
    const pending = read(tty, 16384, owner, abort.signal)
    events.at(-1)!.onData("preserved", "pty")
    abort.abort()
    await assert.rejects(pending, /取消/)
    for (const runtime of [{ ...owner, projectId: "other" }, { ...owner, sessionId: "other" }]) {
      await assert.rejects(read(tty, 16384, runtime), /不存在/)
    }
    assert.ok(!kills.includes("alive"))
    events.at(-1)!.onExit(null)
    assert.equal((await read(tty)).output, "preserved\n[进程已退出，退出码不可用]")
    timeout = 600000
    const oldest = open("oldest", true, owner, 30000)
    const evicted = assert.rejects(oldest, /不存在/)
    const firstIndex = events.length
    for (let i = 0; i < 31; i++) await open("slot-" + i, i % 2 === 0)
    events[firstIndex].onData("busy", "pty")
    await Promise.all([open("new1"), open("new2", false, { ...owner, sessionId: "other" })])
    await evicted
    assert.deepEqual(kills.slice(-2), ["oldest", "slot-0"])
    assert.equal(peak, 32)
    const destroyed = assert.rejects(read(id - 2), /不存在/)
    await router.dispose("p", "s")
    await destroyed
    assert.equal(live.size, 1)
    await router.dispose()
    assert.equal(live.size, 0)
  } finally {
    ToolOutputStore.prototype.read = original
    await router.dispose()
    await rm(directory, { recursive: true, force: true })
  }
  console.log("shell session state tests passed")
}
void main().catch(error => { console.error(error); process.exitCode = 1 })
