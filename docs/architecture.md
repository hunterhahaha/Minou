# Minou 架构与执行流程

本文记录 2026-10-30 当前实现。项目能力总览见 [项目概览](project-overview.md)，持久化格式见 [配置与持久化](configuration-and-storage.md)。每节列出的源码是核对行为的入口；不以旧注释中的阶段、章节号推断功能状态。

## 进程和模块边界

```mermaid
flowchart LR
  UI[React Renderer] --> Bridge[preload / contextBridge]
  Bridge --> IPC[Electron 主进程 IPC]
  IPC --> Session[SessionRuntime]
  Session --> Global[SessionRuntimeGlobal]
  Global --> TurnModel[Turn 模型装配]
  CLI[独立 Node CLI] --> TurnModel
  TurnModel --> Router[Adapter 路由器]
  TurnModel --> ModelStream[共享模型 stream]
  Session --> Loop[runAgentLoop]
  CLI --> Loop
  Loop --> ModelStream
  Loop --> Scheduler[ToolScheduler]
  Scheduler --> Executor[ToolExecutor]
  Session --> Store[Event Log / SessionState]
```

Renderer 负责页面、路由与展示缓存，不直接打开数据库、读取本机凭据文件或执行本机工具。preload 的 `window.minou` 提供对话、项目、模型、搜索配置、MCP 和 Skill 接口，`window.minouWindow` 提供窗口控制。搜索设置仅在编辑指定配置时通过专用 IPC 读取含凭据的完整请求，列表只保存摘要。主进程负责校验 IPC、持有活动实例、运行任务并推送已提交状态。

| 位置 | 实际职责 |
| --- | --- |
| `src/main/` | Electron 启动、窗口、配置和数据库、Project Context、IPC、进程级能力装配 |
| `src/preload/` | contextBridge、固定 IPC channel、参数和返回值契约 |
| `src/renderer/` | React 工作区、对话、设置、流式展示及缓存投影 |
| `src/cli/` | Headless 请求校验、独立装配、公开协议与结果文件 |
| `runtime/agent/` | Session 生命周期、Turn 队列、上下文组织与 Step 循环 |
| `runtime/model/` | 统一模型类型、Adapter 路由、流执行、三种协议转换、推理字段与 Usage |
| `runtime/session/` | 持久化事件、Meta、派生状态恢复、文件变化记录 |
| `runtime/context/` | Summary 请求与压缩阈值计算 |
| `runtime/tools/` | 注册、执行、结果整理、调度、权限和各类模型工具 |
| `runtime/mcp/`、`runtime/skill/`、`runtime/memory/` | 外部能力目录、技能来源与项目记忆本体 |
| `runtime/network/`、`runtime/error/`、`runtime/credential/` | HTTP Dispatcher 与重试、错误归一化、凭据契约 |

`runtime/project/` 当前只有占位，不承担实际 Project 管理；代码集中在 [project-ipc.ts](../src/main/project-ipc.ts)、[workspace-store.ts](../src/main/workspace-store.ts) 与 [project-context.ts](../src/main/project-context.ts)。

## 桌面启动

[electron-main.ts](../src/main/electron-main.ts) 依次初始化配置快照、网络 Dispatcher、ToolRegistry / RenderRegistry，探测并试启动预期的 MXC 后端，再注册文件和记忆工具并创建 `SessionRuntimeGlobal`。该对象持有共享 SkillManager、MCPManager、[ShellRouter](../runtime/tools/src/shell/router.ts) 和统一工具执行入口。普通进程与 PTY 共用 32 个名额，已关闭但还有未读内容的记录也占用名额。管理器串行分配四位编号并按最后调用顺序淘汰，后台输出不刷新顺序。

入口在读取配置前获取单实例锁，重复启动时由主实例显示并聚焦窗口。入口登记窗口 IPC，再调用 [startElectronApp](../src/main/index.ts) 注册对话、项目、供应商、MCP、Skill 等 IPC 并按配置连接 MCP。单个 MCP 服务初始化失败会记录错误，其余启动流程继续。Electron ready 后创建原生托盘与首个窗口。

[electron-windows.ts](../src/main/electron-windows.ts) 持有主窗口并加载编译 preload 和 Vite 页面。开发时由 `MINOU_RENDERER_URL` 改为加载 Vite 地址。窗口无系统边框，自绘关闭按钮通过 [window-ipc.ts](../src/main/window-ipc.ts) 发起原生窗口关闭请求。最小化、最大化和状态同步也使用窗口 IPC。

[electron-tray.ts](../src/main/electron-tray.ts) 持有原生托盘并处理窗口关闭。默认在 Windows、macOS 隐藏窗口，Linux 或托盘初始化失败时最小化。托盘点击切换窗口状态，「显示 Minou」、macOS Dock 激活和第二实例请求恢复同一窗口，窗口已销毁时由窗口管理器重建。设置选择「退出 Minou」时，关闭按钮与托盘退出走同一个应用退出流程。退出期间禁止恢复窗口，等待桌面设置写入和 Shell、PTY、MCP 清理完成，最终在 `will-quit` 释放托盘。Windows 系统会话结束时由窗口事件触发尽力清理。

桌面入口通过 `createTrustedIpcMain` 注册管理接口。每次调用都要求发送者是存活主窗口的主 frame，且 frame 和 WebContents 的当前地址均匹配入口文档，允许 hash 路由。主窗口拒绝导航到其他文档和外部重定向，并将直接打开的 HTTP(S) 外链和弹窗交给系统浏览器。会话更新仅广播给仍在入口文档的主窗口。内置浏览器继续使用自己的网页视图管理流程。

## 一次桌面对话调用

