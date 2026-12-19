/**
 * 记忆叶子 YAML、索引解析、`MEMORY.md` 增量 Diff 与提示词格式化工具。
 */
import { structuredPatch } from "diff"
import { parseDocument } from "yaml"
import {
  MEMORY_DIFF_THRESHOLD,
  MEMORY_INDEX_FILE,
  MEMORY_TYPES,
  memoryError,
  type MemoryIndexEntry,
  type MemoryLeafMeta,
  type MemoryType,
  type MemoryUpdatePayload,
} from "./types.ts"

const FRONTMATTER_PATTERN = /^\uFEFF?---[\t ]*\r?\n([\s\S]*?)\r?\n---[\t ]*(?:\r?\n|$)/
const HEADING_PATTERN = /^#{1,2}[ \t]+\S/
const INDEX_LINE_PATTERN = /^- \[([^[\]\r\n]+)\]\(([^()\r\n]+)\) - (.+)$/
const DISALLOWED_FILENAME_CHARS = /[\/\\<>:"|?*\x00-\x1f\x7f\u2028\u2029]/
const SINGLE_LINE_DISALLOWED = /[\r\n\x00-\x1f\x7f\u2028\u2029]/
const CONTROL_CHARS_DISALLOWED = /[\x00-\x08\x0b\x0e-\x1f\x7f]/
const INDEX_TEMPLATE_HINT = "- [文件名.md](文件名.md) - 适用场景/触发词：核心结论或避坑点"

/**
 * 判断文件名是否为合法的记忆叶子单级 Markdown 文件名。
 *
 * 拒绝路径分隔符、相对目录片段、`.` 或 `_` 开头、保留名 `MEMORY.md`、控制字符与非法系统字符。
 * @param filename 待校验的纯文件名。
 * @returns 符合叶子命名规范时返回 true。
 */
export function isValidLeafFilename(filename: string): boolean {
  if (typeof filename !== "string" || filename.length === 0) return false
  if (filename !== filename.trim()) return false
  if (filename === "." || filename === ".." || filename.includes("..")) return false
  if (filename.startsWith(".") || filename.startsWith("_")) return false
  if (DISALLOWED_FILENAME_CHARS.test(filename)) return false
  if (!filename.toLowerCase().endsWith(".md") || filename.length <= 3) return false
  if (filename.toLowerCase() === MEMORY_INDEX_FILE.toLowerCase()) return false
  return true
}

/**
 * 校验记忆叶子文件的 YAML frontmatter（仅允许 `name`、`description`、`type`）及非空正文。
 *
 * @param content 叶子文件的完整 UTF-8 原文。
 * @returns 解析并校验后的元信息及 frontmatter 之后的正文内容。
 * @throws Error 当 frontmatter 缺失、YAML 无效、字段缺失或多余、类型非法或正文为空时抛出 `MEMORY_LEAF_INVALID`。
 */
export function validateMemoryLeaf(content: string): { meta: MemoryLeafMeta; body: string } {
  const match = FRONTMATTER_PATTERN.exec(content)
  if (match === null) {
    throw memoryError("MEMORY_LEAF_INVALID", "记忆叶子文件必须以合法的 YAML frontmatter（--- ... ---）开头。")
  }
  const document = parseDocument(match[1], { prettyErrors: false, uniqueKeys: true })
  if (document.errors.length > 0) {
    throw memoryError("MEMORY_LEAF_INVALID", `记忆叶子文件的 YAML frontmatter 语法无效：${document.errors[0].message}`)
  }
  const raw: unknown = document.toJS()
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw memoryError("MEMORY_LEAF_INVALID", "记忆叶子文件的 YAML frontmatter 必须是键值对象。")
  }
  const record = raw as Record<string, unknown>
  const keys = Object.keys(record)
  const requiredKeys = ["name", "description", "type"]
  const extraKeys = keys.filter((key) => !requiredKeys.includes(key))
  const missingKeys = requiredKeys.filter((key) => !keys.includes(key))
  if (missingKeys.length > 0 || extraKeys.length > 0) {
    throw memoryError(
      "MEMORY_LEAF_INVALID",
      `记忆叶子 YAML frontmatter 必须且只能包含 name、description、type 字段（缺失：${missingKeys.join(", ") || "无"}；多余：${extraKeys.join(", ") || "无"}）。`,
    )
  }
  if (typeof record.name !== "string" || record.name.trim().length === 0 || SINGLE_LINE_DISALLOWED.test(record.name)) {
    throw memoryError("MEMORY_LEAF_INVALID", "记忆叶子 YAML 的 name 必须是非空单行字符串。")
  }
  if (typeof record.description !== "string" || record.description.trim().length === 0 || CONTROL_CHARS_DISALLOWED.test(record.description)) {
    throw memoryError("MEMORY_LEAF_INVALID", "记忆叶子 YAML 的 description 必须是非空文本。")
  }
  if (typeof record.type !== "string" || !(MEMORY_TYPES as readonly string[]).includes(record.type)) {
    throw memoryError("MEMORY_LEAF_INVALID", `记忆叶子 YAML 的 type 必须是以下之一：${MEMORY_TYPES.join(", ")}。`)
  }
  const body = content.slice(match[0].length)
  if (body.trim().length === 0) {
    throw memoryError("MEMORY_LEAF_INVALID", "记忆叶子文件必须包含非空正文。")
  }
  return {
    meta: {
      name: record.name,
      description: record.description,
      type: record.type as MemoryType,
    },
    body,
  }
}

