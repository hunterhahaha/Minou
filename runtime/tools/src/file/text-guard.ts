/** 限制 write 与 edit 仅处理 UTF-8 文本文件的路径后缀、内容字符与字节嗅探校验。 */
import { open } from "node:fs/promises"
import { extname } from "node:path"

/** 检测到二进制后缀、NUL 字节、非 UTF-8 编码或不允许控制字符时的稳定工具错误码。 */
export const BINARY_FILE_NOT_SUPPORTED = "BINARY_FILE_NOT_SUPPORTED"

/** 读取大文件前用于快速嗅探的文件前缀字节上限。 */
export const TEXT_SNIFF_BYTES = 8192

/** 与只读预览保持一致的禁止控制字符集合，允许 Tab、换行、换页与回车。 */
const DISALLOWED_CONTROL_CHAR = /[\x00-\x08\x0b\x0e-\x1f\x7f]/

/** 不支持通过 write 或 edit 修改的常见二进制文件小写扩展名黑名单。 */
const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".icns", ".tif", ".tiff", ".avif", ".heic", ".heif", ".psd",
  ".mp3", ".wav", ".flac", ".ogg", ".aac", ".m4a", ".wma", ".opus", ".mp4", ".mkv", ".avi", ".mov", ".wmv", ".flv", ".webm", ".m4v",
  ".zip", ".gz", ".bz2", ".xz", ".7z", ".rar", ".tar", ".tgz", ".zst", ".lz4", ".cab", ".iso", ".dmg", ".img",
  ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".odt", ".ods", ".odp", ".epub",
  ".ttf", ".otf", ".woff", ".woff2", ".eot",
  ".exe", ".dll", ".so", ".dylib", ".bin", ".o", ".obj", ".a", ".lib", ".pdb", ".class", ".jar", ".war", ".ear", ".pyc", ".pyo", ".wasm", ".node", ".msi", ".apk", ".ipa", ".deb", ".rpm",
  ".sqlite", ".sqlite3", ".db", ".db-wal", ".db-shm", ".parquet", ".avro", ".pickle", ".pkl", ".npy", ".npz", ".safetensors", ".onnx", ".pt", ".pth", ".ckpt",
])

/**
 * 构造带稳定错误码的 Error，供文件工具边界转换为 AppError。
 * @param code 稳定错误码。
 * @param message 面向调用方与模型的错误说明。
 * @returns 附加了 `code` 属性的 Error 实例。
 */
function coded(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

/**
 * 检查规范化后的目标路径扩展名是否命中二进制黑名单。
 * @param path 已通过 `canonicalPath` 解析符号链接的绝对文件路径。
 * @throws Error 当扩展名（忽略大小写）命中二进制黑名单时抛出带 `BINARY_FILE_NOT_SUPPORTED` 的错误。
 */
export function assertAllowedTextPath(path: string): void {
  const extension = extname(path).toLowerCase()
  if (BINARY_EXTENSIONS.has(extension)) {
    throw coded(BINARY_FILE_NOT_SUPPORTED, `不支持修改二进制文件扩展名：${extension}`)
  }
}

/**
 * 检查待写入或替换的文本是否包含 NUL 或不允许的控制字符。
 * @param text 即将写入磁盘的 UTF-8 文本字符串。
 * @throws Error 当文本包含 `\0` 或禁止控制字符时抛出带 `BINARY_FILE_NOT_SUPPORTED` 的错误。
 */
export function assertValidTextContent(text: string): void {
  if (DISALLOWED_CONTROL_CHAR.test(text)) {
    throw coded(BINARY_FILE_NOT_SUPPORTED, "待写入内容包含 NUL 或不允许的控制字符，仅支持 UTF-8 文本")
  }
}

/**
 * 以零容忍 NUL、严格 UTF-8 与控制字符规则解码并验证字节切片。
 * @param bytes 待检查的原始字节切片。
 * @param stream 为 true 时表示前缀流式嗅探，允许切片末尾存在未完结的多字节 UTF-8 序列。
 * @returns 校验通过后解码得到的文本；若存在 UTF-8 BOM 会保留在结果首部。
 * @throws Error 当字节包含 NUL、无法按 UTF-8 严格解码或含禁止控制字符时抛出带 `BINARY_FILE_NOT_SUPPORTED` 的错误。
 */
export function decodeVerifiedUtf8(bytes: Uint8Array, stream = false): string {
  if (bytes.includes(0)) {
    throw coded(BINARY_FILE_NOT_SUPPORTED, "目标文件包含 NUL 字节，疑似二进制或非 UTF-8 文件")
  }
  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream })
  } catch {
    throw coded(BINARY_FILE_NOT_SUPPORTED, "目标文件不是有效的 UTF-8 文本文件")
  }
  if (DISALLOWED_CONTROL_CHAR.test(text)) {
    throw coded(BINARY_FILE_NOT_SUPPORTED, "目标文件包含不允许的控制字符，疑似二进制文件")
  }
  return text
}

/**
 * 以“前 8 KiB 快筛 + 全量 UTF-8 校验”方式读取已有普通文件，在加载大文件全量前尽早拦截二进制内容。
 * @param path 已通过权限与普通文件类型检查的目标文件绝对路径。
 * @returns 文件原始字节缓冲区及保留原样 BOM 的完整 UTF-8 文本。
 * @throws Error 当目标不是普通文件、底层读取失败，或内容不符合 UTF-8 文本校验时抛出。
 */
export async function readVerifiedUtf8File(path: string): Promise<{ buffer: Buffer; text: string }> {
  const handle = await open(path, "r")
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw coded("INVALID_FILE_TYPE", "目标不是普通文件")
    const probe = Buffer.allocUnsafe(TEXT_SNIFF_BYTES + 1)
    let offset = 0
    while (offset < probe.length) {
      const { bytesRead } = await handle.read(probe, offset, probe.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    if (offset === 0) return { buffer: Buffer.alloc(0), text: "" }
    if (offset <= TEXT_SNIFF_BYTES) {
      const buffer = Buffer.from(probe.subarray(0, offset))
      return { buffer, text: decodeVerifiedUtf8(buffer, false) }
    }
    decodeVerifiedUtf8(probe.subarray(0, TEXT_SNIFF_BYTES), true)
    const chunks: Buffer[] = [probe.subarray(0, offset)]
    let position = offset
    const chunkSize = 64 * 1024
    while (true) {
      const chunk = Buffer.allocUnsafe(chunkSize)
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position)
      if (bytesRead === 0) break
      chunks.push(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead))
      position += bytesRead
    }
    const buffer = Buffer.concat(chunks)
    return { buffer, text: decodeVerifiedUtf8(buffer, false) }
  } finally {
    await handle.close()
  }
}