1. 首页与 [session-page.tsx](../src/renderer/session-page.tsx) 把 [Composer](../src/renderer/composer-input.tsx) 的 Tiptap JSON [序列化](../src/renderer/composer-message.ts) 为一个文本块，经 preload 请求新建或继续会话；运行中发送的消息请求入队。文件节点展开为绝对路径，并附上供展示的 `fileReferences`。
2. [session-ipc.ts](../src/main/session-ipc.ts) 以 Project + Session 联合身份管理活动 Runtime，校验参数并转发命令。
3. [SessionRuntime](../runtime/agent/src/session-runtime.ts) 绑定会话目录、事件日志和 SessionState。新建或继续 Turn 时，先提交 `turn/start` 与 `user/message`；提交失败不启动模型循环。
4. Turn 真正开始时读取所选模型和推理等级，通过 `SessionRuntimeGlobal.createTurnModelAdapter()` 从同一 Provider 数据库快照取得 Provider 名称、模型规格、协议配置和凭据。模型支持思考时校验所选等级。路由器随后选定转换器，工厂把它与本轮 SDK Client 绑定到共享流入口，后续 Step 复用此入口。
5. Runtime 组织工作区说明、AGENTS.md / Skill 基线和基础工具，再调用 `runAgentLoop()`。
6. Loop 将 Step、完整内容块和完整消息提交到 Event Log，并通过 SessionRuntime 在内存中发布块开始与增量；若产生工具调用，就运行工具小轮并把 ToolResult 回填上下文，然后进入下一 Step。
7. Runtime 负责 Turn 完成、失败、停止、文件变化与派生状态同步，再消费 FIFO 队列。Queue 仅保存消息内容，不提前冻结后续 Turn 的模型。
8. 主进程按 Project + Session 独立缓冲块开始和增量，首个待发片段开启一次 50 ms 定时。定时到期发送片段数组，期间收到已提交事件、控制状态或错误时立即连同待发片段一起发送。Renderer 的 [session-state.ts](../src/renderer/session-state.ts) 每包合并一次，按持久化序号合并历史，并用 Step 内的 `streamSeq` 和最近一次已提交的 `afterSeq` 插入流片段。活动会话查询返回当前 Step 的内存片段，Step 结束后释放。

Composer 的 `@` 查询调用 [文件查看器 IPC](../src/main/file-explorer-ipc.ts)，用现有 ripgrep 枚举能力搜索当前项目的关联目录。会话 IPC 在接收结构化引用时校验目录关联、真实文件与正文位置。队列与 `user/message` 事件携带引用，模型历史只读取 `content`。历史和 Composer 的文件标签共用内置浏览器标签管理器及只读预览，打开时再次检查目录授权和目标文件。

模型配置的必填 `supportsReasoning` 从 Provider 数据库快照传入 Adapter。三个协议共用的推理请求片段仅在该字段为 true 时校验等级并拼装字段；普通请求和上下文压缩遵循相同规则。false 时忽略会话中保留的等级，不改变 ModelRef 或 Meta 的结构。CLI 将本次 `--supportreason` 的值传给 Adapter 工厂，默认开启，推理字段路径与可选等级仍来自模型配置。

桌面新对话提交首条消息后，SessionRuntime 用本轮 Adapter 发起独立的标题请求，主回复与队列可同时执行。标题请求只携带首条消息和命名提示词，优先使用该模型支持的关闭或最低思考档位。活动期停止会放弃命名，60 秒超时则使用消息前 30 个字符。主进程仅在 Meta 名称仍为「新对话」时原子写入，再同步工作区索引并推送会话摘要。

桌面与 CLI 共用 [Turn 模型工厂](../src/main/model-adapters.ts)。[路由器](../runtime/model/src/gateway/adapter-router.ts) 优先匹配忽略大小写及首尾空白的 Provider 名称或别名。名称命中但不支持所选协议时结束装配并报错。名称未命中时按 API 模型名与协议匹配，模型名支持精确名称和大小写敏感的末尾 `*` 前缀规则。多个转换器同时命中时报告冲突。生产表按 `DeepSeek` 名称或 `deepseek-*` 与对应协议的组合选择 DeepSeek 转换器，按 `Anthropic` 名称或 `claude-*` 与 `anthropic_messages` 的组合选择 Anthropic 转换器。OpenAI 转换器支持 `responses` 和 `chat_completions`，按 `OpenAI` 名称或 `gpt*`、`GPT*` 与所选协议的组合匹配。OpenRouter 的 `chat_completions` 转换器通过 `OpenRouter` 和 `Open Router` 两种名称匹配。未匹配到专用条目时按协议选择通用条目。SDK Client 在 Turn 装配时创建，Provider 凭据留在宿主和 SDK。

## 桌面 Team Mode

聊天页头的「团队模式」通过 preload 的 `startTeamSession` 提交首条消息。主进程先在运行期数据库保存 Router 与 Workspace 身份，再追加并同步首轮 JSONL 批次，返回会话、Turn 和 Workspace ID。历史查询的 `kind` 与首个实时事件携带的 `sessionKind` 都来自主进程识别的会话角色，Renderer 据此选中对应模式。普通聊天与 Router 共用 `SessionPage`、原会话路由、侧栏及搜索。列表索引从分组直接子目录的日志首尾记录核对，成员日志与派生文件放在所属 Router 的成员目录。

Router 页头的「团队成员」通过可信会话 IPC 查询所属 Workspace 内的名称、描述和调度状态。选中成员可打开只读历史。工作台先订阅再读历史，按序号合并查询期间到达的事件。主进程按项目、成员及窗口维护订阅，取消订阅、主文档重载、渲染进程退出或窗口销毁时解除。