/**
 * 严格解析 `MEMORY.md` 索引内容，校验每一非空、非标题行是否符合索引模板且无重复引用。
 *
 * @param content `MEMORY.md` 的完整文本。
 * @returns 按出现顺序排列的索引条目列表。
 * @throws Error 当存在不符合模板的行、不一致的链接、非法叶子名或重复索引时抛出 `MEMORY_INDEX_INVALID`。
 */
export function parseMemoryIndexStrict(content: string): MemoryIndexEntry[] {
  const normalized = content.replace(/\r\n?/g, "\n")
  const lines = normalized.split("\n")
  if (lines.at(-1) === "") lines.pop()

  const entries: MemoryIndexEntry[] = []
  const seen = new Set<string>()
  for (const [index, line] of lines.entries()) {
    const lineNumber = index + 1
    if (line.trim() === "" || HEADING_PATTERN.test(line)) continue
    const match = INDEX_LINE_PATTERN.exec(line)
    if (match === null) {
      throw memoryError(
        "MEMORY_INDEX_INVALID",
        `MEMORY.md 第 ${lineNumber} 行格式无效，每条索引必须严格遵循：${INDEX_TEMPLATE_HINT}`,
      )
    }
    const [, label, target, summary] = match
    if (label !== target) {
      throw memoryError(
        "MEMORY_INDEX_INVALID",
        `MEMORY.md 第 ${lineNumber} 行链接文本与目标文件名必须一致：${INDEX_TEMPLATE_HINT}`,
      )
    }
    if (!isValidLeafFilename(target)) {
      throw memoryError(
        "MEMORY_INDEX_INVALID",
        `MEMORY.md 第 ${lineNumber} 行引用的叶子文件名无效（必须是单级 .md 文件，不能包含路径或以 . / _ 开头）：${target}`,
      )
    }
    if (summary.trim().length === 0) {
      throw memoryError(
        "MEMORY_INDEX_INVALID",
        `MEMORY.md 第 ${lineNumber} 行缺少适用场景或核心结论说明。`,
      )
    }
    const key = target.toLowerCase()
    if (seen.has(key)) {
      throw memoryError(
        "MEMORY_INDEX_INVALID",
        `MEMORY.md 第 ${lineNumber} 行存在重复索引文件：${target}`,
      )
    }
    seen.add(key)
    entries.push({ filename: target, summary, line: lineNumber })
  }
  return entries
}

/**
 * 宽松提取 `MEMORY.md` 文本中合法格式的索引叶子文件名集合。
 *
 * 用于读取现有索引基数或在已有格式异常时安全提取当前引用集合。
 * @param content `MEMORY.md` 文本。
 * @returns 去重后的叶子文件名集合。
 */
export function extractMemoryIndexFilenames(content: string): Set<string> {
  const normalized = content.replace(/\r\n?/g, "\n")
  const lines = normalized.split("\n")
  if (lines.at(-1) === "") lines.pop()

  const filenames = new Set<string>()
  const seenLower = new Set<string>()
  for (const line of lines) {
    const match = INDEX_LINE_PATTERN.exec(line)
    if (match === null) continue
    const [, label, target, summary] = match
    if (label !== target || !isValidLeafFilename(target) || summary.trim().length === 0) continue
    const lower = target.toLowerCase()
    if (seenLower.has(lower)) continue
    seenLower.add(lower)
    filenames.add(target)
  }
  return filenames
}

