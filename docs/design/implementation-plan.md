# Seamfold 分阶段实施方案

**状态：项目级评审草案。** 本文用于确定实施顺序、依赖和交付门禁。P0 意图、产品规格和候选验证计划已批准，当前在执行 [P0 候选任务](../specs/001-shared-execution-world/tasks.md)。生产 ADR、设计、任务和最终验收分别按下列门禁推进。各功能按 [SDD 流程](../../AGENTS.md) 依次形成自己的 `prd.md`、`plan.md`、设计与 `tasks.md`，取得适用审批后进入实现。

实施以 [P0 共享工作区意图](../specs/001-shared-execution-world/intent.md) 和 [SaaS 整体设计](backend/saas-architecture.md) 为依据。DSH 负责 Agent loop、会话、工具、Skill 与当前 turn 的审批。Seamfold 用 [能力 seam](backend/capability-seams.md) 接入存储、租户授权和资源分配，按固定的 DSH 版本与实际启用的 Provider 组合验收。Microsoft Agent Framework 作为 [运行与恢复设计](backend/agent-orchestration.md) 的比较参考。

## 里程碑与依赖

| 里程碑 | 实施顺序与产物 | 退出证据 |
| --- | --- | --- |
| P0 · 共享工作区 | 产品意图与 PRD 获批 → 审批候选验证计划、实验设计与任务 → 验证候选组合并评审两份 ADR → 审批生产设计与任务 → 实现并完成契约测试和集群验收。 | 同一会话跑通 `write`、`edit`、`bash`、`read`，记录工具 schema、Provider 选路、路径映射、版本守卫及故障结果。 |
| P1 · SaaS 基础 | 各切片先审批产品规格与技术方案，再评审 API 接口与数据库设计，随后拆任务并实现租户身份、工作区授权、会话持久化和执行租约。P0 验收通过后接入真实 DSH 运行链路。接入按租户的 DSH 核心池、按工作区的 POSIX SSH 执行池。随后接入私有 Skill、平台受控制品、基础 MCP 路由和两套后台。 | 两个租户、不同角色及两个入口通过隔离验收。核心替换后会话可恢复，执行 Pod 可独立扩缩容并回收到零，工作区数据按约定保留。 |
| P2 · 治理 | 完善 MCP 工具 ACL、凭证注入与会话亲和。增加制品共享、发布与撤销管理。按实际需求验证 DSH 原生子 Agent、PTC 工作流。 | MCP 列表与执行授权一致，凭证留在网关的受信任边界。跨副本发布、版本固定和撤销通过验证。 |
| P3 · 成本与效率 | 在 P1 实测容量数据上接入 AI Gateway 用量和预算。对照固定空闲超时，评估按 DSH 等待原因回收与预热，并按目标运行时兼容性单独评估进程快照。见[执行沙箱内存回收与唤醒](backend/sandbox-memory-management.md)。 | 每租户用量可归因，预算生效。记录内存占用时积、节点会话容量、首次工具 P95/P99、并发唤醒和故障恢复结果。 |
| P4 · 稳定性 | 补齐控制面高可用、执行环境升级、容灾与审计演练。 | 实测故障期间存量会话行为、可恢复游标以及备份恢复时限，达到规格中批准的目标。 |

## P0 首轮实施顺序

1. **锁定基线与设计。** 以 [已分析的 DSH 提交](../reference/dsh-compatibility.md) 作为选型起点，固定实际构建的提交、依赖和镜像摘要。记录 Cordis profile 中 `ctx.fs`、`ctx.subprocess`、`ctx.sandbox` 及 shell executor 的绑定，明确所选工具 schema 基线、版本守卫来源和执行环境身份。
2. **验证候选组合。** 候选验证计划、实验设计和任务分别获批后，在受控集群中验证对象身份、`FsVersion`、条件变更、双向可见性和路径映射。记录对比证据后评审 ADR。若候选均无法满足已批准的退出条件，任何改变验收条件的替代方案先提交 PRD 变更审批。SaaS 草案中的 PVC 在线工作区与 OSS 快照另行评审。
3. **实现最小可验证部署。** 生产方案的 ADR、设计与任务获批后进入实现。 类型定义和契约用例随 Provider 放入 `providers/`。在 `deploy/` 增加可复现部署清单，使用预先绑定的单租户工作区和 `RuntimeClass`。首个可运行 PR 同步记录本地构建、契约测试和集群验证命令。
4. **提交验收证据。** 从 DSH 原生入口执行 `write` 和 `edit` 后用 `bash` 读回，再由 `bash` 创建文件后用 `read` 读回。复现 Bash 更新后旧版本 `edit` 返回 `FS_STALE_VERSION`、无效路径返回明确错误、取消后受管进程清理。将实际调用 Provider、退出结果及未通过项链接到 `verify-report.md`。