Router 使用 `team_member_manage` 的 `create` 和 `close` 创建或关闭成员，用 `issue_create` 发布任务或通知。成员通过 `issue_update_task` 开始或认领任务，通过 `issue_create` 交付。任务发布者使用 `issue_create` 验收当前提交，Router 可以使用 `issue_manage_task` 按状态规则改派或关闭任务。两个角色可用 `issue_list` 浏览公开摘要，用 `issue_read` 读取有权限的详情。存储事务按持久 Workspace 和会话身份判断归属及权限，交付和验收正文的访问者来自记录写入时的作者和接收人。详细状态及投递规则见 [Team Issue 协作开发设计](team-issue-design.md)。

Router 的系统提示词要求划分写入范围，派发后依靠通知跟进。成员的持久 `identityPrompt` 追加至成员基础提示词。需要决策时使用定向通知，成员开始任务前须取得处理资格。Router 使用现有 `shell` 检查结果，执行权限继续由会话沙箱及审批判断。

成员标签与普通聊天共用对话记录组件，缓存和更新通道独立。切走或收起浏览器时卸载成员记录组件，后台增量只进入成员缓存，也不触发侧栏摘要查询。关闭标签后保留已读取的工作台内存缓存，重开时重新订阅并查询历史以补齐缺口。

主进程消费普通会话和 Router 已提交的 `user/message` 或 `turn/end` 时，核对该分组的工作区会话索引。成员的这两类事件通过独立成员更新通道发送。Team 会话活动结束时，主进程结算调度状态并在回到空闲时检查未读。

[TeamMode](../src/main/team-mode.ts) 在 Issue 事务提交后尝试立即唤醒定向接收人，非定向未读由转为空闲或定时检查处理。会话 IPC 和持久状态校验共同防止重复启动。空闲唤醒将 Turn 和首批通知追加并同步到日志，然后按投递 ID 确认未读。忙中会话在正常 Step 前按每步至多 10 条注入，首批计入首步限额。Issue 通知通过 `origin: "team_issue"` 与成对的 `issueIds`、`deliveryIds` 持久化到 `user/message`。若确认未读前发生中断，恢复根据历史投递 ID 清理残留。模型历史带有宿主协作消息标识。轮询间隔保存后应用于空闲 Router 和成员。

Issue 写工具和 `team_member_manage` 先在 `session-runtime.sqlite` 提交业务变更，再写入并发布 `tool/result`。定向唤醒与关闭成员后的运行时清理依据已提交的业务变更。若结果缺失，恢复提示副作用可能已提交，并且只补写结果与轮次收尾事件。

启动先将持久忙中的 Router 和成员标记为异常中断，再恢复调度。所属 Router 页面可以恢复单个成员，真实发送会在首个 Step 前并行尝试恢复同 Workspace 的中断成员。两个入口共享每会话修复，单次等待上限为 5 秒，失败和超时保留中断，晚到结果无法重启会话。中断的 Router 在用户从该页面发送消息时修复自身。

成员继承创建时 Router 的沙箱，触发审批后由本轮模型审核，仅明确批准的低风险结果允许继续。成员消息和 Router 收到的协作通知在审核材料中标为 `team_context`。Router 和普通会话按各自权限设置处理审批。

## Step、协议与 Usage

```mermaid
flowchart LR
  Runtime["Runtime 发起统一请求"] --> Stream["共享 stream()"]
  Stream --> BuildRequest["已选 Adapter 的 buildRequest()"]
  BuildRequest --> SDK["按协议调用 SDK 流入口"]
  SDK --> MapResponseStream["已选 Adapter 的 mapResponseStream()"]
  MapResponseStream --> Events["Runtime 消费统一流事件"]
```

共享 `stream()` 在每次逻辑请求开始时构造协议请求，并通过同一重试逻辑执行协议请求。每次网络尝试分别转换响应流，使用独立的分片状态。原生历史的启用条件由各 Adapter 根据模型、Provider 名称和请求上下文判断。SDK 自身重试保持关闭。

[loop.ts](../runtime/agent/src/loop.ts) 处理 `step/start`、模型块事件、`assistant/message`、`tool/result`、`step/end`，Turn 首尾由宿主负责。模型响应结束时，完整的 thinking、text 和 tool_call 块与消息元数据一并提交。内容只保存在 `assistant/block_end.block`，模型历史在 `assistant/message` 的序号处按同一 Turn 和 Step 的块索引组装消息。工具结果通过 `toolCallId` 和对应块事件的 `toolCallEventId` 关联。

模型类型见 [types.ts](../runtime/model/src/types.ts)，Adapter 将各协议转成同一事件与内容结构。Usage 的 `inputTokens` 排除缓存读取与缓存写入，`reasoningTokens` 是 `outputTokens` 的一部分。总量按 `inputTokens + outputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)` 校验。厂商总量缺失时填入分项和，上报值与分项和不同时省略 `totalTokens`。缓存字段缺失仍保持缺失。具体映射见 [usage.ts](../runtime/model/src/usage.ts)。

AgentLoop 在带用量的 `assistant/message` 中携带该请求 Adapter 的 `contextWindow`。Session 从这些事件累计 `inputTokens`、缓存读取 `cacheHitTokens` 和缓存写入 `cacheMissTokens`，命中率是缓存读取量除以三个累计输入桶的总和。Session 的 `totalTokens` 累加各事件中存在的 `Usage.totalTokens`。最近一次上下文占用取该次请求的输入与输出分项和，占用率用该占用除以同一请求的模型上限。Renderer 从会话事件按相同口径展示上下文占用和缓存命中率。

