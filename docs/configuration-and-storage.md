# Minou 配置与持久化

本文依据 2026-10-30 当前配置类型、校验器、SQL 建表语句和读写实现整理。数据库字段以对应源码为核对入口；本文不是修改格式或新增迁移的授权。

## 用户目录与启动初始化

桌面入口调用 [initializeConfigFilesSnapshot](../src/main/config-files.ts)，Windows 要求 `USERPROFILE` 是绝对路径。macOS、Linux 桌面和 CLI 在未设置 `USERPROFILE` 时回退到 Node 用户主目录。所有数据集中在其下的 `.minou`。

```text
.minou/
├─ config.json                    全局普通配置 V2
├─ desktop-settings.json          窗口关闭偏好，首次保存时创建
├─ providers.sqlite               Provider、Model、API Key 与默认模型
├─ web-search.sqlite              搜索服务商、启用状态、fetch 请求原文与 JMESPath
├─ workspace.sqlite               Project/default 分组、关联目录、对话索引
├─ meta.sqlite                    桌面与 CLI 会话 Meta
├─ session-runtime.sqlite         桌面队列、归档与 Team 运行状态
├─ skills/
│  ├─ registry.json               Global Skill 登记
│  └─ <skill-name>/SKILL.md
├─ sessions/
│  └─ <project-id 或 default>/
│     ├─ .memory.lock             跨进程记忆写互斥锁（写入期间临时存在）
│     ├─ workspace/               分组内置工作目录
│     ├─ memory/                  项目记忆目录（启动/新建 Project 时初始化）
│     │  ├─ MEMORY.md             索引文件（200 条上限）
│     │  ├─ <leaf>.md             带 YAML 头的平铺记忆叶子文件
│     │  └─ _archive/             后台自动归档的未引用叶子文件
│     ├─ skills/                  Project 来源；default 使用 Global
│     │  ├─ registry.json
│     │  └─ <skill-name>/SKILL.md
│     └─ <session-id>/
│        ├─ events.jsonl
│        ├─ contextstate.json
│        ├─ agents_md.snapshot
│        ├─ memory_md.snapshot
│        ├─ tool_output/
│        └─ members/member_<name>/   Router 成员按需创建，内部使用同一组日志与派生文件
└─ logs/
   └─ cli/<session-id>/
      ├─ events.jsonl              CLI 会话的独立日志
      ├─ cli-session.sqlite       首次 run 的执行设置与进程锁
      ├─ contextstate.json        与桌面同格式的固定上下文
      ├─ agents_md.snapshot       下一轮比较使用的规则快照
      ├─ memory_md.snapshot       下一轮比较使用的记忆索引快照
      └─ tool_output/
```

这是各功能实际使用位置的汇总，不表示首次启动会生成所有文件。启动补齐根目录、默认 workspace、空配置和数据库；已登记 Project 的 Skill 来源也会初始化并扫描。会话派生文件、项目记忆和 CLI 运行目录由对应功能按需生成。CLI 隔离 Skill 时通过 `skipSkills` 跳过来源初始化、扫描和同步。

既有 `config.json` 必须是普通文件并通过 V2 校验，失败时保留原文件并报告路径。合法 V2 文件缺少整个 `teamWakeup` 字段时，启动会原子补齐该段，并保留其余配置值。缺少 `mxcEnvironment` 时读取内存默认值，由 MXC 设置保存时写入该字段。当前启动不迁移旧全局 JSON、旧 Provider 库、`credentials.json` 或 `workspace.json`。各存储对已有数据的检查与修复范围并不相同，不能假定所有数据库都会在启动时完整校验。

桌面设置由 [desktop-settings.ts](../src/main/desktop-settings.ts) 管理。`desktop-settings.json` 的 `closeBehavior` 接受 `"tray"` 或 `"quit"`。缺少文件或读取无效时使用 `"tray"`。在「设置 → 通用」保存时，主进程串行写入并原子替换文件，成功后立即应用，失败时继续使用上次生效值。

## config.json V2

默认内容：

```json
{
  "version": 2,
  "mcpServers": [],
  "runtime": { "userMessageMode": "queue", "shellTimeoutMs": 120000 },
  "teamWakeup": { "pollingInterval": 60 },
  "mxcEnvironment": { "mode": "sdk-default", "excludedVariables": [] }
}
```

当前顶层允许 `version`、`mcpServers`、`runtime`、`teamWakeup` 和 `mxcEnvironment`。`runtime.userMessageMode` 接受 `insert` 或 `queue`。桌面对话使用运行中消息队列。模型、API Key、默认模型和对话 Sandbox Mode 有独立的存储。

「设置 → Shell」通过[主进程](../src/main/shell-settings.ts)校验并原子保存以下两项，只影响之后启动的进程。

- `runtime.shellPath` 可选，填写受支持 Shell 的可执行文件绝对路径，不带命令行参数。清空后保存恢复自动选择。已保存路径失效时仍可启动应用，设置页显示原因，使用该路径的新调用失败，不会自动切换解释器。
- `runtime.shellTimeoutMs` 是桌面普通命令的执行超时，单位毫秒，范围为 1–600000 的整数，缺省为 120000。交互式终端不受此限制。CLI 的 run 和 continue 通过 `--shell-timeout-ms` 单独指定本次超时，缺省为 120000，不改写此项。

