# 团队与平台后台技术方案

**状态：P1 评审草案。** 本文细化 P1-A 身份与租户数据、P1-E 两套后台，以及两者对 P1-B/C/D 的依赖。目标是打通「平台开通租户 → 团队进入工作区 → 打开原生 DSH 会话 → 平台查看运行状态」。页面和 API 行为见 [后台与控制面交互](admin-ui-interaction.md)，实体及数据归属见 [后台数据结构](admin-data-model.md)。本方案按 [SDD 流程](../../../AGENTS.md) 进入功能评审后实施。

P1-A 以[双端 API 契约](../../specs/002-saas-identity-and-tenant-data/api-design.md)和[数据库设计](../../specs/002-saas-identity-and-tenant-data/database-design.md)为准。跨阶段示例里的 `queued` 和 `needs_reconciliation` 在本切片分别对应 `accepted` 和 `outcome_unknown`。会话、容量、维护和制品等后续能力不在首批接口内。

## 技术选型与部署单元

| 单元 | 首版建议 | 职责与边界 |
| --- | --- | --- |
| 团队 Web、平台 Web | React、TypeScript、Vite，两套独立构建产物和入口 | 共享设计令牌和无业务状态组件。分别处理登录、路由、查询状态及自身的 API 客户端。会话页经团队同源网关打开 DSH 原生客户端。 |
| 控制面 API | Go `net/http`，首版以模块化服务部署 | 统一实现能力契约。团队与平台有独立路由、会话用途、权限和数据投影。每类数据访问使用对应数据库角色。 |
| 异步操作与控制器 | Go，复用控制面业务模块，使用独立的 Worker 身份和部署 | 领取持久化任务，处理工作区和核心池的期望状态，与 Kubernetes 对账。受信任的 Controller 执行资源动作，浏览器只发起申请并查询结果。 |
| 持久化 | PostgreSQL、`pgx`，参数化 SQL 和独立迁移任务 | 保存授权、原生会话持久化、租约、审批、幂等记录及待分发任务。附件与制品经代理访问 OSS 或受控制品仓库。 |
| API 契约与联调 | 两份 OpenAPI 3.1 文档，分别生成 TypeScript 类型与测试样例 | 团队和平台独立演进 DTO。内部 DSH Provider 及控制器使用明确版本的内部契约。 |

选型参考 [Go 路由][go-routing]、[pgxpool][pgxpool]、[Vite 配置][vite] 和 [OpenAPI 3.1][openapi]。依赖版本与生成器在功能计划中锁定。

```mermaid
flowchart LR
    Team[团队后台] --> TeamEntry[团队同源入口]
    Ops[平台后台] --> OpsEntry[平台内部入口]
    TeamEntry -->|团队 API| CP[Go 控制面 API]
    OpsEntry -->|平台 API| CP
    TeamEntry -->|原生会话| GW[DSH 会话网关]
    GW -->|按授权和租约路由| DSH[DSH 核心]
    DSH -->|绑定工作区| SSH[POSIX SSH 执行 Pod]
    CP --> DB[(PostgreSQL)]
    DB --> Worker[异步 Worker 和控制器]
    Worker -->|对账| K8S[Kubernetes]
```

## 代码布局与能力装配

仓库目录、模块归属和建立顺序统一见 [项目目录规划](../project-layout.md)。`control-plane/cmd/api/`、`cmd/worker/` 和 `cmd/migrate/` 分别装配 API、Worker 和独立迁移任务。两套后台按各自的 OpenAPI 契约构建。

所有控制面 Provider 都通过对应的 DSH seam 适配器注册。API、Worker、会话网关、MCP 网关和制品服务只依赖 Service Definition，不直接依赖 PostgreSQL、OSS、Kubernetes、OIDC 或第三方 SDK。每个实现发布协议版本、能力 manifest、配置 schema、健康检查和兼容范围，启动时校验必需绑定；配置错误或协议不兼容时拒绝接流量。