/**
 * 仅在 `MEMORY.md` 整体严格合法时返回其引用的叶子文件名集合。
 *
 * 供后台归档流程使用：若用户手工编辑导致格式损坏，返回 `undefined` 以跳过自动归档，避免误删文件。
 * @param content 磁盘上的 `MEMORY.md` 文本。
 * @returns 合法索引的文件名集合；结构不合法时返回 `undefined`。
 */
export function tryExtractMemoryIndexFilenames(content: string): Set<string> | undefined {
  try {
    return new Set(parseMemoryIndexStrict(content).map((entry) => entry.filename))
  } catch {
    return undefined
  }
}

/**
 * 比较上一轮快照与当前 `MEMORY.md`，按 30% 变更阈值决定输出增量 Diff 或完整替换文本。
 *
 * 若变化比例超过 30%、任一侧为空、diff 文本不少于全文或仅存在换行符差异，则输出完整版。
 * @param previousContent 上一次已同步给模型的 `MEMORY.md` 原文。
 * @param currentContent 磁盘当前读取到的 `MEMORY.md` 原文。
 * @returns 模型可见的更新载体；两份内容完全相同时返回 `null`。
 */
export function computeMemoryUpdate(previousContent: string, currentContent: string): MemoryUpdatePayload | null {
  if (previousContent === currentContent) return null

  const buildFull = (): MemoryUpdatePayload => {
    const body = currentContent.trim() === ""
      ? "The current MEMORY.md has been deleted or is empty."
      : `The previous MEMORY.md content has been superseded and is no longer valid.\n\nThe current MEMORY.md is reproduced in full below.\n\n${currentContent}`
    return {
      mode: "full",
      content: `<memory_md_update mode="full">\n\n${body}\n\n</memory_md_update>`,
    }
  }

  const prevNorm = previousContent.replace(/\r\n?/g, "\n")
  const currNorm = currentContent.replace(/\r\n?/g, "\n")
  if (prevNorm.trim() === "" || currNorm.trim() === "") return buildFull()

  const patch = structuredPatch("MEMORY.md", "MEMORY.md", prevNorm, currNorm, undefined, undefined, { context: 1 })
  if (patch.hunks.length === 0) return buildFull()

  let changedLines = 0
  for (const hunk of patch.hunks) {
    let removedInBlock = 0
    let addedInBlock = 0
    for (const line of hunk.lines) {
      if (line.startsWith("-")) {
        removedInBlock += 1
      } else if (line.startsWith("+")) {
        addedInBlock += 1
      } else if (!line.startsWith("\\")) {
        changedLines += Math.max(removedInBlock, addedInBlock)
        removedInBlock = 0
        addedInBlock = 0
      }
    }
    changedLines += Math.max(removedInBlock, addedInBlock)
  }

  const baseLines = Math.max(countLines(prevNorm), countLines(currNorm))
  const ratio = baseLines === 0 ? 1 : changedLines / baseLines
  const diffText = patch.hunks
    .map((hunk) => `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@\n${hunk.lines.join("\n")}`)
    .join("\n")

  if (ratio > MEMORY_DIFF_THRESHOLD || diffText.length >= currNorm.length) {
    return buildFull()
  }

  return {
    mode: "diff",
    content: [
      '<memory_md_update mode="diff">',
      "",
      "MEMORY.md has been updated since the previous check. Apply the unified diff below to the latest MEMORY.md in context.",
      "",
      "```diff",
      diffText,
      "```",
      "",
      "</memory_md_update>",
    ].join("\n"),
  }
}

/**
 * 将 `MEMORY.md` 基线文本包装为系统提示词分段；内容为空时返回空串。
 *
 * @param content 固定基线中的 `MEMORY.md` 内容。
 * @returns 带 `<memory_md>` 标签的正文；内容为空时返回 `""`。
 */
export function formatMemoryBaselineSection(content: string): string {
  if (content.length === 0) return ""
  return `<memory_md>\n${content}${content.endsWith("\n") ? "" : "\n"}</memory_md>`
}

/**
 * 统计已归一化为 LF 文本的有效行数。
 *
 * @param normalized 使用 LF 换行的文本。
 * @returns 逻辑行数。
 */
function countLines(normalized: string): number {
  if (normalized.length === 0) return 0
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized
  return trimmed.length === 0 ? 0 : trimmed.split("\n").length
}
