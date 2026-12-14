# P1-A 实施计划：双端身份与租户数据

- **状态：已批准（AI 助手依据仓库授权于 2026-12-14 复核）。**
- **阶段：** `/sdd-plan`
- **产品基线：** [P1-A 意图](intent.md) · [P1-A PRD](prd.md)
- **相关 ADR：** [ADR-P1-A-001 邀请投递 Provider seam](../../adr/ADR-P1-A-001-tenant-invitation-delivery.md)
- **后续设计门槛：** [SaaS API 与数据库设计联审](../../design/implementation-plan.md#saas-design-gate)

## 目标与范围

以控制面 PostgreSQL 作为租户、成员授权、工作区元数据、额度、操作和审计的权威记录；团队与平台使用独立 OIDC audience、Cookie 和 API 分组。完成平台开通租户、首位管理员接受邀请、后续成员及管理员邀请、组织成员/工作区 ACL 管理和 workspace-count 配额链路。P1-A 不创建 DSH 会话或执行环境，不交付租户暂停/删除、工作区内容、计费和制品管理。

## 技术方案

1. **应用边界。** 继续由 Go control-plane 提供团队/平台 API 和 Worker。浏览器只调用各自同源入口；DSH、OSS、Kubernetes Provider 和运行时不在本切片新增或改造。团队与平台 issuer 由部署侧 allowlist 配置，平台首批角色由部署 provisioning allowlist bootstrap；主体以 OIDC `issuer + subject` 绑定，不以邮箱作为主体键。
2. **双入口会话。** 两入口使用不同 audience、host-only `Secure`/`HttpOnly` Cookie 和 CSRF 防护。平台会话不含活动租户；团队会话的租户上下文由服务端成员关系解析，并以 `context_version` 使组织切换前的请求/订阅失效。一个主体可拥有两种角色，但不共享 Cookie 或令牌。
3. **租户与首位管理员。** 在同一 PostgreSQL 事务中创建 `pending_first_admin` 租户、由必需正数部署默认值初始化的 workspace quota、首位管理员邀请、操作、幂等记录、审计和加密投递 outbox。默认 workspace limit 缺失、非正或无效时拒绝开通，不设隐式无限额。提交后由 Worker 通过版本化 `seamfold.tenant-invitation-delivery@v1` Service Definition 投递；适配器由部署配置装配，Consumer 不直接依赖邮件 SDK。随机高熵 token 只以摘要用于验证，待投递密文使用部署侧 AEAD key 加密。Provider 接纳投递后删除可重发的密文；未确认时以 `delivery_unknown` 保留原邀请并使用原 delivery ID 先核对，确认未接纳且无在途发送后才可重试。重复邮件使用同一单次 token，不会产生重复成员关系。token 不放在 URL query、日志、审计或平台 API 响应中；邮件链接放在 fragment，前端通过 POST body 提交接受。
4. **授权与数据库。** 身份主体为全局表；租户成员、角色、工作区、授权、额度、邀请及业务操作使用租户复合键和复合外键。团队请求在事务内设置并清除租户作用域，启用并强制 RLS；平台接口只读明确白名单运营投影。每次 API、轮询、订阅和操作回写均重验 audience、成员状态、资源授权和版本。
5. **幂等与工作区额度。** 幂等唯一键按主体、audience、租户作用域、HTTP 方法/端点与客户端键组成，请求指纹另存；相同键异指纹返回 `409`。工作区创建事务锁定租户额度行后计数并插入，保证并发下不超过 `workspace_limit`，不用可漂移的缓存计数作为写入权威。
6. **审计与失败。** 所有写操作与审计/操作记录在同一事务提交。外部邮件结果未知时不宣称邀请已送达；操作标记 `outcome_unknown`，按原 delivery ID 核对。日志、指标和平台投影不得包含邀请 token、OIDC 原始声明、邮箱及其他非必要身份属性或工作区内容。

## 方案比较与决策

| 方案 | 决定 | 理由 |
| --- | --- | --- |
| 在平台 API 响应中返回可复制的邀请 token | 不采用 | 扩大浏览器、操作者、日志和支持工单泄露面；平台管理员只需查看投递状态，不需读取邀请秘密。 |
| 在业务模块直接调用 SMTP/邮件 SDK | 不采用 | Consumer 耦合基础设施 SDK，无法通过部署配置替换 Provider，也不满足仓库的 DSH seam 约束。 |
| 版本化邀请投递 Service Definition + 加密 outbox | 采用 | 通过独立 Provider/Consumer 契约隔离投递实现；允许异步重试、结果核对和凭证轮换，同时把秘密限制在专用投递路径。 |
| 用邮箱代替外部身份主键 | 不采用 | 邮箱可变、可重用且不同 issuer 下不保证唯一；只在 OIDC 身份认证后用一次性邀请令牌完成绑定。 |

## 实施顺序与门禁

1. 完成本计划与 ADR 复核批准。
2. 完成[后端](design.md)、[前端](../../design/frontend/DESIGN.md)、[接口](api-design.md)、两端 OpenAPI 与[数据库](database-design.md)联审，重点覆盖双 audience/CSRF、邀请令牌与 outbox 生命周期、幂等唯一约束、RLS/复合外键和并发额度事务。数据库审计保留期限、邮件 Provider 的数据处理/区域和授权条款、PostgreSQL 备份恢复及身份撤销一致性需在发布前由产品/合规/运营策略明确；本计划不擅自设定法定留存期限。
3. API 和数据库设计通过后，再评审[实施任务](tasks.md)。实现期间不新增工作区内容、DSH 会话、租户暂停/删除或自助 OIDC 配置。
4. 验收至少包含两个租户、平台/团队身份、邀请投递重试、被撤销身份、重复请求、组织切换迟到请求、越权列表/计数、RLS 连接复用和并发最后额度位。

## 风险与待决发布事项

- 邮件 Provider 对接失败或响应丢失可能造成重复投递；必须使用同一 invite/delivery ID 和同一 token，接受动作通过数据库唯一约束保证单次成功。
- 部署侧 AEAD key 的提供、轮换和不可用恢复属于部署设计；密钥不可用时 Worker 停止发送并保留密文，不得降级为明文。
- 审计及操作记录的法定/合同保留期限未由 PRD 决定。数据库设计须支持按批准策略过期/归档；正式上线前需补齐留存期限、删除流程与法律保留处理。
- OIDC issuer allowlist、邮件发送域名和身份提供方回调属于部署配置；禁止租户或浏览器任意指定 issuer、回调地址或邮件 Provider。

## 审批记录

2026-12-14，AI 助手（依据[仓库授权](../../../AGENTS.md)）自审并批准本阶段。适用正文 `SHA-256 88edfb6babc5b73b2da594f8bfbe0765b4e7d6f66008b9dfdec391f1208f93a3`，取本节前的 UTF-8 正文，统一 LF、去尾空白后补一个换行。

对照 PRD、投递 ADR 与 SaaS 设计门槛，核对 API 与 Worker 分工、权威数据、异常恢复及上线依赖。

批准进入设计。供应商、部署身份与留存策略仍需在启用前确认。
