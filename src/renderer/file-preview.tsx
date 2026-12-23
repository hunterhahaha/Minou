/** 根据主进程返回的内容显示文件预览或项目文件的文本编辑器。 */
import { Component, lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react"
import { getFiletypeFromFileName } from "@pierre/diffs"
import { EditProvider, File } from "@pierre/diffs/react"
import { Editor } from "@pierre/diffs/edit"
import type { EditorFactory } from "@pierre/diffs/edit"
import type { FileExplorerFile } from "../preload/browser-api.ts"
import type { FileReference } from "../../runtime/session/src/events.ts"
import { MarkdownContent } from "./markdown-content.tsx"
import "./file-explorer.css"

const PdfPreview = lazy(() => import("./pdf-preview.tsx"))

/** 当前预览的读取结果。 */
type PreviewResult = { file: FileExplorerFile } | { error: string }

/** 正在查看的文件及其当前主题。 */
interface FilePreviewProps {
  handle: string
  path: string
  theme: "light" | "dark"
  /** 引用需要核对的绝对路径；文件树直接使用当前根目录。 */
  absolutePath?: string
  /** 仅在项目文件树中启用编辑，并按文件保留未保存的正文。 */
  editing?: { draft?: FileDraft; onDraft(draft?: FileDraft): void }
}

/** 文件草稿及其最后一次成功读取或保存的磁盘版本。 */
export interface FileDraft {
  /** 最新的编辑器正文。 */
  text: string
  /** 最近一次与磁盘确认一致的正文。 */
  savedText: string
  /** 保存时提交给主进程的磁盘版本。 */
  version: string
  /** 写盘请求在切换文件后仍可完成。 */
  pending?: Promise<void>
  /** 最近一次保存失败的详情，随草稿保留。 */
  error?: string
}

/** 创建项目文件编辑器。 @param type 编辑器类型。 @param options 编辑选项。 @param key 草稿状态键。 @returns 绑定对应文件类型的编辑器。 */
const createFileEditor: EditorFactory<undefined, undefined> = (type, options, key) => new Editor(type, options, key)

/** 首次通过键盘聚焦时使用的光标位置。 */
const initialCaret = { line: 0, character: 0 }

/**
 * 为引用标签申请现有查看器授权，离开标签或切换文件时释放句柄。
 * @param props 要预览的文件引用及主题。
 * @returns 使用既有文件预览器显示的只读文件。
 */
export function ReferencedFilePreview({ reference, theme }: { reference: FileReference; theme: "light" | "dark" }) {
  const { projectId, directoryPath, relativePath, absolutePath, name } = reference
  const [result, setResult] = useState<{ handle: string } | { error: string }>()
  useEffect(() => {
    let active = true
    let handle: string | undefined
    void window.minouBrowser.openFileExplorer({ projectId, directoryPath }).then(
      (root) => {
        if (!active) void window.minouBrowser.closeFileExplorer(root.handle).catch(console.error)
        else { handle = root.handle; setResult({ handle }) }
      },
      (error: unknown) => { if (active) setResult({ error: error instanceof Error ? error.message : String(error) }) },
    )
    return () => {
      active = false
      if (handle) void window.minouBrowser.closeFileExplorer(handle).catch(console.error)
    }
  }, [projectId, directoryPath])
  return <section className="file-explorer" aria-label="文件预览">
    <header className="file-explorer-header"><div className="file-explorer-heading">
      <h2 title={absolutePath}>{name}</h2>{relativePath.includes("/") && <span title={absolutePath}>{relativePath}</span>}
    </div></header>
    <div className="file-explorer-preview">
      {!result ? <p className="file-explorer-message" role="status">正在打开文件…</p>
        : "error" in result ? <p className="file-explorer-message" role="alert">无法打开文件。{result.error}</p>
          : <FilePreview handle={result.handle} path={relativePath} absolutePath={absolutePath} theme={theme} />}
    </div>
  </section>
}

/**
 * 读取助手回复引用的代码或文本。
 * @param props 项目身份、原始链接、文件名称及高亮主题。
 * @returns 文件标签内的读取状态或正文。
 */
export function ReplyFilePreview({ projectId, href, name, theme, location }: {
  projectId: string; href: string; name: string; theme: "light" | "dark"; location?: { line: number }
}) {
  const [result, setResult] = useState<PreviewResult>()
  useEffect(() => {
    let active = true
    void window.minouBrowser.readReplyFile(projectId, href).then(
      (file) => { if (active) setResult({ file }) },
      (error: unknown) => { if (active) setResult({ error: error instanceof Error ? error.message : String(error) }) },
    )
    return () => { active = false }
  }, [projectId, href])

  return <section className="file-explorer" aria-label="文件预览">
    <header className="file-explorer-header"><div className="file-explorer-heading"><h2 title={href}>{name}</h2></div></header>
    <div className="file-explorer-preview">
      {!result ? <p className="file-explorer-message" role="status">正在读取文件…</p>
        : "error" in result ? <p className="file-explorer-message" role="alert">无法读取文件。{result.error}</p>
        : <PreviewContent file={result.file} name={name} path={href} theme={theme} location={location} />}
    </div>
  </section>
}

/**
 * 展示无法预览的文件及其基本信息。
 * @param props 文件名、路径、字节数及用户可见的原因。
 * @returns 预览详情。
 */
function Unavailable({ name, path, size, message }: { name: string; path: string; size: number; message: string }) {
  return <div className="file-explorer-message">
    <p role="status">{message}</p>
    <dl><dt>名称</dt><dd>{name}</dd><dt>路径</dt><dd>{path}</dd>
      <dt>大小</dt><dd>{size.toLocaleString("zh-CN")} 字节</dd></dl>
  </div>
}

/** 将查看组件的渲染错误限制在当前文件。 */
class PreviewBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  /** @returns 触发当前文件的元数据回退。 */
  static getDerivedStateFromError() { return { failed: true } }

  /** @returns 预览正文或文件元数据。 */
  render() {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

/**
 * 为单张栅格图片创建临时 URL，并在卸载时释放。
 * @param props 文件显示路径及图像内容。
 * @returns 图像或解码失败的详情。
 */
function ImagePreview({ name, path, file }: {
  name: string; path: string; file: Extract<FileExplorerFile, { kind: "image" }>
}) {
  const [url, setUrl] = useState("")
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const objectUrl = URL.createObjectURL(new Blob([file.bytes], { type: file.mimeType }))
    setUrl(objectUrl)
    return () => URL.revokeObjectURL(objectUrl)
  }, [file])
  if (failed) return <Unavailable name={name} path={path} size={file.size} message="无法显示此图片。" />
  return url ? <div className="file-explorer-image"><img src={url} alt={name} onError={() => setFailed(true)} /></div> : null
}

