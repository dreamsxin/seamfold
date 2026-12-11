# P0 实施计划

**状态为评审草案，阶段为 `/sdd-plan`。** 2026-12-11 用户授权开始有界的 P0 候选验证准备与任务分解；该授权不批准生产拓扑、ADR-P0-001/002 或客户数据使用。以 [已批准的产品规格](prd.md) 为验收基线。Spike 设计与任务仍须分别评审批准，候选证据完成后两份 ADR 另行评审。项目级依赖见 [分阶段实施方案](../../design/implementation-plan.md)。

## 计划基线

- `0.2.3-alpha.4` 提交 `da0d9842537f4ce472691d53ad9467eaa5a0b0a8` 是当前兼容性分析基线，不是已批准的生产依赖。建议以该提交作为两个候选的共同分析基线。在候选验证设计中锁定实际构建，并记录目标镜像、`Cordis` profile、工具快照与 Provider 装配。见 [DSH 兼容性参考](../../reference/dsh-compatibility.md)。
- 基线只固定预期形态：一个预配置的租户工作区、OSS 工作区与 gVisor 执行环境。P0 计划不预先指定用于达到该形态的传输机制和具体 Provider 装配。真实可运行配置、工作区归属、启用的 `RuntimeClass` 与原生工具 schema 快照在 `/sdd-design` 阶段确认后记录。
- P0 的契约使用 DSH 原生接口。计划中的产物为工作区 Provider、可复现测试部署和契约验收。SaaS OpenAPI 与 PostgreSQL 的物理设计在相应 P1 切片评审。

## 实施计划审查

| 顺序 | 工作项 | 完成证据 |
| --- | --- | --- |
| 1 | 确认 DSH 固定构建版本与目标环境。识别原生文件工具、shell executor、远程工作区和沙箱策略的调用关系及能力依赖。两个候选均保留 OSS `ctx.fs`，分别装配受限执行与 POSIX SSH 执行通道。 | 记录候选组合的构建基线、实际 `Cordis` profile、执行环境、原生 schema 与 Provider 选路。验证所需版本观察策略的来源；其产生的观察必须在 Bash 外部写入后仍传递给原生 `edit`。对应 `REQ-006`。 |
| 2 | 对有限候选切片分别运行文件工具 `write/edit → bash read` 与 `bash write → file-tool read`。明确相邻调用的完成确认点，并验证对端无需延时、手工同步、会话切换或额外重试，即可读取同一已确认内容。 | 在选定后端和挂载或发布组合上记录可见时点、缓存和失败行为。对应 `REQ-001` 至 `REQ-003`。 |
| 3 | 评估版本和路径契约：确认 Bash 写入如何推进 `FsVersion`，并在 `design.md` 明确 `AC-005` 使用的原生调用、触发边界和可区分错误。 | 使用配置了真实观察守卫的原生工具复现 `read → bash 更新 → edit`。在其余匹配条件仍成立时，`edit` 返回 `FS_STALE_VERSION`，`read` 确认 Bash 的提交保留。不可映射路径返回规定错误，且无宿主机或异工作区读写。对应 `REQ-004`、`REQ-005`。 |
| 4 | 基于候选实测选择技术路线。两份 ADR 在证据确认后单独获批，再以 `/sdd-design` 确认 Provider 装配、原子发布及并发失败语义，最后进入 `/sdd-tasks` 拆分 Provider 和测试部署任务。 | 记录六项验收结果和实际 Provider 选路。附启动失败、取消及受管进程清理证据。 |

## 候选验证范围与 ADR 审批门槛

P0 的产品规格及 OSS `ctx.fs` 产品目标已获批准。`ctx.subprocess`、执行 Provider 配对和工作区集成方式尚未批准。先在同一 DSH 构建及公共 profile 基线上比较保留 OSS `ctx.fs` 的两个候选拓扑；POSIX SSH 仅作为 subprocess/sandbox 传输方式，不把上游 `fs-ssh` 当成符合 OSS 需求的 Provider。

