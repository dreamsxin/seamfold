# Seamfold 实施准备审查

**审查结论：P0 意图可提交人工评审，实施尚未获准。** 当前首要事项是确认 [P0 产品意图](../specs/001-shared-execution-world/intent.md) 的单租户范围与六项退出条件。获批后编写 `prd.md`，将退出条件逐条关联 `REQ-NNN` 和可验证的验收条件。然后按 [SDD 流程](../../AGENTS.md) 依次完成并审批功能级 `plan.md`、适用 ADR、`design.md` 和 `tasks.md`。`verify-report.md` 随实际验收生成。

## 文档基线

| 领域 | 实施依据 | 审查结论 |
| --- | --- | --- |
| 范围与交付 | [README 路线图](../../README.md#roadmap)、[P0 意图](../specs/001-shared-execution-world/intent.md)、[分阶段实施方案](implementation-plan.md) | P0 验证共享 OSS 工作区，P1 接入真实运行链路前依赖 P0 验收。P1 的身份、API 契约和后台样例可按各自 SDD 审批推进。 |
| 运行时与能力契约 | [能力 Seam](backend/capability-seams.md)、[DSH 兼容性参考](../reference/dsh-compatibility.md)、[DSH 原生运行与恢复](backend/agent-orchestration.md)、[SaaS 架构](backend/saas-architecture.md) | DSH 负责会话、工具、Skill 与 turn 内审批。控制面负责授权、持久化与资源分配。Microsoft Agent Framework 作为设计参考，版本与 Provider 组合仍需功能级确认。 |
| 控制面与数据 | [后端交互](backend/admin-ui-interaction.md)、[数据模型](backend/admin-data-model.md)、[技术方案](backend/admin-technical-design.md) | 已定义两套 API、作用域、异步操作与读模型。角色矩阵、两端 OpenAPI、PostgreSQL 物理设计与会话创建和恢复入口仍待定稿。 |
| 两套后台 | [设计系统](frontend/DESIGN.md)、[团队设计](frontend/team-console.md)与[实施方案](frontend/team-console-implementation.md)、[平台设计](frontend/platform-console.md)与[实施方案](frontend/platform-console-implementation.md)、[联调路线图](console-implementation-roadmap.md) | 两端应用、入口和会话独立，共用视觉令牌及展示组件。API 默认 `/seamfold`，团队端与平台端分别使用 `team` 和 `platform` 分组。 |
| 仓库与发版 | [贡献指南](../../AGENTS.md)、[项目目录规划](project-layout.md)、[许可证](../../LICENSE) | 目录按里程碑建立。P1-A 先评审首批 API 接口和数据库设计，P1-E 按已评审契约实现两端应用并通过跨入口验收。发布记录映射 Git 标签、实际构建提交、迁移目标及兼容范围。 |

## 开工与发布门槛

| 优先时点 | 待确认事项 | 关闭条件 |
| --- | --- | --- |
| 进入 P0 `/sdd-specify` | P0 意图审批 | 记录人工批准。PRD 明确 `write`/`edit` 成功后的 Bash 可见性、Bash 成功退出后的 `read` 可见性、陈旧写入、无效路径及原生工具契约。 |
| P0 计划与设计 | DSH 版本、实际 profile、工作区存储与执行组合 | 固定构建提交与 profile，记录目标 `RuntimeClass` 和各 Provider 选路。确认对象存储与 Bash 写入共享的可见时点及原子版本守卫。验收组合显式提供观察守卫，证明 `FS_STALE_VERSION` 保留 Bash 已提交内容。所选组合至今只有上游静态参考，须经真实环境验证。 |
| P1-A 开工前及后台联调 | 双入口身份、API 契约和数据库设计 | 按 [SaaS 设计门槛](implementation-plan.md#saas-design-gate) 在任务拆分前评审两端 OpenAPI、物理表与迁移、角色动作矩阵和平台运营字段白名单。定稿首位管理员绑定、工作区 ACL、组织切换和未授权资源的错误语义。验证默认及自定义前缀、跨入口凭据拒绝与旧作用域请求。 |
| P1-B/C 运行设计 | P1 在线存储、会话与双池接替 | 通过 ADR 确认 P0 OSS 与 P1 在线 PVC 提案的衔接。定义会话创建、恢复与网关装配，明确核心槽位、执行槽位和配额的预留、超时释放、旧世代撤销及卷卸载。排队指标须覆盖具备资源资格但正等待核心容量的会话。验证旧执行仍能写卷时接替保持等待。 |
| P1-D/P1-E 写操作联调 | 审批、异步任务和制品状态 | 明确审批请求生效、失效及资源版本变化的状态转换，确认 Worker 领取后退出、外部动作结果未知和重试的可观察结果。明确 Skill 上传、发布、撤销和会话固定版本的行为。 |
| 首次发版前 | 实验环境、运维记录与回退 | 随首个可运行模块提供实际构建和测试命令。预发布验证双入口、数据库迁移与故障恢复。补齐面向当期功能的部署、回退、恢复流程和发布记录。需要承载客户数据时确认保留、导出、删除与恢复目标。 |

现有文档完成项目级方案说明。功能级产物使用 `docs/specs/<NNN>-<slug>/`，已确认的选型记录在 `docs/adr/`。目录规划仅建立已进入相应阶段的运行模块和验收资产。
