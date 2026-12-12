# P0 部署设计草案

状态为待复核。适用 [P0 产品规格](prd.md) 的 `REQ-001` 至 `REQ-006`。以 [候选验收](verify-report.md) 和两份 ADR 的复核结果为实施输入。此草案保留单个预绑定租户工作区的 P0 范围。

## 选型与装配

建议采用候选 A 作为默认装配。A 与 B 共用 OSS 存储、投影、执行主管和 gVisor 挂载策略。A 直接使用配对的 `ctx.sandbox` 与 `ctx.subprocess`，省去 SSH 租约、远端 helper 构建补丁和网络身份管理。B 保留为通过候选验证的 POSIX SSH 传输。它继续使用 OSS `ctx.fs`，可作为后续独立执行池的验证基础。

| 能力 | Provider | Consumer 和装配位置 |
| --- | --- | --- |
| `ctx.fs` 与版本守卫 | `DshOssFileSystem`、`OssWorkspaceStore`、`AliOssWorkspaceObjects` | 受信任 DSH 进程。工作区桶、前缀、映射根和执行世代由部署装配，从凭证及静态绑定导出 |
| `ctx.sandbox`、`ctx.subprocess` | `createProjectedDshProviders` 返回的配对 Provider | 同一 DSH Context。Bash 保持原生工具与上游 sandbox executor，显式加载文件观察策略 |
| 投影运行 | `WorkspaceExecutionSupervisor` 与目标 Kubernetes 运行驱动 | 受信任的执行控制端。根据 namespace、执行 ID 和 Pod UID 绑定一次性执行 Pod 与采集记录 |
| 运行时 | Kubernetes `RuntimeClass` `gvisor` 与节点 `runsc` | 命令 Pod。单独的受限工作区挂载、只读根文件系统和控制卷、无服务账号令牌、默认拒绝网络 |

锁定实际验证过的 DSH commit `da0d9842537f4ce472691d53ad9467eaa5a0b0a8` 和其依赖。装配时声明唯一固定的 Provider 组合及其 profile 修订，校验目标运行时、OSS 桶状态及受限凭证。`processPath` 只有在受信任绑定就绪且路径属于该工作区时才返回 `/workspace` 下的实际路径。保持原生工具 schema，无租户字段或新的模型输入。部署 readiness 明确发布 8 MiB 单文件、4 MiB 日志和单工作区串行执行限制。达到上限时拒绝新写入，保留权威记录供运维处理。对于已消失目录恢复时携带旧 sandbox policy 的那次调用，保留可区分的拒绝。由 Host 完成目录恢复后，下一次显式调用再采集新策略。

## 执行与恢复

OSS 追加日志是文件与执行世代的权威状态。先暂存不可变内容对象，再按日志位置竞争预留并发布引用，读取日志确认后才返回成功。已存在文件的 `edit` 以观测版本为守卫，Bash 确认写入后推进对应文件版本。启动时先获得可恢复的执行占用，装配一个空白 Pod 卷，校验投影和实际准入后的挂载及隔离配置，再复核日志修订并放行。执行结果包含 stdout、stderr 和退出状态。取消及超时使用独立清理期限，确认进程范围停止后才采集文件和发布。未知结果保留占用和日志证据。节点失联时禁止凭租约过期重新放行，待运维确认旧执行已失去写能力再按审批流程恢复。禁止自动重放命令。

候选使用 Docker Desktop 上受信任的节点访问采集。目标部署需要专用节点执行适配器，将准备、放行、停止确认、采集和删除这些有界操作绑定到本次 Pod UID。控制端除已创建的专用执行命名空间外无 Pod 操作权限。节点适配器须单独部署和审核节点访问权限，只接受受信任控制端调用，校验任务归属和卷标识。部署目录应能固定镜像摘要、执行命名空间、CNI 策略和应用身份。命令容器不得持有节点、OSS 或 Kubernetes API 凭证。允许的 OSS 出站只属于受信任存储端。

## 待拆分的实施与验收

1. 发布固定 DSH 和 seam Provider 的可运行装配，检查缺失依赖、策略、无效路径和跨工作区请求均失败退出。
2. 实现部署驱动、节点采集和命名空间 RBAC，落实 OCI 镜像、`RuntimeClass`、默认拒绝网络及就绪探针。节点采集须验证工作区 UID、挂载和 Pod 的身份及终止证明。
3. 在目标环境用真实 OSS 复跑六项原生验收和契约用例。覆盖可写与只读挂载、无凭证、访问其他工作区被拒绝、取消、节点失联和恢复。逐项记录运行时、Provider 路由、实际版本、无副作用断言及清理回执。
4. 按 `verify-report.md` 完成整体设计复核、独立审阅和 `/sdd-verify` 审批，再交付合并。API 与数据库迁移在相应 SaaS 切片交付。
