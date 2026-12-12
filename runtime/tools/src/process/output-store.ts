import fs from "node:fs"
import { randomUUID } from "node:crypto"
import { isAbsolute, join } from "node:path"
import { TextDecoder } from "node:util"

const MEMORY_LIMIT = 1024 * 1024
const OUTPUT_LIMIT = 64 * MEMORY_LIMIT

/**
 * 去掉末尾因限额或短读而不完整的字符。输入来自已转码的 UTF-8，起点为字符边界。
 * @param data - 实际取得的字节。
 * @returns 由完整字符组成的最长前缀。
 */
function completePrefix(data: Buffer): Buffer {
  let last = data.length - 1
  while (last >= 0 && (data[last] & 0xc0) === 0x80) last--
  if (last < 0) return data.subarray(0, 0)
  const lead = data[last]
  const size = lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4
  return last + size > data.length ? data.subarray(0, last) : data
}

/** 整个执行期间的 UTF-8 输出，超过内存限额后完整落盘。调用方负责维护消费偏移。 */
export class ToolOutputStore {
  private readonly directory: string
  private readonly finalPath: string
  private readonly decoders = new Map<string, TextDecoder>()
  private memory: Buffer = Buffer.alloc(0)
  private bytes = 0
  private fd: number | undefined
  private pendingPath: string | undefined
  private linked = false
  private stopped = false
  private finished = false
  private disposed = false

