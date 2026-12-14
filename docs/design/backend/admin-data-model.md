# 后台数据结构设计

**状态：P1 评审草案。** 本文定义控制面逻辑数据模型、事务边界和团队端与平台端的读模型。表名和字段为提案，物理表结构、迁移脚本和 API 类型随对应功能进入 SDD。依赖与实施次序见 [分阶段实施方案](../implementation-plan.md)，接口见 [后台与控制面交互](admin-ui-interaction.md#api-map)；P1-A 物理模型见[功能级数据库设计](../../specs/002-saas-identity-and-tenant-data/database-design.md)。

P1-A 以[双端 API 契约](../../specs/002-saas-identity-and-tenant-data/api-design.md)和[数据库设计](../../specs/002-saas-identity-and-tenant-data/database-design.md)为准。跨阶段示例里的 `queued` 和 `needs_reconciliation` 在本切片分别对应 `accepted` 和 `outcome_unknown`。会话、容量、维护和制品等后续能力不在首批接口内。

## 数据归属与键

| 数据类别 | 权威来源 | 管理后台使用方式 |
| --- | --- | --- |
| 租户、授权、资源分配、制品版本、管理请求 | 控制面 PostgreSQL | 团队端读取授权范围内的业务投影，平台端读取运营投影。Redis 可缓存，写入决定以 PostgreSQL 为准。 |
| Agent 会话历史与工具审批事实 | DSH `SessionEvent`，由 `ctx.sessionPersistence` 持久化 | 控制面保存会话索引、已提交游标及审批查询投影。原生会话内容仅通过团队网关按权限访问。 |
| Pod 和队列状态 | Kubernetes、分配控制器及采样指标 | 控制面分别保存期望状态、租约和采样时间。容量读模型区分未知、过期和实际为零。 |
| 文件与制品内容 | 在线工作区的存储由 ADR 确认。附件、备份与不可变制品使用 OSS 或受控制品仓库 | PostgreSQL 保存受租户约束的对象引用、摘要和版本。发布在对象确认存在并通过校验后生效。 |

租户资源使用服务端生成的不透明 ID。以下租户表默认以 `(tenant_id, id)` 为主键或唯一键，资源间的外键同时引用 `tenant_id` 和目标 ID。仅在业务语义需要时增加可读名称的作用域唯一约束。时间用 `timestamptz` 保存。可修改记录使用单调递增的 `version` 生成 API `ETag`，与工作区文件的 `FsVersion` 分开。已排序列表使用稳定键 `(updated_at, id)` 或 `(created_at, id)` 分页。

核心关系如下。图中省略授权、索引与审计表。

```mermaid
erDiagram
    TENANT ||--o{ TENANT_MEMBERSHIP : has
    TENANT ||--o{ WORKSPACE : owns
    WORKSPACE ||--o{ SESSION : contains
    SESSION ||--o{ DSH_SESSION_EVENT : records
    SESSION ||--o| SESSION_WRITER_SLOT : holds
    WORKSPACE ||--o| WORKSPACE_EXECUTION_SLOT : holds
    TENANT_SKILL ||--o{ TENANT_SKILL_VERSION : publishes
    OPERATION ||--o{ RESOURCE_APPROVAL_REQUEST : requires
```

## 身份、租户与工作区

| 实体 | 关键字段与约束 |
| --- | --- |
| `principals`、`oidc_identities` | 内部 `principal_id`；外部身份按 `issuer, subject` 唯一绑定。授权记录引用内部主体，邮箱作为展示字段。 |
| `tenants` | `id, slug, display_name, desired_state, observed_state, version`。租户状态分别记录期望值与生效结果，暂停操作经审批或授权策略确认。 |
| `tenant_memberships`、`tenant_role_grants` | `tenant_id, principal_id, status, authorization_version`；角色绑定引用同一租户成员关系。成员撤销及角色调整更新授权版本。P1-A 具体采用互斥 `member/org_admin` membership role，详见[功能级数据库设计](../../specs/002-saas-identity-and-tenant-data/database-design.md)。 |
| `platform_role_grants` | `principal_id, role, status, expires_at`。平台角色与组织成员角色独立。管理员、运维、发布、审批与审计按权限授予。 |
| `browser_sessions` | `id, principal_id, audience, active_tenant_id, context_version, principal_authorization_version, active_membership_version, expires_at, revoked_at`。受众限定 `team` 或 `platform`；平台会话无活动租户，团队活动租户必须仍有有效成员关系。服务端保存会话令牌摘要。 |
| `workspaces`、`workspace_grants` | `tenant_id, id, name, state, storage_ref, version`；授权记录将同租户工作区与成员绑定，分别授予查看、使用及管理能力。 |
| `sessions`、`session_grants` | `tenant_id, id, workspace_id, dsh_session_id, root_session_id, parent_session_id, owner_principal_id, profile_version_id, status, durable_cursor`。同一租户的 DSH 会话 ID 唯一；根会话和父会话引用须属于同一租户与工作区；父会话的根会话须与子会话一致。默认仅授权会话的主体可读内容；共享授权还须满足工作区权限。 |

所有团队操作按「有效团队会话 → 有效成员关系 → 资源范围 → 动作权限」检查。`context_version` 识别组织切换后的旧请求，组装返回前对读模型再次检查适用授权。团队数据库事务从验证过的上下文设置租户范围。租户业务表启用行级安全，服务角色采用专用非表所有者、无 `BYPASSRLS` 的角色。平台查询角色读取指定运营投影，租户内容表和 DSH 事件表由专用数据服务访问。连接池回归须覆盖回滚、缺失作用域和连接复用。 [PostgreSQL 行级安全][pg-rls]

## DSH、Kubernetes 与工作区租约

| 实体 | 关键字段与约束 |
| --- | --- |
| `dsh_session_events` | `(tenant_id, session_id, event_seq)` 唯一；保存原生事件、事件格式版本及持久化所需元数据。按固定 DSH 版本保留事件序列语义。 |
| `session_writer_slots` | `(tenant_id, root_session_id)` 唯一当前写者，保存 `core_pod_uid, writer_epoch, state, expires_at`。每个核心 Pod 同时只持有一个根会话槽位。接管在原槽位更新并保留单调世代，子会话写入受同一根会话世代约束。 |
| `core_pods`、`core_capacity_samples` | Pod 观测以 `pod_uid` 为身份；记录所属租户、可用性、排空和观测时间。采样分别记录期望、就绪、在用和排队数。 |
| `workspace_execution_slots` | `(tenant_id, workspace_id)` 唯一当前执行分配，保存 `execution_epoch, execution_pod_uid, root_session_id, writer_epoch, state, expires_at`。SSH endpoint 和卷状态为内部字段，历史转移另存审计或操作记录。 |
| `tenant_limits`、`capacity_reservations`、`execution_capacity_samples` | 限额保存资源种类、上限和 `version`。预留保存资源种类、关联分配、数量和释放状态，供并发准入。观测采样分别提供执行池排队、启动、在用和排空数据。 |

- **准入与接管。** 在同一数据库事务内锁定相应额度与当前槽位，校验租户、状态、世代和容量，提交预留后再由控制器执行外部动作。活跃预留按分配唯一，重试复用原记录。槽位过期表示需接管检查。旧 SSH Pod 未确认退出或旧卷仍可写时，保留恢复等待及相关预留；清理确认后才允许新的工作区写入。释放槽位保留上一世代，后续分配继续递增。Kubernetes 状态经控制器对账，旧观测无法覆盖新世代。
- **持久化边界。** 在 Provider 的提交事务检查根会话写者、目标事件和预期已提交位置。相同事件重投只确认既有结果，冲突事件拒绝。原生 `flush` 仅在事件及其引用的数据满足持久化要求后返回确认。`durable_cursor` 只推进到已提交位置。恢复从该位置重建 DSH 会话，未确认的执行结果进入待核对。

## Skill、插件与 MCP

| 实体 | 关键字段与约束 |
| --- | --- |
| `tenant_skills`、`tenant_skill_versions` | 租户内 Skill 名称唯一。版本引用租户制品、可见性、版本号、内容摘要、校验和发布状态。发布版本内容不可变，撤销单独登记。 |
| `platform_releases`、`tenant_plugin_settings` | 平台制品保存种类、版本、签名状态、摘要、DSH 兼容范围和发布状态。租户设置引用获准插件版本，记录配置版本与生效状态。敏感配置保存凭证引用。 |
| `provider_manifests`、`provider_config_versions` | 注册 DSH seam 标识、协议版本、能力、实现版本、配置 schema、兼容范围、健康检查、依赖和摘要。配置版本不可变，敏感项只保存 Secret 引用。每个 Provider 必须通过对应 DSH seam 契约验证。 |
| `provider_bindings`、`runtime_profile_versions` | 版本化绑定记录组件、seam、配置档位、Provider 实例和激活范围；runtime profile 固定一组兼容的 Provider 绑定。会话和工作区租约固定其 profile 修订，保留实际装配 manifest 摘要供恢复与审计。切换修订以新请求生效，旧会话自然排空，不强制重启或迁移正在进行的工作。 |
| `session_skill_pins` | 会话引用不可变 Skill 版本集合，记录来源和摘要。首次加载及恢复均重新检查撤销和内容归属。 |
| `artifact_objects`、`secret_refs` | 对象归属、位置、摘要、校验、生命周期。团队对象按复合键校验。平台制品的跨租户可用性通过显式目录发布授予。密钥保存在秘密管理服务。 |
| `mcp_connections`、`mcp_tool_policies` | P1 存租户连接归属、健康状态与来源引用。P2 记录工具范围、策略版本与凭证引用。列表及调用从同一版本策略判定。 |

## 操作、审批与审计

| 实体 | 关键字段与约束 |
| --- | --- |
| `operations` | `id, audience, tenant_id, actor_id, kind, target_ref, target_version, state, public_reason, updated_at`。`audience` 定义操作发起与决策归属。租户操作校验目标的同租户关系。存在团队可跟踪的平台处置时，建立带独立公开引用的团队投影。 |
| `idempotency_records` | 唯一键为 `(audience, scope_id, actor_id, http_method, route_template, client_key_digest)`，`scope_id` 取租户或明确的平台作用域，始终非空。另存规范化请求指纹和安全结果引用；同键同指纹返回原记录，同键异指纹返回 `409`。每次重放重新校验当前授权。 |
| `resource_approval_requests`、`resource_approval_decisions` | 申请绑定操作、租户、目标版本、操作摘要、审批范围及截止时间。决定引用唯一申请，在事务内结算。需要独立审批时检查发起人与答复者分离。执行前复核授权与目标版本。 |
| `dsh_approval_projections` | 按 `(tenant_id, session_id, native_request_id)` 投影当前 turn 的请求及结算，保存写者世代、公开摘要和当前状态。答复经既有 DSH seam 提交，`approval/decided` 确认结果。运行中的重复请求只进入一次答复流程，投递后的未知结果先核对 DSH 事件。turn 关闭或世代变更后旧请求失效。 |
| `provider_switch_operations` | 关联 `operation_id`、seam、目标范围、旧/新 binding revision、预检结果、灰度状态、排空游标、激活修订、失败阶段和可用回退点；禁止凭证明文及租户内容进入运营投影。 |
| `operation_dispatch`、`audit_events` | 分发记录保存逻辑操作、尝试和接纳结果，供控制器重试及对账。审计事件追加记录发起者、作用域、动作、决定、`request_id`、操作引用和时间。公开摘要按入口投影。 |

操作创建、幂等记录和相关审计一起提交。可执行操作在进入 `queued` 的同一事务写入分发记录。审批前处于 `pending_approval`，批准且复核通过后才排队。`202` 表示申请已接纳，Provider 确认后状态才进入 `succeeded`。对可能已经产生副作用且结果未知的调用，进入 `needs_reconciliation`，保留操作引用与核对结果。平台和团队审计查询按入口、资源与动作权限过滤，租户内容和敏感参数留在专用服务。

## API 投影与首批验收

两端分别消费 `{apiPrefix}/api/v1/team` 与 `{apiPrefix}/api/v1/platform`，`apiPrefix` 默认 `/seamfold`。两套接口分别定义 DTO，业务表行、凭证与基础设施连接信息保留在服务端。

| 投影 | 返回范围 |
| --- | --- |
| 团队 `/context`、`/workspaces`、`/sessions` | 当前组织、作用域版本、有效权限及已授权的工作区和会话状态；通过团队会话网关打开 DSH。 |
| 平台 `/tenants`、`/capacity`、`/incidents`、`/providers`、`/provider-bindings` | 租户治理、分池容量、Provider manifest/健康状态及配置修订摘要；凭证和租户内容不进入平台运营投影。 |
| 两端 `/approvals`、`/operations`、`/audit-events` | 按入口和资源授权返回摘要、状态、时间和可用动作。详情、列表、计数和游标使用同一作用域。 |

索引优先覆盖 `(tenant_id, state, updated_at, id)` 的队列与资源列表、事件主键和 `(tenant_id, created_at, id)` 的审计查询。队列和操作引用使用明确的事务或唯一约束。留存时长、审计归档、对象清理与数据删除流程在容量及合规需求确认后写入功能规格。

1. **P1-A 身份与权限。** 验证跨租户复合外键拒绝、RLS、连接池复用、同租户工作区越权、跨入口会话拒绝和组织切换后的旧请求。
2. **P1-B/C 会话与执行。** 并发验证同一根会话单写者、同一工作区单执行分配、额度预留去重、Pod 接替和旧世代拒绝；确认失联时外部动作维持待核对状态。
3. **P1-D 制品。** 验证团队版本隔离、对象校验后发布、会话固定版本以及撤销检查。平台运营投影仅返回准许的元数据。
4. **P1-E 后台联调。** 验证两端 DTO 和权限矩阵，覆盖重复申请、审批失效、跨入口悬挂引用、过期快照、分页边界及按操作引用恢复状态。

[pg-rls]: https://www.postgresql.org/docs/current/ddl-rowsecurity.html