/**
 * 异步读取选中文件，并按调用入口显示编辑器或只读预览。
 * @param props 根句柄、相对路径及高亮主题。
 * @returns 左侧预览正文和读取状态。
 */
export function FilePreview({ handle, path, absolutePath, theme, editing }: FilePreviewProps) {
  const [result, setResult] = useState<PreviewResult>()
  const [attempt, setAttempt] = useState(0)
  const editable = editing !== undefined
  useEffect(() => {
    let active = true
    void window.minouBrowser.readExplorerFile(handle, path, absolutePath, editable).then(
      (file) => { if (active) setResult({ file }) },
      (error: unknown) => { if (active) setResult({ error: error instanceof Error ? error.message : String(error) }) },
    )
    return () => { active = false }
  }, [handle, path, absolutePath, attempt, editable])

  if (!result) return <p className="file-explorer-message" role="status">正在读取文件…</p>
  if ("error" in result) return <div className="file-explorer-message" role="alert">
    <p>无法读取文件。{result.error}</p>
    <button type="button" onClick={() => { setResult(undefined); setAttempt(attempt + 1) }}>重试</button>
  </div>

  const name = path.split("/").at(-1) ?? path
  if (editing && result.file.kind === "text" && result.file.version) {
    return <EditableSource name={name} handle={handle} path={path} theme={theme}
      initial={editing.draft ?? { text: result.file.text, savedText: result.file.text, version: result.file.version }}
      onDraft={editing.onDraft} />
  }
  return <PreviewContent file={result.file} name={name} path={path} theme={theme} />
}

