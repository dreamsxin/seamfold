# ADR-P1-A-001：组织邀请使用版本化投递 Provider

- **状态：已批准（AI 助手依据仓库授权于 2026-12-14 复核）**
- **日期：** 2026-12-14
- **范围：** P1-A 首位管理员及后续组织成员、管理员邀请
- **需求：** `REQ-002`、`REQ-003`、`REQ-004`、`REQ-006`、`REQ-008`、`REQ-009`
- **计划：** [P1-A 实施计划](../specs/002-saas-identity-and-tenant-data/plan.md)

## 背景

租户开通需要把一次性邀请交给首位组织管理员。邀请 token 是授予成员关系的 bearer secret；若直接由平台 API 返回或由业务模块耦合 SMTP/邮件 SDK，会扩大泄露面并破坏 Provider 可替换要求。异步投递还会遇到数据库提交与邮件发送无法共享事务的结果未知窗口。

## 决策

1. 定义 SaaS 自有 Service Definition `seamfold.tenant-invitation-delivery`，协议主版本 `1`，采用 DSH Service Definition/Provider/Consumer 结构。Consumer 是 control-plane invitation application service；邮件 Provider 由部署配置装配，P1-A 不锁定供应商。v1 方法为 `deliverInvitation({deliveryId, invitationRef, recipientEmail, tenantDisplayName, acceptanceUrl, expiresAt, templateKey}) -> {providerReceiptRef, acceptedAt}`，accepted 只表示 Provider 接纳发送。
2. Provider 只接收上述字段。接受链接的来源、模板、发件域和凭证由部署配置限定。按 `lookupDelivery(deliveryId)` 查询原绑定，返回已接纳、确认未接纳或未知。不支持核对时返回未知，停止自动发送。不得向 Provider 传递内部租户 ID。
3. 消费者与数据库提交不尝试跨系统“恰好一次”。租户、邀请 token 摘要、操作、审计与加密 outbox 在单一 PostgreSQL 事务写入；Worker 领取 outbox 后先记录投递尝试。重复投递可发同一链接，但同一 invitation 只能被一次性接受，重复 accept 由数据库原子约束拒绝。
4. token 使用密码学安全随机生成。数据库保存用于接受校验的 keyed digest，不存明文；outbox 暂存 token/接受链接的 AEAD encrypted payload，记录 key version。密钥来自部署侧 Secret 引用/加密配置，Consumer 不依赖云 KMS SDK。投递确认后清除密文；未确认时按原 `deliveryId` 查询回执，只有确认未接纳且无在途发送才可重试，邀请失效时清除密文。密钥不可用时失败关闭，不允许明文降级。
5. 接受链接不将 token 放入 URL query。邮件可使用 URL fragment 携带 token，团队端移除 fragment，登录并由本人明确确认后才向同源 API 提交；页面设置 `Referrer-Policy: no-referrer`，不加载第三方脚本，服务端/前端日志、分析事件和审计均禁止记录 token。
6. Provider manifest 必须包含 Service Definition ID、协议版本、实现版本、配置 schema、能力、依赖、健康检查、超时/错误分类、授权传播、幂等/重试语义和安全观测字段。替换邮件 Provider 不改 Consumer、API 或 PRD。

## 备选方案

- **平台 API 返回 token：** 拒绝；增加后台用户、浏览器历史、工单和日志泄露机会。
- **Consumer 直接集成 SMTP/邮件 SDK：** 拒绝；违反 Provider seam 与基础设施 SDK 隔离原则。
- **只保存 token digest 且不保存加密 outbox：** 拒绝；进程在事务提交后退出会造成不可重试的投递丢失，且状态无法核对。
- **在业务事务中同步发送邮件：** 拒绝；外部副作用与 PostgreSQL 事务不能原子提交，邮件发送成功但数据库回滚会产生死链接。

## 后果与限制

- 投递可能重复，但链接内容相同且只能成功接受一次；界面区分 pending_delivery/provider_accepted/failed/delivery_unknown。
- outbox 加密密钥必须可用到所有相关邀请送达或过期；轮换期间保留旧 key version 的解密能力。密文、收件地址和 token digest 的最小保留期只覆盖投递和接受所需时段。
- 需要新增 Provider contract tests：成功、暂时失败、超时/结果未知、同 delivery ID 重试、配置/manifest 不匹配和密钥不可用。
- 不定义具体邮件供应商、品牌模板、区域路由或合规留存期限；这些必须由部署/运营及适用合规策略决定，不得由本 ADR 推断。

## 审批记录

2026-12-14，AI 助手（依据[仓库授权](../../AGENTS.md)）自审并批准本阶段。适用正文 `SHA-256 f93b1ba854f6d6c0ed339b7f5031e2811f7e33bb4761890cbb1b3459b77a86dd`，取本节前的 UTF-8 正文，统一 LF、去尾空白后补一个换行。

对照 PRD 的邀请、重试与审计条件及四种备选方案，批准 v1 投递和回执查询契约。

风险为重复邮件和无回执时的等待。只允许受控测试，未授权外部发送。