<h2 id="saas-design-gate">SaaS 开工前的 API 与数据库设计</h2>

每个 SaaS 功能按「产品规格获批 → 技术方案获批 → API 与数据库设计联审 → 任务拆分与审批 → 实现」推进。API 与数据库设计是 `/sdd-design` 的适用产物，可并行编写。评审以本次功能切片为范围，两份设计均引用相同的需求编号。

| 产物 | 内容与评审依据 |
| --- | --- |
| `docs/specs/<NNN>-<slug>/api-design.md` | 列出 Consumer、接口权限、路径和版本、请求与响应字段、错误、状态转换、幂等及兼容性。团队和平台接口分别更新 `control-plane/openapi/team.yaml`、`control-plane/openapi/platform.yaml` 的相应部分，含成功与失败样例。按 [控制面交互草案](backend/admin-ui-interaction.md) 验证两端授权边界和可配置的 `apiPrefix`。 |
| `docs/specs/<NNN>-<slug>/database-design.md` | 明确业务数据的权威来源、物理表与字段、租户复合键与约束、索引、RLS、事务边界和读模型。按 [后台逻辑数据模型](backend/admin-data-model.md) 细化新增或修改的结构，列出初始与升级迁移、回填、`schema_version` 目标、新旧代码兼容范围和失败恢复方式。可执行迁移随已获批的任务落地。 |

联审逐一核对接口字段来自哪个权威记录或读模型，写操作由哪条事务和约束保证，错误和异步状态如何映射，以及权限变更和重试时返回什么。通过后将接口、迁移、Worker、前端和验收拆为可独立验证的任务。前端可用已评审的接口样例与后端、迁移并行开发。

P0 若沿用当前共享工作区范围，按 DSH 原生工具和 Provider 契约、OSS 路径及版本语义完成其功能设计。SaaS 后台 OpenAPI 和 PostgreSQL 物理设计在引入相应能力的 P1 切片交付。

## P1 实施切片

控制面的逻辑表、事务与两端读模型见 [后台数据结构设计](backend/admin-data-model.md)。技术选型、模块划分和上线门禁见 [后台技术方案](backend/admin-technical-design.md)。

| 切片 | 计划工作 | 依赖与联调门禁 |
| --- | --- | --- |
| [P1-A · 身份与租户数据](../specs/002-saas-identity-and-tenant-data/intent.md) | 按[产品意图](../specs/002-saas-identity-and-tenant-data/intent.md)、[PRD](../specs/002-saas-identity-and-tenant-data/prd.md) 和[计划](../specs/002-saas-identity-and-tenant-data/plan.md)，在 `control-plane/` 建立双 audience 身份、租户成员/角色、首位管理员邀请投递、工作区元数据 ACL、workspace-count 配额、操作与审计契约。 | [设计联审](../specs/002-saas-identity-and-tenant-data/design-review.md)及[任务拆分](../specs/002-saas-identity-and-tenant-data/tasks.md)已通过 AI 自审。验证同组织越权、跨租户读写、跨入口凭据、邀请重放、结果未知和 workspace quota 并发。 |
| P1-B · DSH 会话 | 在 `providers/` 接入 `ctx.sessionPersistence`，使用 DSH 原生事件、持久化游标和写者世代。会话网关提供重连续传和授权路由。 | 依赖 P1-A。核心异常退出后按已提交游标恢复；旧世代无法写入；打开的审批按原生 turn 生命周期结算或失效。 |
| P1-C · 核心与执行池 | 核心池控制器根据 HPA 目标增减槽位，排空后回收。执行控制器按工作区队列分配 POSIX SSH Pod、卷和有期限的租约。 | 依赖 P1-A/B 和在线存储决策。验收独立扩容、租约接替、排空、休眠唤醒、旧执行环境失联和结果不确定时不自动重放。 |
| P1-D · 私有 Skill、平台制品及 MCP | 版本化存储租户 Skill，按租户和版本接入 `ctx.skills`。受控制品进入 DSH profile，记录摘要和兼容版本。MCP 先实现租户绑定路由。 | 依赖 P1-A/B。验证跨租户读取拒绝、会话版本固定、撤销生效与基础 MCP 路由的归属检查。 |
| P1-E · 团队与平台后台 | 在 `web/` 分别交付团队使用后台和内部平台管理与运维后台。各自使用独立入口、登录会话与主机限定 Cookie，分别消费 `/seamfold/api/v1/team` 和 `/seamfold/api/v1/platform`。首条交付链路为平台开通租户 → 团队进入工作区 → 打开原生 DSH 会话 → 平台查看运行状态。 | 相关设计与任务获批后，可用已评审的接口样例联调页面。正式联调随 P1-B/C/D 补齐。验证跨入口凭据失效、团队切换组织时丢弃旧响应、平台只见运营数据、审批和异步操作反馈准确。 |
| P1-F · 运行观测与 Agent Trace（规划项） | 按[平台运行观测与 Agent Trace 设计](backend/runtime-observability-tracing.md) 经独立 SDD 建立 OpenTelemetry 技术 trace、DSH Agent 领域事件、指标/告警、授权回放、离线回归与灰度止损。 | 依赖 P1-A/B 的身份、会话和事件游标契约以及 P1-C 的执行/操作引用。先确认 DSH hook、事件 schema、数据分级与 retention；验证租户隔离、内容默认关闭、跨服务关联、Trace 不冒充审计/恢复日志及 replay 不触发真实副作用。 |

