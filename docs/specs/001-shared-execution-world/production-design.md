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

## 权限与执行协议待审项

| 身份 | 拟授予能力 | 评审要验证的隔离边界 |
| --- | --- | --- |
| 部署者 | 在预先指定的节点与命名空间安装 RuntimeClass、准入策略、RBAC、网络策略和配额 | 运行中的 DSH、节点适配器和命令 Pod 均不具备修改这些资源的权限 |
| DSH 执行控制端 | 在专用执行命名空间创建、读取和按 UID 删除执行 Pod。受信任存储端持有本工作区 OSS 角色 | 禁止创建任意规格的 Pod。准入独立校验固定镜像、运行时、ServiceAccount、卷、环境来源、命名空间及节点选择。命名空间 RBAC 本身无法按名称限制 Pod 创建。参考 [Kubernetes RBAC](https://kubernetes.io/docs/reference/access-authn-authz/rbac/) |
| 节点执行适配器 | 在已登记节点对绑定的 Pod 准备投影、放行、停止、采集和核对清理 | 根据控制端身份及 `{workspace, generation, executionId, namespace, podUid, nodeUid}` 校验请求，路径由适配器从本机运行状态得出。禁止接受任意宿主路径、shell、外部地址或调用方提供的卷挂载点 |
| 命令 Pod | 运行合成验收及工作区命令，按调用策略访问投影卷 | 禁止自动挂载服务账号令牌、凭证、节点套接字及宿主目录。实际流量验证默认拒绝。参考 [Kubernetes ServiceAccount](https://kubernetes.io/docs/tasks/configure-pod-container/configure-service-account/) |

部署者提供唯一节点适配器地址和双向认证配置。控制端以节点 UID 固定受信任对端，适配器按已登记的控制端与执行命名空间拒绝未授权请求。此处记录拟议接口边界，评审须确认目标集群具备所需节点、准入和身份机制。具体接口及传输实现经设计批准后进入任务实施。

同一执行身份的幂等查询和清理可以重试。`prepare` 只在未放行的卷写入种子，`release` 只消费一次启动许可。确认停止、采集、发布、删除均验证同一执行身份。Pod 创建或发布响应丢失时按原执行身份核实，已经放行的命令不得再次启动。仅收到 Pod 删除响应无法解除持久占用。卸载命令 Pod 前先确认受管进程已停止和所需采集完成。部署者回退时先停止新命令并排空已确认的执行，保留未决记录。只允许在当前 OSS 日志格式、执行世代及绑定仍兼容时回退控制端。

## 实施任务草案

以下任务等待两份 ADR 和本设计的审批。每项仍需任务审批和对应负责人的验收记录。

| 任务 | 依赖与负责角色 | 产物与可验收结果 |
| --- | --- | --- |
| `TASK-015` 固定可运行的 DSH 装配 | ADR、部署设计批准。Backend | 在 `providers/` 提供固定构建入口与受信任 profile。用锁定原生工具 schema 对照、拒绝缺失绑定与工作区越界。生产装配加载真实版本观察策略，凭证通过部署引用提供 |
| `TASK-016` 实现部署驱动和节点适配器 | ADR、部署设计批准。Backend 与 Platform | 按执行身份准备、放行、停止、采集、清理。验证错误 UID、卷替换、启动应答丢失、取消与失联时保持占用；用 DSH 契约测试覆盖同步句柄、分离 stdio 和退出状态 |
| `TASK-017` 打包并验证目标 Kubernetes 资源 | `TASK-015`、`TASK-016`。Platform 与 Security Reviewer | 在 `deploy/` 交付固定镜像与 Kubernetes 清单，通过服务端校验和实际集群权限验证。用目标 CNI 证明命令 Pod 无令牌且无法出站；核对控制端无法修改策略、访问其他工作区或分配任意 Pod |
| `TASK-018` 运行目标验收 | `TASK-017` 与目标集群、OSS 测试授权。QA 与 Platform | 实际镜像和 profile 逐条复跑 `AC-001` 至 `AC-006`，记录版本、命令及对象证据。补齐原生取消、节点失联后的旧写者处置、回退演练和清理回执 |
| `TASK-019` 最终复核和交付 | `TASK-018`。验收责任人及独立审阅者 | `verify-report.md` 记录逐项通过、整体设计复核以及适用 CI 的结果。完成 `/sdd-verify` 人工批准后按保护分支流程合并。API 与数据库迁移在相应 SaaS 切片交付 |
