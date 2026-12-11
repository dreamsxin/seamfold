# P0 候选验证任务

**状态：任务草案，待 spike `/sdd-design` 与任务审批。** 用户于 2026-12-11 授权开始任务分配和实施准备；在这份任务清单获批前，不创建 Kubernetes 资源、不提交 Provider 生产代码。Spike 设计见 [design.md](design.md)。

| ID | 任务与负责人角色 | 依赖 | 验收证据 | 状态 |
| --- | --- | --- | --- | --- |
| `TASK-001` | 核对锁定 DSH 源码中的 Cordis profile、工具调用链、Provider seam、测试入口和 AC-004/005 未决点。**负责人：Backend Agent；复核：PM。** | 无 | 记录文件路径、调用链、已知事实与未知项；不修改 DSH 上游仓库。 | 完成（只读勘察） |
| `TASK-002` | 建立受支持的本地验证工具链并复跑 DSH 相关契约测试。**负责人：QA Agent。** | `TASK-001` | 已下载并校验 Node `v24.22.3`；观察策略测试 `24/24` 通过。使用隔离 Vitest 配置收集 4 个目标套件时，SSH 文件 Provider 在 Windows 的 `file:` URI/模拟路径测试有 6 个失败，Bash 环境套件因 `dsh-environment` 构建入口不可解析未运行。Linux/WSL 依赖安装因网络超时中断；该结果不能宣称全契约通过。 | 阻塞/需在受支持 Linux 环境复跑 |
| `TASK-003` | 选定或准备隔离 gVisor 集群，核实 `RuntimeClass`、可调度节点、网络策略和 namespace 配额。**负责人：Platform/DevOps。** | 任务审批；目标环境授权 | `kubectl get runtimeclass`、节点调度和沙箱策略的脱敏证据；清理与恢复演练。 | 阻塞：当前 Docker Desktop 无 RuntimeClass；`kubectl get runtimeclass` 为空 |
| `TASK-004` | 提供非生产 OSS 测试租户/凭证引用、独立 bucket/prefix 和可清理策略。**负责人：Platform/Storage。** | 任务审批；目标环境授权 | 凭证引用可用但值不进入报告；确认 A/B 使用隔离前缀和相同 OSS 一致性域。 | 阻塞：未确认测试资源/凭证 |
| `TASK-005` | 完成 DSH 原生 profile/schema 快照，并证明观察版本经 `read → bash → edit` 到达条件写入；确定 AC-005 原生触发路径。**负责人：Backend Agent。** | `TASK-001`、支持的 Node/pnpm | Cordis profile 修订、工具 schema 摘要、守卫来源与版本证据；AC-005 若无原生场景则提交 PRD 变更供审批。 | 进行中（分析）；运行验证待 `TASK-002` |
| `TASK-006` | 为候选 A 编写仅供 spike 使用的 OSS `ctx.fs` 与受限 subprocess/sandbox 装配、部署及可复现测试。**负责人：Backend Agent。** | Spike design/tasks 获批；`TASK-002`、`TASK-003`、`TASK-004`、`TASK-005` | 只运行在隔离环境；同一 DSH profile；无宿主机回退；逐条 AC 报告。 | 待依赖解除 |
| `TASK-007` | 为候选 B 编写仅供 spike 使用的 OSS `ctx.fs` 与 POSIX SSH subprocess/sandbox 装配。不得用 `fs-ssh` 取代 OSS。**负责人：Backend Agent。** | 同 `TASK-006` | 证明远端执行访问同一 OSS 权威工作区；记录同步/投影、断连和结果未知语义及逐条 AC。 | 待依赖解除 |
| `TASK-008` | 在 A/B 上运行同一原生 AC 矩阵及 ADR 并发/故障补充用例，收集路由、对象版本、结果、清理与差异证据。**负责人：QA Agent；协作：Backend、Platform/Storage。** | `TASK-006`、`TASK-007` | 每个 AC 有通过/失败和证据；未通过项不得隐藏；所有资源有 run ID 和清理回执。 | 待依赖解除 |
| `TASK-009` | 完成独立整体设计符合性审查，基于证据更新 ADR-P0-001/002 建议及 `verify-report.md`。**负责人：PM/独立 Reviewer。** | `TASK-008` | 检查 PRD、候选装配、租户边界、失败语义和回退；两份 ADR 仍须人工分别批准。 | 待依赖解除 |

## 当前验证报告

P0 目前**未完成、未通过 `/sdd-verify`，不能批准 ADR 或生产合并**。当前证据仅证明设计、任务分解和部分上游单元测试准备完成；六项原生端到端 AC 尚无一条可标记为通过。阻塞项为：受支持的 Linux/Node 构建环境、gVisor `RuntimeClass`、非生产 OSS 工作区/凭证、实际 P0 Provider 装配，以及 `AC-005` 的原生触发场景。

## 已完成的启动工作

- P0 DSH 源码基线确认：`D:\work\deepseek-harness` HEAD 为 `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`，工作区干净。
- 只读源码勘察定位 Cordis 装配、`dsh-fs-observation-policy`、`processPath`、SSH seams 与测试入口；细节见 [DSH 兼容性参考](../../reference/dsh-compatibility.md) 和 [candidate spike design](design.md)。
- 目标为本地 Kubernetes 的 `docker-desktop`；当前 `kubectl get runtimeclass` 无资源。没有因此创建/修改任何集群资源。
- DSH 基线测试初跑受 Windows symlink 权限和 Node 版本不匹配影响。未据此声称 P0 AC 通过；须在符合基线版本的 Linux/gVisor 环境复跑。