/**
 * 在原有单文件视图中直接编辑，保存时提交当前版本与完整正文。
 * @param props 文件身份、主题、初始草稿及草稿保留回调。
 * @returns 编辑器及保存反馈。
 */
function EditableSource({ name, handle, path, theme, initial, onDraft }: {
  name: string; handle: string; path: string; theme: "light" | "dark"
  initial: FileDraft; onDraft(draft?: FileDraft): void
}) {
  const [draft] = useState(initial)
  const [source] = useState(() => ({ name, contents: draft.text, lang: getFiletypeFromFileName(name.toLowerCase()) }))
  const [preview, setPreview] = useState(false)
  const [error, setError] = useState(draft.error)
  const [dirty, setDirty] = useState(draft.text !== draft.savedText)
  const [saving, setSaving] = useState(Boolean(draft.pending))
  const markdown = /\.(md|markdown|mdown|mkd)$/i.test(name)

  useEffect(() => {
    if (!draft.pending) return
    let active = true
    void draft.pending.finally(() => {
      if (!active) return
      setSaving(false)
      setDirty(draft.text !== draft.savedText)
      setError(draft.error)
    })
    return () => { active = false }
  }, [draft])

  /** 提交当前正文。飞行中的保存保留随后输入的改动。 */
  function save(): void {
    if (draft.pending || draft.text === draft.savedText) return
    const text = draft.text
    setSaving(true)
    draft.error = undefined
    setError(undefined)
    draft.pending = window.minouBrowser.saveExplorerFile(handle, path, draft.version, text).then((version) => {
      draft.version = version
      draft.savedText = text
    }, (cause: unknown) => {
      draft.error = cause instanceof Error ? cause.message : String(cause)
      setError(draft.error)
    }).finally(() => {
      draft.pending = undefined
      const changed = draft.text !== draft.savedText
      onDraft(changed ? draft : undefined)
      setDirty(changed)
      setSaving(false)
    })
  }

  return <div className="file-explorer-editor" onKeyDownCapture={(event) => {
    if (event.nativeEvent.isComposing || event.altKey || event.shiftKey
      || (!event.ctrlKey && !event.metaKey) || event.key.toLowerCase() !== "s") return
    event.preventDefault()
    event.stopPropagation()
    save()
  }}>
    {(markdown || dirty || saving || error) && <div className="file-explorer-editor-bar">
      {markdown && <button type="button" onClick={() => setPreview(!preview)}>{preview ? "编辑源码" : "Markdown 预览"}</button>}
      {(dirty || saving) && <span role="status">{saving ? "正在保存…" : "未保存"}</span>}
      {error && <span role="alert">保存失败。{error}</span>}
    </div>}
    {preview && <div className="file-explorer-markdown"><MarkdownContent text={draft.text} /></div>}
    <div hidden={preview}>
      <PreviewBoundary fallback={<pre className="file-explorer-text">{draft.text}</pre>}>
        <EditProvider createEditor={createFileEditor}>
          <File file={source} edit options={{ themeType: theme, disableFileHeader: true }}
            editorOptions={{ initialState: { type: "file", editor: {
              selections: [{ start: initialCaret, end: initialCaret, direction: 0 }],
            } } }}
            onEditChange={({ file }) => {
              draft.text = file.contents
              const changed = draft.text !== draft.savedText
              onDraft(changed || draft.pending ? draft : undefined)
              setDirty(changed)
            }}
            onEditComplete={() => "accept"} />
        </EditProvider>
      </PreviewBoundary>
    </div>
  </div>
}

