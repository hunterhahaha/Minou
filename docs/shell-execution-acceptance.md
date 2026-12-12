# 统一 Shell 验收记录

依据 [Shell 执行设计](shell-execution-design.md) 第 9、10 节。下列记录区分可控事件测试和真实进程测试。源码用例在仓库根目录以 `node --experimental-strip-types runtime/tools/test/<名称>.test.ts` 运行。Windows 先执行 `npm run build:shell-runner`。Agent 和 Session 用例分别位于 `runtime/agent/test` 和 `runtime/session/test`。

## 运行环境

| 环境 | 后端及结果 |
| --- | --- |
| Windows x64，Node 24.19.0 | 自动选择 G:\PowerShell\7\pwsh.exe。shell-backend 和 pty-real 在 PowerShell 7、Windows PowerShell 5.1、cmd 上通过。普通进程按 stdout/stderr 原始字节验证，node-pty 按已解码文本验证。覆盖引号、中文、持续交互、真实退出和 Job 清理。 |
| Windows ProcessContainer | 系统 Node 24.19.0 触发 SDK 版本限制并进入受阻模式。使用项目 Electron 内置 Node 24.21.0 执行下列命令，真实 Shell 与 PTY 环境、路径隔离、自然退出和宿主自行退出通过。SDK 的 PTY 封装使用 node-pty，不能将其当作终端原始字节来源。 |
| Ubuntu 24.04，WSL2 Linux x64，Node 24.19.0 | 使用仓库已有 node-pty 源码在独立临时目录编译 Linux 模块。shell-discovery、shell-backend、process-output、shell-continuation 在 Bash 通过。pty-real 在 /bin/bash 和 /bin/sh 通过，覆盖中文、二次输入、目录和变量、退出、同组子进程清理。 |
| 未覆盖平台 | 无独立 Linux 主机和 macOS 主机。没有完成 macOS、独立 Linux、zsh 或真实 Bubblewrap 验收。Unix 清理验证限于进程组，未证明脱离终端会话的后代必然退出。 |

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& .\node_modules\electron\dist\electron.exe --no-warnings runtime/tools/test/mxc-environment.test.ts --real 2>&1 | Out-String
Remove-Item Env:ELECTRON_RUN_AS_NODE
```

## 验收用例对照

| 编号 | 测试和观察 |
| --- | --- |
| T01–T03 | shell-tools 经注册表与执行入口断言参数默认值、上下限、非法字段、快速退出、无输出、普通进程拒绝写入。 |
| T04 | tool-scheduler 记录两次创建和一次续读的开始、结束、消费顺序及峰值 1。后台继续接收输出由 shell-continuation 单独验证。 |
| T05 | shell-discovery 控制候选顺序、相对路径、无效手动路径、无候选及 Unix 回退。 |
| T06 | shell-continuation 启动真实 30 秒命令，10 秒取得首段，退出后拼接余量并核对 30 个顺序值。 |
| T07 | pty-real 以文件副作用验证首条命令只运行一次，跨调用保留环境，真实退出返回 7。 |
| T08–T09、T09a | terminal-tools 记录实际读取范围，验证达到阈值唤醒、追加不续期、退出唤醒。内存和文件分别在约 100、400、900 ms 追加，1 秒窗口内只读取一次 3072 字节。 |
| T10–T12 | terminal-tools 和 process-output 核验 100 KiB 分 7 次交付、1 MiB 边界、已读前缀、文件尾部 1 KiB 和无路径回收。 |
| T13 | terminal-tools 验证 4 MiB 文件和偏移 49152。shell-continuation 用另一个真实命令按实际交接偏移读取日志，检查全部剩余内容。 |
| T14 | 两种可控进程持续消费，达到 64 MiB 不终止，越界只终止一次。 |
| T15–T17 | terminal-tools 覆盖归属、编号碰撞、超时与两次并发创建，峰值 32，后台输出不更新 LRU。shell-continuation 补充真实超时。 |
| T18–T19 | shell-tools、sandbox-permissions、auto-approval-turn、process-turn 和 terminal-tools 验证审批拒绝、受阻模式、续写无提权、停止后续读和销毁。 |
| T20–T21 | process-output 与 terminal-tools 验证多字节边界、退出尾部、短读、模拟写满、发布冲突及临时文件删除失败重试。shell-backend 和 pty-real 区分启动失败与真实 exit 125。 |
| T22 | Windows shell-backend 隔离宿主正常和异常退出后均检查子进程消失、一个未发布日志保留、正式日志内容完整、新管理器查不到原编号。 |
| T23–T24 | test/cli 下 protocol、run 验证 run 与 continue 超时参数、白名单、按组和按名称批准、PTY 及退出清理。shell-tools 另测按目标模式拒绝续读。 |
| T25 | session-state 检查三个项目同名会话的独立写路径。真实 MXC 从自身日志偏移 4 读取并检查另一目录不可见。CLI 检查文件工具父目录与跨会话访问审批，获批原生命令沿用宿主权限。 |
| T26–T27 | terminal-tools 覆盖超限、超时、信号、未知退出码及编号复用后的迟到回调。 |
| T28–T29 | config-files、session-api 和 test/renderer/electron-shell-settings.test.cjs 验证保存、无效值、重载、清除。Electron 使用隐藏窗口重新初始化配置和 IPC，未整进程重启或手工遍历主题与缩放。CLI 验证独立超时和配置不回写。 |
| T30–T33 | process-output 验证 GBK 分块、无效 UTF-8、结束刷新、四字节字符及两种容量边界，按转换后字节断言。 |

## 审查和回归

独立审查后补充了首次取消时的编号提示、致命错误回收、发布重试、Windows 启动错误识别以及 Unix 进程组清理。Windows MXC 自然退出测试曾在断言通过后仍持有输出线程，补充清理后复测正常结束。node-pty 1.1.0 和 MXC 1.1.0 的内部句柄需要在依赖升级后复核。

以下全局检查均通过，包括 45 个真实 CLI 进程场景。执行命令为 `npm run typecheck`、`npm run build`、`npm run test:cli`。40 个回归脚本均通过，另行运行的 shell-backend、pty-real、shell-continuation、process-turn 也通过。隐藏窗口 Electron 设置测试通过，退出时提示 Windows 仍占用临时用户目录。模块回归包含 tools、agent、session 下的根级测试脚本，以及主进程配置、Team 和 preload。所有实机数据来自自动化测试。未执行人工桌面操作或真实远端模型请求。
