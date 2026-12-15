# Seamfold SaaS 整体设计

状态为评审草案。本文覆盖面向组织的多租户托管服务，提出数据与扩展管理、DSH 核心扩缩容和 POSIX SSH 执行扩缩容方案。当前上游分析基线为 `0.2.3-alpha.4`，各 Provider 的源码位置和限制见 [DSH 兼容性参考](../../reference/dsh-compatibility.md)。P0 的交付范围见 [共享执行工作区意图](../../specs/001-shared-execution-world/intent.md)。DSH 原生会话、审批及可选工作流的运行边界见 [DSH 原生 Agent 运行与恢复设计](agent-orchestration.md)。平台运行观测、Agent trace、回放与线上评估见[平台运行观测与 Agent Trace 设计](runtime-observability-tracing.md)（评审草案）。

[团队使用后台](../frontend/team-console.md) 与 [SaaS 平台管理与运维后台](../frontend/platform-console.md) 使用独立 Web 应用、入口和登录会话。团队端面向组织内使用与管理，平台端面向租户治理、发布和运营，仅消费获授权的运营投影。两端通过各自的版本化 API 接入控制面，共用默认的 `/seamfold` 产品前缀。详见 [API 前缀与转发](admin-ui-interaction.md#api-prefix)。

## 服务边界

运行时和控制面沿用 DSH 的 Service Definition、Service Provider 和 Consumer 三方结构。**所有运行时 Provider 和 SaaS 基础设施适配器都必须实现对应的 DSH seam 协议**；PostgreSQL、OSS、CSI、Kubernetes、OIDC、MCP 和模型端点只能通过适配器接入。后台替换 Provider 时，Consumer、原生工具 schema、两套后台 API 和租户数据边界保持不变。各能力的职责、装配和无障碍切换验收见 [能力 Seam 设计](capability-seams.md)。

组织作为租户。每位用户通过 OIDC 登录并在服务端获得组织成员关系和工作区权限。用户可创建工作区、发起或恢复 Agent 会话、发布 Skill 版本。租户管理员管理本组织成员、权限、Skill 和受支持的插件，并查看配额与用量。平台管理员在独立后台治理租户、调整平台额度和管理平台制品。

```mermaid
flowchart LR
    User[组织成员和管理员] --> Team[团队使用后台入口]
    Team --> Gateway[团队 OIDC 与会话网关]
    Operator[平台管理和运维人员] --> Ops[平台后台与内部身份入口]
    Ops -->|平台管理 API| Control
    Gateway -->|团队 API| Control[独立控制面]
    Gateway --> Core[租户专属 DSH 核心 Pod]
    Control --> CorePool[DSH 核心池控制器]
    Control --> ExecPool[执行 Pod 控制器]
    Control --> DB[(PostgreSQL)]
    CorePool --> Core
    ExecPool --> Exec[工作区专属 POSIX SSH 执行 Pod]
    Core -->|固定到分配的 SSH endpoint| Exec
    Core -->|会话存储与制品 API| Control
    Control --> Objects[(OSS 与制品仓库)]
    Exec --> Volume[(工作区持久卷)]
    Volume -->|快照和备份| Objects
```

| 组件 | 职责 |
| --- | --- |
| 入口与会话网关 | 校验 OIDC 发行者、受众、有效期及签名，解析服务端租户上下文。接收 API 和 WebSocket 请求，按授权后的会话所有者转发。 |
| 独立控制面 | 管理组织成员、工作区、会话分配、配额、制品启用和审计。以 PostgreSQL 保存期望状态与租约，控制器幂等地与 Kubernetes 状态对账。 |
| DSH 核心 | 按租户运行受管的 Cordis 组合。DSH 负责 Agent loop、模型和工具调用、会话、Skill、审批及启用的原生工作流。通过窄权限存储 API 持久化会话事件。 |
| POSIX SSH 执行 Pod | 每个 Pod 独占一个工作区的执行租约，运行 SSH 服务、受管 DSH helper 和用户命令。SSH 仅接受获授权的核心 Pod 的私网连接。用户进程与 SSH 管理端使用分离的系统身份，helper、主机密钥和管理端点位于用户进程无法访问的范围。 |

## 租户和用户数据隔离

租户由已验证的登录会话和成员关系确定。切换组织时由服务端重新校验并签发带该租户范围的新会话。每次读取、写入、导出、订阅和执行都检查租户及工作区权限。即使调用者持有同租户其他用户的资源 ID，也要经过会话可见性与工作区授权检查。批处理、后台任务和 WebSocket 重连沿用这些范围。模型侧工具保留基线 schema，租户上下文沿已认证的内部请求传播。

| 数据或资源 | 存储与隔离方式 |
| --- | --- |
| 组织、成员、工作区、会话索引、配置和审计 | PostgreSQL Provider 通过 DSH seam 适配器接入。租户表包含 `tenant_id`，资源唯一键及跨表引用包含租户维度。业务事务从已授权请求设置事务级租户上下文，并启用 RLS。服务角色不拥有表、无 `BYPASSRLS`，迁移角色单独授权。工作区成员及对象可见性仍在服务端逐项检查。连接池复用时验证租户上下文随事务清除。 |
| 会话事件、检查点与附件 | 有序事件和持久化游标存 PostgreSQL，会话附件和大体积输出存 OSS。通过 `ctx.sessionPersistence` 的 SaaS Provider 接入 DSH，保持既有事件语义。会话索引保存工作目录、配置版本和 Skill 版本清单供恢复。会话具备单写者租约和递增世代，追加与刷新均按持久游标确认。对象键由后端生成，授权后签发仅限单对象、指定操作、短时有效的 URL。需要即时撤销的内容通过制品代理访问。 |
| 活跃工作区 | 建议首个 SaaS 版本给每个工作区独立的加密 CSI PVC，为 PVC 设置 `ReadWriteOncePod` 访问模式，并选择支持该模式的 CSI 驱动和 StorageClass。CSI 卷承担在线 POSIX 文件语义，OSS 保存独立的快照、备份和导出。工作区移动前先确认旧 Pod 退出和存储卸载。 |
| 缓存、索引与监控 | 作用域包含租户及适用的用户、工作区、权限版本。Redis 可缓存路由和短期状态，写入授权及租约以 PostgreSQL 为准。应用日志与指标收集 ID、耗时、状态和用量，访问业务内容通过单独权限管理。 |
| 执行与凭证 | 每租户 Namespace、ServiceAccount、资源配额和默认拒绝的 NetworkPolicy，执行 Pod 采用 gVisor 或 Kata 及隔离节点池配置。Pod 禁止特权和宿主挂载。执行身份仅有工作区所需的权限，屏蔽 Kubernetes API、元数据地址及其他租户网络。模型、数据库和注册表密钥交由平台服务持有，执行进程仅获得通过清洗的显式环境。 |

Namespace、网络策略、应用授权和数据凭证共同构成租户边界。对备份和持久卷启用加密及最小权限，控制面记录访问、授权变更和管理员操作。租户删除先撤销入口、会话和运行时访问，再按保留策略清理在线数据、对象版本、缓存和索引。恢复在隔离环境中按同一租户清单校验。备份保留周期、数据导出流程及恢复目标由正式规格确定。 [Kubernetes 多租户][k8s-tenancy] · [PostgreSQL RLS][pg-rls] · [PVC 访问模式][k8s-volumes]

## Skill 和插件的存储与加载

DSH 通过 `ctx.skills` 合并多个 Skill 来源。包中的 `SKILL.md` 提供指令，`scripts/`、`references/`、`assets/` 属于该版本的资源。DSH 的 Cordis 插件可以在其运行位置执行代码，独立于 Skill 内容管理。 [DSH Skills][dsh-skills] · [DSH Plugin indexes][dsh-plugins]

| 对象 | 制品存储 | 安装、加载与更新 |
| --- | --- | --- |
| 租户 Skill | OSS 保存按租户和内容摘要定位的不可变包。PostgreSQL 保存所有者、版本、SHA-256、可见性、调用策略、审核与发布状态。工作区覆盖也按租户授权。 | 上传区与已发布区分别授权，校验入口、文件清单、相对路径和大小限制。SaaS Skill Provider 按租户、工作区和启用配置生成目录。会话保存解析后的版本清单，脚本资源按需投放执行 Pod，由现有工具策略授权和执行。 |
| 平台内置 Skill | 平台制品区或核心镜像内的只读包，以发布版本和摘要标识。 | 由平台配置启用。解析顺序和重名规则固定，目录缓存按租户、工作区及配置版本更新。会话恢复使用记录过的版本。 |
| DSH 核心插件 | 平台私有制品仓库保存审阅后的不可变包。清单记录来源、包版本、摘要、DSH 兼容版本和签名，核心镜像或受控启动流程固定引用。 | 租户可启用平台允许的插件及对应配置。核心实例按受控的 DSH profile 装配插件。更新通过版本化发布和滚动排空生效，旧会话按兼容版本恢复。租户上传的自定义代码首版仅通过执行沙箱使用。 |

工作区内发现的 Skill 继承工作区范围。首版的 DSH 组合显式配置 Skill 来源和重名优先级，避免扫描共享宿主用户目录。选定版本的文件通过受控制品代理提供，只读发布副本与可写工作区分开。配置升级对新会话生效，现有会话保留已解析版本。撤销对后续加载和执行统一生效，网关按状态拒绝请求并审计。核心插件权限及版本变化要求受控发布，密钥字段只保存凭证引用。

## DSH 核心如何扩缩容

入口、会话网关和控制面 API 使用常规 Deployment 与 HPA。每个启用租户有独立的 DSH 核心池，运行同一套受控镜像和租户配置。首版每个核心 Pod 同时承载一个已绑定根会话及其子会话，每个 DSH 实例使用锁定的受管 profile 和该工作区对应的 SSH 组合。租户新增会话通过增加核心 Pod 获得容量。建议给租户核心池 CRD 提供 `/scale`，暴露期望副本、实际副本及 Pod 选择器。由 `autoscaling/v2` HPA 写入目标副本数，核心池控制器创建和回收具体 Pod。首版给启用租户配置非零最小副本数，并为租户设最大副本数、会话并发和模型配额。主指标为 `已分配核心槽位 + 可立即接纳的排队会话数`，通过指标适配器按租户提供外部指标，每 Pod 目标值为 1 个槽位。根会话等待模型响应或人工审批时继续占用原核心槽位。审批及子会话的结算随 DSH 生命周期处理。CPU 可作为辅助信号。配置缩容稳定窗口及回收速率，避免短时负载变化引起频繁回收。例如租户已有两个会话槽位在用，另有三个可接纳会话等待且配额允许，队列指标会把目标推到五个副本。 [Kubernetes HPA][k8s-hpa]

1. 网关完成授权后，从数据库查询 `tenant_id + session_id` 对应的写者租约。核心 Pod 通过平台初始化后发布空闲槽位。分配器先原子预留核心槽位与工作区配额，再等待执行 Pod 就绪并装配该会话的 DSH 实例。只有 DSH 组合、数据访问和 SSH 绑定通过检查才开放会话路由。任一分配超时均释放已占资源。扩容新增 Pod 接收新会话或已释放的可恢复会话。
2. 会话写者以 Pod UID、世代和有效期进行分配。`append` 和 `flush` 通过持久化服务检查当前世代及预期事件序号。提交以幂等键去重，只有实际持久化的事件游标用于断线续传和恢复。
3. 缩容或更新时，控制器选择空闲 Pod 或先标记特定 Pod 为排空，停止其接收新会话。现有会话在安全边界结束当前操作并提交检查点，释放写者与 SSH 连接，再回收 Pod。HPA 给出期望数量，控制器可在排空期间保持更多实际副本。
4. 节点故障或超时回收后，新核心凭新世代打开持久化会话。旧世代的会话写入、工具调用准入及执行分配均被拒绝。已下发且结果未知的外部副作用单独记录，恢复从已确认事件继续。客户端按最后事件游标重连续传。

活跃会话包含内存对象和进行中的工具调用。恢复验证须覆盖事件与附件完整性、写者接替、WebSocket 重连、版本兼容及 SSH 失联。节点级主动缩容与升级要遵循核心排空语义。 [DSH Session 持久化][dsh-persistence]

## POSIX SSH 执行 Pod 如何扩缩容

控制器用排队的可执行工作区数、每租户配额、执行镜像和卷状态计算需要启动的 Pod。持久化分配包含租户、工作区、Pod UID、执行世代、核心写者与租约状态。每个工作区最多有一个有效执行 Pod，扩容通过并行启动不同工作区的 Pod 提升并发。租户内及租户间使用带配额的公平队列，同一工作区同时只绑定一个会话的执行租约，其他会话等待工作区释放。同一工作区的等待请求按一个执行 Pod 计数。空闲时可回收到零个执行 Pod，PVC 和已确认的会话事件继续保留。等待资源的 Pod 由 Kubernetes 调度，节点自动扩容负责提供节点容量。 [Kubernetes 节点自动扩容][k8s-node-autoscaling]

| 状态 | 调度与回收规则 |
| --- | --- |
| 排队与创建 | 原子预留租户执行配额及工作区租约，按工作区创建携带指定 PVC 的 Pod。资源不足时保留排队状态和等待超时。 |
| 就绪与绑定 | 验证卷和工作目录、SSH 主机身份、预期 helper 版本与策略，再发布每个分配单独的 SSH endpoint。核心服务通过该租约建立固定连接，凭短期 SSH 身份认证且严格验证主机身份。 |
| 活跃 | 工作区内的 `fs-ssh`、`subprocess-ssh` 和 `sandbox-ssh` 使用同一个 helper 和命名空间。SSH 连接固定到一个 Pod UID。执行端校验租约与身份，拒绝过期世代并主动关闭旧连接。仅缩短 SSH 凭证有效期不足以撤销已建立的连接。 |
| 空闲与排空 | 无使用中的执行租约、进程、终端、文件操作或待持久化结果后开始空闲计时。等待用户输入的会话可先提交检查点并释放执行租约。再次分配后在工具边界用新 endpoint 重建 DSH 的 SSH 组合，验证工作目录后恢复会话。回收前停止新分配，等待关闭 SSH、终止并确认受管进程清空，再释放卷和配额。预热按已知工作区提前创建 Pod，或预拉取镜像和预留节点容量。 |
| 失联或异常 | 标记执行结果未知并拒绝旧执行世代的新准入。回收旧 Pod、确认旧卷分离和清理状态后才重建。节点失联且无法证明旧写入方已失去存储访问时，工作区保持恢复等待。对可能已产生副作用的命令记录待核对状态。 |

SSH Pod 可以随队列独立扩缩容。控制器负责选择可回收的实例，连接中的 Pod 需要完成排空或故障处置。SSH 服务使用按分配发布的私网地址与主机身份记录，模型、浏览器和租户上传资源接触不到连接凭证。探针须覆盖锁定版本的 SSH 传输、helper、选定 `RuntimeClass` 和 DSH 单次调用文件策略。所需策略无法执行时拒绝分配。 [DSH POSIX SSH 组合][dsh-ssh]

执行池在 P1-C 先测量空闲、回收和重建开销，P3 再评估按 DSH 等待原因回收与提前预热。候选信号、排空门禁与容量对照见[执行沙箱内存回收与唤醒](sandbox-memory-management.md)。

## 在线工作区与持久化

SaaS 首版建议让文件工具和命令通过配对的 SSH Provider 访问同一个 PVC 中的 `/workspace`。文件同步可见性以在线卷为准。工作区的写入授权和路径校验在执行环境内强制执行，`processPath` 返回该环境的实际路径。OSS 备份以工作区版本记录快照及摘要，快照完成后才发布可恢复指针。

首版的共享工作区写入在单个执行租约内排队。文件变更、可能写入的前台命令、上传和恢复均使用统一的工作区写入准入。执行端是写入准入的所有者。写任务持有准入直到文件变更可见且整个受管进程范围静止，再允许下一次互斥操作。后台命令和交互终端的写能力须等持续持有和撤销写入准入的机制验证后开放。对同一工作区启用版本守卫时，验收必须包含 `read` 观察版本、命令更新后 `edit` 依据旧版本失败，以及命令与文件工具互相读到已经确认的内容。

在线 PVC 加 OSS 快照属于 SaaS 存储提案。若采纳，须以 ADR 记录它和 P0 的 OSS `ctx.fs` 目标之间的关系。也可在 P0 验证出能同时支持双向可见性、原子发布和版本冲突的 OSS 后端后，再确认 SaaS 的在线存储选择。

## 分阶段交付

| 阶段 | 落地范围与验证 |
| --- | --- |
| P0 | 单租户 OSS 工作区，验证 Provider 契约、双向可见、版本冲突和实际工具选路。若 P0 选用 POSIX SSH 作为进程传输，还须验证 helper、RuntimeClass 和路径的一致性。 |
| P1 | SaaS 最小版本包含 OIDC、组织与工作区授权、会话持久化、私有 Skill、平台受控插件，两个池独立扩缩容、基础 MCP 路由以及独立的团队与平台后台。上线前验证跨租户访问与同租户无权访问均被拒绝、核心缩容接续、SSH Pod 回收到零后恢复、旧写者拒绝、命令失联不重放和租户配额。 |
| P2 | MCP 授权和凭证注入、Skill 共享、扩展版本发布治理。验证跨副本撤销及制品与工具授权。原生子 Agent 和工作流按需求完成兼容性验证后启用。 |
| P3–P4 | 按负载与成本引入工作区预热、AI Gateway 预算、控制面 HA 和容灾演练。通过压测确定排队、冷启动、会话恢复及备份恢复目标。 |

首轮容量测试应分开压测模型并发和多个工作区的命令突发，采集核心槽位、排队时长、卷挂载时长、SSH 就绪时长、缩容排空时长和每租户用量。线上运行质量采用[运行观测与 Trace 设计](runtime-observability-tracing.md)提出的指标、脱敏和回放闭环，具体实施切片另走 SDD。确认目标 Kubernetes 发行版、CSI、gVisor 或 Kata 组合后，再以项目 SDD 流程审批版本锁定、存储 ADR 和功能规格。

[dsh-skills]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/subsystems/skills.md
[dsh-plugins]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/user/guide/plugin-market.md
[dsh-persistence]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/subsystems/persistence.md
[dsh-ssh]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/ssh/ssh/README.md
[k8s-tenancy]: https://kubernetes.io/docs/concepts/security/multi-tenancy/
[k8s-volumes]: https://kubernetes.io/docs/concepts/storage/persistent-volumes/#access-modes
[k8s-hpa]: https://kubernetes.io/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/
[k8s-node-autoscaling]: https://kubernetes.io/docs/concepts/cluster-administration/node-autoscaling/
[pg-rls]: https://www.postgresql.org/docs/current/ddl-rowsecurity.html
