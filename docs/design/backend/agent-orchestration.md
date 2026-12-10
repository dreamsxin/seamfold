# Seamfold Agent 会话与工作流设计

本文是 SaaS 设计评审草案。P1 继续交付单会话运行时、租户隔离和两个资源池。P2 拟增加有明确输入输出的工作流模板，由 Seamfold 控制面协调，Agent 步骤在租户 DSH 核心中运行，文件和命令使用该工作区的 POSIX SSH 执行 Pod。本提案借鉴 Microsoft Agent Framework（MAF）的设计，沿用 Seamfold 的 DSH 和 Kubernetes 技术栈。见 [SaaS 整体设计](saas-architecture.md)。

## Microsoft Agent Framework 的设计取舍

| 框架机制 | 在 Seamfold 中的应用 |
| --- | --- |
| `AgentSession` 在多次 Agent 调用之间保存会话状态，支持序列化和恢复。托管应用负责校验服务端会话 ID 的归属，恢复依赖匹配的 Agent 配置。 [MAF Session][maf-session] | 保持 DSH `SessionEvent` 为对话历史来源。Seamfold 对外发放自己的会话 ID，按租户和工作区授权后解析内部 DSH 或模型供应商会话引用。恢复校验 DSH 版本、配置和持久化游标。 |
| Workflow 使用 Executor 和 Edge 建模步骤与路由。Python 图执行器在 superstep 边界提交状态，检查点记录图签名、待处理消息、执行器持久状态和待处理外部请求。 [MAF 图执行][maf-runner] · [MAF 检查点][maf-checkpoints] | 控制面保存版本化的工作流定义和运行位置。首批模板采用顺序步骤，用 PostgreSQL 事务原子提交步骤结果、检查点和下一步调度事件。出现明确的并发需求后再引入显式分支和汇合。 |
| 工作流使用请求与响应机制等待外部输入。待处理请求随检查点保留，可在恢复后重新呈现。工具 middleware 提供插入审批和校验的调用边界。 [MAF 人工参与][maf-hitl] · [MAF middleware 源码][maf-middleware] | 将需要跨 Pod 等待的审批建模为控制面步骤。DSH 原生 `ctx.approval` 继续服务当前 turn 内的交互，由授权后的网关接收回答。 |
| Skills 按目录摘要、指令、资源和脚本逐步披露。Provider 负责发现和加载，工具边界可以应用授权和审批。 [MAF Agent Skills][maf-skills] | 用既有 `ctx.skills` 和 SaaS 制品目录发布可调用摘要。指令与资源按需加载并校验固定的包摘要，脚本交由现有工作区沙箱和工具准入执行。 |

## 状态与所有权

| 状态 | 所有者与恢复凭据 |
| --- | --- |
| Agent 配置 | 控制面发布不可变配置版本，包含 DSH 兼容版本、受控插件、模型路由、Skill 版本清单和工具策略配置。会话及工作流运行引用该版本。 |
| DSH 会话 | `ctx.sessionPersistence` 保存有序 `SessionEvent` 和 flush 游标。DSH 从持久化事件恢复对话；运行时席位由现有会话写者租约独占。外部连接、工具进程和内存对象在新实例重新建立。 [DSH Session][dsh-session] · [DSH Persistence][dsh-persistence] |
| 工作流运行 | 控制面保存租户、工作区、定义版本、步骤输入输出引用、待决请求、执行状态和步骤推进游标。步骤引用 DSH 会话及其已提交游标。并发写入通过运行版本与租约世代校验。 |
| 执行操作 | 每个有副作用的步骤记录逻辑操作 ID、执行尝试、会话及工作区执行世代、执行结果或待核对状态。重试保留逻辑操作 ID，并获得新的尝试记录。大体积内容走现有制品存储，恢复时按租户与工作区授权。 |

工作流定义的节点声明输入输出、所需能力、超时和重试条件。首个评审模板依次执行只读检查、人工批准、工作区变更、验证和结果发布。Agent 的输出作为受验证的步骤数据，控制面按已发布的边决定下一步。每个步骤在执行前检查调用者或服务身份的有效授权和版本可用性。编排记录与 DSH 对话通过引用相连，内部 ID 不进入模型侧工具参数。

## 执行、审批与恢复

