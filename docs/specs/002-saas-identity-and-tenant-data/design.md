# P1-A 后端设计：双端身份与租户数据

- [P1-A 设计联审记录](design-review.md)列明本版的审查范围和结论。
- **阶段：** `/sdd-design`
- **计划：** [P1-A 实施计划](plan.md)
- **产品基线：** [P1-A 意图](intent.md) · [P1-A PRD](prd.md)
- **配套设计：** [API 设计](api-design.md) · [数据库设计](database-design.md)

## 1. 边界与装配

P1-A 由独立 Go control-plane API/Worker、团队入口、平台入口及 PostgreSQL 构成。两种浏览器应用分别持有 host-only session Cookie、OIDC audience 和 API 客户端。Consumer 只依赖身份、授权、租户管理、邀请投递、审计、操作和工作区元数据的版本化接口，不直接依赖 OIDC、邮件或数据库 SDK。

- DSH 原生 `ctx.fs`、`ctx.subprocess`、DSH 会话网关、执行池和 OSS 不在此切片改动；P1-A workspace 仅是记录与 ACL。
- 控制面使用 `tenant.identity-authorization@v1`、`seamfold.tenant-invitation-delivery@v1`、`tenant.operation-ledger@v1` 等 SaaS Service Definition；Provider manifest、兼容范围、配置校验和装配随相应模块发布。
- OIDC issuer、客户端、回调 URI、邮件发送域及投递 Provider 均由部署配置固定/allowlist。平台首次管理员由部署管理的 `issuer+subject` bootstrap allowlist 预置；首次有效登录时映射 principal 并一次性生成 `platform_role_grants`，不提供公共平台注册或管理员自助提权 API。浏览器请求不能选择 issuer、回调、tenant_id 或 Provider。
- 页面入口同源代理到 `{apiPrefix}/api/v1/team` 与 `{apiPrefix}/api/v1/platform`。所有授权由服务端会话和数据库关系判定。

## 2. 认证、会话与 CSRF

1. 各入口固定授权码 + PKCE 登录与 redirect URI，server-side login transaction 一次性消费 state/nonce；OIDC `iss + sub` 唯一映射到全局 `principal_id`。email/phone/name 作为可变属性，不作主体键。team 与 platform 分别校验 issuer、client/audience、签名、`state`、`nonce`、PKCE 和授权角色。
2. Web session 由服务端持久化。team cookie 和 platform cookie 使用不同名称、host-only、`Secure`、`HttpOnly`、`SameSite=Lax`；各入口仅撤销自身 session 的 logout route，不会清除/变更另一入口 session。不得设置 parent-domain `Domain`。platform session 不设置活动租户；team session 绑定 `context_version`，活动租户每次请求时重新检查 membership 与 authorization version。
3. 同源 JSON 写请求必须同时通过 Origin 和会话防伪校验。客户端从 `GET /context` 获取 `X-CSRF-Token`。OIDC 导航采用一次性登录事务绑定浏览器与入口。平台登录还须满足部署规定的员工多因素认证策略。
4. 团队登录可先建立无活动组织的会话。切换时提交本人会话的短期选项，目标授权在事务中重查。切换及接受邀请均比较 `expectedContextVersion`，成功递增版本并轮换防伪凭据。会话用途和来源有效时，组织读写先比较上下文版本，再检查与该版本绑定的防伪凭据。组织读写按[请求头约定](api-design.md)校验旧标签，旧作用域返回 `409 CONTEXT_STALE`。读响应发出前复核授权，前端再按请求代次丢弃迟到结果。

## 3. 首位管理员邀请与交付

### 3.1 创建与投递

```mermaid
sequenceDiagram
    actor Admin as 平台管理员
    participant API as Platform API
    participant DB as PostgreSQL
    participant Worker as Invitation Worker
    participant Notify as invitation-delivery Provider
    actor Invitee as 首位组织管理员
    Admin->>API: POST tenant + initialAdminEmail + Idempotency-Key
    API->>DB: 事务写 tenant、invite digest、operation、audit、outbox
    DB-->>API: commit
    API-->>Admin: 202 + operationId + tenantRef
    Worker->>DB: claim outbox lease
    Worker->>Notify: deliverInvitation(deliveryId, invitationRef, ...)
    Notify-->>Worker: accepted/failed/unknown
    Worker->>DB: CAS update operation + outbox status
    Notify-->>Invitee: one-time link
```