后台实现依据 [团队使用后台](frontend/team-console.md)、[SaaS 平台管理与运维后台](frontend/platform-console.md)、[设计系统](frontend/DESIGN.md) 和 [控制面交互](backend/admin-ui-interaction.md)。两端可共用基础组件和控制面部署，各自消费所属版本化 API。[API 前缀与转发约定](backend/admin-ui-interaction.md#api-prefix) 统一入口规则、控制面路由和前端基地址。具体交付顺序与验收见 [团队后台实施方案](frontend/team-console-implementation.md) 和 [平台后台实施方案](frontend/platform-console-implementation.md)。跨端联调顺序和试运行门槛见 [团队与平台后台实施路线图](console-implementation-roadmap.md)。

## 关键决策与交付门禁

| 决策 | 所需证据 | 最晚确认时点 |
| --- | --- | --- |
| DSH 兼容基线与目标沙箱 | 实际 profile、原生工具 schema 快照、目标 `RuntimeClass` 与执行组合的路径、退出、取消及隔离验证。 | P0 设计定稿前。 |
| OSS 在线语义与 SaaS 存储选型 | 双向可见性、版本冲突、命令写回、节点失联与重建实测。若 SaaS 选 PVC 在线、OSS 备份，记录快照完成点、卷接替与恢复语义。 | OSS 行为在 P0 实现前确定；SaaS 选型在 P1-C 开工前完成 ADR。 |
| 会话写入与执行租约 | 定义发放、续约、排空、旧世代拒绝及外部副作用结果未知的处置，验证核心和执行池分别故障的行为。 | P1-B/C 设计定稿前。 |
| 两套后台的身份与数据投影 | 入口、OIDC 用途、权限矩阵、API 前缀、审计与审批归属；分别验证跨入口凭据、跨租户资源、旧作用域请求和受限内容。 | P1-A/E 的契约及设计定稿前。 |
| 容量目标与上线条件 | 收集工作区排队、卷挂载、SSH 就绪、HPA 扩容、排空和会话恢复耗时，按压测证据确定上限和服务目标。 | P1 试运行结束、正式上线前。 |
| 在线 Agent 质量与 Trace 治理 | 确认 DSH 生命周期 hook、Trace/SessionEvent/Audit 分界、正文采集授权、租户保留删除、离线回放安全、回归门槛与灰度止损。 | P1-F API/database 设计及任何运行数据采集实现获批前。 |

验证按契约、集成、端到端和故障场景递进。各功能的 `verify-report.md` 记录需求编号、实际版本、配置、操作与可观察结果。上线先在预发布环境重放验收，再用受限租户试运行。升级按租户滚动排空并保留可恢复游标；回退前验证上一个版本可读取已持久化事件和配置。遇到确认不兼容的持久化变更时，按批准的迁移与恢复方案处置。

P0 的两份 ADR、部署设计和内部接口已完成架构审批；AI 安全设计自审结论及适用范围见 [P0 部署开工门禁](../specs/001-shared-execution-world/production-review.md#当前设计复核2026-12-14)。当前 P0 阻断项为目标部署 `DEP-001` 至 `DEP-005` 证据及最终 `/sdd-verify`。跨文档核对和其他待决项见 [实施准备审查](implementation-readiness-review.md)。