1. **领取步骤。** 控制面在事务内验证当前步骤版本并记录执行尝试，然后分配 DSH 槽位和工作区执行租约。运行使用已发布的模板版本。副作用步骤在下发前持久化操作 ID 和尝试状态。DSH Agent 步骤提交已持久化的会话游标和产物引用，供控制面校验。
2. **提交步骤。** 步骤结果、检查点和下一步的 outbox 记录同事务提交。队列按至少一次投递处理，消费者依据运行、步骤和已提交版本去重。流式输出可以先作为临时进度展示，恢复位置由持久化游标决定。
3. **等待审批。** 控制面审批在可重建的步骤边界产生，提交 `waiting_approval` 状态和请求记录，在当前 turn 已结束、关联操作已结算后释放该步骤的 DSH 与执行租约。请求关联租户、工作区、逻辑操作、参数摘要、目标版本、有效期和所需角色。审批 API 重新授权，原子消费同一请求并写入恢复 outbox。重复提交返回已记录结果。参数、资源版本或授权发生变化时重新评估，并按策略生成新的审批请求。
4. **恢复或核对。** 新实例从已提交检查点领取下一步。能证明未启动的步骤可按策略重试；外部系统支持幂等键时，可用同一逻辑操作 ID 查询或重试。命令已经下发但结果未知时，将步骤标记为 `needs_reconciliation`，保留证据并等待核对，暂停自动推进。数据库事务只覆盖编排记录，外部操作的结果由相应系统确认。

DSH 原生审批需要在打开的 turn 内发起并写入 `approval/asked`、`approval/decided`。P1 按 DSH 支持的生命周期管理这类等待和已占核心槽位。P2 的跨实例审批设在工作流步骤之间。将正在等待原生审批的 turn 迁移到另一 Pod，需要专门验证 DSH 的支持和恢复语义。 [DSH 原生审批][dsh-approval]

## Skill 加载与可观测性

每次编排都按租户、工作区、调用主体和配置版本解析 Skill 目录。发现阶段仅提供已授权、可调用的名称与描述。指令和资源按固定摘要加载，资源访问约束到包清单，撤销状态在读取和调用时复核。工作区自带 Skill 与平台审阅的 Skill 采用各自的调用策略，现有 DSH 工具仍负责呈现和调用。

会话网关、控制面、DSH 核心和执行 Pod 共用服务端生成的跟踪关联。追踪记录调度、审批等待、模型调用和工具操作的耗时与结果，聚合指标按低基数的服务、步骤类型和状态统计。对话、文件、工具参数及输出留在应用数据面，审计保存授权决定和关联引用。长时间等待的工作流单独计数，核心 HPA 和执行池只计入可接纳或已占用的容量。

## 分阶段验收

| 阶段 | 可验证结果 |
| --- | --- |
| P1 会话与 Skill | 相同会话能按已提交游标在替换后的 DSH Pod 恢复。核心与执行租约分别验证所属世代。跨租户会话引用、制品读取和审批响应均被拒绝。恢复保留已固定的 Skill 版本，并重新检查撤销状态。 |
| P2 顺序工作流 | 在审批等待时回收两个 Pod，并用同一请求 ID 恢复。重复审批或队列投递只推进一次。授权撤销、参数变化和审批过期阻止执行。模拟 Bash 已接收命令但连接丢失，步骤进入待核对状态并保留已有工作区内容。 |
| P2 后的扩展 | 依据模板需求评估并行、汇合和 Agent 间交接。多个访问同一工作区的分支服从现有单执行租约及写入准入。验证工作流定义升级后仍可按原版本恢复已存在运行。 |

[maf-session]: https://learn.microsoft.com/en-us/agent-framework/concepts/agents/conversations/session
[maf-runner]: https://github.com/microsoft/agent-framework/blob/main/python/packages/core/agent_framework/_workflows/_runner.py
[maf-checkpoints]: https://learn.microsoft.com/en-us/agent-framework/workflows/checkpoints
[maf-hitl]: https://learn.microsoft.com/en-us/agent-framework/workflows/human-in-the-loop
[maf-middleware]: https://github.com/microsoft/agent-framework/blob/main/python/packages/core/agent_framework/_middleware.py
[maf-skills]: https://learn.microsoft.com/en-us/agent-framework/agents/skills
[dsh-session]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/subsystems/session.md
[dsh-persistence]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/subsystems/persistence.md
[dsh-approval]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/subsystems/approval.md
