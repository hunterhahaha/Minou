import assert from "node:assert/strict"
import fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ToolOutputStore } from "../src/process/output-store.ts"

const MiB = 1024 * 1024

/**
 * 在独立目录中验证流式转码、读写边界、硬限额及文件发布，始终释放测试句柄。
 * @returns 断言与清理全部完成时兑现。
 * @throws Error - 断言或文件操作失败由测试入口报告。
 */
async function main(): Promise<void> {
  const directory = fs.mkdtempSync(join(tmpdir(), "minou-output-"))
  const stores: ToolOutputStore[] = []
  /**
   * 注册待清理的测试实例。
   * @param id - 日志创建调用编号。
   * @returns 独立的执行输出存储。
   */
  function create(id: string): ToolOutputStore {
    const store = new ToolOutputStore(directory, id)
    stores.push(store)
    return store
  }
  try {
    assert.throws(() => create("../escape"), /ID/)
    const decoded = create("decoded")
    decoded.append(Buffer.from([0xc4]), "stdout", "gbk")
    assert.equal(decoded.totalBytes, 0)
    decoded.append(Buffer.from([0xe3]), "stdout", "gbk")
    assert.equal(decoded.totalBytes, 3)
    assert.deepEqual(decoded.read(0, 1024), Buffer.from([0xe4, 0xbd, 0xa0]))
    const invalid = create("invalid")
    invalid.append(Buffer.from([0xff, 65, 0xe4, 0xb8]), "stdout")
    assert.equal(invalid.read(0, 1024).toString(), "�A")
    assert.equal(invalid.totalBytes, 4)
    invalid.finish()
    assert.equal(invalid.totalBytes, 7)
    assert.equal(invalid.read(4, 1024).toString(), "�")
    const streams = create("streams")
    streams.append(Buffer.from([0xc4]), "stdout", "gbk")
    assert.equal(streams.read(0, 1024).length, 0)
    streams.append(Buffer.from([0xff, 65, 0xe4, 0xb8]), "stderr")
    assert.equal(streams.totalBytes, 4)
    streams.append(Buffer.from([0xe3]), "stdout", "gbk")
    streams.append("文", "pty", "gbk")
    assert.equal(streams.read(0, 1024).toString(), "�A你文")
    streams.finish()
    assert.equal(streams.totalBytes, 13)
    assert.equal(streams.read(10, 1024).toString(), "�")
    assert.throws(() => streams.append("late", "pty"), /已经结束/)

    const large = create("creator")
    const original = Buffer.from("a".repeat(1023) + "😀" + "b".repeat(MiB - 1027))
    large.append(original, "stdout")
    assert.equal(large.overflow, false)
    assert.deepEqual(fs.readdirSync(directory), [])
    const first = large.read(0, 32768)
    for (const overflow of [false, true]) {
      if (overflow) large.append("x", "stderr")
      assert.equal(large.overflow, overflow)
      assert.equal(large.read(0, 1024).length, 1023)
      assert.equal(large.read(1023, 4).toString(), "😀")
    }
    assert.throws(() => large.publish())
    large.append("y".repeat(3 * MiB - 1), "stdout")
    large.finish()
    const second = large.read(first.length, 16384)
    const offset = first.length + second.length
    assert.equal(offset, 49152)
    const unlink = fs.unlinkSync
    try {
      fs.unlinkSync = () => { throw new Error("EBUSY") }
      assert.throws(() => large.publish(), /EBUSY/)
    } finally { fs.unlinkSync = unlink }
    const path = large.publish()
    large.dispose()
    assert.equal(path, join(directory, "call_creator.log"))
    const expected = Buffer.concat([original, Buffer.from("x" + "y".repeat(3 * MiB - 1))])
    assert.deepEqual(Buffer.concat([first, second, fs.readFileSync(path).subarray(offset)]), expected)

    const collision = create("creator")
    collision.append(original, "stdout")
    collision.append("z".repeat(1024), "stdout")
    collision.finish()
    assert.equal(collision.read(MiB, 32768).toString(), "z".repeat(1024))
    assert.throws(() => collision.publish(), /exist|EEXIST/)
    collision.dispose()
    assert.deepEqual(fs.readFileSync(path), expected)
    assert.equal(fs.readdirSync(directory).length, 2)

    const gbk = create("gbk")
    gbk.append("a".repeat(MiB - 2), "stderr")
    gbk.append(Buffer.from([0xc4, 0xe3]), "stdout", "gbk")
    assert.equal(gbk.totalBytes, MiB + 1)
    assert.deepEqual(gbk.read(MiB - 2, 3), Buffer.from("你"))
    const read = fs.readSync
    const write = fs.writeSync
    try {
      fs.readSync = () => 0
      assert.throws(() => gbk.read(0, 1024), /意外结束/)
      fs.readSync = ((fd: number, buffer: Buffer, start: number, _length: number, position: number) =>
        read(fd, buffer, start, 23, position)) as typeof fs.readSync
      assert.equal(gbk.read(0, 1024).length, 23)
      fs.writeSync = () => { throw new Error("ENOSPC") }
      assert.throws(() => gbk.append("!", "stderr"), /ENOSPC/)
      assert.equal(gbk.totalBytes, MiB + 1)
    } finally {
      fs.readSync = read
      fs.writeSync = write
    }

    const block = "a".repeat(MiB)
    for (const stream of ["pty", "stdout"] as const) {
      const limit = create(stream)
      for (let i = 0; i < 63; i++) {
        limit.append(block, stream)
        assert.equal(limit.read(i * MiB, MiB).length, MiB)
      }
      const gap = stream === "pty" ? 0 : 2
      limit.append(block.slice(gap), stream)
      assert.equal(limit.exceeded, false)
      limit.append(Buffer.from([0xc4, 0xe3]), "stderr", "gbk")
      assert.equal(limit.exceeded, true)
      limit.append("!!", stream)
      limit.finish()
      assert.equal(limit.totalBytes, 64 * MiB - gap)
      assert.equal(fs.statSync(limit.publish()).size, limit.totalBytes)
    }
  } finally {
    for (const store of stores) store.dispose()
    fs.rmSync(directory, { recursive: true, force: true })
  }
  console.log("process output tests passed")
}
void main().catch((error) => { console.error(error); process.exitCode = 1 })
