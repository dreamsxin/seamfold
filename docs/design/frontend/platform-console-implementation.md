# SaaS 平台管理与运维后台实施方案

**状态：P1-E 评审草案。** 面向平台管理员、运维、发布人员、审批人和审计员。依据 [平台后台设计](platform-console.md)、[平台 API 草案](../backend/admin-ui-interaction.md#platform-api) 和 [分阶段实施方案](../implementation-plan.md)。路由、目录与切片为建议，进入实现前按 [SDD 流程](../../../AGENTS.md) 确认功能规格、设计与任务。

跨端交付、依赖与联调门槛见 [团队与平台后台实施路线图](../console-implementation-roadmap.md)。

P1-A 以[双端 API 契约](../../specs/002-saas-identity-and-tenant-data/api-design.md)和[数据库设计](../../specs/002-saas-identity-and-tenant-data/database-design.md)为准。跨阶段示例里的 `queued` 和 `needs_reconciliation` 在本切片分别对应 `accepted` 和 `outcome_unknown`。会话、容量、维护和制品等后续能力不在首批接口内。

## 应用边界与代码布局

建议以 React 和 TypeScript 在 `web/platform-console/` 建立独立应用、构建入口和部署产物。内部域名示例为 `ops.<domain>`。平台应用使用自己的 OIDC 客户端、员工 MFA 策略、回调和主机限定 Cookie，仅访问同源 `/seamfold/api/v1/platform`。主题令牌、无业务状态的表格、表单与状态组件可与 [团队后台](team-console-implementation.md) 共享。平台路由、身份、查询缓存、API 类型入口和发布配置由平台应用独立持有。视觉和键盘交互遵循 [DESIGN.md](DESIGN.md)。

控制面提供最小运营投影，前端作为 Consumer 使用版本化 API。平台登录通过 `GET /context` 获取权限，应用入口与后端逐请求验证会话用途。租户引用用于定位授权后的运营数据，角色、配额变更能力和审批资格由服务端决定。前端 build、网络响应和错误详情只包含平台允许的数据字段。租户工作区文件、对话、私有 Skill 正文和凭证明文由平台 API 投影排除。

## 路由与交付顺序

下表端点相对本端 API 基路径，默认为 `/seamfold/api/v1/platform`。统一从部署配置读取前缀，见 [API 前缀与转发](../backend/admin-ui-interaction.md#api-prefix)。先打通开通租户和运行状态的最小链路，再接入高风险维护和制品治理。列表与详情使用不透明 `:ref` 或 `:id`。

| 切片与建议路由 | 页面实现与 API | 联调依赖及完成标准 |
| --- | --- | --- |
| 平台入口 `/` | 登录后读 `GET /context`，按权限生成平台导航。加载、未登录与权限不足各自有明确入口状态。 | P1-A 平台身份与权限。团队凭据请求平台页、API 及详情直链均被拒绝。 |
| 租户 `/tenants`、`/tenants/:ref` | 列表与详情调用 `GET /tenants`、`GET /tenants/:ref`。`POST /tenants` 开通。后续治理切片使用 `POST /tenants/:ref/actions` 申请暂停或恢复。 | P1-A 租户生命周期及初始组织管理员绑定。重发开通请求只创建一个租户；首位管理员确认邀请后才可进入组织。 |
| 容量与额度 `/capacity`、`/tenants/:ref/capacity` | `GET /capacity`、`GET /tenants/:ref/overview` 和 `GET /tenants/:ref/workspace-quota` 提供总量与租户视图。获授权者通过 `PATCH /tenants/:ref/workspace-quota` 修改额度。分开展示 DSH 核心池与 POSIX SSH 执行池的期望、就绪、占用、排队或排空状态。 | P1-A/C 额度与控制器投影。采样过期、指标缺失、真正为零分别呈现。写入冲突保留表单数据。 |
| 故障、审批与维护 `/incidents`、`/approvals`、`/operations/:id` | `GET /incidents`、`GET /approvals`、`GET /approvals/:id` 和 `GET /operations/:id`。以 `POST /tenants/:ref/maintenance` 申请排空或回收，以 `POST /approvals/:id/decisions` 提交审批。 | P1-C 执行及平台审批能力。确认页展示目标范围、版本、影响和原因。需要独立审批时，发起人无法批准自己的请求。 |
| 制品治理 `/releases`、`/releases/:id` | `GET /catalog/releases`、`GET /catalog/releases/:id`，通过 `POST /catalog/releases` 登记受控版本，通过 `POST /catalog/releases/:id/actions` 发布或撤销。展示摘要、DSH 兼容性、发布状态和影响范围。 | P1-D 制品服务。发布结果以服务端确认为准。平台 MCP 策略和凭证引用规则随 P2 接入。 |
| 审计 `/audit` | `GET /audit-events`，按时间、租户及动作筛选。详情引用关联申请、审批、操作与请求编号。 | P1-A 审计契约；后续切片逐步提供事件。审计员只能读取已授权事件。 |

## 操作、错误与恢复

1. 编辑额度、暂停租户或申请维护时，读取授权投影中的资源版本与可用动作。提交依赖资源现状的变更使用 `If-Match`。收到 `412 VERSION_MISMATCH` 时保留输入、读取最新版本并要求重新确认。
2. 为每次新的异步操作或审批生成 `Idempotency-Key`。同一次提交遇网络中断时，使用相同意图与键查询或重发。收到 `202` 后用 `operationId` 打开详情。审批决定与操作完成分别渲染，`needs_reconciliation` 显示待核对及可用的下一步。
3. 对未结算操作按后端约定轮询，离开页面或页面隐藏时停止，重新进入时读取服务器状态。`401` 回平台登录，`403` 展示权限不足，`404` 维持资源不可见，`429` 遵循 `Retry-After`。日志和状态按安全摘要展示，支持复制 `requestId`。

## 开发与上线验收

- **契约先行。** P1-A 与控制面确认平台权限矩阵、租户开通字段及首个组织管理员绑定、状态转换和运营投影字段。P1-C 确认维护目标粒度、审批拒绝和结果未知的公开状态。以已确认的响应样例开发页面，同步接入前端类型与契约验证。
- **端到端验证。** 用平台管理员、运维、独立审批人、审计员和团队成员账号测试页面、深链接与 API。覆盖平台开通 → 团队登录 → 原生 DSH 会话启动 → 平台容量可见，以及调整额度冲突、审批到执行、失联待核对和滚动替换。
- **独立发布。** 预发布验证内部入口、OIDC 回调、主机限定 Cookie、默认与自定义前缀下的平台 API 转发、告警与审计。分别保留平台与团队构建产物，验证回退平台前端时仍能消费已发布的平台 API 契约。将实际版本、截图、请求和操作记录纳入功能 `verify-report.md`。
