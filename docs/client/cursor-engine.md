# Cursor 官方 ACP 接入

Cursor 以 `cursor` 引擎作为普通 Bot 接入。App 和无桌面 CLI 共用 Host、Bot
配置、Core/Bridge、会话绑定及审批路由。本次为本地源码改动，没有发布或替换已安装 App。

## 准备主机

按 [Cursor 官方 ACP 文档](https://cursor.com/docs/cli/acp) 安装 Cursor Agent，
在运行 Host 的同一系统用户下执行 `agent login`。连接前先读取
`agent status --format json`，未登录时返回登录指引；后台不会主动打开登录浏览器。
TaroBird 不保存或输出该命令返回的账户资料。

在 App「设置 → 引擎程序」选择 Cursor，或使用 CLI 的 `engines set --engine cursor`
设置 Agent 完整路径。保存路径优先于 `CURSOR_EXECUTABLE`，随后自动发现
PATH 中的 `agent` / `cursor-agent`，以及常见用户安装目录。Windows 支持
`cursor-agent/agent.ps1`。应指定 Agent CLI，而非 Cursor 编辑器程序。
启动前将裸命令解析为绝对路径，拒绝相对路径和工作区中的 PATH 替身。

App「新建 Bot」选择 Cursor、模型和工作目录。Cursor 默认人工审批，
不提供幕僚长选项。CLI 操作示例见 [Host CLI](../host-cli.md#cursor-普通-bot-与主人聊天)。

## 支持行为

| 功能 | 当前行为 |
| --- | --- |
| 创建与任务 | App / CLI 复用 Bot API 和主人消息协议；Cursor 不加入 Superagent 派工 |
| 流式回复 | 增量文字、思考、工具调用及工具结果进入共享运行卡片 |
| 会话恢复 | 记录原生 session ID；下一轮新进程通过 `session/load` 续用上下文 |
| 显式恢复 | `/resume` 浏览工作区会话，`/resume session ID` 校验并绑定，`/detach` 解绑 |
| 工具审批 | 普通模式经 App 卡片或 CLI `/approve`、`/deny`；仅承诺允许一次 |
| 问答与计划 | `cursor/ask_question` 转共享问答表单；`cursor/create_plan` 等待批准 |
| 停止 | `/stop` 或 App 停止按钮发送 `session/cancel`，未终结则结束进程树并等待退出 |
| 运行中输入 | 使用 Host 持久队列，App / CLI 可管理；前轮停止并确认退出后再执行下一条 |
| 子代理与后台任务 | 原生子会话独立展示，App 任务列表与 CLI 共用按能力停止路由 |
| 原生 App 工具 | 每轮注入本机 HTTP MCP，复用共享文件、批次、组件及工作台权限和回执 |
| 用量 | 接收根 prompt 的 token、缓存及可靠 USD 增量；上下文压力独立读取，缺失数据为未知 |
| 模型配置 | 从 `agent --list-models` 发现，Bot 设置及 `/model` 共用配置校验，后续轮次生效 |
| 文件 | 主机文件路径进入任务；支持的图片以内嵌 ACP 内容发送，单张最多 5 MiB |

`normal` 等待工具审批。`bypass` 自动选择原生的一次允许选项，问答和计划
仍需回答。它不是 OS 沙箱；Cursor 不提供这里所需的沙箱 `full-auto`，
因此创建、设置和 `/yolo on` 均不接受该模式。历史 full-auto 配置按 normal 运行。
每轮使用独立原生进程，不能将进程级 allow-always 描述为跨轮次会话授权。

模型仅使用原生返回的真实 ID；目录读取失败时标记不可用，只提供引擎默认。
不借用 Codex/Claude 模型目录，不声称独立 effort 可用。通过进程参数设置
Bot 模型，避免修改 Cursor 全局模型配置。

自动恢复直接加载已绑定会话；显式绑定要求原生 CLI 支持会话列表和加载，
只接受当前物理工作区，最多检查 10 页、200 条会话。加载时的历史回放不再
发送成新回复。权限等待和初始化也可停止。超时、无效帧、断管及结果未知
不会自动重发任务。默认单轮上限一小时，遵从共享的运行时超时开关。

原生能力边界和本次验证见下文。没有额外实现旁问、历史回退或 `/goal` 目标模式。
旧 App 未显式请求 `includeCursor=1` 时，
模型与引擎目录保持兼容；CLI 和本版 App 主动请求 Cursor。

新增四项能力的协议边界与验证见 [2026-12-02 补齐记录](cursor-capabilities-2026-12-02.md)。

## 实现与验证

`src/codex/cursor-acp-client.ts` 管理有界 JSON-RPC stdio、请求超时和进程退出；
`cursor-acp-adapter.ts` 管理认证、原生会话、事件转换、审批及停止。
`cursor-tasks.ts` 管理子任务绑定，`cursor-app-tools.ts` 管理临时 MCP 及调用授权，
`cursor-usage.ts` 区分上下文压力、计费 token 和费用基线。
`src/runtime/cursor-*.ts` 管理程序与模型发现。共享状态仍归 Host/Bridge 所有。
`src/host-cli/chat.ts` 使用签名认证的 App 消息和卡片协议，不另建执行器。
持久化 Cursor 程序设置或环境变量需要 `cursor-state-v1` 运行时能力，
防止旧托管服务忽略配置。

专项测试包括真实子进程 ACP 协议对端、独立 Gateway/Bridge/Hub、
已登记 CLI 主人连接、共享命令及恢复卡片回归。App 浏览器回归使用同一
Host/worker 链路，覆盖窄屏与桌面；协议对端和模型目录在该层使用测试替身。
这些证据与安装包、物理手机、系统后台服务验收分别记录。

2026-11-28 已用本机 Cursor Agent `2026.09.18-9a7762b` 验证真实任务完成、
销毁进程后的上下文恢复、原生会话列表及绑定前加载校验。真实账号的
`--list-models` 当时返回 internal error，因此模型目录、切换及问答/计划/停止
以自动化协议对端和 Host/App 回归验证，不将它们描述为完整真实账号端到端验收。
本机缺少 Windows 原生 Host launcher 和 Rust 工具链，系统服务安装/升级
回归受 `host_directory_probe_failed` 阻塞；未改弱生产目录准入。

本地最终验证（2026-11-28）：

- 8 个专项文件、64 个测试通过，包含 ACP 生命周期、实际 Hub/Gateway/Bridge、
  已登记 CLI 主人任务与卡片回复、显式恢复/解绑、计划拒绝、停止、模型配置、
  旧运行时配置能力校验及共享命令。
- Chromium 浏览器窄屏 390 与桌面 1360 两组流程通过：创建、流式回复、
  自动恢复、一次审批、多选问答、停止后继续及切换模型，无页面异常或横向溢出。
- Host standalone 构建、App 构建、生产 TypeScript、翻译目录和 diff 空白检查通过。
- 扩展的 7 文件回归为 101 通过、4 跳过、3 失败：Codex 测试假设虚构用户
  目录存在 shim，POSIX `0600` 断言不适用于当前 Windows，符号链接创建被系统拒绝。
  系统服务与引擎设置的启动回归另受原生 launcher 缺失阻塞。
- 原始 `npm run version:check` 在 Windows CRLF 的 Cargo.lock 匹配处失败。
  Git HEAD 的版本检查通过；只读归一换行后核对工作区也通过，版本仍为 1.6.0，
  Cargo.lock 和各平台版本均未修改。

本次没有升级依赖、发布安装包或替换已安装应用。测试全部使用一次性 Host
状态；真实 Cursor 验证仅向一次性工作区发送简短任务，没有向外上传仓库改动。

## 合并上游后的复验（2026-11-29）

复验基于合并提交 `0109dcf19a51`，以下修复保留在本地，未提交或推送。
合并解决 `src/state/instance-config.ts` 的冲突时重复保留了两套校验循环，
导致缺少闭合括号，Host 构建报 `TS1005`，配置相关测试无法加载。修复为
一套校验，同时保留 Cursor/Pi/OMP 禁止 dispatcher 的限制和上游新增的
Antigravity 旧审批标记校验；新增五项配置回归覆盖这些行为。源文件冲突
标记检查未发现其他残留。

上游模型设置将不支持独立思考强度的引擎改为显示“思考强度：由模型决定”。
Cursor 浏览器测试原先依赖旧下拉框，现更新断言以匹配该界面；模型保存后
继续任务的检查仍保留。

本次验证结果：

- 九个专项文件、92 项测试通过，覆盖 ACP、Host/CLI、会话恢复、审批、停止、
  模型和运行时兼容。并行运行中其他引擎命令曾触发默认五秒超时；最终九个
  文件以单 worker 重跑全部通过，未放宽生产或测试超时。
- 六个共享能力文件、91 项测试通过，覆盖权限、模型选择、Bot 能力、
  共享引擎命令及会话恢复。
- Antigravity 无效旧审批配置的定向测试通过，其他 63 项未在该定向运行中执行。
- Chromium 窄屏 390 和桌面 1360 两套 Cursor 流程通过，覆盖创建、发送、
  流式回复、恢复、审批、多选问答、停止后继续和模型切换。
- `npm run build`、`npm run build --prefix client`、翻译检查和 diff 空白
  检查通过。只读归一 CRLF 后的版本检查通过，版本仍为 1.6.0；未修改版本文件。
- 更广的八文件测试为 453 通过、8 失败：三项 Windows 符号链接 `EPERM`、
  一项默认五秒超时、四项旧媒体兼容断言。未修复这些失败，也未通过合并前
  对照确定其来源，不将这次验证描述为全仓回归通过。

真实 Cursor 在受限环境下的 `authenticate` 返回 `Internal error`；沙箱外
登录状态、初始化、认证和创建会话均通过。原验收脚本的 25 秒任务等待曾
超时；将一次性验证脚本的单轮等待延长至 90 秒后，两次 `session/prompt`
均完成，中间销毁 Adapter 后的 `session/load` 成功。完整脚本随后在列表
阶段未完成；独立只读检查两次成功列出该工作区会话并加载校验，历史回放
包含 Agent 回复。此处记录分步成功证据及失败，不将完整脚本记为通过，
也不将真实账号的审批、问答、停止和模型切换记为完成验收。Cursor ACP
Adapter、stdio 客户端、程序解析及进程启动代码相较合并前未变化。

上述 App 自动化使用协议测试对端，不等同于 Windows/macOS/Android/iOS
安装包或真机验收；本次没有打包、安装、发布或升级依赖。
