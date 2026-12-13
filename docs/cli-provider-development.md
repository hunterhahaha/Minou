# CLI 供应商与模型创建开发规格

本文定义 CLI 供应商与模型创建的功能契约、持久化约束和验收用例。实现以所链接的源码和数据库约束为准。

## 1. 背景与目标

用户应能在独立 Node CLI 中完成首次模型配置。CLI 应支持从内置模板创建兼容供应商，也应支持先创建自定义供应商，再通过独立命令逐个添加模型。两种方式保存的模型都应能通过稳定的 `modelId` 传给现有 `minou run --modelid`。

桌面与 CLI 共用供应商和模型的创建规则及同一个用户数据库。桌面 IPC 已实现的参数校验、模板选择、模型默认值和返回字段是本次提取共享逻辑的基线。 [CLI 入口](../src/cli/main.ts) · [现有 Provider IPC](../src/main/provider-ipc.ts)

## 2. 功能范围

| 操作 | 输入 | 成功结果 |
| --- | --- | --- |
| `provider list-compatible` | 可选 `--json` | 列出内置兼容供应商及各自支持的协议 |
| `provider list-models` | 可选 `--json` | 列出已保存模型的供应商、模型名称及 `modelId` |
| `provider create compatible` | 模板名称、协议、API Key 来源 | 创建一个兼容供应商及该协议的预置模型，返回供应商摘要 |
| `provider create custom` | 名称、协议、URL、API Key 来源 | 创建一个自定义供应商，返回含 `models: []` 的供应商摘要 |
| `provider add-model` | 现有供应商 ID 和一个模型的配置 | 在指定供应商下新增一条模型记录，返回新模型摘要 |

自定义创建命令拒绝模型参数，包括模型文件、模型列表和单模型参数。添加模型命令每次恰好提交一项模型配置，拒绝批量输入或重复传入模型名称以表达多个模型。

供应商和模型的编辑、删除、凭据更新、默认模型设置、远程连通性检测、外部模型目录导入和桌面界面调整均在本次范围之外。桌面自定义创建接口继续接受其现有的模型数组，桌面单模型创建接口继续按 Provider ID 添加模型。创建与添加命令沿用相同用户的数据目录。

## 3. 数据结构与命令契约

### 3.1 内置兼容目录

`minou provider list-compatible` 默认显示两列表格。使用 `--json` 时返回 `CompatibleProviderOption[]`。每个名称出现一次，单项形状为 `{ name: string; protocol: Protocol[] }`。`protocol` 沿用现有字段名，数组按模板顺序去重，供应商顺序沿用现有目录。命令直接读取内置目录，即使用户尚未配置或初始化 Minou 也可执行。

`minou provider list-models` 默认显示供应商、模型名称和 `modelId` 三列表格。使用 `--json` 时，每项形状为 `{ provider: string; name: string; modelId: string }`。列表复用数据库中的供应商及模型顺序。尚未建库或没有模型时显示空状态，JSON 返回 `[]`。查询无需建库，也不读取 API Key。

```powershell
minou provider list-compatible
```

### 3.2 供应商创建

| 字段 | 类型 | 来源与约束 |
| --- | --- | --- |
| `type` | `"compatible" \| "custom"` | 由子命令确定 |
| `name` | `string` | 去除首尾空白后非空。兼容类型按目录的确切名称匹配 |
| `protocol` | `Protocol` | 必填，允许 `anthropic_messages`、`chat_completions`、`responses` |
| `apiKey` | `string` | 从 `--api-key-env` 指定的环境变量读取，缺失或仅含空白时拒绝 |
| `url` | `string` | 自定义类型必填，须为带主机的 HTTP/HTTPS 绝对地址。兼容类型从匹配模板取得 |
| `models` | `ProviderModelInput[]` | 共享创建函数的内部输入。兼容类型使用模板模型列表，自定义 CLI 固定传入空数组 |
| `providerId` | `string` | 创建时生成的稳定 UUID，以现有 Provider ID 规则保存 |

```powershell
minou provider create compatible --name DeepSeek --protocol chat_completions --api-key-env DEEPSEEK_API_KEY
minou provider create custom --name "My Gateway" --protocol chat_completions --url "https://gateway.example.com/v1" --api-key-env GATEWAY_API_KEY
```

兼容模板按名称和协议联合查询，只使用该协议对应的 URL 与模型数组。模板仅用于新建时填充数据，目录修改不回写已保存的供应商。 [兼容模板目录与查询](../src/main/compatible-providers.ts)