  /**
   * 绑定会话输出目录与创建命令的调用 ID，先不创建文件。
   * @param directory - 已存在的 tool_output 绝对目录。
   * @param toolCallId - 创建调用 ID，不能包含路径分隔符或非法文件名字符。
   * @throws Error - 目录或 ID 无效时由管理器中止创建。
   */
  constructor(directory: string, toolCallId: string) {
    if (!isAbsolute(directory) || !fs.lstatSync(directory).isDirectory()) throw new Error("工具输出目录不可用：" + directory)
    if (!toolCallId || /[<>:"/\\|?*\x00-\x1f]/.test(toolCallId)) throw new Error("工具调用 ID 不能用于输出日志文件名")
    this.directory = directory
    this.finalPath = join(directory, `call_${toolCallId}.log`)
  }

  /** @returns 已完整提交的 UTF-8 字节数，含已读前缀。 */
  get totalBytes(): number { return this.bytes }

  /** @returns 完整输出是否已切换到日志存储。 */
  get overflow(): boolean { return this.bytes > MEMORY_LIMIT }

  /** @returns 是否已尝试越过硬上限，管理器据此终止进程树。 */
  get exceeded(): boolean { return this.stopped }

  /**
   * 各原始字节流独立解码，按完整文本到达顺序合并。越过硬上限后忽略后续输出。
   * @param data - 后端已解码的文本或原始字节。
   * @param stream - 所属流，决定残片归属。
   * @param encoding - 字节流首次接收时的已知源编码，默认 UTF-8。
   * @throws Error - 输出结束、编码无效或存储失败，调用方须停止收集并报告。
   */
  append(data: Buffer | string, stream: "stdout" | "stderr" | "pty", encoding = "utf-8"): void {
    if (this.finished || this.disposed) throw new Error("输出已经结束")
    if (this.stopped) return
    if (typeof data === "string") return this.store(data)
    let decoder = this.decoders.get(stream)
    if (!decoder) {
      decoder = new TextDecoder(encoding, { ignoreBOM: true })
      this.decoders.set(stream, decoder)
    }
    this.store(decoder.decode(data, { stream: true }))
  }

  /**
   * 在所有输出流关闭后刷新残片，仍允许读取和发布。
   * @throws Error - 刷新落盘失败，管理器须报告并释放资源。
   */
  finish(): void {
    if (this.finished || this.disposed) return
    for (const decoder of this.decoders.values()) this.store(decoder.decode())
    this.finished = true
    this.decoders.clear()
  }

  /**
   * 按绝对位置读取一次，不改变后续写入位置。
   * @param offset - 上次交付后的 UTF-8 字节偏移。
   * @param maxBytes - 本次字节上限。
   * @returns 实读范围内完整字符的字节，调用方仅按该长度推进偏移。
   * @throws Error - 已释放、读取失败或日志意外结束，调用方不能推进偏移。
   */
  read(offset: number, maxBytes: number): Buffer {
    if (this.disposed) throw new Error("输出已释放")
    const length = Math.min(this.bytes - offset, maxBytes)
    if (length <= 0) return Buffer.alloc(0)
    if (this.fd === undefined) return completePrefix(this.memory.subarray(offset, offset + length))
    const data = Buffer.allocUnsafe(length)
    const count = fs.readSync(this.fd, data, 0, length, offset)
    if (count === 0) throw new Error("工具输出日志意外结束")
    return completePrefix(data.subarray(0, count))
  }

  /**
   * 将已结束的溢出日志独占发布到创建调用对应的文件名。
   * @returns 正式日志的绝对路径。
   * @throws Error - 未完成、无可发布日志、重名或文件操作失败，调用方不得交付路径。
   */
  publish(): string {
    if (!this.finished || this.disposed || !this.pendingPath) throw new Error("没有可发布的完整日志")
    if (!this.linked) {
      fs.linkSync(this.pendingPath, this.finalPath)
      this.linked = true
    } else {
      const target = fs.lstatSync(this.finalPath, { bigint: true })
      const source = fs.fstatSync(this.fd!, { bigint: true })
      if (target.dev !== source.dev || target.ino !== source.ino) throw new Error("已发布的日志被替换")
    }
    fs.unlinkSync(this.pendingPath)
    this.pendingPath = undefined
    return this.finalPath
  }

  /**
   * 释放句柄和内存，保留已发布文件及未发布的临时日志。
   * @throws Error - 关闭文件失败时由调用方报告。
   */
  dispose(): void {
    this.disposed = true
    this.memory = Buffer.alloc(0)
    this.decoders.clear()
    if (this.fd !== undefined) {
      const fd = this.fd
      this.fd = undefined
      fs.closeSync(fd)
    }
  }

  /**
   * 仅计入完整提交的字节。首次溢出时先写所有历史数据，硬上限处停止接收。
   * @param text - 已解码文本。
   * @throws Error - 文件创建或写入失败时由管理器终止收集。
   */
  private store(text: string): void {
    if (!text || this.stopped) return
    let chunk: Buffer = Buffer.from(text)
    if (this.bytes + chunk.length > OUTPUT_LIMIT) {
      this.stopped = true
      chunk = completePrefix(chunk.subarray(0, OUTPUT_LIMIT - this.bytes))
    }
    const end = this.bytes + chunk.length
    if (end <= MEMORY_LIMIT) {
      if (end > this.memory.length) {
        const grown = Buffer.allocUnsafe(Math.min(MEMORY_LIMIT, Math.max(end, 4096, this.memory.length * 2)))
        this.memory.copy(grown, 0, 0, this.bytes)
        this.memory = grown
      }
      chunk.copy(this.memory, this.bytes)
    } else {
      if (this.fd === undefined) {
        const path = join(this.directory, `.pending_${randomUUID()}.log`)
        this.fd = fs.openSync(path, "wx+", 0o600)
        this.pendingPath = path
        this.write(this.memory.subarray(0, this.bytes), 0)
        this.memory = Buffer.alloc(0)
      }
      this.write(chunk, this.bytes)
    }
    this.bytes = end
  }

  /**
   * 按绝对偏移循环写完一块，避免短写或定位读取改变追加位置。
   * @param data - 待写入字节。
   * @param position - 这块输出的起始位置。
   * @throws Error - 写入失败或没有进展时中止本次提交。
   */
  private write(data: Buffer, position: number): void {
    let offset = 0
    while (offset < data.length) {
      const written = fs.writeSync(this.fd!, data, offset, data.length - offset, position + offset)
      if (written === 0) throw new Error("工具输出写入没有进展")
      offset += written
    }
  }
}