- 启动配置必须提供有版本且大于零的 `default_workspace_count_limit`，缺失、非正或无效时开通服务不得就绪。租户创建、初始管理员邀请、从该配置快照初始化的 quota、操作、幂等记录、审计和 outbox 在同一个 PostgreSQL 事务提交；只在 commit 成功后投递。租户 display name 长度 1–120，trim 后非空；initial email 由 server parser 规范化并验证格式，不接受额外配置字段。
- token 使用安全随机源生成 32 bytes；数据库只保存带 key-version 的 HMAC-SHA-256 digest。投递 payload 中包含明文 token 的密文采用部署侧 256-bit AEAD key 和 key ID；密钥从受限 Secret 引用注入，禁止代码直接调用云 KMS SDK。所有运行副本须有同一有效 keyring。
- Worker 解密后按原 `deliveryId` 调用投递 Provider。接纳结果、回执与操作状态同事务记录。超时和在途租约过期按下表核对。
- Provider 接纳投递仅表示邮件服务接受请求，不保证到达收件箱；此时将 invite 标为 `provider_accepted` 并清除 outbox 可重发 token 密文。邀请接受、到期、撤销或永久失败时另清除 invitation 的收件邮箱密文和 blind index。没有有效解密 key 时 fail closed，等待 key 恢复；不得改发明文、将 token 返回平台 API 或另生成 token 覆盖未知投递。
- 邮件链接使用固定团队入口。页面读取并移除 fragment，禁止第三方脚本、分析和录屏，设置严格 CSP 和 `Referrer-Policy: no-referrer`。凭证只保留在内存。未登录则提示先登录后重新打开原邮件。浏览器历史、Web Storage、OIDC state 和日志均不保存凭证。打开链接和登录回跳均不自动接受。

### 3.2 接受邀请

本人明确确认后，团队端提交一次性凭证和上下文版本。按 [AC-004](prd.md) 检查当前团队身份的 `issuer + subject`、`email_verified=true` 和匹配的已验证邮箱，缺失即拒绝。不得从其他已关联身份借用邮箱。按服务端 UTC 时间，`now >= created_at + 168h` 时失效。仅当前、未终结、发起者仍有权发出的邀请有效。重复、过期、邮箱错误和已有有效成员统一返回 `409 INVITATION_INVALID_OR_USED`。接受、成员关系、必要的租户激活、会话轮换和审计同事务提交。

### 3.3 投递与成员资格分开结算

| 事件 | 邀请状态 | 投递操作与后续行为 |
| --- | --- | --- |
| 开通或邀请已提交 | `pending_delivery` | `accepted`。领取后为 `running`，首次开通尚无组织管理员。 |
| Provider 确认接纳 | `provider_accepted` | `succeeded`。清除投递密文，保留匹配邀请所需信息。 |
| 明确未接纳 | 可重试时保持 `pending_delivery`，永久失败为 `failed` | 仅确认无在途发送才可按原 ID 和原链接有界重试。重试耗尽进入 `failed`。 |
| 超时、回写丢失或在途租约过期 | `delivery_unknown` | `outcome_unknown`。只向原绑定调用 `lookupDelivery`。确认接纳转为成功，确认未接纳且无在途调用才可重试，无法核实继续待核对。 |
| 本人接受 | `accepted` | 仅首次管理员接受使租户从 `pending_first_admin` 变为 `active`。即使回执迟到也不得覆盖成员资格。 |
| 撤销、到期或替换 | `revoked` 或 `expired` | 停止新发送。未发送的操作记失败，已接纳的保留成功，未知的只核对既有回执。旧链接失效。 |

后两行和永久失败时清除邀请收件地址、查找摘要、凭证摘要及 outbox 密文。替换需有权管理员显式提交新地址、新幂等键和最近版本。旧操作状态保留。即使原邮件迟到也不能消费旧邀请。

## 4. 授权与租户隔离

每个 API handler 建立不可由请求体覆盖的 `AuthContext{principalID,audience,sessionID,contextVersion,activeTenantID,authorizationVersion}`。顺序为：验证 session/audience → 刷新成员/平台角色状态 → 从服务端 session 解析 scope → 检查资源同租户关系 → 检查动作 ACL → 执行业务事务。对象不可见时对不存在/未授权统一返回 404；明确可见但动作不足可返回 403。

