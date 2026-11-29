# AgentBus 项目工作区

同一组 Bot 可以为多个项目执行任务，无需为每个项目复制 Bot。Bot 保存引擎、模型、角色与权限；AgentBus 小组保存成员和分工；项目目录在每次运行时确定。

## App 操作

1. 打开桌面 AgentBus，在配置页选择“小组默认工作区”。可使用常用工作区，也可通过“添加文件夹”输入或浏览当前主机的绝对路径。
2. “各 Bot 默认目录”在启动时分别解析参与者的默认目录；选择项目文件夹则让发起者和全部成员使用同一目录。
3. 在运行页通过“本次项目工作区”覆盖小组默认值。该选择只应用于这一次启动，收到启动确认后重置为沿用小组默认值。
4. 运行页显示最近一次运行中各角色的实际目录，成员记录也保留项目工作区。切换下一次项目不会改写历史。

目录属于小组所在的 Host，手机上的同名路径不是主机路径。本次改动沿用已有桌面 AgentBus 入口，没有新增 Android/iOS 的 AgentBus 管理入口。

旧小组未保存工作区选择时保留旧执行行为。选择“各 Bot 默认目录”或具体项目后启用冻结目录的执行流程。新桌面小组在支持本能力的 Host 上默认选择“各 Bot 默认目录”。保存配置及启动项目任务均检查目录可访问；不存在的目录不会自动创建。

## CLI 与 API

CLI 使用相同的本机 Host API，不需要启动桌面 App：

~~~powershell
tarobird bus run BUS_ID --text-file task.txt --revision REV --request-id RUN_ID --workspace "D:\projects\project-a"
tarobird bus run BUS_ID --text-file task.txt --revision REV --request-id OTHER_RUN_ID --workspace bot-defaults
tarobird bus show BUS_ID
~~~

--workspace 只用于 bus run。省略表示沿用小组配置；目录必须是主机上的绝对路径。bot-defaults 表示本次分别采用各 Bot 默认目录。bus show 的 JSON 包含 runs[].snapshot.execution 和 runs[].stages[].executionWorkspace，可核对实际目录与项目标识。

创建或更新小组的 JSON 可加：

~~~json
{ "executionWorkspace": { "mode": "project", "path": "D:/projects/project-a" } }
~~~

这是原有完整配置中的一个可选字段；也可设为 { "mode": "bot-defaults" }。启动 API POST /api/agent-buses/:id/runs 接受同名字段作为本次覆盖值。请求编号的幂等校验包含覆盖值；不确定响应重试时应保留原任务、版本、目录选择和请求编号。

## 执行与兼容边界

- Host 启动事务解析真实目录，按 Host 身份和真实路径计算项目标识，将发起者和每个角色的目录写入不可变快照。任务排队后修改 Bot 默认目录不会影响这次运行。
- Gateway 将目录作为引擎 workspaceOverride 传递，五种协作模式及发起者兼任成员均使用该流程。流式事件及最终附件交付使用同一个项目目录，保留既有文件访问检查。
- 成员通过已认证的 Gateway 向 Host 查询角色目录。Bus 请求仅传运行、消息、发起者和角色下标，不能指定任意目录。Host 检查对应派发、成员、停止与终态，结束或停止后的授权请求会被拒绝。
- 执行前重新检查已解析路径；目录被删除或变成指向其他位置的链接时失败，不回落到 Bot 默认目录。最初选择的别名在之后改指向其他目录，也不会改变已冻结的真实路径。
- 工作进程需声明 agent-bus.execution-workspace.v1。旧发起者重连时不会收到含新字段的任务；旧成员严格拒绝不认识的 Bus 请求。更新后应同时重启 Host 及参与 Bot 的服务。
- Hub schema 升为 29，因为旧版严格 JSON 读取器不识别新的配置和运行字段。旧数据可被新版本读取；不能用 schema 28 的 Host 打开已升级数据库。此次没有修改产品版本或发布应用。
- Host 备份保留小组配置和运行快照，并将外部项目目录列入依赖清单；项目中的源代码和其他文件仍须另行备份。

每一步继续使用现有的独立临时会话，不读取记录对话历史，不修改 Bot 默认工作区、模型、权限、预算或协作成员授权。保留既有停止和运行回执恢复规则，不会在重连后自动重新执行已交付任务。此功能不等于文件系统沙箱、账号级记忆隔离或长期项目会话恢复。

同一个小组仍只允许一项活跃运行。多个小组若同时写入同一项目，文件冲突由调用方管理。本次没有自动创建 Git worktree、跨主机分配项目或将运行路径写入项目的 AGENTS.md/CLAUDE.md。

## 回归范围

- agent-bus-workspace：中文/空格目录、主机身份、缺失目录与链接变化。
- hub-agent-bus：冻结快照、默认目录、请求幂等、角色授权、停止后拒绝、历史读取与 schema。
- gateway-agent-bus：五种模式、两个实际项目中的文件写入、重复 Bot、本地角色、旧工作进程拒绝及普通权限下附件交付。
- bus-handler、host-cli-agent-bus：成员执行目录、独立会话与 CLI 参数/响应。
- cursor-acp：原生子进程 cwd 和 ACP session/new 路径；原有恢复、审批、停止测试继续覆盖该适配器。
- client/e2e/agent-bus-real-runtime.spec.ts：生产 App → Host → Gateway → Bus，界面选择并运行两个项目，模型使用测试夹具。

浏览器及模拟引擎结果不代表真实模型账号或 Windows/macOS/Android/iOS 安装包的实机验收。

2026-11-29 本地验证记录：19 个核心测试文件共 363 项、Gateway 65 项、App 浏览器 79 项通过；Host/client 生产构建、生产类型检查、版本检查通过。版本与上传门禁脚本 13 项通过，修正了 Windows CRLF 导致版本检查误报的问题。

备份全套 27 项中 24 项通过；其余 3 项受 Windows 文件符号链接权限及源码检出中缺失的原生目录探测工具影响。新增项目备份、旧 schema 只读备份及新版拒绝测试另行复测通过。额外兼容测试 93 项通过，跨主机派发的 27 项在初始化阶段同样缺少该原生工具，未完成验证；不能将它们记为通过。未修改生产目录校验或放宽安全检查来绕过环境限制。
