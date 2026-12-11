# P0 候选验证 Spike 设计

- **状态：评审草案，限于隔离候选验证；不是生产实现设计。**
- **阶段：** `/sdd-design`（spike）
- **依据：** [已批准 PRD](prd.md)、[P0 实施计划](plan.md)、[DSH 兼容性参考](../../reference/dsh-compatibility.md)
- **当前授权边界：** 用户于 2026-12-11 指示开始分配任务和实施。此授权用于启动本 spike 准备与候选验证，不批准 ADR-P0-001/002 的生产拓扑，不授权使用客户数据或生产凭证。

## 1. 目标与非目标

目标是在同一 DSH 原生工具链下，收集两种有限执行组合的决策证据，覆盖 `AC-001` 至 `AC-006`，判断 OSS `ctx.fs` 是否能与候选执行 Provider 共同满足共享执行世界。两候选都必须保留 OSS `ctx.fs`；POSIX SSH 只作为 subprocess/sandbox 传输候选。

本 Spike 不发布产品镜像、不改模型侧工具 schema、不导入 SaaS 控制面、不处理客户数据、不决定生产 Provider 或在线存储方案。任何候选结果都不自动批准 ADR 或生产实现。

## 2. 固定基线与候选

- DSH 分析基线：`0.2.3-alpha.4`，提交 `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`。已从该提交导出的源码在 WSL Ubuntu 下使用 Linux Node `v24.22.3`、pnpm `11.28.5` 通过相关基线测试，复现命令和范围见 [验证报告](verify-report.md#linux-基线复现)。候选实验仍需记录实际构建摘要、Cordis profile 和工具 schema 快照。
- 两个候选从同一 DSH Cordis profile 复制，只变更 Provider 绑定和必要的候选参数：
  - **A：** OSS `ctx.fs` + 目标执行容器内受限的 `ctx.subprocess`/`ctx.sandbox`。
  - **B：** OSS `ctx.fs` + POSIX SSH `ctx.subprocess`/`ctx.sandbox`，仅在远端执行端与 OSS Provider 访问同一权威工作区时有效。不得以 `dsh-fs-ssh` 替换 OSS `ctx.fs`。
- 上游 base profile 默认禁用 `dsh-fs-observation-policy`。AC-004 实验必须确认观察值如何进入 Provider 条件写入并由实际原子版本检查执行；只启用策略不算通过。

## 3. 隔离与安全控制

- 在经批准的测试 Kubernetes 集群使用独立 namespace、每候选独立工作区前缀和非生产凭证。每个资源附 run ID 标签；预先定义命名空间配额、网络出站范围、保留期限和清理步骤。
- 使用 gVisor `RuntimeClass`。启动前验证 RuntimeClass 存在、节点可调度和策略确实生效。当前 `docker-desktop` 集群无 `RuntimeClass`，因此只能用于非隔离的工具链准备，不能承载目标沙箱结论。
- Secret 只通过 Secret Manager/Kubernetes Secret 引用注入；禁止写入 Git、命令行参数、日志和报告。报告仅记录凭证引用、对象摘要和脱敏错误。
- 不连接生产 bucket、生产数据库或生产控制面。任何越权写入、宿主机回退、跨候选/租户读写、无法界定清理范围或结果不确定时立即停止该候选并保留证据。

## 4. 测试流程与证据

每个候选使用同一 DSH 会话和原生 `read`、`write`、`edit`、`bash` 工具。每条用例从独立、已知状态开始；相邻调用紧接执行，不允许额外同步、刷新、重试或切换会话。记录 UTC 时间、调用 ID、DSH 构建/profile/schema 摘要、候选配置摘要、实际 Provider 路由、租户/工作区不透明 ID、路径映射、操作前后对象版本/摘要、结果码、进程退出与清理状态。不得记录文件敏感内容或 Secret。

| AC | 实验步骤与通过判定 |
| --- | --- |
| `AC-001` | 新路径；原生 `write(A)` 成功后立即 Bash 读取同一路径并得到 A。 |
| `AC-002` | 原生 `read(A)`，`edit(A→B)` 成功后立即 Bash 读取 B。 |
| `AC-003` | Bash 在工作区新建文件并成功退出；立即原生 `read` 得到命令写入内容。 |
| `AC-004` | 原生读取并保留旧观察；Bash 修改文件另一部分且成功退出；不再 read，旧观察调用 edit；必须得到 `FS_STALE_VERSION`，最终内容保留 Bash 更新。 |
| `AC-005` | 用下述会话工作目录恢复路径触发原生 `bash`。断言返回 `FS_PERMISSION_DENIED`，并验证启动计数为零、会话未改绑、宿主机和其他工作区无副作用。 |
| `AC-006` | 对比锁定基线的工具名和 schema；追踪文件与 Bash 的实际 Provider、绑定工作区和租户参数，证明使用同一预绑定工作区且 schema 无租户字段。 |

ADR 选型另收集相同预期版本的并发条件写入、条件创建、响应丢失/超时及重试证据；这些是决策证据，不新增 PRD 验收项。另验证 `spawn` 句柄、stdio、退出、取消、受管进程清理、helper/SSH 失联和失败关闭。

### AC-005 原生触发与断言

1. 用独立的合成工作区创建原生 DSH 会话，初始目录为该工作区根。由测试控制端经 `ctx.workingDirectory.set` 把会话移到工作区内的空子目录，再仅移除该测试子目录。原始目录须仍能经 OSS `ctx.fs.resolve` 和 `stat` 识别为目录。
2. 构造同一原始目录的执行投影不可用场景。保留 OSS 侧的目录及元数据，以测试环境的可信绑定记录撤销执行映射。候选须证明 `processPath` 依据该绑定明确拒绝，返回 `FS_PERMISSION_DENIED`，且在失去映射后禁止使用旧路径。装配若始终返回配置中的路径字符串，该用例判为失败。
3. 通过同一会话的原生 `bash` 入口发出前台调用，省略 `workdir`，命令使用合成标记文件作副作用探针。DSH 先调用 `ctx.workingDirectory.ensure`，当前目录缺失时检查原始目录并调用 `ctx.fs.processPath`。断言工具结果为 `isError` 且 `error.info.code` 为 `FS_PERMISSION_DENIED`。核对候选内 `spawn` 调用数、执行侧启动记录和标记文件均为空，当前会话未提交目录变更。另用正常映射的独立正向对照例确认执行监听和标记探针有效。

本地探针已用原生工具注册表和真实工作目录服务跑通该链路，映射错误由本地测试替身注入。两个候选仍须在各自的真实装配和目标隔离环境复现。参见 [验收矩阵](verify-report.md#验收矩阵)。

## 5. 停止条件、工件与清理

- 任一候选若需要放宽已批准 AC、关闭安全策略、静默回退宿主机或换用非 OSS 文件 Provider，立即停止并提交规格/ADR 评审。
- gVisor、OSS 测试工作区、支持的 Node/pnpm 构建环境或观察版本守卫不可用时，仅完成静态和本地无外部副作用的准备任务；不得以普通容器或 mock 替代集群验收。
- 工件归档在功能 `verify-report.md` 或受控构建产物中：配置模板、构建摘要、原始结构化结果、脱敏日志、拓扑图和清理回执。Secret 不归档。
- 清理前确认所有受管进程终止并等待确认、执行 Pod/卷无旧写者、对象仅属于 run ID 前缀；清理结果写入报告。失联导致无法确认写者已失去存储访问时，保留工作区并标记待核对，不得强行复用。

## 6. 通过门禁

Spike 设计和 `tasks.md` 需获批后才可创建测试资源或新增/修改 Provider 代码。所有适用 AC 证据收集并完成独立设计审查后，分别评审 ADR-P0-001/002。只有 ADR 获批后，才能撰写生产 `design.md` 和实现任务。当前任务分解见 [tasks.md](tasks.md)。