### Team 轮询

`teamWakeup` 仅包含 `pollingInterval`，单位为秒，接受不小于 30 的安全整数。字段缺失、存在额外字段或值无效时，启动报告 `config.json` 路径。

「设置 → 团队协作」读取主进程当前生效的间隔。Team、MCP 和 MXC 使用同一文件写入队列，每次读取最新配置后原子保存各自的字段。Team 保存成功后重排空闲 Router 和成员的轮询。手工编辑文件后，在下次启动时读取并校验。

### MXC 环境设置

`mxcEnvironment.mode` 接受 `sdk-default` 和 `inherit-filtered`。`excludedVariables` 保存追加排除的完整大写变量名，例如 `PROGRAMFILES(X86)`。变量名不能为空或包含空白、控制字符、等号、`*` 或 `?`，保存时按首次出现的顺序去重。IPC 与磁盘均只保存模式和名称，切换模式会保留名单。

主进程在原子写入成功后更新生效配置。后续新启动的 MXC Shell 或 PTY 使用新设置，已启动的 PTY 继续使用创建时的环境。

### MCP 条目

| 字段 | 类型与边界 |
| --- | --- |
| `name` | 必填非空字符串 |
| `transport` | `stdio` 或 `streamable-http` |
| `enabled` | 必填布尔值 |
| `startup_timeout_sec` | 可选有限正数，换算毫秒后不得超过计时器范围；Manager 默认 10 秒 |
| `tool_timeout_sec` | 同上；Manager 默认 60 秒 |
| STDIO 的 `command` | 必填非空字符串 |
| STDIO 的 `args`、`env`、`cwd` | 可选字符串数组、字符串字典、非空字符串 |
| HTTP 的 `url` | 必填绝对 HTTP(S) URL |
| HTTP 的 `http_headers` | 可选字符串字典；不接受旧 `headers` 字段 |
| HTTP 的 `bearer_token_env_var` | 可选环境变量名；不能同时在 headers 中配置任何大小写的 Authorization |

STDIO 环境使用 SDK 默认环境加显式 `env`。HTTP Bearer 在连接时从宿主环境读取，变量缺失或为空会使该服务连接失败。MCPManager 对同名输入以后项为准；设置 IPC 在创建、改名时另行要求名称唯一。设置保存串行执行，先原子替换配置，再同步同一个 Manager；连接失败不撤销已保存配置。刷新重读配置后重建连接，可能中断正在运行的调用。

每个已连接的 Server 每 60 秒轮询 `listTools`，与目录变更通知共用同一串行刷新队列。该轮失败时保留上一份完整目录，目录内容等价时跳过发布。

源码：[config-schema.ts](../src/main/config-schema.ts)、[config-files.ts](../src/main/config-files.ts)、[mcp-ipc.ts](../src/main/mcp-ipc.ts)、[MCPManager](../runtime/mcp/src/manager.ts)。

## providers.sqlite

由 [provider-store.ts](../src/main/provider-store.ts) 使用 `node:sqlite` 管理，当前 `PRAGMA user_version = 3`，表使用 STRICT。

| 表 | 当前列 |
| --- | --- |
| `providers` | `id`、`position`、`name`、`type`、`protocol`、`base_url`、`default_headers_json` |
| `models` | `id`、`name`、`provider_id`、`position`、`context_window`、`max_output_tokens`、`supports_reasoning`、`reasoning_levels_json`、`reasoning_field_json` |
| `provider_credentials` | `provider_id`、`api_key` |
| `provider_settings` | 固定单行 `id = 1`、`default_provider_id`、`default_model_id` |

每个 Provider 恰好一个协议，`type` 必须为 `compatible` 或 `custom`。Model 通过外键属于 Provider，协议不单独存 Model。模型稳定 ID 与 API 请求使用的 `name` 分离；默认模型通过 Provider + Model ID 定位，未设置时按 Provider / Model 顺序回退。

