# ADR-P0-002：沙箱子进程的执行边界

- 状态：已获架构批准（2026-12-12；范围与修订见 [部署开工签核](../specs/001-shared-execution-world/production-review.md#架构审批记录2026-12-12)）。目标环境验收与发布授权仍未完成
- 日期：2026-12-10
- 相关需求：`REQ-005`、`REQ-006`
- 计划：[P0 实施计划](../specs/001-shared-execution-world/plan.md) · [P0 PRD](../specs/001-shared-execution-world/prd.md)

## 上下文

P0 的 shell 命令必须在预绑定的工作区中执行、可跨调用确认其写入，并满足 DSH 的子进程与 `ctx.sandbox` 策略。`RuntimeClass`、远程命令传输、文件系统 Provider 和 per-call sandbox 策略分别属于不同的能力与运行层；声明使用 gVisor 不自动证明它们组合后符合契约。P0 需保留 DSH 原生工具，沙箱不支持受限执行时不得静默退化到宿主机执行。

DSH 子进程契约包含同步返回的普通进程句柄、stdio、异步启动与结果，以及独立的 `terminate` 和 `waitForExit` 清理确认。上游 POSIX SSH 组合展示一种远程辅助进程与配套文件、沙箱 Provider 的设计，但其传输和运行环境需要在目标集群复核。

## 拟议决策

1. gVisor 是 P0 验收的预期隔离环境；实现使用的具体 `RuntimeClass`、节点、执行 Pod 和 Provider 装配由 `/sdd-design` 确认。
2. DSH 的普通 shell 消费者仍使用 `ctx.subprocess`，每次调用的文件效果策略通过 `ctx.sandbox` 或 DSH 配置的对应 Provider 执行。RuntimeClass 不替代 DSH per-call policy；二者须共同验证。
3. 明确受限模式不可执行、目标路径越界、helper/传输失败或环境配置不完整时，拒绝启动或返回可识别失败，不得退回宿主机执行。默认执行环境以服务端预绑定，租户身份不由模型参数指定。
4. 可评估本地 harness 连接 POSIX SSH helper 的进程通道，也可评估其他 subprocess Provider，但它们须保持 DSH 句柄、stdio、取消与受管进程清理语义，并访问 ADR-P0-001 定义的同一 OSS 工作区。

## 候选验证后的建议

以候选 A 为 P0 默认装配。它与 B 共用受限 gVisor 执行主管、文件投影和 OSS，保留 DSH 执行 seam，同时 P0 运行路径不需要 SSH helper 的补丁、独立远端身份和租约。保留 B 的真实回环 SSH 联调证据，供独立执行池评审。部署设计在 [P0 部署草案](../specs/001-shared-execution-world/production-design.md) 中明确专用节点适配器、运行身份和网络边界。当前候选使用 Docker Desktop 的受信任节点访问，目标环境须复核生产节点适配、取消及失联恢复。

## 验证门槛

在目标 Kubernetes、节点及 `RuntimeClass` 上用所选 DSH profile 验证：

- 命令 `cwd` 与 `ctx.fs.processPath` 属于同一工作区；拒绝未映射路径及跨工作区读写。
- 有限沙箱策略实际传到执行 Provider。以同一 gVisor 镜像验证完整强制、`read-only` 和 `workspace-write` 正负对照。仅能部分强制或 runner 不可用时，受限命令失败关闭，提供未启动证据。参见 [目标 Pod 的单次调用策略预检](../specs/001-shared-execution-world/design.md#gvisor-内的-dsh-单次调用策略)。
- 通过 DSH 原生 Bash 工具验证普通 `spawn` 句柄、stdout/stderr、退出状态、调用取消和受管进程清理；即使 SSH 传输中断也不伪报已确认清理或自动重放。
- 工作区数据持久性与读写可见性按 ADR-P0-001 验证，而不是以 SSH 连接成功、Pod 就绪或 PVC 挂载成功替代。
- 执行环境按最小权限启动；向命令暴露的环境变量符合已批准的凭证清洗规则。

## 影响与状态

架构决策已按 [签核记录](../specs/001-shared-execution-world/production-review.md#架构审批记录2026-12-12) 批准：P0 采用候选 A 的 gVisor 执行边界，不把候选 B 的 SSH helper 部署到 P0 目标装配。此批准绑定记录列明的设计修订，不代表目标集群隔离验收或生产发布授权。静默无沙箱执行或跨工作区访问使验收失败；失联时须如实标记清理未确认，并在重新分配工作区前取得清理或旧执行已无法写入的证据。PTY、LSP 与 ACP 不纳入 P0。

## 参考

- [DSH subprocess 与 sandbox 契约](../reference/dsh-compatibility.md#子进程契约)
- [DSH POSIX SSH 架构基线](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/.agents/notes/implemented/architecture/2026-09-11-posix-ssh-runtime.md)
- [Kubernetes RuntimeClass](https://kubernetes.io/docs/concepts/containers/runtime-class/)
