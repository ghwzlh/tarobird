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

当前没有 Cursor 结构化 token、费用、额度数据；`/usage` 和 `/status` 明确提示
主机预算无法追踪或限制 Cursor 任务。没有额外实现原生 steer、旁问、
历史回退或 `/goal` 目标模式。旧 App 未显式请求 `includeCursor=1` 时，
模型与引擎目录保持兼容；CLI 和本版 App 主动请求 Cursor。

## 实现与验证

`src/codex/cursor-acp-client.ts` 管理有界 JSON-RPC stdio、请求超时和进程退出；
`cursor-acp-adapter.ts` 管理认证、原生会话、事件转换、审批及停止。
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
