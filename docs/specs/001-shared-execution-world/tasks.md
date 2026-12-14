# P0 候选验证任务

**状态：候选实验任务已批准。** 2026-12-11 由受用户授权的项目经理批准。候选实现及本地契约测试可先行，真实部署与验收仍按任务依赖执行。Spike 设计见 [design.md](design.md)。

| ID | 任务与负责人角色 | 依赖 | 验收证据 | 状态 |
| --- | --- | --- | --- | --- |
| `TASK-001` | 核对锁定 DSH 源码中的 Cordis profile、工具调用链、Provider seam、测试入口和 AC-004/005 未决点。**负责人：Backend Agent；复核：PM。** | 无 | 记录文件路径、调用链、已知事实与未知项；不修改 DSH 上游仓库。 | 完成（只读勘察） |
| `TASK-002` | 建立受支持的本地验证工具链并复跑 DSH 相关契约测试。**负责人：QA Agent。** | `TASK-001` | 在独立 WSL Ubuntu 源码副本中以 Linux Node `v24.22.3`、pnpm `11.28.5` 构建宿主原生模块并复跑。限制 Vitest 并行度后的完整一轮为 47 个测试文件、1,017 个用例通过。[复现命令和初跑差异](verify-report.md#linux-基线复现)。 | 完成（上游基线） |
| `TASK-003` | 选定或准备隔离 gVisor 集群，核实 `RuntimeClass`、可调度节点、网络策略和 namespace 配额。**负责人：Platform/DevOps。** | 任务审批；目标环境授权 | 记录 `RuntimeClass` 和节点实际运行时。在目标 Pod 分别确认 A/B 的 runner、完整强制、正负对照及失败关闭，见 [gVisor 内的 DSH 单次调用策略](design.md#gvisor-内的-dsh-单次调用策略)。 | 进行中：[运行时、测试命名空间配额和出站对照通过](verify-report.md#docker-desktop-gvisor-预检)。候选 A 的原生 gVisor 单次调用及未就绪拒绝已在本地验证，候选 B 已验证本地实际绑定、只读挂载和失效绑定拒绝。A/B 的 [实际 Pod 出站对照](verify-report.md#候选实际出站的数据面对照)通过，目标环境部署隔离待核验 |
| `TASK-004` | 提供非生产 OSS 测试租户/凭证引用、已获授权的 bucket/prefix 和可清理策略。**负责人：Platform/Storage。** | 任务审批；目标环境授权 | 凭证引用可用但值不进入报告；确认 A/B 使用隔离前缀和相同 OSS 一致性域。 | 已获用户批准：杭州 `libro` 桶的 `dsh/` 测试范围。`GetBucketVersioning` 返回 200，确认从未启用版本控制。仅清理本次运行创建的对象。新源身份成功取得受限 STS 会话。存储探针与 A/B 分别使用独占运行前缀。独立清理会话按运行前缀核对归零。 |
| `TASK-005` | 准备共同 DSH profile、基线 schema 采集和原生工具调用脚本，固定 AC-004/005 的触发步骤与断言。**负责人：Backend Agent。** | `TASK-001`、支持的 Node/pnpm | 记录基线 Cordis profile、工具 schema、守卫来源和工作目录恢复入口。候选实际快照、OSS 版本传播及映射故障证据由 `TASK-008` 产出。 | 完成（公共能力配置、schema 快照和本地探针已归档，候选运行由 `TASK-008` 验证） |
| `TASK-010` | 确认 A/B 共用的 OSS 提交机制。**负责人：Backend Agent 与 Platform/Storage。** | 实验设计及任务审批；`TASK-004` | 在同一个实际 OSS 后端证明同位置追加竞争只有一次提交，重建仍能读到最新确认结果，重复内容发布改变文件版本，响应丢失按原位置和操作 ID 核对。按 [提交与执行世代的判定](design.md#提交与执行世代的判定) 记录位置竞争、世代推进、应答缺失和重建证据。此任务可与 `TASK-003` 的集群预检并行。 | 追加记录、OSS 客户端适配、投影读取与持久占用均有本地契约验证。真实 OSS 用例包含预留恢复、世代拒绝和双写者争用占用，包含 `GetBucketVersioning` 写前检查。7 项真实 OSS 存储探针通过，覆盖持久占用应答丢失后禁止启动与接替。两轮测试对象均已清理 |
| `TASK-006` | 为候选 A 编写仅供 spike 使用的 OSS `ctx.fs` 与受限 subprocess/sandbox 装配、部署及可复现测试。**负责人：Backend Agent。** | Spike design/tasks 获批；`TASK-002`、`TASK-003`、`TASK-005`、`TASK-010` | 只运行在隔离环境；同一 DSH profile；无宿主机回退；逐条 AC 报告。 | 原生 DSH、配对 Provider、主管和节点采集已在 Docker Desktop gVisor 完成候选 A 联调。存储仍为内存 OSS 传输；A/B 本地对照通过，真实 OSS 候选联调通过，目标部署另验 |
| `TASK-007` | 为候选 B 编写仅供 spike 使用的 OSS `ctx.fs` 与 POSIX SSH subprocess/sandbox 装配。不得用 `fs-ssh` 取代 OSS。**负责人：Backend Agent。** | 同 `TASK-006` 的前置任务；A/B 可并行 | 证明远端执行访问同一 OSS 权威工作区；记录同步/投影、断连和结果未知语义及逐条 AC。 | 进行中：helper 服务工厂补丁通过 83 项 SSH 回归；候选 B loopback OpenSSH、原生 DSH、SSH helper、真实 gVisor Pod 与临时 HTTP 对象后端的端到端对照通过（覆盖 read/write/edit/Bash、旧版本冲突和新建回读）。[传输中断对照](verify-report.md#候选-b-ssh-传输中断对照)通过。Alibaba OSS 候选联调及断连复跑通过，目标部署身份另验 |
| `TASK-011` | 验证命令投影的写入证据并实现变更计算，供 A/B 共用。**负责人：Backend Agent。** | `TASK-003` 的 gVisor 运行时预检；2026-12-11 受用户授权的项目经理确认合成数据和纯变更计算范围 | [投影变更判定实验](design.md#投影变更判定实验)规定同字节写入、删除重建和未修改对照，拒绝不匹配的初始清单并为效果生成 OSS 版本守卫。执行主管按 `TASK-006` 与 `TASK-007` 集成真实采集。 | 节点对照和存储发布测试通过，采集器并入 A/B 主管待完成 |
| `TASK-012` | 实现共用候选执行主管与跨实例的持久占用。**负责人：Backend Agent。** | `TASK-011` 的变更计算；2026-12-11 受用户授权的项目经理批准合成数据验证 | 覆盖并发占用、启动前版本校验、取消清理、发布后释放、失败保留及重启接替拒绝，见 [执行主管设计](design.md#执行主管与持久运行占用)。 | 共用主管已实现，7 项合成契约测试通过。真实驱动和 OSS 验证由候选实验继续完成 |
| `TASK-013` | 在 Docker Desktop 把共用主管接到一次性 gVisor Pod 和节点采集。**负责人：Backend Agent 与 Platform/DevOps。** | `TASK-011`、`TASK-012`；项目经理批准合成数据对照 | 见[真实 Pod 主管对照](design.md#docker-desktop-主管对照)。证明挂载、终止、采集和发布顺序，并测试只读与取消。 | [真实 Pod 合成主管对照及原生 DSH 集成通过](verify-report.md#原生-dsh-与真实-gvisor-联调) |
| `TASK-014` | 实现候选 A 前台 Bash 的配对 DSH Provider 及原生工具契约验证。**负责人：Backend Agent。** | 已批候选设计；`TASK-005`、`TASK-012` | 按 [候选 A 装配](design.md#候选-a-的原生-dsh-装配验收)验证实际选路、一次性调用、同步句柄、原生文件操作与 Bash 的相邻调用。 | [配对 Provider 契约及真实 gVisor 上的原生 DSH 验收通过](verify-report.md#原生-dsh-与真实-gvisor-联调) |
| `TASK-008` | 在 A/B 上运行同一原生 AC 矩阵及 ADR 并发/故障补充用例，收集路由、对象版本、结果、清理与差异证据。**负责人：QA Agent；协作：Backend、Platform/Storage。** | `TASK-006`、`TASK-007` | 每个 AC 有通过/失败和证据；未通过项不得隐藏；所有资源有 run ID 和清理回执。 | 候选 A/B [六项真实 OSS 矩阵](verify-report.md#验收矩阵)通过，目标部署另验 |
| `TASK-009` | 完成整体设计符合性审查，基于证据更新 ADR-P0-001/002 建议及 `verify-report.md`。**负责人：AI Reviewer（授权自审，不得标为独立审阅）。** | `TASK-008` | 检查 PRD、候选装配、租户边界、失败语义和回退；按仓库 AI 授权自行记录审查结论，不得将自审表述为独立审阅。 | [技术审核](production-review.md)支持候选 A，R-01 至 R-06 已有设计处置及对应 DEP 验收项；架构批准和 AI 安全设计自审已记录。目标集群的 DEP 证据与最终 `/sdd-verify` 仍未完成 |

## 当前验证报告

候选 A/B 在真实 OSS 与 gVisor 上通过六项原生验收；两份 ADR 与生产设计的架构批准、AI 安全设计自审已记录于 [部署开工门禁](production-review.md)。目标部署 `DEP-001` 至 `DEP-005`、实现与生产组合的 `/sdd-verify` 尚未完成。

## 已完成的启动工作

- P0 DSH 源码基线确认：`D:\work\deepseek-harness` HEAD 为 `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`，工作区干净。
- 只读源码勘察定位 Cordis 装配、`dsh-fs-observation-policy`、`processPath`、SSH seams 与测试入口；细节见 [DSH 兼容性参考](../../reference/dsh-compatibility.md) 和 [candidate spike design](design.md)。
- 本地 `docker-desktop` 已启用 `gvisor`（handler `runsc`）。探针 Pod Ready，节点 CRI 元数据及同一 sandbox ID 的 shim 进程均确认使用 gVisor。探针已清理。
- 受支持的 Linux 基线已复跑。使用本地 Provider 的原生工具探针确认 `AC-004` 的旧观察冲突链路及 `AC-005` 的启动前映射错误入口。两个候选仍须在 OSS 和 gVisor 组合上验收。