| 候选拓扑 | 必须证明的集成边界 |
| --- | --- |
| A. OSS `ctx.fs` + 执行环境内受限 `ctx.subprocess` | 命令访问实际 OSS 工作区视图。证明工具成功响应之前的发布和版本行为、文件系统缓存失效、执行 Pod 间可见性以及 `FsVersion` 更新。 |
| B. OSS `ctx.fs` + POSIX SSH `ctx.subprocess`/`ctx.sandbox` | 仅在 SSH 执行 helper 与文件 Provider 访问同一 OSS 权威状态时才是有效候选。明确谁提供执行端文件投影、版本传播、缓存/同步顺序以及 SSH 断开后的不确定结果。直接替换成 `fs-ssh` 的远程 POSIX 文件系统不满足已批准的 OSS 范围。 |

候选实验固定 DSH 构建、公共 Cordis profile 基线与原生工具 schema。通过各自的配置修订绑定候选 Provider，记录实际组合和有效配置差异。实验使用测试命名空间、隔离工作区和测试凭证。装配设计遵循 [各组件的 Provider 装配](../../design/backend/capability-seams.md#各组件的-provider-装配)，并验证缺失或不兼容的必需绑定会拒绝服务。分析基线的 DSH base profile 默认禁用 `dsh-fs-observation-policy`，须在实验 profile 中显式启用该策略，或提出由 ADR 审核的替代守卫。逐条运行 `AC-001` 至 `AC-006`，记录实际 DSH 包与 schema、Provider 选路、对象标识、版本值、路径、原子发布点、可见性及失败结果。AWS S3 条件写入文档仅参考该产品 API 的条件请求语义，不能推断 Alibaba OSS 或任何挂载式集成具备等同保证。

| ADR | 状态与评审判断 | 批准所需证据 |
| --- | --- | --- |
| [ADR-P0-001：文件工具与命令使用同一权威工作区](../../adr/ADR-P0-001-shared-execution-world.md) | 提案，**暂不建议批准 Provider 拓扑**；本计划可批准上述有限候选评测范围。 | 至少一个候选在目标运行组合中通过所有适用 AC。证明 `AC-001` 至 `AC-003` 相邻调用立即可见；`AC-004` 使用真实启用的观察守卫，返回 `FS_STALE_VERSION` 并保留 Bash 写入；另外以相同预期版本的并发提交、结果不确定及重试场景验证条件写入行为。这些用例作为 ADR 选型证据，产品验收仍按已批准的 PRD。记录选定 OSS API 的创建与条件更新能力、对象版本映射、缓存策略和部署拓扑。 |
| [ADR-P0-002：沙箱子进程的执行边界](../../adr/ADR-P0-002-sandbox-execution-boundary.md) | 提案，**暂不建议批准执行 Provider 和拓扑**。产品预期 gVisor，但目标集群 `RuntimeClass` 尚无运行验证。 | 使用候选 ADR-P0-001 同一组合。验证 DSH `ctx.sandbox` 策略、`ctx.subprocess` 启动、工作目录映射、受限模式失败关闭、取消、退出与受管进程清理；真实运行确认无宿主机回退及跨工作区路径访问。 |

`AC-005` 由设计阶段选定一个可由 DSH 原生 Bash 调用到的情形：`ctx.fs` 能解析目标，但该目标无法安全映射到执行工作区。Provider 必须在进程启动前返回可区分的映射错误，证明 shell 未启动且无宿主机或其他工作区副作用。如果目标 DSH 组合不存在这个原生调用情形，须在实现前提交 PRD 验收修改供用户批准，不能以不可测试或仅 Provider 单元测试替代。

**计划建议。** 先批准候选验证范围，再按 `/sdd-design` 和 `/sdd-tasks` 分别审批实验设计和任务。实验设计须列明环境隔离、工件归档与清理、复现命令、采集数据及停止条件。完成实验后先评审验证证据和两份 ADR，再审批生产设计与实现任务。
