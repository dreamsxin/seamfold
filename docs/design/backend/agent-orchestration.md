# DSH 原生 Agent 运行与恢复设计

Seamfold 以 DSH 的 Agent loop 为核心。会话、工具、Skill、审批及可选的子 Agent 和工作流均沿用 DSH 接口。Seamfold 的控制面负责租户授权、资源分配、持久化服务和运行生命周期。Microsoft Agent Framework 提供会话状态、检查点和人工参与的设计参考。整体服务和数据边界见 [SaaS 整体设计](saas-architecture.md)。在线运行采集、Agent 行为时间线与回放治理见[平台运行观测与 Agent Trace 设计](runtime-observability-tracing.md)；trace 不替代本设计中的 DSH SessionEvent 恢复游标。

## 能力归属

| 能力 | DSH | Seamfold |
| --- | --- | --- |
| 对话与会话 | Agent loop、turn、工具调用和有序 `SessionEvent`。 | 将 SaaS 会话 ID 映射到已授权的 DSH 会话。通过 `ctx.sessionPersistence` 持久化原生事件和 `flush` 游标，管理租约和恢复。 |
| 文件与命令 | 使用 `ctx.fs`、`ctx.subprocess`、`ctx.sandbox` 与既有工具。 | 为工作区绑定同一个 POSIX SSH 执行环境，校验租约、空间配额和调用策略。 |
| Skill 与插件 | `ctx.skills` 解析目录及内容，Cordis 装配受控插件。 | 按租户提供版本化 Skill 清单和制品授权，在配置版本中固定 DSH、插件及模型路由。 |
| 工具审批 | 在当前 turn 调用 `ctx.approval`，由 DSH 记录 `approval/asked` 和 `approval/decided`。 | 将审批请求交给有权用户，按照当前身份、会话和请求状态把回答送回该 turn。 |
| 子 Agent 与工作流 | `ctx.subagents` 管理子会话树和执行。可选的 `ctx.workflowEngine` 通过 PTC 运行编排脚本，由 DSH 负责调用、进度、取消与清理。 | 按租户和根会话树限制子 Agent 数量、模型用量和执行并发。原生工作流按部署配置启用，通过兼容性验证后列入交付。 |

对应上游契约见 [会话][dsh-session]、[持久化][dsh-persistence]、[审批][dsh-approval]、[子 Agent][dsh-subagents] 和 [工作流][dsh-workflow]。

## 会话、审批与恢复

1. 用户通过网关进入会话。控制面校验租户、工作区和会话权限，分配一个 DSH 核心槽位，并按需分配工作区的 SSH 执行 Pod。一个槽位承载一个根会话及该实例管理的子会话。子 Agent 使用量计入该租户及根会话配额。
2. `ctx.sessionPersistence` 保存原生事件，由持久化服务以写者世代、事件序号和 `flush` 游标约束追加。客户端重连以已提交游标为准。恢复时重新加载可用的 DSH 配置、插件和 Skill 版本，并重新绑定授权后的执行环境。
3. 原生审批等待期间保留打开的 turn 和核心槽位。网关重新校验答复者权限，用 DSH 请求 ID 将答复绑定到原会话和操作，按一次性决定处理重复答复。拒绝、超时、撤销和目标变化按 DSH 生命周期与租户策略结算。计划缩容排空时等待该 turn 结算，或按策略取消后释放资源。
4. Pod 异常退出后从最后已提交的事件恢复。打开的审批或工具调用按中断处理，外部操作结果不确定时暂停后续依赖操作并核对。完成验证后需要继续的动作重新按当前权限提交。历史事件用于恢复对话和界面状态。

DSH 工作流的会话记录提供运行进度与中断证据。跨 Pod 恢复范围以已提交的会话事件为界。启用 `workflow-ptc` 前，验证其 Node PTC helper、控制通道和取消机制在所选 `RuntimeClass` 与 POSIX SSH 组合下可用。工作流和子 Agent 使用同一租户绑定，涉及同一工作区的写入通过 SaaS 的执行租约与写入准入协调。若上游组合无法在目标环境执行声明的策略，部署拒绝启用该能力。 [DSH 工作流][dsh-workflow] · [DSH PTC 实现][dsh-ptc]

## 对 Microsoft Agent Framework 的借鉴

| 参考设计 | Seamfold 的取舍 |
| --- | --- |
| `AgentSession` 将状态与实例生命周期分开，恢复依赖匹配的 Agent 配置。 | 用 DSH 事件和持久化游标恢复，并校验配置版本及会话归属。 |
| 检查点定义恢复边界，人工请求可随工作流状态保存。 | 首版选已提交的 DSH 会话事件为恢复边界，当前 turn 用原生审批。若出现跨 Pod 长期等待的产品需求，先验证 DSH 的恢复契约，再确定适用的最小扩展。 |
| Skill 逐步披露摘要、指令和资源。 | 用 `ctx.skills` 发布已授权摘要，按需加载固定版本的内容，脚本沿用工作区工具策略。 |

[MAF 会话][maf-session] · [MAF 检查点][maf-checkpoints] · [MAF 人工参与][maf-hitl] · [MAF Skills][maf-skills]

## 交付与验收

| 范围 | 验收 |
| --- | --- |
| P1 托管 DSH | 同一租户核心扩容后新会话能分配。计划替换后会话按已提交游标恢复。跨租户会话、Skill 和审批响应被拒绝。 |
| P1 异常处置 | 审批等待占用原核心槽位。重复答复只结算一次。核心或 SSH 失联时保留可核对的状态，已下发且结果未知的操作只在确认结果后继续。 |
| 可选原生工作流 | 按实际需求启用 DSH 子 Agent 与 PTC 工作流。验证租户范围、工作区一致性、资源上限、取消清理及中断呈现。 |

[dsh-session]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/subsystems/session.md
[dsh-persistence]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/subsystems/persistence.md
[dsh-approval]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/subsystems/approval.md
[dsh-subagents]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/subsystems/subagent.md
[dsh-workflow]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/subsystems/workflow.md
[dsh-ptc]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/workflow/workflow-ptc/README.md
[maf-session]: https://learn.microsoft.com/en-us/agent-framework/concepts/agents/conversations/session
[maf-checkpoints]: https://learn.microsoft.com/en-us/agent-framework/workflows/checkpoints
[maf-hitl]: https://learn.microsoft.com/en-us/agent-framework/workflows/human-in-the-loop
[maf-skills]: https://learn.microsoft.com/en-us/agent-framework/agents/skills