桌面设置和 CLI 使用同一套供应商及模型创建函数。新建供应商在一个 SQLite 写事务中保存供应商、初始模型和凭据，单模型追加使用独立写事务。Provider 连接的锁等待为 2 秒，创建相关写事务在首次遇到 `SQLITE_BUSY` 且确认未提交时最多重试一次。 [CLI 供应商命令](cli-usage.md#供应商与模型配置)

模型窗口与最大输出必须为正整数。模型必须显式声明 `supportsReasoning` 布尔能力，数据库以 `supports_reasoning` 的 0/1 非空列保存。创建输入与内置模板中的推理配置可选；无论能力开关是否开启，写库前都会补齐非空推理等级和安全字段路径。省略、null、空等级数组与 `{ "path": [] }` 使用默认配置；非空非法配置仍被拒绝。更新补丁省略字段保持原值，显式空值恢复默认。

默认等级为 `low`、`medium`、`high`，Anthropic 默认路径为 `output_config.effort`，Chat Completions 为 `reasoning_effort`，Responses 为 `reasoning.effort`。模板或显式输入可以使用自己的等级和路径。手动新建默认关闭思考能力，内置模型按协议显式声明是否开启。关闭能力仅停止发送推理字段，保留已保存配置；首页、会话模型菜单及设置表单也依据该能力控制推理配置显示。V3 不执行旧版本数据库迁移或自动删除，版本不匹配时报告错误。

`provider_credentials.api_key` 与普通 Provider 列表接口分开读取。它仍然是本地数据库中的明文字符串，不应将此文件公开。每个 Turn 的 [model-adapters.ts](../src/main/model-adapters.ts) 在同一数据库读取快照中取得 Provider、Model 和 API Key，在支持思考时再校验当前推理等级；不会因为查询缺失数据库而自动创建它。

兼容供应商目录只是创建资料，由 [compatible-providers.ts](../src/main/compatible-providers.ts) 按供应商名称索引，每个名称对应一个协议资料数组，数组条目包含 `protocol`、`url` 和 `models`。各供应商资料放在 `src/main/compatible-providers/` 下的独立文件中，当前 DeepSeek 资料见 [deepseek.ts](../src/main/compatible-providers/deepseek.ts)。列表按字典键生成名称并去重协议，创建时先按名称取数组，再匹配单个协议；现有数据不会被模板自动覆盖。

### Kimi 与 MiniMax 地区入口

按指定地址表配置以下 Chat Completions 创建模板，替换原有 `Kimi`、`MiniMax` 单一目录项及其 Responses、Anthropic 预设。各地区入口使用独立的 Chat Completions 模型资料。

| 入口 | Base URL |
| --- | --- |
| Kimi 国内 API | `https://api.moonshot.cn/v1` |
| Kimi 国内 Coding Plan | `https://api.kimi.com/coding/v1` |
| Kimi 国际 API | `https://api.moonshot.ai/v1` |
| Kimi 国际 Coding Plan | `https://api.kimi.ai/coding/v1` |
| MiniMax 国内 | `https://api.minimax.com/v1` |
| MiniMax 国际 | `https://api.minimax.io/v1` |

MiniMax 的 API 与 Coding Plan 共用地区地址，不单独拆分套餐入口。各入口仅提供创建资料；创建和运行继续使用现有 Provider 存储与 Adapter 流程，模板不自动改写已保存的供应商。Kimi 的套餐模型可用性仍以所用账号权益为准。

MiniMax 国内和国际预设均收录 `MiniMax-M4`、`MiniMax-M3.1-Flash` 和 `MiniMax-M3`，窗口均为 1,000,000。三个模型的输出预算采用官方推荐的 131,072，为当前自动压缩保留输入余量。M4 和 M3.1 Flash 使用 `reasoning_effort=low/medium/high/xhigh/max`，M3 通过 `thinking.type` 控制开关。 [MiniMax Chat Completions](https://platform.minimax.io/docs/api-reference/text-chat-openai)

### GLM 标准 API 与 Coding Plan 接入

2026-12-09 依据两家官方文档更新 GLM 创建模板，入口分别为 `BigModel API`、`BigModel Coding Plan`、`Z.AI API`、`Z.AI Coding Plan`，替换原来的 `BigModel` 目录项。模板只影响新建供应商，不会改写已保存的供应商。

| 入口 | Chat Completions | Anthropic Messages | Responses |
| --- | --- | --- | --- |
| BigModel API | `https://open.bigmodel.cn/api/paas/v4` | 未纳入预设 | 未纳入预设 |
| BigModel Coding Plan | `https://open.bigmodel.cn/api/coding/paas/v4` | `https://open.bigmodel.cn/api/anthropic` | `https://open.bigmodel.cn/api/v1` |
| Z.AI API | `https://api.z.ai/api/paas/v4` | 未纳入预设 | 未纳入预设 |
| Z.AI Coding Plan | `https://api.z.ai/api/coding/paas/v4` | `https://api.z.ai/api/anthropic` | `https://api.z.ai/api/v1` |

标准 API 使用标准 API Key；套餐使用对应平台的个人或团队套餐 Key。目录无法判断 Key 类型或账号权益，入口名称本身不保证实际扣费来源。官方自 2026-10-16 起分类管理 Key，详见 [BigModel Key 分类公告](https://docs.bigmodel.cn/cn/coding-plan/notice/api-key-management) 与 [Z.AI 文档索引中的 Key 管理说明](https://docs.z.ai/llms.txt)。

普通 API 以官方仍列出的通用编码与智能体型号为范围：两家均收录 `glm-5.4`、`glm-5.3`、`glm-5.3-flash`、`glm-5.3-flashx`、`glm-5.2`、`glm-5.1`、`glm-5`、`glm-4.7`、`glm-4.6`；BigModel 另收录其官方目录中的 `glm-5-turbo`、`glm-4.7-flash`。不收录法律专属型号、图像生成、OCR、语音、向量及更早代际型号。这是预设选型范围，不代表被省略的模型都已下线。

套餐白名单按协议保守收录：Chat Completions 为 `glm-5.4`、`glm-5.3`、`glm-5.3-flash`、`glm-5.2`，Anthropic 为前三者，Responses 为 `glm-5.4`、`glm-5.3`。不由普通 API 列表推断套餐权益，FlashX 官方尚未开放套餐。普通 API 只预设双方明确给出的标准 Chat 入口；不代表其余协议在服务端不受支持。

5.4 和 5.3 系列使用 1,000,000 上下文、131,072 最大输出，推理等级为 `low/high/max`；5.2 使用相同窗口与输出，预设使用 `none/high/max` 三个实际档位。更早型号使用 200,000 上下文与 `thinking.type=enabled/disabled`。Chat 的 5.2 至 5.4 使用 `reasoning_effort`，套餐 Anthropic 使用 `output_config.effort`，Responses 使用 `reasoning.effort`。5.4 和 5.3 预设提供实际思考档位。GLM 的 Chat Completions 和 Responses 从统一历史的非空思考文本构造 `reasoning_content` 或 `reasoning_text`，独立摘要省略历史思考。Messages 流保留明文思考供展示，历史请求携带正文、工具调用和结果。

核对来源：[BigModel 模型概览](https://docs.bigmodel.cn/cn/guide/start/model-overview)、[深度思考参数](https://docs.bigmodel.cn/cn/guide/capabilities/thinking)、[套餐模型与协议](https://docs.bigmodel.cn/cn/coding-plan/latest-model)、[Responses](https://docs.bigmodel.cn/cn/guide/develop/responses/introduction)、[Z.AI 模型概览](https://docs.z.ai/guides/overview/overview)、[标准 API](https://docs.z.ai/api-reference/introduction)、[套餐协议](https://docs.z.ai/devpack/tool/others)、[套餐模型与 effort](https://docs.z.ai/devpack/latest-model)、[Flash/FlashX 权益](https://docs.z.ai/guides/vlm/glm-5.3-flash)。


Responses 的官方兼容页与套餐切换页对低档 effort 的映射说明不同，因此 Responses 预设只暴露双方都明确支持的 `high/max`，不提供关闭思考或含义不一致的低档。

### OpenAI

`gpt-6.2-astra` 与 `gpt-6.2-sol` 的窗口均为 1,050,000，最大输出均为 128,000，使用 `reasoning.effort=low/medium/high/xhigh/max`。Minou 将它们放在 Responses 预设，官方要求这两款模型的工具调用通过 Responses 发起。 [OpenAI 模型目录](https://developers.openai.com/api/docs/models) · [GPT-6.2 使用指南](https://developers.openai.com/api/docs/guides/latest-model)

### Anthropic 与 OpenRouter

Anthropic 使用 `https://api.anthropic.com` 的 Messages 协议，收录 `claude-fable-5-2`、`claude-opus-5-5`、`claude-sonnet-5-5`、`claude-haiku-5-5`。四款模型的上下文均为 1,000,000，最大输出为 128,000，使用 `output_config.effort` 的 `low/medium/high/xhigh/max` 档位。

OpenRouter 使用 `https://openrouter.ai/api/v1` 的 Chat Completions 协议，仅预设五款：`anthropic/claude-sonnet-5.5`、`anthropic/claude-opus-5.5`、`openai/gpt-6.1-sol`、`google/gemini-4-argon`、`moonshotai/kimi-k3.1-pro`。推理统一写入 `reasoning.effort`，按每款模型的平台能力声明提供档位；Gemini 仅 `low/medium/high`，Kimi 为 `none/low/high/max`，其余为 `low/medium/high/xhigh/max`。

OpenRouter 的上下文窗口依据模型目录；Claude / GPT 最大输出为 128,000，Gemini / Kimi 的单次输出保守设为 65,536，避免平台接近整个上下文窗口的输出上限使当前 Summary 阈值失去可用输入余量。这是应用预设上限，不是服务端最大能力。上述资料只在创建供应商时使用，不自动覆盖已有供应商。

源码：[anthropic.ts](../src/main/compatible-providers/anthropic.ts)、[openrouter.ts](../src/main/compatible-providers/openrouter.ts)。2026-11-02 核对来源：[Claude 模型规格](https://platform.claude.com/docs/en/models/overview)、[effort](https://platform.claude.com/docs/en/build-with-claude/effort)、[OpenRouter 模型目录](https://openrouter.ai/api/v1/models)、[统一推理配置](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens)、[模型榜单](https://openrouter.ai/rankings)。

### Gemini 与 NVIDIA

Gemini 使用 Google AI Studio API Key 和 `https://generativelanguage.googleapis.com/v1beta/openai/` 的 Chat Completions 兼容入口，收录 `gemini-4-carbon`、`gemini-4-neon`、`gemini-4-hydrogen` 和 `gemini-3.8-flash`。窗口均为 1,048,576，同步输出预算为 65,536。四款均提供 `reasoning_effort=low/medium/high`，Neon 和 Hydrogen 额外提供 `xhigh`。Google 已弃用 Argon，并计划于 2026-12-15 将其 API 请求转发至 Carbon。不包含 Vertex AI 的项目、地区与 OAuth 入口。

Gemini Chat Adapter 将带 thought signature 的原生助手消息和工具调用作为回放资料保存到对应内容块，并在后续请求中按来源及工具调用 ID 匹配回传。仓库中的本地 SDK 测试覆盖签名的流式读取与工具回填。 [Gemini 签名回放测试](../runtime/model/test/gemini.test.ts)

NVIDIA 使用托管 NIM 的 `https://integrate.api.nvidia.com/v1`，仅提供 Chat Completions，收录 `openai/gpt-oss-120b` 与 `meta/llama-3.3-70b-instruct`。两款配置 131,072 上下文、4,096 输出规格，输出依据托管端点公布的限制。GPT-OSS 提供 `reasoning_effort=low/medium/high`；Llama 关闭推理配置发送。`supportsReasoning` 表示是否发送推理控制字段，不用厂商名称推断能力。

当前 Chat Adapter 不发送 `max_tokens`，上述最大输出属于模型配置与上下文预算资料，实际生成仍使用端点默认值；其中 NVIDIA Llama 默认输出为 1,024。本次不更改这一现有请求行为，也不配置本地 GPU、自托管容器或新协议。

源码：[gemini.ts](../src/main/compatible-providers/gemini.ts)、[nvidia.ts](../src/main/compatible-providers/nvidia.ts)。官方来源：[Google OpenAI 兼容入口](https://ai.google.dev/gemini-api/docs/openai)、[Gemini 模型目录](https://ai.google.dev/gemini-api/docs/models)、[Flash](https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash)、[Thinking](https://ai.google.dev/gemini-api/docs/thinking)、[NVIDIA GPT-OSS API](https://docs.api.nvidia.com/nim/reference/openai-gpt-oss-120b-infer)、[Llama API](https://docs.api.nvidia.com/nim/reference/meta-llama-3_3-70b-instruct-infer)。

### 阿里云百炼 Qwen 4

北京、新加坡、弗吉尼亚和中国香港的 Chat Completions 与 Messages 预设均收录 `qwen4-max` 和 `qwen4-35b-a3b`。窗口为 1,000,000，预设采用两种思考模式均可使用的 131,072 输出预算。Chat 使用 `reasoning_effort=none/low/high/xhigh`。Messages 中 Max 使用 `output_config.effort=low/high/xhigh`，35B-A3B 使用 `thinking.type=enabled/disabled`。 [Qwen4-Max](https://help.aliyun.com/zh/model-studio/qwen4-max) · [Qwen4-35B-A3B](https://help.aliyun.com/zh/model-studio/qwen4-35b-a3b) · [Chat Completions](https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions) · [Messages](https://www.alibabacloud.com/help/en/model-studio/anthropic-api-messages)

## web-search.sqlite

[store.ts](../runtime/tools/src/web-search/store.ts) 使用 `node:sqlite` 创建 V1 独立数据库，`PRAGMA user_version = 1`。STRICT 表 `web_search_providers` 包含：

| 字段 | 类型与用途 |
| --- | --- |
| `id` | 非空字符串主键，服务商唯一身份 |
| `name` | 非空服务商名称，允许重复；设置页使用所选预置服务商的名称 |
| `enabled` | 非空整数 `0/1`，新增默认禁用 |
| `request_json` | 非空合法 JSON 字符串，按原文保存完整 fetch 请求配置 |
| `response_jmespath` | 非空 JMESPath，负责将响应映射成 `WebSearchItem[]` |

`web_search_single_enabled` 是 `enabled = 1` 的部分唯一索引，保证全库最多启用一个服务商。启动创建空库，不预置凭据。内部接口支持列表、读取启用配置、新增或更新、启停和删除；新增默认禁用，更新保留启用状态。切换启用项采用事务，失败保留原状态；`null` 禁用全部，删除启用项不自动选替代项。已有数据库只检查版本、表和索引存在，不迁移或覆盖。

请求配置示例（数据库中的 `request_json` 保存以下 JSON 的完整字符串）：

```json
{
  "url": "https://google.serper.dev/search",
  "method": "POST",
  "headers": {
    "X-API-KEY": "YOUR_API_KEY",
    "Content-Type": "application/json"
  },
  "body": "{\"q\":\"${query}\",\"num\":10}"
}
```

执行时先替换整段请求字符串中的 `${query}`，再 `JSON.parse`，分离 `url` 后直接向 fetch 传入其余配置；只由 Runtime 覆盖取消信号。完整的 `"${query}"` 字符串占位符使用 `JSON.stringify(query)` 替换；如上述 body 中的 `\"${query}\"` 则再多编码一层，保证查询中的引号、反斜杠、换行等字符在外层配置与内层 JSON body 中均可正确还原。替换只执行一遍，query 自身包含 `${query}` 时不再次展开。

工具不读取服务商业务字段，不补请求头或重新组装 body。URL 等字符串内的嵌入占位符（如 `?q=${query}`）仍按原文字面量替换，不做 URL 编码；这类嵌入替换若使配置 JSON 无效则返回请求错误。保存接口只检查必要字符串及 JSON、JMESPath 语法，不检查服务商请求字段。每次搜索重新读配置并在网络请求前关闭数据库连接。

JMESPath 输出只检查顶层为数组，直接包装成 `{ results }`；条目结构由表达式保证，不逐项校验、补字段、筛选、排序或转换日期。配置与请求可能包含明文凭据，不应公开数据库。设置页通过搜索管理 IPC 获取 `{ id, name, enabled }` 摘要，仅编辑指定记录时读取完整请求，密钥以密码输入框显示，不进入列表缓存或浏览器持久化。

预置定义统一位于 `src/main/web-search-providers/`，由相邻 `web-search-providers.ts` 显式导入汇总；增加服务商时在该目录新增定义并登记。定义包含参数的 key、label、type、required、secret、可选 defaultValue/max 和 target 字段位置，以及 requestJsonTemplate 与 responseJmespath。target 可声明字符串字段的固定 prefix：生成请求时添加，编辑读取时校验并移除；不匹配前缀或移除后必填值为空时拒绝读取。Tavily 的 APIKEY 必填，只填写 Key，由绑定器添加 `Bearer ` 后写入 Authorization；max_results 可选、默认 5、仅接受 1–8 的整数。前端按定义把参数填入并序列化最终请求，再保存请求原文和固定映射。编辑通过相同字段位置还原参数，不单独保存参数副本或模板身份列。

新增预置同样仅提供创建资料，不覆盖已保存配置，不自动启用或发起请求：

| 服务商与定义 | 请求地址 | APIKEY 填写方式 | 数量参数 | 响应摘要 |
| --- | --- | --- | --- | --- |
| [DeepSeek Search](../src/main/web-search-providers/deepseek.ts) | `https://api.deepseek.com/v1/tools/search` | 只填 Key，自动添加 `Bearer ` 后写入 Authorization | count，默认 5，1–50 | summary，空时回退 snippet；date 映射到 publishedAt |
| [Exa](../src/main/web-search-providers/exa.ts) | `https://api.exa.ai/search` | API Key 本身，写入 x-api-key | numResults，默认 5，1–100 | 请求 highlights，以换行拼接摘录；publishedDate 映射到 publishedAt |
| [Bocha](../src/main/web-search-providers/bocha.ts) | `https://api.bocha.cn/v1/web-search` | 只填 Key，自动添加 `Bearer ` 后写入 Authorization | count，默认 5，1–50 | 请求 summary，以长摘要优先、snippet 回退；datePublished 映射到 publishedAt |

上述数量参数均可留空。DeepSeek 使用独立 Search API，固定不请求网页全文，查询受服务商 1–128 个 Unicode 字符限制；Minou 不改写或截断查询，服务商拒绝时沿用现有 HTTP 错误处理。Exa 固定 auto 搜索模式；Bocha 固定 noLimit 时间范围。所有服务商表单只填写 Key；Tavily、DeepSeek、Bocha 通过 target.prefix 自动添加 `Bearer `，Exa 不添加前缀。编辑回填仅返回纯 Key，再次保存不会重复添加前缀。

接口依据：[DeepSeek Search](https://api-docs.deepseek.com/api/search/)、[DeepSeek 鉴权](https://api-docs.deepseek.com/guides/search/)、[Exa Search](https://exa.ai/docs/reference/search)、[博查官方适配参考](https://github.com/bocha-ai/dsh-web-search-bocha)。模板及本地响应样本测试不表示已验证远端凭据、账户权限或服务可用性。

管理接口区分创建、更新、详情、列表、删除和唯一启用；创建 UUID 由主进程生成，普通更新不接受 enabled，名称不能切换为另一预置服务商。name 直接加入当前 V1 建表定义，不增加迁移、兼容或重建逻辑；已有缺少该列的数据库会按现有结构检查报告错误。

## workspace.sqlite

[workspace-store.ts](../src/main/workspace-store.ts) 持有三个 STRICT 表：

| 表 | 当前列与用途 |
| --- | --- |
| `workspace_groups` | `group_id` 主键、`version`、`name`、`updated_at` |
| `workspace_directories` | `group_id`、`position`、`directory`；保存有序关联目录 |
| `workspace_sessions` | `group_id`、`position`、`session_id`、`name`、`created_at`、`updated_at`；保存对话索引 |

后两张表以 `(group_id, position)` 为主键，外键指向分组并级联删除。`default` 是固定分组身份，其余 Project 身份为 UUID。初始化创建缺失表，并仅在缺少 default 行时补入空分组，不回填既有 Project 内容；读取缺失 Project 报错，不回退到旧 JSON。

桌面端和 CLI 打开工作区数据库连接时均设置 2 秒的 SQLite 锁等待，启动初始化的首个事务同样使用这一设置。

Project 的更新时间由写入方提供，列表按更新时间倒序排列；对话索引保存名称、创建和更新时间，不保存 Skill 或会话正文。Session 正文和 Meta 分别在另外两份共享数据库中。

## 项目 permissions.json

桌面启动和新建项目分别为 default 分组和项目准备 `sessions/<project-id>/permissions.json`。文件版本为 1，顶层有 `version`、Shell 命令的 `allow`、`deny` 以及必填的 `mcp`。Shell 的 `allow` 和 `deny` 均包含 `sandbox`、`unrestricted` 和 `any` 三个作用域，各自有 `prefix` 和 `exact` 数组。

`mcp` 初始为 `{"allow": {}, "deny": {}, "approved": {}}`。三张表的键都是配置中的非空 Server ID。

| 字段 | 值与效果 |
| --- | --- |
| `mcp.deny` | 原始工具名数组，`"*"` 匹配整台 Server。命中即拒绝，包括完全访问模式。 |
| `mcp.allow` | 原始工具名数组，`"*"` 匹配整台 Server。未命中拒绝时可直接放行。 |
| `mcp.approved` | 原始工具名到 64 位小写十六进制 SHA-256 的映射。未命中手写规则时仅放行定义哈希一致的工具。 |

持久化审批只合并 `mcp.approved`。选择整台 Server 会写入审批发起时冻结的各工具哈希，随后新增的工具和定义变更仍按当前规则评估。项目内会话共用同一串行写入队列，保存前重读并校验文件，再原子替换。文件缺失、损坏或宿主没有权限表时，需人工审批的调用只提供单次允许和拒绝。审批等待期间文件变为无效时，已批准的调用仍在工具和连接复核通过时执行，保留原文件。

## events.jsonl、session-runtime.sqlite 与 meta.sqlite

桌面会话的归档状态保存在 `session-runtime.sqlite` 的 `session_status` 表，由项目与会话联合标识。普通对话、Router 和 Member 创建时写入 `normal`。Router 归档和恢复时，在同一个 SQLite 事务中更新 Router 及其 Workspace 内的所有 Member。该字段独立于团队运行状态。

### 已提交事件

每个桌面或 CLI 会话的 `events.jsonl` 按行保存完整事件。日志层为每条事件分配 ID、从 1 连续递增的序号和时间。同一进程内，同一日志路径的读写串行处理。文件尾部缺少换行的半行会被截掉。如果最后一个完整事件是缺少配对用户消息的 `turn/start`，恢复会回滚该事件及紧邻它的同轮上下文增量，保留上一轮历史。完整坏行在全量读取时报错。开轮批次和 `turn/end` 写入后会同步文件。事件类型和载荷见 [events.ts](../runtime/session/src/events.ts)。

所有入口均以 `assistant/block_end` 保存完整内容块，块开始、增量与流重置在活动 Step 中通过内存发布。CLI 续跑继续追加到同一个会话文件。桌面队列在开轮日志落盘后删除已消费行，启动时按已经提交的消息 ID 清理遗留行。

桌面 `team_workspaces` 保存 Router 与 Workspace 身份，`team_members` 保存成员名称、描述、身份提示词及创建时继承的模型和权限。两类会话都保存调度状态与可用的中断原因、时间和 Turn。`team_member_names` 以 `(workspace_id, name)` 映射成员会话 ID。创建成员时先去掉名称首尾空白，拒绝路径分隔符、Windows 文件名非法字符、ASCII 控制字符、尾点及 `Router` 的任意大小写变体，并在同一 Workspace 内忽略大小写判重。后续查找按存储的原名精确匹配，成员关闭后名称仍保留。`Router` 为定向接收标识。成员和匹配的历史未读在同一事务创建。

`team_issues` 以 `(workspace_id, issue_id)` 保存五类 Issue，Workspace 内编号从 0 递增。任务记录当前状态、归属、优先级、打回次数和最近提交。交付和验收保留发生时的作者、接收人和关联编号。`team_issue_unread` 以 `(workspace_id, recipient_id, issue_id)` 唯一定位未读项，写入与 Issue 操作一起提交，每次投递分配独立的 `delivery_id`。带 `team_issue` 来源的 Issue 通知先写日志，再按投递 ID 精确删除未读。表结构随新库初始化。字段与事务以 [TeamStore](../runtime/session/src/team-store.ts) 为准。

含 Composer 文件引用的 `user/message` 在 `message.content` 中保存含绝对路径的模型文本，并在同一事件的 `message.fileReferences` 中保存项目、关联目录、相对路径、绝对路径、文件名和正文中的 UTF-16 偏移。历史页面根据偏移渲染可点击的标签。引用保存于现有事件载荷中，草稿仍是 Renderer 内存状态。

### 桌面会话 Meta

[meta-store.ts](../runtime/session/src/meta-store.ts) 创建 STRICT 表 `session_meta`，数据库版本为 1：

```text
project_id, session_id, name, version,
current_model_json, sandbox_mode_json, usage_json, skills_json, additional_meta_json
```

主键为 `(project_id, session_id)`。`current_model_json` 包含 `providerId`、`protocol`、`modelId`、`name`、`reasoningLevel`。`sandbox_mode_json` 保存当前对话的权限模式，默认 `sandbox-read-only`。批准的长期权限保存在 `additional_meta_json.toolPermissions`，包含绝对路径规则和进程网络开关，由会话串行写入。Usage、Skill 来源历史和其他 Meta 分开序列化；MCP 载入记录保存在 `additional_meta_json.loadedMcpTools`，`loadedMcpToolsSeq` 记录已同步的最后一条 MCP 增量序号，初始为 0。普通工具调用只更新调用统计。

桌面新对话和已有对话的权限菜单均可选择「自动审核」，保存值为 `auto`。CLI 也接受 `auto`，在本次运行中使用当前模型审核已触发的审批。

Meta 不等同于 Event Log：名称和运行设置有自己的写入入口，Usage 与部分上下文状态由事件派生。单条 Meta 缺失或 JSON 损坏时可交恢复流程补建，数据库结构不合法则报错。详细类型与恢复逻辑见 [session-state.ts](../runtime/session/src/session-state.ts)。

`usage_json` 保存七个数字字段。`totalTokens` 累计普通请求中存在的 `Usage.totalTokens`，缺失的总量跳过。`inputTokens`、`cacheHitTokens`、`cacheMissTokens` 分别累计未缓存输入、缓存读取和缓存写入。`cacheHitRate` 为缓存读取量除以这三个输入桶的总和，分母为零时取零。`latestContextTokens` 是最近一条带用量的正常助手消息的完整输入加输出，`contextUsageRate` 为该值除以同一请求记录的 `contextWindow`，上限缺失时取零。七项初始值均为零。

### 会话派生文件

- `contextstate.json` 保存 `agentsmd: { hash, content }`、`memorymd: { hash, content }`、`skills: { id, content }` 和 `mcp` 定义数组。`agentsmd` 与 `memorymd` 是系统提示中的固定基线，普通 Turn 更新不替换它们；成功 Summary 后切换到摘要基线。MCP 数组初始为空，成功 Summary 提交后才替换为该次摘要的工具定义快照。
- `agents_md.snapshot` 与 `memory_md.snapshot` 分别保存参与下一 Turn 增量比较的最新规则快照与记忆索引快照，普通更新通过 `context_update` 回放。
- `tool_output/` 保存工具输出文件；具体输出路径由工具实现创建。`web_fetch` 的最终处理文本超过 32 KiB 时，完整 UTF-8 文本保存为 `web_fetch_<本机生成 UUID>.md`，独占创建、不覆盖已有文件；小结果不创建文件，全文不包含截断提示。桌面使用当前会话目录，CLI 使用 `.minou/logs/cli/<内部 session-id>/tool_output/`。模型可见结果仅保存正文前缀及末尾截断说明、绝对路径；恢复历史时不重新获取或加载全文。

SessionState 基于已校验日志修复派生状态。成功 Summary 的 `summary/end` 带覆盖范围与完整基线。恢复时使用该记录修复基线文件，并从 Meta 的 MCP 游标之后补应用已提交的增量。缺少 Meta 时从完整日志重建载入集合。


MCP 的 `mcp/tools_added` 保存载入记录、定义哈希和当时的工具定义，`mcp/tools_removed` 保存移出的工具名。两类事件都带原始工具调用事件身份。载入、工具下线触发的卸载或定义变化触发的重载按移除、新增、`tool/result` 的顺序追加一个 JSONL 批次。重载与卸载均保留项目级授权记录。

完整内容块只保存在 `assistant/block_end.block`。`assistant/message.message` 保存消息 ID 和角色，事件同时携带模型及可用的 Usage、上下文窗口和结束原因。支持原生回放的 Adapter 在块上保存可选的 `replay`，其中 `name` 和 `protocol` 来自端点规则，`payloadJson` 保存对应协议的原生数据。桌面 IPC 剔除 `replay`，CLI stdout 输出已提交的事件。

Chat Completions Adapter 对名称为 `OpenRouter` 或 `Open Router` 的供应商启用 `openrouter` 回放来源。名称匹配忽略大小写和首尾空白，独立摘要使用通用转换。正常结束或工具调用结束时，Adapter 将整条响应的有序 `reasoning_details` 数组附在最后完成的块上。只有密文时使用空文本的 thinking 块承载回放。签名和密文保存在 `payloadJson` 中，历史重建按来源校验后回传。 [Chat Completions Adapter](../runtime/model/src/gateway/openai-chat-completions-adapter.ts)

## Skill registry.json

[SkillManager](../runtime/skill/src/manager.ts) 在 Global 和每个 Project 的 `skills/` 下分别维护：

```json
{
  "version": 1,
  "skills": [
    {
      "name": "example",
      "path": "C:/Users/example/.minou/skills/example",
      "scope": "global",
      "enabled": true
    }
  ]
}
```

`name` 是直接子文件夹名，`path` 是绝对目录，`scope` 为 `global` 或 `project`。条目按名称排序，来源内名称唯一。同步以实际子目录为准，新增项默认启用，非法 registry 整体重建；初始化存在检查本身不读正文，后续同步会读 registry。

Skill 的 YAML frontmatter 提供 description。模型上下文每条 name + description 本地估算最多 500 tokens，保留名称并截断描述，不设置跨 Skill 总预算。设置页面展示完整 description，单条正文错误独立报告。`skill_load` 根据实时启用来源读取完整 SKILL.md，包含 frontmatter。

## 项目记忆

[memory 模块](../runtime/memory/src/index.ts) 使用 `sessions/<project-id>/memory/` 目录，default 与各 Project 分组独立保存，并在启动与新建 Project 时初始化空索引 `MEMORY.md`（初始内容 `# Memory\n`）。

- **索引与叶子格式**：`MEMORY.md` 仅允许一/二级标题、空行与符合 `- [文件名.md](文件名.md) - 适用场景/触发词：核心结论或避坑点` 的单行索引，硬上限 200 条（超限时仅允许净减少条数以合并精简）；非空 `MEMORY.md` 仅允许 `edit`，禁止 `write` 整文件覆盖。叶子文件须单级平铺在 `memory/` 下，以且仅以含 `name`、`description`、`type`（`user` / `feedback` / `project` / `reference`）的 YAML frontmatter 与非空 Markdown 正文构成。
- **并发、权限与归档**：系统消息通过 `<memory_md>` 与 `<memory_md_update>` 注入并增量同步 `MEMORY.md`；模型直接使用内置文件工具读写 `memory/`（即使处于 `sandbox-read-only` 模式，普通会话与 Team Router 仍获授权，Team Member 仅只读，且变更不记入 `turn/file_changes`）。读写受进程内目录公平读写锁、父目录 `.memory.lock` 与 `MemorySessionTracker` 会话级哈希守卫保护；本轮修改过 `MEMORY.md` 时，Turn 结束后在后台将未引用叶子归档到 `memory/_archive/`。记忆不保存在 workspace 数据库中。