/**
 * 按文件类型显示只读预览内容。
 * @param props 已读取的文件、显示名称、路径及高亮主题。
 * @returns 文件正文或无法预览的详情。
 */
function PreviewContent({ file, name, path, theme, location }: {
  file: FileExplorerFile; name: string; path: string; theme: "light" | "dark"; location?: { line: number }
}) {
  switch (file.kind) {
    case "unsupported":
      return <Unavailable name={name} path={path} size={file.size} message={
        file.reason === "size" ? "文件超过预览大小上限。" : "此文件类型无法预览。"
      } />
    case "image":
      return <ImagePreview key={path} name={name} path={path} file={file} />
    case "pdf":
      return <PreviewBoundary fallback={<Unavailable name={name} path={path} size={file.size} message="无法加载 PDF 查看器。" />}>
        <Suspense fallback={<p className="file-explorer-message" role="status">正在加载 PDF 查看器…</p>}>
          <PdfPreview name={name} bytes={file.bytes} renderError={(message) =>
            <Unavailable name={name} path={path} size={file.size} message={message} />} />
        </Suspense>
      </PreviewBoundary>
    case "text": {
      const normalizedName = name.toLowerCase()
      if (location) return <LocatedSource name={name} text={file.text} theme={theme} location={location} />
      if (/\.(md|markdown|mdown|mkd)$/.test(normalizedName)) {
        return <div className="file-explorer-markdown"><MarkdownContent text={file.text} /></div>
      }
      const originalLanguage = getFiletypeFromFileName(name)
      const lang = originalLanguage === "text" ? getFiletypeFromFileName(normalizedName) : originalLanguage
      if (lang !== "text" && typeof lang === "string") {
        return <PreviewBoundary fallback={<pre className="file-explorer-text">{file.text}</pre>}>
          <File file={{ name, contents: file.text, lang }} options={{ themeType: theme, disableFileHeader: true }} />
        </PreviewBoundary>
      }
      return <pre className="file-explorer-text">{file.text}</pre>
    }
  }
}

/**
 * 显示文件源码，待代码行渲染后将目标行滚入预览区域。
 * @param props 文件内容、主题及本次点击的行号。
 * @returns 带行号高亮的源码；越界时提示并显示文件。
 */
function LocatedSource({ name, text, theme, location }: {
  name: string; text: string; theme: "light" | "dark"; location: { line: number }
}) {
  const source = useRef<HTMLDivElement>(null)
  const exists = location.line <= text.replace(/\r?\n$/, "").split(/\r?\n/).length
  useEffect(() => {
    if (!exists) return
    const root = source.current?.querySelector("diffs-container")?.shadowRoot
    if (!root) return
    const preview = source.current?.closest(".file-explorer-preview")
    if (!preview) return
    const observer = new MutationObserver(scrollToLine)
    /** 在源代码完成渲染后只滚动一次，避免干扰用户随后手动滚动。 */
    function scrollToLine() {
      const row = root?.querySelector(`[data-line="${location.line}"]`)
      if (!row || !preview) return
      observer.disconnect()
      const top = preview.scrollTop + row.getBoundingClientRect().top - preview.getBoundingClientRect().top
      preview.scrollTop = top - (preview.clientHeight - row.getBoundingClientRect().height) / 2
    }
    observer.observe(root, { childList: true, subtree: true })
    scrollToLine()
    return () => observer.disconnect()
  }, [exists, location, text])

  return <div ref={source}>
    {!exists && <p className="file-explorer-message" role="status">文件没有第 {location.line} 行。</p>}
    <PreviewBoundary fallback={<pre className="file-explorer-text">{text}</pre>}>
      <File file={{ name, contents: text, lang: getFiletypeFromFileName(name.toLowerCase()) }}
        selectedLines={exists ? { start: location.line, end: location.line } : null}
        options={{ themeType: theme, disableFileHeader: true }} />
    </PreviewBoundary>
  </div>
}
