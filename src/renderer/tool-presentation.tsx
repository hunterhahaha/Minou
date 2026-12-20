/** 内置工具的摘要与结果展示，读取既有参数和持久化文本。 */
import { IconChecklist, IconCode, IconEye, IconFilePencil, IconGlobe, IconHelp, IconPlug, IconSearch, IconShieldCheck, IconTool, IconUsers } from "@tabler/icons-react"

/**
 * 读取参数或 JSON 对象中的已知字段；未完成的流式参数没有字段。
 * @param value 模型参数或从结果解析出的值。
 * @returns 可安全查询的记录。
 */
export function toolRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/**
 * 将内置工具映射为执行过程里的动作、对象和图标。
 * @param name 模型使用的工具名。
 * @param fields 已接收的参数。
 * @param completed 工具是否返回成功结果。
 * @param remote 已记录的 MCP 服务与原始名称。
 * @returns 摘要字段；未识别工具沿用原名。
 */
export function describeStructuredTool(name: string, fields: Record<string, unknown>, completed: boolean, remote?: string) {
  const path = typeof fields.path === "string" ? fields.path : ""
  const filename = path.split(/[/\\]/).filter(Boolean).at(-1) ?? path
  const pattern = typeof fields.pattern === "string" ? fields.pattern : ""
  const query = typeof fields.query === "string" ? fields.query : ""
  const label = typeof fields.name === "string" ? fields.name : ""
  const title = typeof fields.title === "string" ? fields.title : ""
  const task = typeof fields.taskId === "number" ? "#" + fields.taskId : ""
  const identifiers = Array.isArray(fields.ids) ? fields.ids : [fields.ids]
  const ids = identifiers.filter((id) => typeof id === "number").map((id) => "#" + id).join("、")
  switch (name) {
    case "read": {
      const first = typeof fields.offset === "number" ? fields.offset : 1
      const range = typeof fields.limit === "number" ? " · 第 " + first + "–" + (first + fields.limit - 1) + " 行"
        : typeof fields.offset === "number" ? " · 第 " + first + " 行起" : ""
      return { action: completed ? "读取了" : "读取", target: filename + range, title: path, quiet: true, count: "读取文件", Icon: IconEye }
    }
    case "glob":
    case "grep": return {
      action: name === "glob" ? completed ? "查找了" : "查找" : completed ? "搜索了" : "搜索",
      target: pattern, title: path ? pattern + " · " + path : pattern, quiet: true,
      count: name === "glob" ? "查找文件" : "搜索内容", Icon: IconSearch,
    }
    case "write":
    case "edit": return {
      action: name === "write" ? completed ? "写入了" : "写入" : completed ? "编辑了" : "编辑",
      target: filename, title: path, count: name === "write" ? "写入文件" : "编辑文件", Icon: IconFilePencil,
    }
    case "web_search": return { action: "搜索网页", target: query, title: query, count: "网页搜索", Icon: IconGlobe }
    case "web_fetch": {
      const url = typeof fields.url === "string" ? fields.url : ""
      return { action: "读取网页", target: url, title: url, count: "读取网页", Icon: IconGlobe }
    }
    case "skill_load": return { action: completed ? "加载了技能" : "加载技能", target: label, title: label, count: "加载技能", Icon: IconCode }
    case "mcp_list_tools": return { action: "查看 MCP 工具", target: "", count: "查看 MCP 工具", Icon: IconPlug }
    case "mcp_load_tools": {
      const names = Array.isArray(fields.names) ? fields.names.filter((value) => typeof value === "string").join("、") : ""
      return { action: "加载 MCP 工具", target: names, title: names, count: "加载 MCP 工具", Icon: IconPlug }
    }
    case "tool_search": return { action: "查找 MCP 工具", target: query, title: query, count: "查找 MCP 工具", Icon: IconSearch }
    case "request_permissions": {
      const paths = toolRecord(fields.path)
      const requests = [Array.isArray(paths.read) && paths.read.length ? "文件读取" : "",
        Array.isArray(paths.write) && paths.write.length ? "文件写入" : "", fields.network === true ? "网络访问" : ""]
      return { action: "申请权限", target: requests.filter(Boolean).join("、"), count: "申请权限", Icon: IconShieldCheck }
    }
    case "update_plan": return { action: completed ? "更新了计划" : "更新计划", target: "", count: "更新计划", Icon: IconChecklist }
    case "ask_user": {
      const question = typeof fields.question === "string" ? fields.question : ""
      return { action: "向你提问", target: question, title: question, count: "提问", Icon: IconHelp }
    }
    case "issue_list": {
      const filters = [fields.type === "task" ? "任务" : fields.type === "notification" ? "通知" : "任务与通知",
        ...[fields.status, fields.publisher, fields.related].filter((value) => typeof value === "string" && value)]
      return { action: "查看", target: filters.join(" · "), count: "查看任务与通知", Icon: IconChecklist }
    }
    case "issue_read": return { action: "读取任务或通知", target: ids, title: ids, count: "读取任务或通知", Icon: IconChecklist }
    case "issue_create": {
      const action = fields.type === "task" ? "创建任务" : fields.type === "notification" ? "发布通知"
        : fields.type === "submission" ? "提交任务" : fields.type === "acceptance" ? "验收提交" : fields.type === "rejection" ? "退回提交" : "创建事项"
      return { action, target: [task, title].filter(Boolean).join(" · "), title, count: action, Icon: IconChecklist }
    }
    case "issue_update_task":
    case "issue_manage_task": {
      const reassign = fields.action === "reassign"
      const target = reassign ? [task, typeof fields.assignee === "string" ? fields.assignee : "取消指派"].filter(Boolean).join(" → ")
        : [task, fields.status === "todo" ? "待处理" : fields.status === "in_progress" ? "进行中" : fields.status === "closed" ? "已关闭" : ""].filter(Boolean).join(" · ")
      return { action: reassign ? "调整任务指派" : "更新任务状态", target, count: "更新团队任务", Icon: IconChecklist }
    }
    case "team_member_list": return { action: "查看团队成员", target: "", count: "查看团队成员", Icon: IconUsers }
    case "team_member_manage": {
      const action = fields.action === "close" ? "关闭成员" : "创建成员"
      return { action, target: label, title: label, count: action, Icon: IconUsers }
    }
    default: return { action: remote ? "调用 MCP 工具" : "工具", target: remote ?? (name || "准备调用…"), title: remote ?? name, count: "工具调用", Icon: remote ? IconPlug : IconTool }
  }
}

