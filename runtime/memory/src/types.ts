/**
 * 项目级文件系统记忆模块的类型与固定常量定义。
 */

/** 叶子记忆文件允许的类型分类。 */
export const MEMORY_TYPES = ["user", "feedback", "project", "reference"] as const

/** 叶子记忆文件的分类枚举。 */
export type MemoryType = (typeof MEMORY_TYPES)[number]

/** 项目记忆目录中必备的索引文件名。 */
export const MEMORY_INDEX_FILE = "MEMORY.md"

/** 已取消引用的叶子记忆自动归档子目录名。 */
export const MEMORY_ARCHIVE_DIR = "_archive"

/** 跨进程写互斥锁文件名，保存在 `memory/` 的父目录中。 */
export const MEMORY_LOCK_FILE = ".memory.lock"

/** 初始化空 `MEMORY.md` 时写入的默认标题。 */
export const INITIAL_MEMORY_INDEX = "# Memory\n"

/** `MEMORY.md` 允许保存的索引条目上限。 */
export const MAX_MEMORY_INDEX_ENTRIES = 200

/** 触发完整版推送的 `MEMORY.md` 变更行占比阈值。 */
export const MEMORY_DIFF_THRESHOLD = 0.3

/** 未显式移除但未被引用的孤儿叶子自动归档前等待的默认毫秒数。 */
export const DEFAULT_ORPHAN_ARCHIVE_GRACE_MS = 60_000

/** 叶子记忆 YAML frontmatter 校验通过后的结构化元信息。 */
export interface MemoryLeafMeta {
  /** 记忆名称，非空单行文本。 */
  name: string
  /** 一句话描述适用场景与触发条件。 */
  description: string
  /** 记忆分类。 */
  type: MemoryType
}

/** `MEMORY.md` 中解析出的单条索引记录。 */
export interface MemoryIndexEntry {
  /** 引用的叶子文件名（单级 `.md` 文件名）。 */
  filename: string
  /** 适用场景/触发词与核心结论。 */
  summary: string
  /** 在 `MEMORY.md` 中的 1 基行号。 */
  line: number
}

/** 供上下文基线和轮前增量比较使用的 `MEMORY.md` 快照。 */
export interface MemoryBaseline {
  /** `MEMORY.md` 的绝对路径。 */
  path: string
  /** 正文内容的 SHA-256 十六进制摘要。 */
  hash: string
  /** 磁盘当前原文；缺失时为空字符串。 */
  content: string
}

/** `MEMORY.md` 轮前变化计算后交付给模型的上下文更新。 */
export interface MemoryUpdatePayload {
  /** 本次更新模式：小改动推送 diff，大改动或全量替换推送 full。 */
  mode: "diff" | "full"
  /** 包裹 `<memory_md_update>` 标签的模型可见正文。 */
  content: string
}

/** 单个会话对当前项目记忆目录的访问权限级别。 */
export type MemoryAccessMode = "read-only" | "read-write"

/** Turn 结束后执行后台归档的成果汇总。 */
export interface MemoryArchiveResult {
  /** 本次实际移入 `_archive/` 的叶子文件及目标路径。 */
  archived: Array<{ filename: string; archivedPath: string }>
}

/**
 * 构造带稳定错误码的记忆模块异常。
 *
 * @param code 供上层工具或运行时识别的稳定错误码。
 * @param message 可读的错误说明。
 * @param cause 可选的底层原始异常。
 * @returns 附带 `code` 属性的 Error 实例。
 */
export function memoryError(code: string, message: string, cause?: unknown): Error & { code: string } {
  return Object.assign(new Error(message, { cause }), { code })
}