### 3.3 单模型创建

| 字段 | 类型 | 默认值与约束 |
| --- | --- | --- |
| `providerId` | `string` | 必填，去除首尾空白后非空，必须引用已有供应商 |
| `name` | `string` | 必填，去除首尾空白后非空，用于实际 API 请求 |
| `supportsReasoning` | `boolean` | 必填，CLI 显式接收 `true` 或 `false` |
| `contextWindow` | `number` | 缺省为 `256000`，显式值须为正安全整数 |
| `maxOutputTokens` | `number` | 缺省为 `32000`，显式值须为正安全整数 |
| `reasoningLevels` | `string[]` | 共享接口沿用现有输入规则，缺省保存 `["low", "medium", "high"]` |
| `reasoningField` | `{ path: string[] }` | 共享接口按所属协议校验及补齐路径。默认路径见下表 |
| `modelId` | `string` | 创建时生成的全局唯一 UUID，独立于模型名称 |

可选模型参数如下，均只用于 `provider add-model`。

| 参数 | 输入格式 |
| --- | --- |
| `--context-window <tokens>` | 十进制正安全整数 |
| `--max-output-tokens <tokens>` | 十进制正安全整数 |
| `--reasoning-level <level>` | 每次指定一个等级。可重复传入以保留顺序；等级须非空、无首尾空白且互不重复 |
| `--reasoning-field <path>` | 点分隔的字段路径，例如 `reasoning.effort`，解析为 `{ path: ["reasoning", "effort"] }`，由现有协议校验器检查字段名及保留根字段 |

省略任一可选参数时，沿用相应字段的现有默认值。显式传入非法值时，命令退出失败。

| 协议 | 默认 `reasoningField.path` |
| --- | --- |
| `anthropic_messages` | `["output_config", "effort"]` |
| `chat_completions` | `["reasoning_effort"]` |
| `responses` | `["reasoning", "effort"]` |

共享接口沿用 `ProviderModelInput` 的可选值语义，即两个 Token 字段传 `null` 时使用默认值。推理配置传 `null`、空等级数组或空路径时按现有规则补齐对应默认值。模型使用所属供应商的协议。 [模型输入与结果类型](../src/preload/session-api.ts) · [推理配置规则](../runtime/model/src/reasoning.ts)

```powershell
minou provider add-model --provider-id <provider-id> --name "my-model" --supports-reasoning false
minou run --modelid <model-id> --prompt "你好"
```

### 3.4 持久化与输出

- 继续使用 `USERPROFILE` 或 Node 用户主目录下的 `.minou/providers.sqlite`，复用数据库 V3 的 `providers`、`models`、`provider_credentials` 和 `provider_settings`。字段和外键以现有建表语句为准。
- 创建供应商的共享结果沿用 `ProviderSummary`。CLI 成功结果包含 `providerId` 与 `models`，其中每个模型摘要包含 `modelId`。
- 添加单模型的共享结果沿用 `ModelAppend`。CLI 成功结果包含 `providerId`、`modelId` 和已保存的模型配置。
- 写入命令和带 `--json` 的查询命令成功时在 stdout 输出一行 JSON，退出码为 0。默认查询以表格显示结果。失败时在 stderr 输出诊断并以非零状态退出。命令输出、摘要和错误信息均不包含 API Key。