/**
 * 识别已持久化的 HTTP(S) 地址，供 Renderer 的网页入口使用。
 * @param value 工具参数或搜索结果中的地址。
 * @returns 支持的网页地址。
 */
function webAddress(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  try {
    const url = new URL(value)
    if (url.protocol === "http:" || url.protocol === "https:") return url.href
  } catch { /* 非网页文本沿用纯文本。 */ }
  return undefined
}

/**
 * 按现有结果文本格式展示列表、链接和结构化状态；保留无法识别的原文。
 * @param props 工具名、参数、已保存的结果与内置浏览器回调。
 * @returns 对应的结果正文。
 */
export function StructuredToolResult({ name, fields, text, loadedTools, onOpenWeb }: {
  name: string
  fields: Record<string, unknown>
  text: string
  loadedTools?: readonly string[]
  onOpenWeb(url: string): void
}) {
  const raw = <pre className="process-content tool-result-content"><code className="language-text">{text}</code></pre>
  if (name === "web_fetch") {
    const url = webAddress(fields.url)
    return <>{url && <button className="tool-result-link" type="button" title={url} onClick={() => onOpenWeb(url)}>打开来源网页</button>}{raw}</>
  }
  if (name === "skill_load") {
    const match = /^Skill: ([^\r\n]+)\r?\nScope: ([^\r\n]+)\r?\n\r?\n([\s\S]*)$/.exec(text)
    if (match) return <>
      <p className="tool-result-note">作用域 · {match[2]}</p>
      <pre className="process-content tool-result-content"><code className="language-text">{match[3]}</code></pre>
    </>
  }
  if (name === "web_search") {
    const matches = [...text.matchAll(/^\d+\. ([^\r\n]+)\r?\n(https?:\/\/[^\r\n]+)\r?$/gim)]
    if (!matches.length || matches[0].index !== 0 || matches.some((match) => !webAddress(match[2]))) return raw
    return <ol className="tool-result-list">{matches.map((match, index) => {
      const url = webAddress(match[2])!
      const excerpt = text.slice(match.index + match[0].length, matches[index + 1]?.index ?? text.length).trim()
      return <li key={match.index}><button className="tool-result-link" type="button" title={url} onClick={() => onOpenWeb(url)}>{match[1]}</button>
        <small>{url}</small>{excerpt && <div>{excerpt}</div>}</li>
    })}</ol>
  }
  if (name === "glob" && text !== "No files found.") {
    const paths = text.split("\n")
    if (paths.every((path) => /^(?:[A-Za-z]:[/\\]|[/\\]|\[Results truncated\.)/.test(path))) {
      return <ul className="tool-result-list">{paths.map((path, index) => <li key={index}><code>{path}</code></li>)}</ul>
    }
  }
  if (name === "grep") {
    const notice = "\n[Results truncated. Narrow the path or pattern.]"
    const truncated = text.endsWith(notice)
    const blocks = (truncated ? text.slice(0, -notice.length) : text).split("\n\n").map((block) => block.split("\n"))
    if (blocks.every(([path, ...lines]) => path && lines.length && lines.every((line) => /^(?:> |  )\d+ \| /.test(line)))) {
      const paths = new Map<string, string[]>()
      for (const [path, ...lines] of blocks) paths.set(path, [...(paths.get(path) ?? []), ...lines])
      return <ul className="tool-result-list">{[...paths].map(([path, lines]) => <li key={path}><code>{path}</code><pre className="process-content">{lines.join("\n")}</pre></li>)}
        {truncated && <li>结果已截断，请缩小搜索范围。</li>}</ul>
    }
  }
  if (name === "mcp_list_tools" && text !== "No MCP tools found.") {
    const entries = text.split("\n\n").map((entry) => /^([^\r\n]+)\r?\nServer ID: ([^\r\n]+)$/.exec(entry))
    if (entries.every((entry) => entry !== null)) return <ul className="tool-result-list">{entries.map((entry, index) => <li key={index}>{entry[2]} · {entry[1]}</li>)}</ul>
  }
  if (name === "mcp_load_tools" || name === "tool_search") return <>
    {loadedTools?.length ? <ul className="tool-result-list">{loadedTools.map((entry, index) => <li key={index}>{entry}</li>)}</ul> : null}{raw}
  </>
  if (name === "update_plan") return <p className="tool-result-note">{Array.isArray(fields.plan) && fields.plan.length === 0 ? "已清空计划" : "已更新任务计划"}</p>
  if (name === "request_permissions" || name === "ask_user" || name.startsWith("issue_") || name.startsWith("team_member_")) {
    let result: Record<string, unknown>
    try { result = toolRecord(JSON.parse(text)) } catch { return raw }
    if (name === "request_permissions" && typeof result.approved === "number" && typeof result.rejected === "number")
      return <p className="tool-result-note">已批准 {result.approved} 项 · 未批准 {result.rejected} 项</p>
    if (name === "ask_user") {
      if (result.status === "cancelled") return <p className="tool-result-note">提问已取消</p>
      if (result.status === "answered") return <div className="tool-result-note">
        {Array.isArray(result.selected) && result.selected.filter((value) => typeof value === "string").join("、")}
        {typeof result.customInput === "string" && result.customInput && <p>{result.customInput}</p>}
      </div>
    }
    const records = result.issues ?? result.details ?? result.members
    if (Array.isArray(records)) return records.length === 0 ? <p className="tool-result-note">没有匹配记录</p> : <ul className="tool-result-list">
      {records.map((value, index) => {
        const record = toolRecord(value)
        const issue = toolRecord(record.issue ?? record)
        const heading = [typeof issue.id === "number" ? "#" + issue.id : typeof record.id === "number" ? "#" + record.id : "",
          typeof issue.title === "string" ? issue.title : typeof issue.name === "string" ? issue.name : ""].filter(Boolean).join(" ")
        const detail = [issue.status, issue.assignee, issue.preview ?? issue.content ?? issue.description, record.error].filter((part) => typeof part === "string" && part)
        return <li key={index}><strong>{heading}</strong>{detail.length > 0 && <div>{detail.join(" · ")}</div>}</li>
      })}
    </ul>
    if (typeof result.id === "number" || typeof result.name === "string") return <p className="tool-result-note">
      {typeof result.id === "number" ? "#" + result.id : result.name as string}
      {typeof result.status === "string" && " · " + result.status}
    </p>
  }
  return raw
}