后台切换 Provider 采用控制面配置修订和异步操作，不修改两份 OpenAPI、前端构建产物、DSH 工具 schema 或 Consumer 代码。平台后台负责注册、预检、发布、灰度、激活和回退，团队后台只能选择平台已发布且授权的档位。通过预检后采用新旧实例并行的滚动激活；新实例通过健康门槛后承接新请求，运行中的 DSH turn、写者租约和执行进程继续使用旧绑定并自然完成排空，因此切换不要求用户停止或重建当前工作。控制面保存旧绑定、新绑定、Provider manifest 摘要、当前阶段和回退点，并在实例上报实际 manifest 后才认为切换生效。只有无法无中断迁移的重大契约升级才需要显式维护窗口和审批，不能静默切换。

HTTP 层负责解析请求、调用应用能力并映射 DTO。业务模块定义各自的契约、事务范围与授权规则，具体 OIDC、存储、Kubernetes 或 DSH 接入由实现方承担。通知、数据库与 SDK 依赖在应用启动时装配；P1-A 邀请邮件使用[版本化投递 Service Definition](capability-seams.md) 与部署选择的 Provider，不在业务模块直接调用邮件 SDK。DSH Agent loop、`SessionEvent`、`ctx.skills` 和 `ctx.approval` 由原生 DSH 承载，控制面提供 SaaS 授权、分配与存储能力。职责见 [能力 Seam 设计](capability-seams.md) 和 [DSH 原生运行与恢复](agent-orchestration.md)。

## API 基路径、身份和数据范围

