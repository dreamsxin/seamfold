# ADR-P0-001：文件工具与命令使用同一权威工作区

- 状态：已获架构批准（2026-12-12；范围与修订见 [部署开工签核](../specs/001-shared-execution-world/production-review.md#架构审批记录2026-12-12)）。目标环境验收与发布授权仍未完成
- 日期：2026-12-10
- 相关需求：`REQ-001`、`REQ-002`、`REQ-003`、`REQ-004`、`REQ-005`
- 计划：[P0 实施计划](../specs/001-shared-execution-world/plan.md) · [P0 PRD](../specs/001-shared-execution-world/prd.md)

## 上下文

P0 PRD 将 `ctx.fs` 的 OSS 工作区、DSH 原生文件工具和 Bash 命令的共享可见性定为验收条件。DSH 的 `FsTarget.targetKey` 是稳定不透明身份，`FsVersion` 是单独的新鲜度标识。基础写操作可不带守卫，过期写入的拒绝需要实际启用观察策略。把同一对象分别呈现为 OSS 文件、POSIX 目录项和本地缓存，不能单凭“挂载成功”推断三个视图相同。

上游分析基线的 POSIX SSH 文件 Provider 在远端文件系统运行，能参考其规范路径、辅助进程及传输语义，但不因此满足本产品的 OSS `ctx.fs` 需求。用于进程通信的 POSIX SSH 传输，不等于授权替换 `ctx.fs` 的服务提供者。

## 拟议决策

1. P0 只接受**文件工具的权威文件状态由 OSS `ctx.fs` 管理，Bash 进程能通过同一工作区读取和修改该状态**的组合。
2. 可以评估挂载、同步或远程进程传输等机制；任何机制都须证明文件工具、命令可见路径、`FsVersion` 与发布确认点之间的映射和因果关系。不将 s3fs、POSIX SSH 或 SDK 读写视为天然满足该映射。
3. 文件工具只有在命令端后续读取可见时才能返回成功。Bash 只有在文件工具后续读取可见，且先前版本守卫能识别该写入时，才能按本 ADR 所述的一致性契约报告完成。
4. 不能证明单一权威状态及版本守卫映射的实现，不属于 P0 合格方案；若候选无法满足已批准的验收条件，应提交产品规格变更供用户审批，而不是弱化验收条件。

## 候选实验输入

建议采用 [候选验证设计](../specs/001-shared-execution-world/design.md) 的 OSS 追加提交记录和每次调用的临时执行投影。真实 OSS 已证明同位置竞争、条件创建、同版本替换、同字节重写与应答丢失后核对。两个候选在 `libro` 上共用同一权威机制。采用建议仍待独立复核，目标部署须验证日志容量、可恢复占用、工作区归属和发布确认点。详见 [真实存储证据](../specs/001-shared-execution-world/verify-report.md#2026-12-12-真实-oss-存储验收)。

## 决策门槛与验证

`/sdd-design` 须记录具体运行拓扑、组件及版本，并在目标集群用同一 DSH 构建与公共 profile 基线验证候选配置：

- `write` 和 `edit` 返回后，Bash 对同一 `processPath` 的读取可见。
- Bash 成功修改或创建文件后，`ctx.fs.stat`、版本观察及随后 `read` 所见状态一致。
- `ctx.fs` 外部修改能使已观察的旧版本守卫失效；旧 `edit` 返回 `FS_STALE_VERSION`，保留命令提交的文件内容。
- 使用同一预期版本的并发替换及同一目标的条件创建，验证条件写入及原子发布。超时、失联或响应未确认时保留结果未知状态。这些用例用于 ADR 选型，产品验收项以已批准的 PRD 为准。
- 重启、卸载、缓存失效和对象覆盖行为符合定义的发布确认点。

每条用例记录工具路由、对象标识、版本值、执行路径、存储动作及操作顺序，证明跨两种访问路径的一致性。只验证单一存储 API 的 SDK 单元测试或只验证 POSIX 文件操作不构成决策证据。

## 影响

该决策保留已批准的 OSS `ctx.fs` 产品范围，为具体挂载或运行方式留下设计空间。它使版本守卫、存储可见时点及 Bash 退出语义成为 Provider 接口与部署测试的联合责任，可能要求环境外部写入后进行显式协调。任何采用平台原生 POSIX 卷作为唯一权威工作区的方案都需要先修改并重新批准产品规格。

## 状态与后续

**本 ADR 不单独授权目标环境部署或生产发布。** 架构决策已按 [签核记录](../specs/001-shared-execution-world/production-review.md#架构审批记录2026-12-12) 批准：以 OSS 追加日志为权威状态，候选 A 为 P0 默认装配；候选 B 不纳入 P0 目标装配。实现与目标验收须遵守部署设计、`DEP-001` 至 `DEP-005` 和 `/sdd-verify` 门禁。若新证据显示无法满足 PRD，应暂停并重新审查规格/ADR。

## 参考

- [DSH 文件系统与版本契约](../reference/dsh-compatibility.md#文件系统契约)
- [AWS S3 强一致性与对象更新语义](https://docs.aws.amazon.com/AmazonS3/latest/userguide/Welcome.html)
- [AWS S3 条件写入](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)
