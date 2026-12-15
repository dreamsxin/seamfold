# Seamfold 实施准备审查

**P0 意图与产品规格于 2026-12-10 获批；候选计划于 2026-12-11 获批。两份 ADR 及生产设计已于 2026-12-12 获得记录中的架构批准；2026-12-14 完成 AI 安全设计自审。** [P0 产品规格](../specs/001-shared-execution-world/prd.md) 将六项退出条件逐条关联 `REQ-NNN` 与可验证的验收条件。[P0 候选验证计划](../specs/001-shared-execution-world/plan.md)、实验设计和任务已获受委托的项目经理批准。候选 A/B 已完成真实 OSS 与 gVisor 候选验收。当前阻断项是目标部署 `DEP-001` 至 `DEP-005` 证据及最终 `verify-report.md`，不是架构审批。AI 自审不冒充独立审阅；授权与流程见 [AGENTS.md](../../AGENTS.md)。

## 文档基线

| 领域 | 实施依据 | 审查结论 |
| --- | --- | --- |
| 范围与交付 | [README 路线图](../../README.md#roadmap)、[P0 意图](../specs/001-shared-execution-world/intent.md)、[分阶段实施方案](implementation-plan.md) | P0 验证共享 OSS 工作区，P1 接入真实运行链路前依赖 P0 验收。P1 的身份、API 契约和后台样例可按各自 SDD 审批推进。 |
| 运行时与能力契约 | [能力 Seam](backend/capability-seams.md)、[DSH 兼容性参考](../reference/dsh-compatibility.md)、[DSH 原生运行与恢复](backend/agent-orchestration.md)、[SaaS 架构](backend/saas-architecture.md) | DSH 负责会话、工具、Skill 与 turn 内审批。控制面负责授权、持久化与资源分配。Microsoft Agent Framework 作为设计参考，版本与 Provider 组合仍需功能级确认。 |
| 控制面与数据 | [后端交互](backend/admin-ui-interaction.md)、[数据模型](backend/admin-data-model.md)、[技术方案](backend/admin-technical-design.md) | 已定义两套 API、作用域、异步操作与读模型。P1-A 角色矩阵、两端 OpenAPI 与数据库设计已联审。真实会话创建和恢复归 P1-B。 |
| 两套后台 | [设计系统](frontend/DESIGN.md)、[团队设计](frontend/team-console.md)与[实施方案](frontend/team-console-implementation.md)、[平台设计](frontend/platform-console.md)与[实施方案](frontend/platform-console-implementation.md)、[联调路线图](console-implementation-roadmap.md) | 两端应用、入口和会话独立，共用视觉令牌及展示组件。API 默认 `/seamfold`，团队端与平台端分别使用 `team` 和 `platform` 分组。 |
| 仓库与发版 | [贡献指南](../../AGENTS.md)、[项目目录规划](project-layout.md)、[许可证](../../LICENSE) | 目录按里程碑建立。P1-A 先评审首批 API 接口和数据库设计，P1-E 按已评审契约实现两端应用并通过跨入口验收。发布记录映射 Git 标签、实际构建提交、迁移目标及兼容范围。 |

## 开工与发布门槛

| 优先时点 | 待确认事项 | 关闭条件 |
| --- | --- | --- |
| P0 候选验证设计前 | 候选验证计划审批 | **已完成（2026-12-11）。** 已固定 DSH 构建、公共 profile 和工具 schema，并形成候选验证设计及任务。 |
| P0 生产设计前 | 候选验证与 ADR-P0-001/002 审批 | **架构设计门禁已完成（2026-12-12）；AI 安全设计自审记录于 2026-12-14。** 候选六项 AC 已通过；生产目标环境仍须完成 `DEP-001` 至 `DEP-005` 后才可最终验收。 |
| P1-A 设计与任务 | [联审记录](../specs/002-saas-identity-and-tenant-data/design-review.md)与[任务清单](../specs/002-saas-identity-and-tenant-data/tasks.md) | 2026-12-14 已通过 AI 自审。双入口共 33 个 JSON 操作，9 项需求、19 项 AC。实现和运行验证待执行。 |
| P1-B/C 运行设计 | P1 在线存储、会话与双池接替 | 通过 ADR 确认 P0 OSS 与 P1 在线 PVC 提案的衔接。定义会话创建、恢复与网关装配，明确核心槽位、执行槽位和配额的预留、超时释放、旧世代撤销及卷卸载。排队指标须覆盖具备资源资格但正等待核心容量的会话。验证旧执行仍能写卷时接替保持等待。 |
| P1-D/P1-E 写操作联调 | 审批、异步任务和制品状态 | 明确审批请求生效、失效及资源版本变化的状态转换，确认 Worker 领取后退出、外部动作结果未知和重试的可观察结果。明确 Skill 上传、发布、撤销和会话固定版本的行为。 |
| P1-A 验收前 | 真实测试库与双入口联调 | 核对 RLS、会话与邀请失效、并发额度、审计原子性和 Provider 回执丢失。使用合成数据与测试投递。 |
| 首次发版前 | 实验环境、运维记录与回退 | 随首个可运行模块提供实际构建和测试命令。预发布验证双入口、数据库迁移与故障恢复。补齐面向当期功能的部署、回退、恢复流程和发布记录。需要承载客户数据时确认保留、导出、删除与恢复目标。 |

现有文档完成项目级方案说明。功能级产物使用 `docs/specs/<NNN>-<slug>/`，已确认的选型记录在 `docs/adr/`。目录规划仅建立已进入相应阶段的运行模块和验收资产。

**当前总状态**　P0 目标部署及最终验收待完成。P1-A 设计与任务已批准，可在隔离环境开始实施。P1 的真实运行链路仍依赖 P0 验收。

## 2026-12-14 跨文档复核结论

本轮复核覆盖仓库根文档、ADR、P0/P1 功能规格、后端与前端长期设计、DSH 兼容参考和发版/目录规划。已将 P0 架构批准、AI 安全设计自审与目标部署验证分开记载，并同步 README、实施计划、P0 ADR、设计、任务及验证报告的当前状态，避免把历史待审批文字误读为现行门禁。P0 产品意图/PRD 的历史人工批准保持原记录，不由本轮改写；P1-A 意图、PRD、计划与邀请投递 ADR 已经 AI 复核批准；当前产品范围明确为双入口身份、一次性邀请、独立角色/工作区 ACL 与 workspace-count 配额，API、数据库和前端设计已按功能范围完成联审。

前端设计系统 lint 无错误，但报告 4 个 `orphaned-tokens` 警告（`border`、`control-border`、`focus`、`shadow-ink`）。这些是尚无前端实现时预留给基础 CSS 的令牌，当前组件 schema 无对应的 outline/border/shadow 属性；落地前须接入基础样式并复跑 lint，不能把当前警告记作零警告通过。