[数据库结构与默认模型规则](configuration-and-storage.md#providerssqlite) · [Provider Store](../src/main/provider-store.ts)

## 4. 核心流程

1. CLI 入口识别 `provider` 子命令，在进入 Agent 执行流程前分派。目录查询直接调用现有目录读取函数并输出结果。写入命令解析参数、校验凭据来源或模型输入格式，再按现有用户目录约定定位数据库。首次使用应能初始化空 Provider 数据库。
2. 兼容供应商创建函数校验名称和协议，查询现有模板，校验模板 URL 与模型列表，将模板内容转换为持久化输入。
3. 自定义供应商创建函数校验名称、协议、URL 和凭据。CLI 传入空模型数组。桌面 IPC 将原有模型数组交给同一函数。
4. 两种供应商创建共用记录写入逻辑。生成 Provider ID，补齐各模型的默认值并生成 Model ID，在同一个 SQLite 连接、同一个写事务中保存供应商、模型和凭据。全部提交后返回无凭据摘要。
5. 单模型创建函数按 `providerId` 查询目标供应商，使用其协议校验并补齐模型配置，生成一个 Model ID 并写入一条模型。桌面 `createModel` handler 和 CLI `provider add-model` 调用同一函数。
6. CLI 将结果写到 stdout。后续 `run --modelid` 通过正常模型选择与 Adapter 装配流程读取已保存的记录。使用设置窗口重新读取供应商列表时，也应能看到同一份配置。

## 5. 状态转换

以下状态属于单次命令的执行过程，无需新增持久化状态字段。

| 当前状态 | 条件 | 后续状态 |
| --- | --- | --- |
| 待校验 | CLI 参数、凭据来源、目录匹配或模型输入无效 | 校验失败，终止命令 |
| 待校验 | 输入有效，已取得写入所需数据 | 写入中 |
| 写入中 | 临时锁竞争，已确认前一次尝试未提交且重试次数有剩余 | 重试整次写事务 |
| 写入中 | 请求的实体和关联全部提交 | 已保存 |
| 写入中 | 遇到不可重试错误或重试耗尽 | 写入失败，已开启且未提交的事务回滚 |
| 已保存 | 成功输出结果 | 已返回 |
| 已保存 | stdout 写入失败或进程退出 | 已保存但未确认，数据库结果仍以实际提交为准 |

非法转换包括输入校验失败后继续写入、添加模型时为不存在的供应商自动建档、一条添加命令保存多条模型、写入未完成时返回成功摘要。对现有空模型供应商添加首个模型，与对已有模型的供应商追加模型，均使用同一单模型创建操作。

## 6. 不变量

1. 一个 Provider 恰好对应一个协议。每条模型只归属一个存在的 Provider，模型记录通过 `providerId` 与其关联。
2. 自定义 CLI 创建成功时该操作新增一个 Provider 和一条凭据，新增模型数为零。兼容创建成功时预置模型与所选模板的模型列表一致。单模型命令成功时恰好新增一条模型。
3. 新记录使用新生成的稳定 ID。名称用于展示或请求，名称重复不能成为定位更新或覆盖已有记录的依据。
4. 创建与添加操作没有显式设置默认模型的副作用。未设置显式默认时，有效默认模型仍按现行顺序规则计算，因此新增首个可用模型可能改变有效默认结果。
5. CLI 和 IPC 使用同一套创建校验和模型默认规则。API Key 仅进入凭据存储与现有运行时读取流程。
6. 创建供应商时，Provider、凭据和该次创建的全部模型作为一组提交。其他数据库连接只可观察到提交前的状态或完整结果。单模型追加独立提交，仅影响本次新增的模型。

## 7. 异常、并发与恢复

| 场景 | 处理与可观察结果 |
| --- | --- |
| 参数错误、环境变量缺失或仅含空白、模板不存在、模板不支持协议、URL 无效 | 报出具体错误类别，退出非零。无本次 Provider、模型或凭据写入 |
| 模型配置无效，或目标 Provider 不存在 | 退出非零。数据库中无本次新增模型 |
| 查询后目标 Provider 被另一进程删除 | 由存储写入检查或数据库外键拒绝，返回非零状态，不自动重建 Provider |
| 数据库打不开或版本不支持 | 报存储错误并退出非零。此类错误不参加锁重试 |
| 跨进程写锁冲突 | SQLite 先等待锁；仍返回临时忙状态时，在确认前次未提交后重试写事务。尝试耗尽时返回锁竞争错误，无本次记录 |
| 两个进程同时成功添加模型 | 各自生成不同的 Model ID，每次仅提交一条模型，全部已提交记录可读取 |
| 重复执行同一条创建或添加命令 | 沿用现有按新 ID 创建的语义。每次成功调用产生新记录，名称重复不触发覆盖 |
| 单模型写入中断 | 沿用现有 SQLite 写事务，未提交写入由数据库回滚，已提交记录在重启后可读 |
| 供应商创建在保存中失败或进程崩溃 | 写入异常时回滚整组。提交前进程退出时，重开数据库后这些记录均不可见。提交后进程退出时，重开数据库可读取完整记录 |
| 提交后 stdout 失败或进程退出 | 不回滚已提交数据，调用方可能未收到 ID。重新执行前应查询实际存储状态，避免因重复创建产生额外记录 |

锁等待和重试在 Provider Store 实现，桌面 IPC 与 CLI 使用同一策略。每次尝试的 SQLite 锁等待设置为 2,000 毫秒，参考仓库已有配置。写事务首次因 `SQLITE_BUSY` 失败且已确认事务未提交时，最多再尝试一次。已开始的事务须先成功回滚，再执行重试，且沿用本次操作已生成的 ID。以 SQLite 错误码判断临时锁竞争，校验失败、约束失败和提交结果不明确时直接返回错误。CLI 输出失败不触发数据库重试。

首次建库使用同一锁等待与重试规则。若另一进程先完成建库，重新取得锁后应检查并复用其已初始化的 V3 数据库。锁等待时间属于单次 SQLite 锁等待，Agent 的 `run --timeout` 仍用于 Turn 执行。 [项目已有锁等待配置](../runtime/session/src/team-store.ts)

## 8. 架构约束与修改位置

| 位置 | 计划职责 |
| --- | --- |
| `src/cli/main.ts`、`src/cli/provider-command.ts` | 接入命令分派和帮助，读取环境变量，解析参数并处理 stdout、stderr 和退出状态 |
| `src/main/provider-create.ts` | 共享兼容供应商、自定义供应商和单模型创建入口，承接现有校验、模板解析、规范化、ID 生成及摘要构造 |
| `src/main/provider-ipc.ts` | 保留 IPC 注册、现有 channel、请求和响应形状，委托共享创建逻辑 |
| `src/main/compatible-providers.ts` 与供应商资料目录 | 复用现有目录与查询 |
| `src/main/provider-store.ts` | 负责 SQLite 操作，在单事务内完成整组供应商创建，为创建相关写事务实现锁等待与有限重试。复用现有写入规则，事务内各步骤使用同一连接 |
| `test/main/provider-ipc.test.ts`、`test/cli/` | 验证现有 IPC 契约，以及实际 CLI 子进程通过共享逻辑创建和读取配置 |
| `docs/cli-usage.md`、两份 README 和项目概览 | 实现完成后更新可用命令、示例及现有能力边界 |

共享入口使用现有创建 DTO 和结果类型，接收数据库路径与创建数据。单模型创建入口还需目标 `providerId` 和单个 `ProviderModelInput`。公共逻辑不依赖 Electron 实例、IPC 事件、CLI 参数解析器或进程输出。CLI 直接调用共享函数，不经 preload 或 IPC。

复用现有 TypeScript、Node 与 SQLite 实现。无需新增依赖、数据库表、版本迁移或架构层。AgentLoop、SessionRuntime 和 Agent 执行协议不属于本次变更。

## 9. 验收标准

1. 在空用户目录运行 CLI 创建命令，可初始化 Provider 数据库并完成写入，无需先启动桌面。
2. 兼容创建按名称及协议保存模板 URL 和模型，返回的模型 ID 可被 `run --modelid` 解析。
3. 自定义创建只接受规定字段，成功结果的 `models` 为 `[]`。传入模型相关参数时命令失败，数据库中没有该次创建记录。
4. 每次 `provider add-model` 仅给指定 Provider 增加一个模型，返回真实已保存的 ID、默认值或显式值。使用无效或已删除的 Provider ID 时不产生新记录。
5. 两个入口读取同一数据库。桌面创建供应商、单模型创建以及现有 IPC 返回形状通过回归。现有 CLI 的 `run`、`continue` 与帮助行为通过回归。
6. 成功时 stdout 有且仅有一条可解析的 JSON。失败退出非零。stdout、stderr 和摘要均不含 API Key。
7. 在未初始化的用户目录执行 `provider list-compatible`，显示目录名称与去重后的协议。执行 `provider list-models` 时返回空结果。两个查询均不创建用户配置或 Provider 数据库。
8. `provider add-model` 可保存显式 Token 限制、等级列表和协议允许的推理字段路径。无效字段路径或重复等级使操作失败且没有新增模型。
9. Provider、模型和凭据的任一步写入失败时整组回滚。提交前终止进程并重新打开数据库后，无该次创建记录。并发读者无法读取部分已写入的记录。
10. 写锁释放后，等待中或重试中的命令可成功完成；持续锁竞争在重试耗尽后返回非零且没有该次新增记录。普通错误不会触发锁重试。

## 10. 测试用例

使用临时用户目录和测试专用凭据。数据库断言应检查实际行数、所属 Provider ID、保存后的值与输出 ID。需要验证模型调用时使用本地假服务。

| 用例 | 前置条件 | 操作 | 预期结果 |
| --- | --- | --- | --- |
| 列出兼容目录 | 用户目录未初始化，无 API Key | 分别执行默认命令与 `provider list-compatible --json` | 表格与 JSON 都包含与目录匹配的名称和去重协议；无数据库或配置文件写入 |
| 列出已配置模型 | 分别使用未初始化目录和已配置目录 | 执行 `provider list-models` 和 `provider list-models --json` | 未配置时返回空结果；已配置时按保存顺序显示供应商、模型名称与 ID |
| 兼容创建 | 用户目录未初始化，测试环境变量有效 | 使用目录中的名称与协议创建 | 创建数据库，保存一条 Provider、凭据和匹配模板的全部模型；摘要无凭据 |
| 兼容协议匹配 | 选取支持多个协议的模板 | 按其中一个协议创建，再用不支持的协议创建 | 成功记录使用对应协议的 URL 和模型；失败操作无新增行 |
| 自定义空列表 | 有效绝对 URL 和测试凭据 | 执行自定义创建 | 持久化 Provider 和凭据，关联模型数为 0，输出 `models: []` |
| 自定义参数边界 | 有效自定义参数 | 额外传入模型文件或模型参数 | CLI 拒绝输入，无本次 Provider、模型或凭据写入 |
| 单模型默认值 | 已创建自定义 Provider | 使用返回的 Provider ID 添加一个模型，省略可选配置 | 仅新增一条模型，Token 默认值和推理路径与协议一致 |
| 添加多个模型 | 已有 Provider | 先单次传入多个模型，再分别调用两次添加命令 | 批量调用失败；两个单次调用分别产生一条记录，Model ID 不同 |
| 无效输入 | 数据库可用 | 分别使用空白名称、无效协议、无效 URL、缺失或空白凭据、无效布尔值、未知 Provider ID | 每次退出非零，stdout 无成功摘要，相关记录数无变化，stderr 无密钥 |
| 数值边界 | 已有 Provider | 分别提交正安全整数、零、负数、小数和超出安全范围的 Token 值 | 合法值写入，非法值在校验时拒绝 |
| 显式推理配置 | 已有 Provider | 指定多个等级和合法字段路径；另测重复等级和协议保留根字段 | 合法等级按输入顺序保存，字段路径正确拆分；非法输入无新增模型 |
| 同名重复创建 | 已有同名 Provider 或模型 | 顺序重复合法命令 | 每次成功生成新 ID，已有记录不被覆盖 |
| 并发追加 | 两个独立进程共用已初始化数据库 | 并行以同一 Provider ID 添加模型 | 成功次数等于新增模型数，ID 唯一 |
| 锁等待与重试 | 另一连接持有写锁，可控制首次尝试与释放时点 | 分别在首次等待期间释放、首次忙错误后释放、持续持锁至重试耗尽 | 前两种完成一次写入，第三种退出非零且无新增记录；尝试次数符合上限 |
| 并发首次建库 | 两个进程共用空用户目录 | 并行执行创建，确保在允许的锁等待内完成 | 两次创建共用一个有效 V3 数据库，已提交的记录各自完整 |
| 并发删除目标 | 模型创建已通过目标读取 | 在写入前删除目标 Provider | 写入失败，数据库无孤立模型 |
| 整组事务回滚 | 临时数据库，具备写入故障注入点 | 分别在供应商、关联模型或凭据写入处注入非锁故障 | Provider、模型与凭据均无本次记录，且未触发锁重试 |
| 崩溃和并发读取 | 独立写进程可暂停在提交前，另一个连接读取 | 写入部分关联数据后由另一连接查询；分别在提交前终止与提交后终止写进程并重开数据库 | 提交前看不到部分记录，提交前终止后无本次记录，提交后终止则保留完整记录 |
| 提交后输出失败 | 可控制子进程 stdout | 使结果输出失败并重新打开数据库 | 已提交记录可读，CLI 不报告成功返回 |
| 跨入口读取与运行 | 同一用户目录，本地假模型服务 | CLI 创建自定义 Provider 并添加模型，重新通过桌面读取供应商，并使用该 ID 运行任务 | 桌面摘要能读取正确配置；CLI 按保存的协议、URL 和模型名称请求假服务 |
| IPC 契约回归 | 使用现有测试 IPC 端口和临时库 | 分别调用兼容创建、自定义创建（含模型）和单模型创建 handler | 现有输入、结果形状、ID 与持久化语义一致 |

实现后运行定向 Provider IPC 测试、`npm run test:cli` 和 `npm run typecheck`，并确认新增的 CLI 子进程测试进入常用验证入口。`test:cli` 已包含 `build:cli`，验收记录应分别写明测试、类型检查和构建结果。 [开发与验证指南](development.md)