- 租户表都使用复合主键/唯一键 `(tenant_id,id)`，复合外键禁止跨租户引用。
- 团队事务在每次 checkout 的同一数据库事务设置事务级 `app.tenant_id`、`app.principal_id` 和 `app.audience`，提交/回滚自动清除。对租户业务表 `ENABLE` + `FORCE ROW LEVEL SECURITY`；运行角色非 owner、无 `BYPASSRLS`。连接池测试覆盖缺少 scope、错误 audience、回滚与连接复用。
- 平台端不绕过所有租户表的 RLS。平台读取经白名单字段构造的 `platform_tenant_projection`，该 projection 不包含邀请邮箱、membership 逐人属性、Secret、工作区内容或 Kubernetes 对象。平台写操作通过受授权应用服务，审计服务角色独立 append-only。
- 授权撤销必须在后续请求、WebSocket 重连、操作执行和 worker commit 前重验。缓存只能优化读，不作为授权权威。

## 5. 工作区记录与 workspace-count 配额

新租户 quota 由启动时必需且为正数的版本化部署默认值初始化，API 不能覆盖。创建工作区为 PostgreSQL 内同步交易：授权通过后锁定对应 `tenant_quotas` 行，读取当前 active workspace count，验证 `count < workspace_limit`，插入记录、creator 的 workspace grant、审计和幂等结果；全事务 commit 后返回 201。并发创建由同一 quota row lock 串行，达到限额返回 `409 WORKSPACE_QUOTA_EXCEEDED`。本切片无 workspace delete API；不以 Redis counter 或前端剩余额度决定可创建性。workspace 记录的 `active` 只代表元数据可管理，不表示 DSH/存储已就绪。

`workspace.view` 只授权查看元数据。`org_admin` 可管理工作区授权但不因角色自动得到会话/文件/命令内容访问。成员角色修改、组织切换与 workspace ACL 变更均更新 authorization/context version，并清除旧缓存语义。

## 6. 操作、幂等、审计与一致性

- 仅异步投递产生 `operationId`。同步变更使用请求编号和审计事件追踪。所有适用写入按[接口幂等规则](api-design.md)保存键摘要、指纹及安全回执。
- 业务变更、幂等记录、审计和必要的 outbox 同事务提交。邮件调用在事务外执行。
- audit event 仅存 actor principal ref、audience、tenant/resource refs、action、result、operation/request ID、时间与安全摘要。不得写邮件地址、邀请 token、cookie、OIDC token/claim、原始 body 或内容数据。
- 应用日志使用 `requestId`/`operationId`，记录错误类别而非凭证/邮件内容；指标不使用 tenant/user/resource IDs 作为 label。失败响应给出可安全展示的 code，不暴露是否存在其他租户对象。
- 本设计不指定合同/法律审计保留期限。数据库必须支持 `expires_at`/分区或归档策略；保留期限批准前不实施自动清除审计事件。正式发布前补齐保留、导出、删除和 legal hold 方案。

## 7. Seam 与兼容

新增 seam 为 [ADR-P1-A-001](../../adr/ADR-P1-A-001-tenant-invitation-delivery.md) 所定 `seamfold.tenant-invitation-delivery@v1`。契约方法为 `deliverInvitation(request) -> result`：请求含稳定 `deliveryId`、`invitationRef`、收件地址、租户显示名、接受 URL（token 仅在 URL fragment）、到期时间和受控 `templateKey`；结果为 provider receipt 与 accepted time，表示 Provider 已接纳发送而非收件箱已送达。相同 `deliveryId` 的重试不得生成不同 token/链接；允许重复发送相同链接。错误明确区分 permanent、retryable 与 unknown，不返回/记录完整邮件或 URL。它有独立 manifest、配置/依赖检查、超时/幂等/错误语义和实际投递结果。Provider 切换只改变部署侧 binding；Invitation Consumer、平台/团队 API、PRD 与模型工具 schema 不变。投递失败时不切至不受管的备用邮件 SDK。