- **配置与转发。** `apiPrefix` 默认 `/seamfold`，以同一个部署值生成入口匹配、Go 路由注册、OpenAPI `servers` 和每个前端的同源公共启动配置。建议公共配置按部署下发，前端用可校验的路径基址加载，构建产物可复用于自定义前缀。团队主机只公开 `{apiPrefix}/api/v1/team` 分组，平台主机只公开 `{apiPrefix}/api/v1/platform` 分组。入口按完整路径段匹配并保留路径。API 命名空间内未匹配的路径返回 `404`，SPA 回退仅用于页面路由。登录回调和 DSH 会话网关分别配置。 [转发约定](admin-ui-interaction.md#api-prefix) · [Kubernetes Ingress][ingress]
- **登录与请求。** 各入口使用独立 OIDC 客户端、回调和主机限定 Cookie，平台登录执行员工 MFA 策略。采用服务端授权码流程与 PKCE，校验回调 `state`、`nonce`、签名、发行者、受众和有效期。浏览器持有不透明会话 Cookie。请求先校验应用用途和服务端会话，再校验组织上下文、权限与资源范围；写请求校验同源和防伪凭据。平台运营 API 仅能查询允许的运营字段。 [OIDC Core][oidc]
- **作用域与事务。** 团队查询按经授权的租户启动数据库事务，在同一连接设置事务级作用域，再执行带 RLS 的 SQL。平台查询使用单独的数据库池和权限，限运营投影。写入事务在授权资料和目标的已确认版本上完成校验与修改。组织切换更新服务端 `context_version`，旧上下文在请求和订阅中失效。前端缓存以应用、作用域版本及查询参数为键，切换时丢弃旧请求和结果。 [后台数据结构](admin-data-model.md)
- **接口演进。** 两份 API 为公开端点定义权限、请求体、分页、错误及返回字段。更新操作按契约使用 `If-Match`，重试沿用同一 `Idempotency-Key`，异步操作按 `operationId` 查询。小版本通过新增可选字段演进，发布前验证与上一版前端的兼容性。浏览器访问 DSH 只使用服务端给出的同源会话入口。

## 写操作与恢复链路

1. **接纳。** 以平台开通租户为例，`POST /tenants` 经过平台会话及权限检查。请求摘要、幂等键、租户目标状态、操作与审计在同一事务落库。需要审批时状态为 `pending_approval`；其余操作在进入 `queued` 时写入同事务的待分发记录。返回 `202` 与本端可访问的操作引用。
2. **领取与执行。** Worker 在短事务内锁定可领取记录并登记尝试 ID 与租约，然后提交并执行外部动作。首版可用 PostgreSQL `FOR UPDATE SKIP LOCKED` 领取任务。开通和配置动作以稳定资源标识协调期望状态；资源破坏性动作须在执行前复核申请授权、审批和目标版本。状态回写校验尝试 ID 和世代，防止迟到回写覆盖结果。 [PostgreSQL SELECT][pg-select]
3. **对账。** 服务重启后按持久化记录恢复领取和核对。已提交但未分发的任务继续处理；外部动作结果不明时先读取目标状态或走待核对流程。一次审批只能绑定对应的操作与目标版本，重复请求收敛到既有结果。详情页以轮询恢复状态，`succeeded` 以 Provider 确认完成为准。
4. **接入 DSH。** 团队会话网关验证工作区和会话权限，通过控制面的会话分配能力取得或查询有效租约，随后按写者世代路由到 DSH 核心。核心通过执行分配能力绑定该工作区的 POSIX SSH 环境。Web 应用使用授权后的同源会话地址。WebSocket 重连重新检查权限并沿已提交游标恢复。原生工具审批路由回活动 turn 和当前写者世代；核心异常退出后，旧审批失效，已下发且结果未知的工具调用进入核对。

## 发布、观测与验证

- **联调环境。** 从固定 API 样例验证两套前端，再用真实 PostgreSQL、两个 OIDC 客户端及测试租户验证授权、RLS 和事务行为。预发布接入 DSH、控制器和 Kubernetes，回放首条交付链路。默认与自定义 API 前缀均纳入验收。
- **发布顺序。** 迁移任务先应用兼容的结构扩展，再发布 API 和 Worker，最后独立发布两个前端。后续清理旧字段前确认消费者已迁移。回退时验证上一版前端和控制面能读取当前契约和持久化状态。迁移任务以数据库 `schema_version` 为准，发布记录关联 Git 标签、迁移目标和兼容范围。流程见 [开发、发版与迁移规则](../../../AGENTS.md)。
- **观测。** `requestId`、`operationId` 和租约世代关联日志和审计。监控请求延迟及错误、任务排队时长、最老待分发记录、审批等待、租约接替和待核对数量。应用日志保存安全摘要。控制面健康探针与后台任务状态分别观测。
- **上线门禁。** 验证平台 Cookie 用于团队 API、团队 Cookie 用于平台 API、组织切换时旧订阅、跨租户查询及平台内容投影等边界场景。注入重复请求、Worker 领取后退出、外部动作后回写中断、SSH 失联和过期写者，核对操作状态和审计证据。完成键盘和窄屏检查，结果写入功能 `verify-report.md`。

技术方案获批后，先在对应功能范围内评审 API 接口与数据库设计，再进入任务拆分。首批设计确认 OIDC 客户端、权限矩阵、两端 OpenAPI、物理表及迁移边界。会话网关、部署入口和审批状态转换随对应功能完善。详见 [SaaS 设计门槛](../implementation-plan.md#saas-design-gate)。页面实施分别见 [团队后台实施方案](../frontend/team-console-implementation.md) 和 [平台后台实施方案](../frontend/platform-console-implementation.md)。

[go-routing]: https://go.dev/blog/routing-enhancements
[pgxpool]: https://pkg.go.dev/github.com/jackc/pgx/v5/pgxpool
[vite]: https://vite.dev/guide/env-and-mode
[openapi]: https://spec.openapis.org/oas/v3.1
[ingress]: https://kubernetes.io/docs/concepts/services-networking/ingress/
[oidc]: https://openid.net/specs/openid-connect-core-1_0.html
[pg-select]: https://www.postgresql.org/docs/current/sql-select.html