[通用 Chat Completions Adapter](../runtime/model/src/gateway/openai-chat-completions-adapter.ts) 按分片依次从非空的 `reasoning_content`、`reasoning` 和 `reasoning_details` 的文本或摘要提取可读思考。通用请求将同一 assistant 消息的 thinking 块按顺序拼接到 `reasoning_content`。字段依据见 [Z.AI 深度思考](https://docs.z.ai/guides/capabilities/thinking) 和 [MiniMax OpenAI SDK](https://platform.minimax.io/docs/api-reference/text-openai-api)。

[OpenRouter Adapter](../runtime/model/src/gateway/openrouter-adapter.ts) 为每段连续思考选择首个有效文本的来源，同一分片同时提供两种文本时优先使用 `reasoning_details[].text`。段内从同一来源推送前端增量并累积 thinking 文本。转换器独立组装两种原生推理字段，在流结束时把完整 JSON 附到最后一个 thinking 块，以 `OpenRouter` 和 `chat_completions` 标记来源。历史请求按该固定来源读取并直接回传 JSON 中的推理字段，缺少匹配回放的 thinking 文本会被跳过。请求使用模型配置的 `max_completion_tokens` 和推理档位。 [OpenRouter Chat Completions 转换](../runtime/model/src/gateway/openrouter/openai-chat-completions-adapter.ts) · [OpenRouter Reasoning Tokens](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens)

[OpenAI Adapter](../runtime/model/src/gateway/openai-adapter.ts) 的 Responses 请求设置 `store: false`，只从 `response.output_item.done` 将含密文的完整 reasoning item 保存为 `OpenAI` / `responses` 回放。每个 item 对应独立 thinking 块，无可读文本时块文本为空。下一次请求在历史块的原位置回传符合固定来源的 item。Chat Completions 使用官方消息和工具格式，两种协议均发送模型配置的输出上限。 [OpenAI 推理回放指南](https://developers.openai.com/api/docs/guides/reasoning#keeping-reasoning-items-in-context) · [Responses 流式事件](https://developers.openai.com/api/reference/resources/responses/streaming-events#response.output_item.added)

[Xai Adapter](../runtime/model/src/gateway/xai-adapter.ts) 的 Responses 请求使用客户端历史和 `max_output_tokens`。转换器按原生 `output_index` 排列块，从 `response.output_item.done` 保存带密文的完整 reasoning item，缺少密文时可从终态的 `response.output` 补取。回放固定使用 `Xai` / `responses`，下一轮按历史块的位置回传原生项。请求省略密文 `include` 参数。Chat Completions 使用 `max_tokens`，将 `reasoning_content` 转为可读 thinking，并在 Usage 中将单列的推理消耗计入输出。 [xAI 流式事件](https://docs.x.ai/developers/model-capabilities/text/streaming) · [xAI 推理回放](https://docs.x.ai/developers/model-capabilities/text/reasoning#encrypted-reasoning-content) · [xAI Chat Completions](https://docs.x.ai/developers/rest-api-reference/inference/chat-completions)

[DeepSeek Adapter](../runtime/model/src/gateway/deepseek-adapter.ts) 将三种协议的请求构造和流解析实现在 [DeepSeek 目录](../runtime/model/src/gateway/deepseek/) 内，共享网关负责 SDK 传输。各协议下发模型输出上限，并在思考能力关闭或选中 `none` 时显式关闭思考。Chat Completions 在携带工具定义时把历史 thinking 拼入 `reasoning_content`，Responses 用明文 `reasoning` 输入项回放，Anthropic Messages 用已有 `replay` 字段保存同来源的完整内容块和签名，工具定义放在请求顶层。独立摘要省略这些回放。 [思考模式](https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/) · [Responses](https://api-docs.deepseek.com/zh-cn/guides/responses_api/) · [Anthropic Messages](https://api-docs.deepseek.com/zh-cn/guides/anthropic_api/)

网络层由 [retry.ts](../runtime/network/src/retry.ts) 控制重试，当前最大尝试次数为 3。可重试错误在尚无有效输出时重试；已产生有效流事件后失败，交由当前请求错误流程处理。取消不自动重试。

## 工具执行与权限

[tool-registry.ts](../runtime/tools/src/tool-registry.ts) 登记定义与业务执行函数，RenderRegistry 登记结果整理器。[tool-executor.ts](../runtime/tools/src/tool-executor.ts) 统一查表、检查业务参数、执行并整理 ToolResult；普通工具错误以结果返回模型，结果整理器失败时使用公共错误回退。

[tool-scheduler.ts](../runtime/tools/src/tool-scheduler.ts) 按模型调用顺序切轮。连续共享只读调用同轮并发，独占调用各自成轮；上一轮结束后才启动下一轮，同轮谁先完成谁先交出结果。共享名单为 `glob`、`grep`、`read`、`skill_load`、`web_search`、`web_fetch`；未在名单中的工具，包括动态 MCP 工具，默认独占。

`web_search` 在桌面与 CLI 入口成对登记工具和后端 render，不修改 SessionRuntimeGlobal。启动流程初始化用户 `.minou/web-search.sqlite`；执行时从中读取当前唯一启用项，对保存的完整请求字符串替换 `${query}`，再解析 JSON、分离 `url` 并向 fetch 透传其余配置。请求与响应读取共用取消信号和 30 秒超时，不自动重试；停止后返回 `CANCELLED`，超时返回独立搜索错误。此流程不调用模型网络重试器。JMESPath 负责输出 `WebSearchItem[]`，工具保留现有数组检查，并使用宿主注入的 `estimateLocalTokens` 将每条字符串 `snippet` 限制为至多 800 token（含末尾省略号），不拆开代理对、不保存完整摘要，其它字段保持原值，再包装成 `WebSearchResult`；专属 render 输出编号、标题、URL、摘要与可选发布时间，再由现有 Loop 写入事件和回填上下文。未配置、请求与解析错误以普通工具错误返回，不携带请求凭据或原始响应。实现见 [web-search](../runtime/tools/src/web-search/index.ts) 与 [render](../runtime/tools/src/render/web-search.ts)。

`web_fetch` 同样在桌面与 CLI 入口成对登记，不读取搜索服务商配置。模型仅提供 `{ url }`，参数校验要求绝对 HTTP/HTTPS URL。GET 请求显式处理 301/302/303/307/308，最多跟随 5 次重定向，相对 Location 按当前 URL 解析，跳转目标仅允许 HTTP/HTTPS。超过次数返回 `WEB_FETCH_TOO_MANY_REDIRECTS`；无效目标返回 `WEB_FETCH_INVALID_REDIRECT`，缺少 Location 沿用 HTTP 错误。整条跳转链与完整正文读取共用 Stop 信号和 30 秒超时，不自动重试；按解压后的响应流逐块累计字节，最多 5,242,880 字节，超过立即取消请求、清空缓冲并返回 `WEB_FETCH_TOO_LARGE`，不返回部分正文。未压缩响应的 Content-Length 可提前拒绝，但不替代流式计数。HTML/XHTML 由 Turndown 默认规则转换为 Markdown，并移除 script/style；text/plain 与 text/markdown 原样返回，缺少 Content-Type 时尝试按 HTML 处理，其余类型失败。实现见 [web-fetch](../runtime/tools/src/web-fetch/index.ts) 与 [render](../runtime/tools/src/render/web-fetch.ts)。

抓取业务输入仍为 `WebFetchInput { url: string }`。转换后的最终文本按 UTF-8 字节计算，至多 32,768 字节时返回 `{ text }`，超过时保留不拆分字符的开头，并将完整处理文本独占写入当前 `tool_output/web_fetch_<UUID>.md`。`WebFetchResult` 此时附带 `truncated: true`、`totalBytes` 和 `fullOutputPath`。目录复用 `context.processRuntime.outputDirectory`，不调用进程审批、不改变读取权限；目录无效或写入失败返回 `WEB_FETCH_OUTPUT_WRITE_FAILED`，不交付部分正文或虚假的成功路径。后端 render 在正文末尾追加省略号、截断说明、全文绝对路径及使用 read 的提示（提示另计），再变为现有单文本块 ToolResult，错误复用 AppError。Loop 继续记录 tool/result 并回填模型。Renderer 不新增状态或 IPC：按 turn、step、toolCallId 关联工具卡片，展开后以纯文本代码块显示 Markdown 原文；失败信息与原文共用结果框。Assistant 后续正文仍走 Markdown 展示。30 秒覆盖网络与读取，读取完成后的同步转换不另建执行线程。

桌面内置文件和进程工具使用[会话权限表](../runtime/tools/src/security/permissions.ts)。新会话的工作区目录为只读，未覆盖的路径和进程网络默认拒绝。`READ` 允许读取，`WRITE` 同时允许读取和写入。子路径规则覆盖祖先。切换工作区只读或读写时更新关联目录对应的权限，其余长期授权保留。初始化时仅给当前会话的 tool_output 目录增加 WRITE 规则。

模型在操作因权限不足失败时，或在执行命令前预判现有权限不足时，通过 `request_permissions` 申请长期授权。同一路径需要读写时，只需填写 `path.write`。读取路径、写入路径和网络分别产生审批项。SessionRuntime 复用现有审批事件和浮层，逐项等待决定，批准项立即写入 Session Meta。已拒绝的项由工具结果汇总。同一工具调用可对应多项先后完成的审批。

系统解释器由 [resolveShell](../runtime/tools/src/process/pwsh.ts) 选择。手动指定失效时新建调用报错。自动模式在 Windows 依次选择 pwsh、powershell、cmd，Unix 依次检查 SHELL、登录 Shell 和 /bin/sh。工具描述和系统消息包含解释器信息。

两个工具各自独占一轮。shell 启动普通命令或用 tty=true 创建交互终端并提交首条命令。shell_input 校验项目和会话后按原样发送 chars，空串只读。每次只在累计未读达到 maxBytes、退出收尾完成或 yieldTimeMs 到期时读取一次。停止 Agent 取消等待和该会话尚未投递的后台通知，保留进程。普通进程执行超时、超限终止和宿主销毁独立处理。

桌面普通会话、Router 和成员可以调用 `shell({ command, background: true })`。非交互命令通过原有审批并启动后立即返回四位 sessionId，首次不读输出。退出时 [ShellRouter](../runtime/tools/src/shell/router.ts) 通知原会话，主进程先处理用户队列，空闲时合并仍未领取的状态并启动一轮。已通过 `shell_input` 读完的任务不再唤醒。通知以 `origin: "tool_result"` 写入 user/message，只携带编号和状态，不能提供用户授权。模型用 `shell_input({ sessionId, chars: "" })` 读取输出。归档、运行中断、进程淘汰和应用退出会取消待投递的通知。CLI 和 PTY 不支持后台唤醒。

[输出存储](../runtime/tools/src/process/output-store.ts) 独立解码各来源，按 UTF-8 完整字符推进字节偏移。超过 1 MiB 将全部历史写入临时文件，超过 64 MiB 截断并终止。退出后小输出可多次续读，溢出且仍有剩余时交付 call_创建调用ID.log 的绝对路径和下一字节偏移。进程表不跨重启恢复。

Windows 原生 [Shell 后端](../runtime/tools/src/shell/backend.ts) 使用 [Go runner](../runtime/tools/runner/main_windows.go) 将自身及解释器置于独立的 KILL_ON_JOB_CLOSE Job。普通进程使用空输入，runner 通过输入管道感知宿主退出，关闭时清理 Job 内进程。

Windows 原生 [PTY 后端](../runtime/tools/src/terminal/backend.ts) 使用 node-pty 随附的 ConPTY DLL（`useConptyDll: true`），关闭时跳过控制台进程枚举助手。node-pty 1.1.0 的 DLL 分支依赖关闭后的新输出来释放输出线程，后端在退出事件中显式调用内部连接的 `dispose()`。升级 node-pty 时需复核该接口，并确认真实 PTY 测试能自行退出。node-pty 以 `pty` 模式启动同一个 runner，每个终端持有独立的 Job。解释器直接使用终端输入输出。后端不注入命令完成协议，按真实进程退出事件收尾。MXC 路径由 SDK 管理。Windows MXC 1.1.0 内部也使用 node-pty，输出流结束后显式释放其 ConPTY 工作线程。升级 SDK 或 node-pty 后需要重新验证宿主自行退出。

[MXC 装配](../runtime/tools/src/security/mxc.ts)选择 Windows 11 24H2 及以上的 `processcontainer` 或 Linux 的 `bubblewrap`。应用启动时检查 SDK 支持并创建探测进程，失败进入受阻模式。Windows 若显式拒绝进程工作目录的上级路径，当前调用返回错误，避免解释器 在系统盘根目录启动。普通 Shell、PTY 创建使用 MXC，`temporary` 在启动前逐项批准并合并本次权限，`unrestricted` 展示完整命令并等待人工确认。完全访问 Shell 使用原生执行路径，Windows 完全访问 PTY 使用 node-pty，Linux MXC 完全访问 PTY 授予当前用户主目录读写并开放网络。无法进入指定工作目录时，调用报错。受阻模式下，进程工具要求显式 `unrestricted`，经批准走原生后端；文件工具继续执行会话权限检查和显式完全访问审批，拒绝临时模式。已有 PTY 保持创建时的权限，`shell_input` 按所属会话找到并续写，空输入仍用于读取输出。

当前权限表管理内置文件工具和 MXC 进程。CLI、服务配置、MCP 及独立网络工具各自使用原有宿主边界。

桌面及 CLI 非 full-access 模式的 Bash、PowerShell `shell` 调用在创建进程前检查完整命令。解析区分引号内文本和实际分隔符，按子命令核对命令、参数及路径。每个子命令和组合结构都符合放行条件时才免审批。一处无法确认就提交完整原文等待审批，桌面会话为「完全访问」时也适用这一检查。CLI 的 full-access 直接通过原生后端执行 Shell 命令和创建 PTY。批准后仍按该次调用的权限启动。桌面临时权限继续逐项处理，显式完全访问的审批同时覆盖完整命令。

静态放行只接受已定义字面参数和授权内的普通文件或目录。识别的管道、输出重定向和有限写操作需要实际生效的沙箱权限。无法确定效果的动态结构、本地脚本和项目任务交给审批。免审批执行使用有限的启动环境。创建 PTY 需要审批，已有终端的 `shell_input` 继续按会话归属原样续写。

桌面的 `window.minou` 经可信 IPC 读取和保存 MXC 环境设置。`SessionRuntimeGlobal` 在 V2 配置文件写入成功后更新生效快照，Shell 和 PTY 在构造新 MXC 请求时读取它。默认模式省略 `ContainerRequest.environment`，使用 SDK 后端默认环境，Windows 上为用户环境块。继承模式复制启动时的宿主进程环境，完成平台和终端设置后，按完整变量名忽略大小写排除内置及用户追加项，再交给 SDK，关闭默认环境合并。内置项为 `NODE_REPL_AUTH_TOKEN`、`CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN`、`CODEX_GUARDIAN_DECISIONS_API_KEY`、`OPENAI_IDENTITY_TOKEN_FILE`、`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`GITHUB_TOKEN` 和 `GH_TOKEN`。已启动的 PTY 继续使用创建时的环境。

桌面「自动审核」沿用工作区读写的权限边界。路径及网络的显式申请进入审批时，[SessionRuntime](../runtime/agent/src/session-runtime.ts) 按原顺序分流到[独立模型审核](../runtime/agent/src/tool-approval.ts)。桌面和 CLI 共用审核请求组装，复用本轮 Adapter、模型和标题请求的低思考档位选择，不提供可调用工具。审核器从当前 Step 开始之前已提交的有序事件中取最近三条用户消息与最近五次工具调用，按事件顺序分别发送为带来源标记的用户消息。历史工具调用只发送调用数据，ask_user 例外，它将已提交的对应工具结果附在同一条消息中。末条消息提供工作区绝对路径、待审工具名、完整的已校验参数与触发审批的原因。桌面逐项审核时也传当前权限项及其范围。普通审核提示词要求结合当前用户请求和审核上下文中仍适用的历史用户指令判断授权。Team 成员的提示词依据协作任务范围和现有权限审核低风险操作。仅由协作通知触发的 Router 审核仍在发出模型请求前拒绝。高风险必须拒绝。无效输出最多重试两次，模型请求失败或从取得审批槽位起 30 秒内无有效决定时拒绝，用户停止则取消。自动审核不发布人工审批事件，仍由 Loop 写入工具结果。显式 `unrestricted` 走人工审批；成员的只读记录无审批入口，因此该模式对成员返回拒绝。

`read` 每行最多返回 2,000 个 UTF-16 单元，续读边界保留 Unicode 代理对。遇到超长行时结束当前页，并给出同一行的 `nextOffset` 和 `nextColumn`。模型可按提示传入 `offset` 和 `column` 继续读取。`column` 从 1 开始，仅作用于起始行，越过行尾或落在代理对内部会报错。因行数或 50 KiB 文本预算停止时，可从下一条未读取行继续。

## 固定上下文、外部能力与恢复

- [project-context.ts](../src/main/project-context.ts) 从数据库读取 Project，选择首个关联目录作为 cwd；没有关联目录时使用内置 workspace。当前 cwd 下的 AGENTS.md、项目 `sessions/<group>/memory/MEMORY.md` 和启用 Skill 组成基线，`<workspace_info>` 附带 `memoryDirectory`；允许根包括内置 workspace 与关联目录（记忆目录单独由 `FileToolRuntimeContext.memory` 授权，不并入 Shell 允许根）。
- Skill 启用项按名称合并，Project 同名来源覆盖 Global，禁用的 Project 项也可屏蔽 Global；描述进入上下文，正文通过 `skill_load` 按需读取。来源历史按 scope + path 区分，已有来源的状态变化静默同步。
- MCPManager 共享连接和完整 Catalog，各 Session 单独记录载入身份。`tool_search` 搜索并载入。首次搜索按当前 Catalog 建立索引，目录变化后的下一次搜索重建。预算为模型窗口的 5%，按最近调用记录淘汰；单批自身超预算时仍整批载入。实际载入和淘汰产生有序增量。同一次载入先提交移除、再提交带定义快照的新增，事件提交后同步 Session Meta。再次搜索命中已载入工具时也提交当前定义快照，覆盖后续请求中的旧定义；新载入计数不包含刷新项。模型请求使用历史定义，真正执行仍由当前 Catalog 校验工具和参数。
- 已连接 Server 每 60 秒轮询完整工具目录，也响应目录变更通知，两条入口共用串行刷新和超时控制。等价目录跳过发布，刷新失败保留上次目录，断开或退出时清理定时器。定义标识由描述和递归按对象键排序的 Schema 计算 SHA-256。
- 执行动态工具时先核对 Session 载入状态。工具下线时提交移除与错误结果，定义变化时在同一日志批次追加移除、最新定义与错误结果，再同步 Session Meta。重载保留调用时间，更新工具自身的 Token 估算，模型在下一步使用新定义。该分支不执行预算淘汰，项目权限按独立文件管理。
- 定义一致且参数有效时，项目拒绝规则优先于任何 Session 权限模式；完全访问直接放行其余调用。其他模式再检查项目的手写放行与已批准定义哈希，需要时走现有审批。桌面人工审批可单次批准、持久化当前定义、持久化审批时冻结的 Server 工具清单或拒绝。发送前复核连接实例、当前定义和参数。
- 项目记忆存放在 `sessions/<group>/memory/`：`MEMORY.md` 索引以 `<memory_md>` 注入系统提示固定基线，每次 Turn 前结合 `memory_md.snapshot` 对比磁盘变化（变更行比例 ≤ 30% 且 Diff 更短时下发 unified diff，否则全量下发 `<memory_md_update>`）；具体知识按平铺 `name`/`description`/`type` YAML 叶子文件存放，模型通过 `glob`、`grep`、`read`、 `write`、`edit` 直接访问，由 [memory 模块](../runtime/memory/src/index.ts) 施加目录读写锁、跨进程 `.memory.lock`、`MemorySessionTracker` 乐观哈希防冲突、200 条索引上限及非空 `MEMORY.md` 仅允许 `edit` 校验；Team Member 仅只读，记忆修改不记入 `turn/file_changes`，Turn 结束后后台将未引用叶子归档至 `memory/_archive/`。
- Event Log 是已执行事实的恢复依据，SessionState 据此修复 Meta、`contextstate.json`、`agents_md.snapshot` 与 `memory_md.snapshot`，不能把页面缓存作为持久化事实。

事件日志的常规 `appendEvent` 从当前会话文件尾部校验末条事件，再分配下一个序号。MCP 载入把增量和 `tool/result` 放进同一个 JSONL 批次，提交后同步可从日志重建的 Session Meta。带 MCP 增量的写入、Turn 首批写入和完整读取检查全量历史。尾部之前的记录损坏由下一次全量校验报告。

恢复流程根据已提交的 `assistant/block_end` 补写缺失的 Assistant 消息元数据，再处理审批与缺失的工具结果，最后收尾中断的 Step 和 Turn。缺失结果使用英文错误正文，区分可能已产生副作用、原子事务未提交及可重新读取三种情况。逐项审批的 `request_permissions` 可能已经保存了部分权限，使用可能已产生副作用的提示。恢复只补写日志，不执行原工具。崩溃时尚未提交的块随内存片段丢弃。

## 桌面 Summary

SessionRuntime 在正常 Step 前把最近一次正常 Agent 请求完成后的上下文占用量（完整输入加输出）与下方阈值比较。

```text
min(contextWindow × 0.8, contextWindow - maxOutputTokens - (10000 + maxOutputTokens))
```

达到阈值时写入 `summary/start`，用当前 Turn Adapter 发起独立压缩请求。该请求禁用工具，要求完整、非空、正常结束的文本。成功后提交带覆盖事件范围和完整基线的 `summary/end`，再切换后续上下文；失败不会提交成功摘要。日志保留完整事件。 MCP 快照按摘要覆盖的同一截止序号折叠，与摘要一并提交，随后写入 contextstate。实现见 [summary.ts](../runtime/context/src/summary.ts) 与 SessionRuntime 的 `startLoop()`。

### Step 历史与协议转换

每个正常 Step 从宿主取得已提交的有序历史。最近成功的 `summary/end` 是历史的首项，其 MCP 快照作为工具基线。Builder 结合基础工具、基线和后续事件构造消息与工具表。桌面和 CLI 共用这一请求形状，CLI 首轮以空 MCP 基线启动，续跑用同一套 SessionState 重放已提交的载入事件。标题和独立 Summary 继续传显式消息。

Anthropic 专用 Adapter 用 `Anthropic` / `anthropic_messages` 保存原生块。`thinking` 累积思考文本与签名，`redacted_thinking` 单独存为文本为空的统一 thinking 块，密文保留在原生 JSON 中。请求按块回放来源名称严格等于 `Anthropic` 的 JSON，其他 thinking 块跳过。首次回放原生思考块时固定顶层工具表，后续增量按序作为内联变更放在整组工具结果后，同名工具新增用于替换定义。系统提示中的 AGENTS.md、MEMORY.md 与 Skill 使用持久化基线，普通 Turn 的 AGENTS.md 与 MEMORY.md 变化只追加 `context_update` 并更新各自比较快照，成功 Summary 才替换固定基线。独立 Summary 将通用消息作为文本材料。历史的系统提示和消息前缀仍需满足服务端的签名校验。 [Anthropic Messages 转换](../runtime/model/src/gateway/anthropic/anthropic-messages-adapter.ts) · [Claude 签名前缀规则](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/change-tools-or-instructions)

## 搜索服务配置管理

[搜索设置](../src/renderer/web-search-settings.tsx) 复用现有设置弹窗的列表—详情布局与忙碌保护。服务商定义在 [providers](../src/main/web-search-providers.ts) 显式汇总，每个配置文件声明名称、表单参数、字段位置、JSON 请求模板和 JMESPath。预置包括 Tavily、DeepSeek Search、Exa 和 Bocha；数量均默认 5，上限及鉴权填写格式见 [配置与持久化](configuration-and-storage.md)。新增服务商沿用相同 IPC、参数绑定与搜索执行流程。

Renderer 从 [web-search-ipc.ts](../src/main/web-search-ipc.ts) 获取目录和无凭据摘要，选中记录后才获取完整请求，并通过 [provider-template.ts](../runtime/tools/src/web-search/provider-template.ts) 按字段路径还原参数，校验并移除定义中的固定前缀。保存时也由该纯函数模块按位置填入参数并添加固定前缀，分别序列化内层 body 与外层请求，保留 `${query}`，再通过 preload 提交。Tavily、DeepSeek、Bocha 的表单只填写 Key，绑定器负责生成 Bearer 鉴权头。主进程校验目录身份、参数、固定响应映射及存储语法，创建时生成 UUID；存储保持新建停用、更新保留状态和唯一启用事务。

每次写入确认后，前端重新读取全部摘要并替换列表缓存，同时清除旧详情参数，再按需重读当前记录。写入成功但刷新失败时禁用旧缓存操作，只允许重试读取；不会重复保存。完整请求不进入列表缓存，密钥仅保留在当前详情表单，离开后释放。本流程不增加跨窗口推送，不改变搜索工具执行逻辑。

```mermaid
flowchart TD
  Files[服务商定义文件] --> Catalog[显式目录汇总]
  UI[设置页列表与动态表单] --> Bridge[preload 固定 API]
  Bridge --> IPC[主进程搜索管理 IPC]
  IPC --> Catalog
  IPC --> Store[搜索配置 Store]
  Store --> DB[(web-search.sqlite)]
  Catalog -->|定义与参数| UI
  Store -->|摘要或按需详情，经 IPC 和 preload| UI
  UI --> Template[前端按位置填入参数，保留 query]
  Template -->|最终请求与 JMESPath，经 preload| IPC
  IPC -->|校验并保存、删除或切换启用项| Store
  Store -->|写入确认，经 IPC 和 preload| Refresh[重新查询全部摘要，失效旧详情]
  Refresh --> UI
```

桌面与 CLI 共用工具执行入口。内置工具校验拒绝调用后，执行入口根据公开输入 Schema 补充英文错误路径和约束说明，包括未知字段、必填字段、类型和范围。无法由 Schema 表达的组合约束由工具校验器返回英文原因。动态 MCP 工具使用 MCP 管理器现有的 Schema 检查，在审批前及实际发送前保留检查器的错误详情。参数错误继续使用 `INVALID_TOOL_ARGUMENTS` 回填模型。

## CLI 独立调用

[main.ts](../src/cli/main.ts) 直接装配配置、Adapter、工具、MCP、Skill、Memory 和独立事件日志，调用相同的 `runAgentLoop()`。它不创建桌面 SessionRuntime，也不注册 Electron IPC。首次 run 分配内部 UUID，日志位于 `logs/cli/<session-id>/`。

首次 run 保存有效设置和固定上下文。continue 按会话 ID 恢复 EventLog 和 SessionState，复用桌面的上下文比较逻辑，并在同一 JSONL 批次追加增量及新 Turn 的首批事件。CLI 每个会话的设置数据库提供跨进程独占，首次允许的 MCP 工具身份约束后续目录发布。

AgentLoop 在同一 Step 内复用请求历史，模型流发生可重试错误时最多追加三次尝试。成功响应的内容块和消息使用同一 JSONL 批次追加，工具执行在提交之后。桌面流重置仅用于清除失败尝试的实时片段。 两个入口共用提交规则。桌面通过实时 IPC 推送流片段和重置事件，重置事件只保留在活动流中。CLI 在日志追加成功后按序输出事件。

CLI 在装配阶段按模块隔离选项与 MCP 来源选择初始化工具。启用内置工具白名单时，CLI 从本次注册的内置工具中校验名称，并同时约束模型收到的定义和实际执行入口。远端 MCP 工具继续通过 Run 内的载入事件开放。`auto` 将权限检查触发的审批交给现有 `reviewToolCall()`，并在 CLI 事件日志记录审批请求和决定。

CLI 默认 100 Step、1800 秒总时限，收尾宽限为 5 秒。[protocol.ts](../src/cli/protocol.ts) 按已提交事件累计 Turn、Step 和工具调用，并取最后一条 Assistant Message 的文本作为 `answer`。stdout 以 JSONL 逐行输出已提交事件。显式指定 `--output` 时写入 UTF-8 回答文本，指定 `--outputjson` 时写入包含运行状态、统计、回答和日志路径的 JSON 文件，其中 `metrics.usage` 直接读取 Session Meta 的 `RealUsage`。启动参数、审批、隔离与退出码见 [CLI 使用说明](cli-usage.md)。