其余控制面 SaaS 服务按 [统一 Provider 协议](../../design/backend/capability-seams.md#dsh-provider-protocol) 装配；Consumer 不直接依赖 OIDC、PostgreSQL、邮件 SDK 或云 KMS SDK。无 Provider/manifest、配置不匹配或密钥 keyring 不可用时，启动拒绝就绪或只暂停邀请投递，不影响安全地读取既有状态。

API 在 `cmd/api` 装配身份、授权和事务存储，`cmd/worker` 装配受限队列与邮件 Provider。部署固定协议主版本、依赖、配置修订、超时和凭证引用。新装配先通过 manifest、合成投递和实际路由检查。新邀请切换后，旧尝试继续使用原修订，直到在途发送和未知回执核对完毕。旧绑定不可达则保留待核对状态。回退须能读取现有记录和密钥版本。用两个测试 Provider 验证切换前后 Consumer 不变、旧回执不串用、无重复授权。

## 8. 失败、恢复和发布边界

| 故障 | 对外语义与恢复 |
| --- | --- |
| OIDC issuer、audience、nonce、state 或 PKCE 校验失败 | 拒绝建立/升级 session；不创建 tenant membership。 |
| 邀请提交 token 已消费/过期/撤销 | `409` 且不修改 membership；审计不记录 token。 |
| 投递超时或响应丢失 | 标记 `outcome_unknown`，按 3.3 节核对原回执。 |
| 数据库提交返回未知 | 客户端用原 Idempotency-Key 查询/重放；禁止新 key 自动创建第二 tenant。 |
| HMAC/AEAD key unavailable/invalid | fail closed；禁止明文降级 或接受未核验 token。等待 key restore 或经批准重新发邀请。 |
| RLS/session context 缺失或连接复用污染 | 查询拒绝；不得回退到无租户上下文的宽权限连接。 |
| quota row 锁冲突/并发最后额度 | 事务等待/冲突重试；计数不得超 limit；操作响应可区分 409 和 transient 503。 |
| 审计存储写入失败 | 与业务写同事务回滚，不允许未审计的租户、权限、额度或邀请变更提交。 |
| 数据库恢复点不包含最新授权撤销/角色变更 | 禁止 API/Worker 恢复接流量；核实最新授权状态，必要时重建 membership、撤销旧 session/invitation 并重新 provision 平台角色后才开放。 |

发布采用兼容性数据库迁移先行、control-plane API/Worker 后发、team/platform UI 最后发；本切片不启用 DSH runtime 路由。回退前确认旧版本兼容新表/列；不能回退已接受/撤销的邀请状态。密钥轮换保留旧 key version 直到对应 invite 到期或清除。

## 9. 需求追踪与联审检查

| 需求 | API 入口/契约 | 数据权威与约束 | 主要失败/安全验证 |
| --- | --- | --- | --- |
| `REQ-001` | 两端 login/session、所有 API audience middleware | `browser_sessions`、`platform_role_grants`、`oidc_identities` | 错 audience、错误 issuer、CSRF、Host-only cookie、双角色不共用 session |
| `REQ-002` | 平台 `POST /tenants`、邀请/重发/撤销、团队 `POST /invitations/accept` | `tenants`、`tenant_invitations`、outbox、membership | 邮件失败/结果未知、token 过期/撤销/重放、并发 accept |
| `REQ-003` | `Idempotency-Key` 与 `GET /operations/{operationId}` | `idempotency_records`、`operations`、`invitation_delivery_outbox` | 同键同指纹、异指纹冲突、worker crash、provider ack lost 无重复租户 |
| `REQ-004` | `/members`、`/member-invitations`、`/workspaces`、`/grants` | `tenant_memberships`、`tenant_authorization_guards`、`workspace_grants` | 最后 org_admin 并发保护、未授权详情 404、管理员无内容读取权 |
| `REQ-005` | quota read/update 与 `POST /workspaces` | `tenant_quotas`、`workspaces`、平台 projection | `If-Match`、最后额度位并发、limit 不低于 used |
| `REQ-006` | 平台 tenant list/detail 与团队 context/workspace read models | `platform_tenant_projection`、RLS team tables | 投影字段白名单、计数/分页一致、不泄露 email/token/content |
| `REQ-007` | `/context`、`/context/switch`、组织请求版本头与切换、接受请求的版本字段 | `browser_sessions.context_version`、principal/membership authorization version | 旧上下文读/写/WS 重连均拒绝或丢弃，不切换后误执行 |
| `REQ-008` | 两端 `/audit-events` 与 operation status | append-only `audit_events`、team operation projection | audit 与业务同事务、无秘密/PII、角色和组织范围正确 |
| `REQ-009` | 标准 error envelope、操作状态投影 | safe operation/invitation state fields | 无信息泄露、失败/未知准确，邀请秘密仅进入接受请求体，响应、日志与分析事件均排除 |

联审时须将 API 每个写字段对应到单一权威表/事务，将每个读字段对应到授权读模型；核实无未被 RLS 或 application predicate 覆盖的路径。
