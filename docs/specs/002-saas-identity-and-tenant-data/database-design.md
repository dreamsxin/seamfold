# P1-A 数据库设计：双端身份与租户数据

- [P1-A 设计联审记录](design-review.md)列明本版的审查范围和结论。
- **阶段：** `/sdd-design`
- **需求：** [P1-A PRD](prd.md) `REQ-001` 至 `REQ-009`
- **总设计：** [后端设计](design.md) · [API 设计](api-design.md)
- **权威来源：** control-plane PostgreSQL；本文件描述逻辑物理模型，不包含实现迁移 SQL。

## 1. 通用约定

- ID 使用 服务端生成的不透明随机 UUID。时间使用 `timestamptz` UTC；业务状态使用受控 enum/check；可修改资源有 `version bigint NOT NULL DEFAULT 1` 并映射 ETag。
- 租户拥有的资源表使用 `(tenant_id,id)` 为主键/唯一键；身份关系表可用 `(tenant_id,principal_id)` 等语义键。租户内资源间外键同时带 `tenant_id`。工作区计数与额度事务使用 PostgreSQL `READ COMMITTED`，先锁 quota 行，再在后续语句中统计已提交记录并插入。不能只凭 UUID 不透明性替代 tenant check。
- 本切片首个数据库迁移目标为 `schema_version=1`。空库初始化必须由独立迁移角色完成；已存在数据而无版本记录时停止。迁移 SQL、版本表更新在同一事务提交，细节遵循 [AGENTS.md 数据迁移规范](../../../AGENTS.md#9-postgresql-数据库迁移)。
- 运行角色非表 owner、无 `BYPASSRLS`。所有租户表 `ENABLE ROW LEVEL SECURITY` 与 `FORCE ROW LEVEL SECURITY`。tenant context 只能从经验证的服务端身份派生并用事务级 `SET LOCAL` 设置，不接受请求头/body 覆写。

## 2. 表与约束

### 2.1 全局身份与双 audience session

| 表 | 关键列、键与约束 |
| --- | --- |
| `principals` | `principal_id PK`, `authorization_version bigint NOT NULL DEFAULT 1`, `created_at`, `disabled_at NULL`。任何平台/租户角色改变时递增该版本。不存 OIDC token。 |
| `oidc_identities` | `identity_id PK`, `principal_id FK`, `issuer`, `subject`, `display_name NULL`, `email_ciphertext NULL`, `email_encryption_key_version NULL`, `email_verified`, `last_authenticated_at`, `created_at`; `UNIQUE(issuer,subject)`、`UNIQUE(identity_id,principal_id)`。email 为可变属性，绝不作为主体键；issuer 必须属于部署 allowlist。email ciphertext 只由身份服务解密，API 按角色投影；平台 query role 无权读 identity 表。 |
| `browser_sessions` | `session_id PK`, `session_token_digest UNIQUE`, `identity_id FK`, `principal_id FK`, `audience CHECK(team,platform)`, `active_tenant_id NULL`, `context_version`, `principal_authorization_version`, `active_membership_version NULL`, `csrf_key_version`, `expires_at`, `revoked_at`, `created_at`; platform audience 要求 `active_tenant_id IS NULL`。Cookie token 仅以 digest 存储；OIDC refresh/access token 不存本表。team 请求同时比较 session 的 `principal_authorization_version` 与 principals 当前版本、`active_membership_version` 与当前 membership `authorization_version`；platform 请求比较 principal 版本并重新读取平台角色。任一失配即拒绝旧 session。切换组织时更新活动 membership 版本和 context version。 |
| `platform_role_bootstrap_identities` | `(issuer,subject) PK`, `role CHECK(platform_admin,platform_auditor)`, `provisioned_by`, `created_at`, `consumed_at NULL`。由受控部署/治理迁移预置；认证服务首次匹配时在同一事务创建 principal/identity/role grant 并将 bootstrap 标记消费。无 Web API 修改该表。 |
| `platform_role_grants` | `(principal_id,role) PK`, `role CHECK(platform_admin,platform_auditor)`, `state CHECK(active,revoked)`, `expires_at NULL`, `version`, `granted_by`, timestamps。授权由部署/平台治理 bootstrap allowlist 预置；P1-A 不提供员工自助角色授予 API。平台 session 每次请求重验当前角色。 |
| `oidc_login_transactions` | `transaction_id PK`, `audience`, `issuer`, `client_revision`, `redirect_revision`, `browser_binding_digest`, `state_digest UNIQUE`, `nonce_digest`, `pkce_verifier_ciphertext`, `pkce_key_version`, `expires_at`, `consumed_at`。短期清理；一次性消费并绑定预期 issuer/client/redirect 修订。 |

会话防伪值由服务端按会话、入口、上下文版本和密钥版本派生，组织变化后旧值失效。已验证邮箱取自会话绑定的团队身份。接受邀请或变更成员后若当前会话仍可用，同事务刷新发起者本会话的授权快照，其他会话须重新核验。无活动组织时不要求成员版本。

全局身份表不向 team/platform SQL 角色直接开放。认证服务使用专用最小角色查询；team profile API 仅向本人及同租户 org_admin 返回经验证邮箱/显示名，普通成员仅读本人 profile；平台角色无权查询 team email。若同一自然人持不同 issuer 的身份，只有通过受控管理流程显式链接到同一 `principal_id` 后才能共享角色；禁止按邮箱自动合并。

### 2.2 租户、成员和邀请

| 表 | 关键列、键与约束 |
| --- | --- |
| `tenants` | `tenant_id UUID PK`, `display_name`, `state CHECK(pending_first_admin,active)`, `version`, `created_at`, `updated_at`。本切片无 suspended/deleted 状态。 |
| `tenant_memberships` | `(tenant_id,principal_id) PK`, `identity_id FK`, `version`, `role CHECK(member,org_admin)`（P1-A 将互斥业务角色置于 membership 行；若未来支持多角色再演进为 role-grant 表）， `state CHECK(active,revoked)`, `authorization_version`, `created_at`, `updated_at`, `revoked_at`; `FK tenant_id -> tenants`, `FK principal_id -> principals`。索引 `(tenant_id,state,role)` 与 `(principal_id,state,tenant_id)`。 |
| `tenant_authorization_guards` | `tenant_id PK/FK`, `version`. 角色升降级、成员撤销和 invitation acceptance 在同一事务 `SELECT FOR UPDATE` 该行；已启用组织提交前至少存在一名 active `org_admin`。数据库事务可串行化最后管理员变更，防止并发移除全部管理员。 |
| `tenant_invitations` | `invite_id UUID PK`, `tenant_id`, `kind CHECK(initial_admin,member)`, `target_role CHECK(member,org_admin)`, `recipient_email_ciphertext NULL`, `recipient_key_version NULL`, `recipient_lookup_hmac NULL`, `token_digest NULL`, `digest_key_version`（同时标识 token digest 与 recipient lookup HMAC 所用 key version；两个 HMAC 使用不同 domain label）, `state CHECK(pending_delivery,delivery_unknown,provider_accepted,accepted,revoked,expired,failed)`, `expires_at`（创建时间加 168 小时）, `accepted_principal_id NULL`, `inviter_principal_id`, `version`, timestamps; composite FK tenant; `UNIQUE(token_digest)`; 接受时 `accepted_principal_id` 必须与当前验证的全局 OIDC identity 映射一致，不重复存外部 subject。终态（accepted/revoked/expired/failed）时清空 token digest、收件邮箱密文与查找摘要；active 状态的 recipient blind index 建 partial unique index，保证同一租户/地址最多一个待处理邀请。 |

邀请 email 与 OIDC email claim 均用同一规范化函数（trim、Unicode NFC、domain IDNA lower-case、local-part 保持大小写）计算带密钥 HMAC blind index；邀请地址本身以 AEAD 密文保存。普通列表不可由平台角色读取。token digest 使用独立 `invite_hmac_key` 派生并做域分离；token 本身是 256-bit CSPRNG 值，数据库不存明文。HMAC key version 在所有对应邀请过期/撤销前保留。

### 2.3 投递 outbox、操作和幂等

| 表 | 关键列、键与约束 |
| --- | --- |
| `invitation_delivery_outbox` | `outbox_id PK`, `tenant_id`, `invite_id UNIQUE`, `delivery_id UNIQUE`, `operation_id UNIQUE`, `binding_revision`, `attempt_id NULL`, `payload_ciphertext NULL`, `encryption_key_version`, `state CHECK(queued,leased,provider_accepted,failed,outcome_unknown,discarded)`, `attempt_count`, `available_at`, `lease_owner NULL`, `lease_expires_at NULL`, `provider_receipt_ref NULL`, `last_error_code NULL`, `created_at`, `updated_at`, `expires_at`; 不存明文 token/email。payload AEAD AAD 绑定 tenant_id、invite_id、delivery_id、key version。仅投递 Worker 可读 ciphertext。 |
| `operations` | `operation_id PK`, `audience`, `scope_id NOT NULL`, `tenant_id NOT NULL`, `actor_principal_id`, `kind`, `target_ref`, `state CHECK(accepted,running,succeeded,failed,outcome_unknown)`, `public_reason_code`, `version`, timestamps, `expires_at NULL`。成功/失败只在对应 Provider/DB commit 核实后写入；未知结果保留原引用。 |
| `idempotency_records` | `idempotency_id PK`, `tenant_id NULL`, `audience`, `scope_id`, `actor_principal_id`, `http_method`, `route_template`, `client_key_digest`, `key_version`, `request_fingerprint`, `operation_id NULL`, `response_status NULL`, `safe_response_json NULL`, `response_etag NULL`, `created_at`, `expires_at`; unique `(audience,scope_id,actor_principal_id,http_method,route_template,client_key_digest)`。json 禁止 token、email、Cookie/claims 和 secret。执行重放前重新授权。 |
| `platform_operation_projection` | `(tenant_id,operation_id) PK`，仅保存入口允许的操作状态、公开原因码、更新时间。`operation_id` 全局唯一。 |

仅 `invitation_delivery_outbox` 负责投递调度。所有租户表含 `tenant_id → tenants`，资源表另设 `(tenant_id,资源 ID)` 唯一键。outbox 对邀请和投递操作、操作投影及审计对操作、授权对工作区和成员均用同租户复合外键。团队操作按 `scope_id=tenant_id` 约束，平台使用固定非空作用域并记录目标租户。开通前的平台幂等查找按主体与入口隔离。全局登录、身份、会话和平台角色独立管理。会话以 `(identity_id,principal_id)` 复合引用身份。

### 2.4 工作区、额度、审计和运营投影

| 表 | 关键列、键与约束 |
| --- | --- |
| `tenant_quotas` | `tenant_id PK/FK`, `workspace_limit bigint CHECK 0..2147483647`, `policy_revision`, `version`, `updated_by`, `updated_at`。本切片不保存 CPU/storage/model/billing metrics。 |
| `workspaces` | `(tenant_id,workspace_id) PK`, `display_name`, `state CHECK(active)`, `created_by`, `version`, timestamps; composite FK to tenant. 仅 P1-A metadata。 |
| `workspace_grants` | `(tenant_id,workspace_id,principal_id,permission) PK`, `permission CHECK(workspace.view)`, `granted_by`, `version`, `created_at`; composite FK workspace + membership。 |
| `audit_events` | `event_id PK`, `audience`, `tenant_id NULL`, `actor_principal_id NULL`, `action`, `resource_type`, `resource_ref`, `result`, `request_id`, `operation_id NULL`, `occurred_at`, `safe_metadata jsonb`. Append-only DB role；metadata schema allowlist，不含 PII/secrets/content。索引 `(tenant_id,occurred_at DESC,event_id)`、`(audience,occurred_at DESC,event_id)`。 |
| `platform_tenant_projection` | `tenant_id PK`, `display_name`, `state`, `created_at`, `updated_at`, `member_count`, `workspace_count`, `workspace_limit`, `initial_invite_state`, `operation_state`, `quota_updated_at`, `quota_version`, `version`. `member_count` 只计 active membership，`workspace_count` 只计 active metadata record。不含 recipient email/成员身份属性。由创建/接受/撤销/角色/额度等同一业务事务增量更新。平台只读角色只获得此表的 SELECT。 |
| `team_operation_projection` | `(tenant_id,operation_id) PK`, `created_by`, `workspace_id NULL`, `public_kind`, `public_state`, `safe_reason`, timestamps, `version`。只向同 tenant 已授权主体投影。 |

`platform_tenant_projection` 的派生字段随成员/工作区/邀请/额度/操作变更在同一事务更新；服务层定期做只读重算对账并告警，不以异步缓存值作为额度写入依据。Team operation projection 不可跨 tenant 查询。

### 2.5 物理类型及字段来源

引用使用 UUID，计数、版本用 bigint，时间为 timestamptz，状态及名称用 text，摘要、密文和随机数用 bytea，安全投影 JSON 用 jsonb。密文包含每次加密独立的 nonce 和认证标签。所有可写记录维护创建、更新时间。`version` 对外使用十进制字符串。组织上下文版本由会话和上下文计数生成不透明值，不能与成员版本或其他会话复用。

`operations.target_ref` 在本切片指向同租户邀请。每份邀请对应一个 outbox 和一个投递操作。幂等记录在事务内先占键，成功提交时绑定目标租户和可选操作。平台读模型的额度时间、版本来自额度表，首位邀请状态和操作状态仅由最近首位邀请及其操作更新。成员资料通过身份服务按成员接受时的团队身份读取，成员关系保存 `identity_id`，与 `principal_id` 联合引用 `oidc_identities` 的唯一键。平台只读视图不得返回该身份。审计 `resource_ref` 仅在资源类型和租户归属经过验证后写入。

## 3. 索引、RLS 与授权策略

- 身份唯一索引 `oidc_identities(issuer,subject)`；主体 membership 索引 `(principal_id,state,tenant_id)`；组织成员索引 `(tenant_id,state,role,principal_id)`。
- workspace 列表索引 `(tenant_id,state,created_at DESC,workspace_id DESC)`；grant lookup `(tenant_id,principal_id,permission,workspace_id)`；tenant quota 主键用于并发行锁。
- 邀请按 `(digest_key_version,token_digest)`、`(tenant_id,state,expires_at)` 索引。待处理状态集合为 `pending_delivery,provider_accepted,delivery_unknown`。其中每租户仅一份有效首位邀请，角色固定 `org_admin`。outbox 对 `delivery_id` 唯一，领取索引 `(state,available_at)`，另按 `(state,lease_expires_at)` 查失联尝试。
- operation 索引 `(audience,scope_id,created_at DESC,operation_id)`；idempotency unique constraint如上并加 expires index；audit 按 tenant/platform audience 的稳定游标索引。
- 团队业务角色的 RLS 读写策略同时校验入口、事务级主体、活动组织和有效成员关系。作用域未设置或为空时拒绝。工作区再按管理员角色或授权过滤。上下文专用角色仅可按本人有效成员关系列举组织 ID、显示名和角色。团队 API 无权直接读取全局身份、邀请凭证摘要或投递密文。
- 平台读角色仅可读取运营投影、平台操作和审计摘要。`current` 经独立授权查询最近首位邀请的 ID、状态、版本。平台和团队写入通过分离的受限命令入口执行。每个入口仅授予对应操作，按经验证的主体、用途和目标校验 RLS，禁止任意跨组织查询。接受入口仅通过凭证摘要定位单条邀请，再按目标组织重验。Worker 专属领取和回写入口只处理绑定的队列项。服务角色均不得绕过 RLS。组织管理员仅能通过成员邀请摘要入口查看本组织尚未终结的成员邀请邮箱。到期检查以数据库时钟为准，即使清理任务延迟也立即拒绝接受并隐藏收件地址。
- 审计追加与业务写入共用一个事务，禁止运行身份修改或删除历史。平台只看治理事件，团队管理员看组织摘要。成员仅读本人或获授权工作区相关的公开事件。只输出 API 定义的列。拒绝结果单独记安全摘要，未知或无权目标不暴露真实引用。

## 4. 事务与接口映射

| 请求与读模型 | 写入顺序和约束 |
| --- | --- |
| 上下文、个人资料、组织列表 | 登录事务仅消费一次。以本次登录身份读取已验证属性，禁用主体不得登录。首次平台引导只消费一次，已撤销角色禁止重新引导。上下文校验会话版本和授权版本，切换锁会话行，重查成员并刷新活动组织和版本。 |
| 租户开通、首位邀请、成员邀请 | 开事务后先占用幂等键。开通时原子插入租户、授权保护行、正数默认额度及策略修订、邀请、操作、outbox、审计、回执和投影。重复请求不重读默认值覆盖原回执。替换邀请锁定租户保护行，复查最近邀请和租户状态，撤销旧邀请并创建新邀请。首位邀请版本跨替换递增。 |
| 邀请接受和组织激活 | 验证本次会话的团队邮箱与凭证。锁会话、组织保护行、邀请，再查权属、版本、发起权限、有效期和当前成员。仅首位邀请可激活待确认租户。已撤销成员重新加入时覆盖角色、递增授权版本，不恢复旧授权。更新接受人、会话活动组织和版本、投影与审计。重复接受不重复授权。 |
| 成员、角色、授权 | 成员变更锁组织保护行后重查操作者，按成员版本写入。禁止移除最后一个有效管理员。撤销清除全部工作区授权并推进受影响工作区版本。授权写锁工作区并验证目标有效成员。角色或关系变动推进主体与成员授权版本，ACL 变化推进该成员授权版本。失配会话拒绝旧作用域，重新认证后再访问。 |
| 工作区和额度 | 创建与额度变更都先锁 `tenant_quotas`，在后续语句统计有效记录。创建需 `used < limit`，同时写创建者授权。调整需匹配额度版本且 `limit >= used`。数量或上限变化都推进额度版本、更新时间及平台投影。 |
| 操作和审计 | Worker 用短事务领取，记录 `attempt_id` 和绑定修订。发送前验证邀请及原操作者当前权限。外部调用期间不持数据库锁。按组织、邀请、操作、尝试及版本条件回写。旧尝试不得使终态邀请复活，确认过的外部事实只追加核对记录。原绑定失联或在途租约过期转待核对，见[投递状态转换](design.md)。 |

幂等键摘要和请求指纹都使用独立用途的 HMAC，版本与回执一起保存，原键、收件地址和凭证不得进入回执。回执仅保存响应状态、安全字段、适用 ETag 和原操作引用，提交前必须补全响应状态。成员角色变更响应中的个人属性由当前授权投影重建，不写入幂等记录，查询地址按当前前缀生成。轮换时各副本先加载全部有效版本，按固定写版本处理。同一主体、作用域和路由的请求在稳定锁下查询所有保留版本后才新增。切换写版本先排空旧写者。邀请地址索引同样在组织保护行内跨版本查重。旧密钥保留至相关记录全部过期或迁移，缺失时拒绝新写入。

业务写入、授权复核、投影更新、回执及审计一起提交，审计失败全部回滚。多行按同类 ID 顺序锁定，出现事务冲突先回滚。提交结果未知只按原键核对。授权变更与成员写入共用保护行，旧权限不得跨越提交边界。投递期间的撤销使原链接不可再用。

## 5. 数据保留、迁移与恢复

- API 幂等记录至少保存 24 小时；仍处于运行/结果未知的操作不可清理。Invite token outbox ciphertext 在 Provider 接纳后立即删除；邀请终结时立即清理剩余密文。Invitation email ciphertext/blind index 在接受、撤销、过期或永久失败后清空；审计只留主体/资源引用，不保留邀请邮箱。
- 审计 retention 期限尚未由产品/合规决策；schema 保存时间与分区/归档所需字段但不启用自动删除。正式发版前新增经批准的保留参数、归档/删除任务和 legal hold 处置设计；该门禁在 `verify-report.md` 记录。
- API 和 Worker 初版仅支持结构版本 `[1,1]`。独立迁移角色持会话级迁移锁，断线重获锁并重读版本。初始迁移在确认空的应用 schema 后建立单行 schema_version=0，再事务应用 migration 000001 将结构升至 version 1。实体创建、FK/RLS/force policies、roles、indexes 与初始 seed/config 引用按迁移顺序；无法确认空库时停止。迁移失败回滚保持 version=0；重复运行后读版本确认不重复应用。
- 无历史租户数据，不做业务回填。迁移前后在空库及上版测试库验证完整 schema、RLS 的 team/platform 负向查询、幂等唯一键、邀请使用一次、最后管理员约束、额度并发与 outbox 加密 key missing。
- PostgreSQL 备份须加密、与 outbox AEAD key 版本分开保管，并演练恢复。恢复只能在已核实不会丢失已确认授权撤销的时间点后重新开放 API/Worker；若无法证明恢复点包含最新授权状态，保持租户 API fail closed，逐租户重建/复核 membership 与平台角色、使旧 session 和 invitation 全部失效后再恢复。不得把旧快照直接作为“当前授权”继续服务。
- 事务外扩展仅在表大到需要 `CREATE INDEX CONCURRENTLY` 时使用独立迁移步骤，具备检测/重跑和失败回收记录；P1-A 首次小规模 schema 默认事务内迁移。

## 6. 联合验收矩阵

| 设计风险 | API/数据库证据 |
| --- | --- |
| 双入口 Cookie/audience 混淆 | 错 audience 正反请求 401；team session 不得列平台 projection；Cookie host-only 且无 `Domain`；CSRF 缺失/错误 Origin 拒绝。 |
| 邀请重放/泄露 | digest 匹配；持久化只保存校验摘要和待投递密文；日志/审计/平台响应无 token；双并发 accept 仅一条 membership；撤销/过期立即失效。 |
| RLS 跨租户/连接池污染 | 强制 RLS；缺 tenant context 查询 0 rows/拒绝；A context 复用后不能看到 B；平台只读 role 不可 SELECT invites/identity/outbox。 |
| 幂等/外部结果未知 | 相同 key/fingerprint同 operation；异 fingerprint 409；Worker 失联先按原 delivery ID 核对，未知时停止重发；未知状态不建第二租户。 |
| 最后 org_admin 被并发移除 | 两管理员并发撤销/降级导致至少一名 active org_admin；若单管理员请求移除自己返回 409。 |
| workspace quota race | 额度剩一个并发两次 POST，仅一成功，数据库 active count ≤ limit，projection 与业务表事务一致。 |
| 数据最小化 | platform projection 无 email/raw claim；outbox API role 隔离；audit safe metadata allowlist；expiry 清理 ciphertext。 |
