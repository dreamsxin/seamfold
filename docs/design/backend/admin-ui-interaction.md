# 管理后台与控制面交互

状态为评审草案。本文提出 P1 团队使用后台与 SaaS 平台运维后台的页面接口、权限、操作状态和验收场景。P2 预留能力单独标记。页面、组件和视觉令牌见 [前端 DESIGN.md](../frontend/DESIGN.md)，服务归属见 [SaaS 整体设计](saas-architecture.md) 与 [能力 Seam 设计](capability-seams.md)。端点和字段为建议契约；P1-A 的评审基线见[功能级 API 设计](../../specs/002-saas-identity-and-tenant-data/api-design.md)，其余能力进入实现前按各自 SDD 确认。实体、租约和读模型见 [后台数据结构设计](admin-data-model.md)。服务装配、请求处理和联调方式见 [后台技术方案](admin-technical-design.md)。

P1-A 以[双端 API 契约](../../specs/002-saas-identity-and-tenant-data/api-design.md)和[数据库设计](../../specs/002-saas-identity-and-tenant-data/database-design.md)为准。跨阶段示例里的 `queued` 和 `needs_reconciliation` 在本切片分别对应 `accepted` 和 `outcome_unknown`。会话、容量、维护和制品等后续能力不在首批接口内。

## 入口、身份与能力边界

| 应用 | 部署与登录 | 使用者与数据范围 |
| --- | --- | --- |
| [团队使用后台](../frontend/team-console.md) | 独立 Web 应用，入口示例为 `console.<domain>`。使用面向客户的 OIDC 客户端和团队会话。 | 组织成员、工作区管理员和组织管理员。组织角色、工作区授权和会话可见性分别检查。 |
| [SaaS 平台管理与运维后台](../frontend/platform-console.md) | 独立内部 Web 应用，入口示例为 `ops.<domain>`。通过内部入口，使用平台 OIDC 客户端、员工多因素认证策略和平台会话。 | 平台管理员负责开通、暂停、额度与发布治理。运维负责容量、故障及维护。平台审批和审计权限独立授予。只读取获准的运营投影。 |

两个应用分别配置回调地址、Cookie 名称、受众或会话用途。Cookie 限定当前主机，使用 `HttpOnly`、`Secure` 和适用的 `SameSite` 策略。每个入口与 API 全程校验会话用途、权限和资源范围，仅提供本应用的同源路由。团队登录凭据对平台路由无效，平台登录凭据对团队路由无效。写请求校验同源与防伪凭据，授权范围内的响应返回 `Cache-Control: no-store`。两端可以使用同一控制面进程，通过各自的路由、权限与读模型消费平台 seam。平台运营读模型只提供租户治理和运行元数据，避免授予对租户内容表或工作区制品的广泛权限。

团队端组织切换提交服务器签发的短期不透明选项。控制面重新验证成员关系并轮换团队会话作用域和防伪凭据。浏览器取消请求、清空缓存、断开订阅，再加载新组织。请求或订阅携带作用域校验值；旧值返回 `409 CONTEXT_STALE`，迟到响应按请求代数丢弃。服务端在切换、权限撤销或会话过期后关闭相关订阅。平台端的租户筛选只选择运营投影，平台身份和会话用途保持不变。

<h2 id="api-prefix">API 前缀与转发</h2>

统一外部接口格式为 `{apiPrefix}/api/v1/{console}`，其中 `apiPrefix` 默认是 `/seamfold`，`console` 固定为 `team` 或 `platform`。页面表格中的端点相对于各自的 API 基路径。例如团队获取当前上下文的完整路径为 `GET /seamfold/api/v1/team/context`。

| 入口示例 | 默认 API 转发路径 | 目标 |
| --- | --- | --- |
| `console.<domain>` | `/seamfold/api/v1/team` 及其子路径 | 控制面团队 API |
| `ops.<domain>` | `/seamfold/api/v1/platform` 及其子路径 | 控制面平台 API |

- **集中配置。** 每套部署用同一个 `apiPrefix` 配置值生成入口规则、控制面路由、前端 API 基路径及 API 文档基地址。前端 API 客户端统一拼接相对端点。部署到已有平台时，可将前缀设为 `/internal/seamfold`，两组接口分别位于 `/internal/seamfold/api/v1/team` 与 `/internal/seamfold/api/v1/platform`。前缀为以 `/` 开头、无尾随斜杠的非空路径，使用普通路径段。
- **保留路径转发。** 入口按主机和完整路径段匹配，再原样转发外部 API 路径至控制面，由控制面在配置前缀下挂载路由。`{apiPrefix}/api/v1` 下的 API 请求优先于前端页面回退。先匹配本入口的接口组和显式配置的扩展路由，未匹配的 API 路径返回 `404`。控制面返回的同源 API 链接使用当前配置的基路径。
- **入口边界。** 两个入口仅发布自己的 API 分组。控制面独立校验会话用途与资源授权。前缀约定覆盖后台 API，页面路由、OIDC 回调和原生 DSH 会话网关使用各自的入口配置。

<h2 id="api-map">页面与 API</h2>

以下为拟议端点。`:id` 和 `:ref` 均为不透明定位符。读取、写入、订阅和审批均由服务端验证资源范围与动作权限。

<h3 id="team-api">团队接口</h3>

团队入口默认发布 `/seamfold/api/v1/team`，并提供受团队会话保护的 DSH 会话网关。下表端点相对团队 API 基路径。

| 页面 | 读取 | 写入与反馈 |
| --- | --- | --- |
| 工作台、组织切换 | `GET /overview`、`GET /context`、`GET /context/organizations` | `POST /context/switch` 验证后重新加载组织。 |
| 工作区、执行与会话 | `GET /workspaces`、`GET /workspaces/:id`、`GET /workspaces/:id/execution`、`GET /sessions`、`GET /sessions/:id` | `POST /workspaces` 创建工作区。`POST /workspaces/:id/actions` 提交授权范围内的排空或维护申请。通过团队会话网关进入 DSH。 |
| 组织设置 | `GET /members`、`GET /quota`、`GET /audit-events` | `PATCH /members/:principalId/role` 更新成员授权。团队配额页面展示本组织额度与用量。 |
| Skill、插件与运行档位 | `GET /skills`、`GET /skills/:id`、`GET /plugins`、`GET /plugins/:id`、`GET /runtime-profiles` | `POST /skills` 创建条目，`POST /skills/:id/versions` 接纳上传，`POST /skills/:id/actions` 发布或撤销版本。`PATCH /plugins/:id/config` 启用平台允许的版本；`POST /runtime-profiles/:id/activate` 为本组织新会话提交已发布档位的切换操作。 |
| MCP 工具 | `GET /mcp/connections`、`GET /mcp/tools` | P1 只读。P2 团队策略接口待确认。 |
| 团队审批与操作 | `GET /approvals`、`GET /approvals/:id`、`GET /operations/:id` | `POST /approvals/:id/decisions` 提交分派给当前角色的 DSH 或团队资源审批。需要平台处置时，团队仅可查询该申请面向团队的状态。 |

<h3 id="platform-api">平台接口</h3>

平台入口默认发布 `/seamfold/api/v1/platform` 的运营接口。下表端点相对平台 API 基路径。

| 页面 | 读取 | 写入与反馈 |
| --- | --- | --- |
| 平台身份、租户管理 | `GET /context`、`GET /tenants`、`GET /tenants/:ref` | `POST /tenants` 创建待确认租户，后续治理切片使用 `POST /tenants/:ref/actions` 申请暂停或恢复。 |
| 全局容量、租户限额 | `GET /capacity`、`GET /tenants/:ref/overview`、`GET /tenants/:ref/workspace-quota` | `PATCH /tenants/:ref/workspace-quota` 调整平台额度。 |
| 故障、维护、审批 | `GET /incidents`、`GET /approvals`、`GET /approvals/:id`、`GET /operations/:id` | `POST /tenants/:ref/maintenance` 提交维护申请，`POST /approvals/:id/decisions` 提交平台审批。 |
| Provider 与运行配置 | `GET /providers`、`GET /providers/:id`、`GET /provider-bindings`、`GET /provider-switches/:id` | `POST /providers/:id/preflight` 预检；`POST /provider-bindings` 创建不可变配置修订；`POST /provider-bindings/:id/activate` 提交灰度或切换操作；`POST /provider-switches/:id/actions` 中止或回退。 |
| 运行质量与 Trace（规划项） | `GET /runs`、`GET /runs/:id/summary`、`GET /runs/:id/trace`、`GET /quality/metrics`、`GET /evaluations/:id` | `POST /runs/:id/replays` 创建受授权的只读/隔离回放操作；`POST /evaluations` 提交离线评测；`POST /rollouts/:id/actions` 灰度暂停或回退。正文读取使用单独权限和短时授权，不在普通列表响应中返回。 |
| 发布与集成治理 | `GET /catalog/releases`、`GET /catalog/releases/:id` | `POST /catalog/releases` 登记平台制品版本，`POST /catalog/releases/:id/actions` 发布或撤销。P2 平台 MCP 管理接口待确认。 |
| 平台审计 | `GET /audit-events` | 审计查询只读。 |

平台运营 API 只返回平台操作所需字段。团队端从同一操作取得按团队权限生成的公开摘要。两端重复出现的 `/approvals`、`/operations` 和 `/audit-events` 各自校验应用作用域；操作引用或审批 ID 无法跨应用授权。
运行质量与 Trace 端点为设计占位，须由单独的 SDD PRD/API/database 设计定稿。平台默认只取得聚合指标与脱敏元数据；租户正文不进入平台运营投影。回放和评测是异步操作，按主体、tenant、run、样本授权；Trace ID 不是授权凭证。

## 响应、状态和一致性

- **列表与快照。** 列表使用游标分页，游标绑定当前作用域和筛选条件。容量投影返回采样时间和数据新鲜度，区分期望、就绪、正在排空和等待原因。缺失数据以空值表示，UI 显示「暂无数据」。初版按页面轮询异步操作，页面隐藏或离开后停止轮询，遇限流遵守 `Retry-After`。
- **更新与去重。** 修改成员、配额、插件及 Provider 配置，以及依赖资源现状的动作先读取版本，再发送 `If-Match`。版本冲突返回 `412 VERSION_MISMATCH`。对异步动作、审批答复、Provider 切换和制品创建使用 `Idempotency-Key`。其唯一作用域为已认证主体、入口 audience、组织或固定平台作用域、HTTP 方法/端点和幂等键；数据库只保存幂等键的带版本摘要，并另存规范化请求指纹。先检查当前授权，再以相同键和相同指纹返回已记录结果；相同作用域内同键但指纹不同返回 `409`。新键才继续检查资源版本并写入。状态不允许的转换同样返回 `409`，并提示刷新。
- **操作回执。** 异步接口以 `202` 和 `operationId` 表示已接纳。`GET /operations/:id` 返回 `pending_approval`、`queued`、`running`、`succeeded`、`failed`、`cancelled` 或 `needs_reconciliation`，附公开摘要、更新时间和可用动作。Provider 切换详情还显示目标 seam、旧/新绑定修订、预检、灰度、排空和激活状态。`succeeded` 以能力 Provider 确认完成且目标实例上报匹配 manifest 为准。SSH 失联且结果未知时进入待核对状态，用户刷新页面或重发同一个请求只取得既有状态。
- **错误与投影。** 错误结构包含 `code`、`message`、`requestId`，字段校验可返回 `fieldErrors`。登录失效返回 `401`，可公开的权限拒绝返回 `403`，对象不存在或当前身份无权知道其存在时返回 `404`。租户隔离、控制面故障与资源耗尽分别映射为安全的摘要。详情只返回 UI 可展示字段，日志、密钥、SSH 地址及原始 Kubernetes 对象留在服务端。

## 审批与处置路径

**DSH 工具审批。** 在当前打开的 turn 中发起并记录 `approval/asked`。团队后台审批详情只投影已授权的原生请求。答复绑定审批请求 ID、会话、动作及当前写者世代，由 DSH 结算并记录 `approval/decided`。重复答复回到已确认结果。turn 已关闭或写者已接替时，旧审批失效，继续执行需要重新按当前策略发起。

**Provider 配置切换。** 平台后台仅允许选择已注册、manifest 已验证且与 DSH seam 协议兼容的实现。操作先做契约、依赖、健康、凭证引用、租户范围及状态兼容预检；通过后创建不可变配置修订并异步灰度。新实例上报的实际 Provider manifest 与目标不符时停止扩量。无状态调用在新绑定就绪后切流；会话、写者、任务和执行进程在安全边界排空后切换，禁止中途更换有状态调用的 Provider。每阶段保留操作与审计记录，出现不兼容或健康退化时中止；仅在旧实现仍兼容已写入状态时允许回退。团队后台只允许选择平台发布并授权的配置档位，不开放任意 Provider URL、插件包或凭证明文。

**资源破坏性操作。** 团队管理员在团队端提交本组织的允许动作。运维在平台端提交平台权限范围内的维护动作。超出团队范围的申请由控制面转给有权的审批人，团队查询自身申请的结果。服务端持久化申请及目标版本，检查独立审批权限。执行前重新检查授权和目标版本，条件改变后使原批准失效。审批成功只推进到操作接纳，由执行控制器排空并确认进程清理、租约释放和卷状态后才报告成功。审批、排空或回收各阶段的失败都可从操作详情追踪。

```mermaid
sequenceDiagram
    actor Admin as 平台运维
    participant UI as 平台后台
    participant CP as 控制面
    participant Pool as 执行控制器
    Admin->>UI: 申请回收执行环境
    UI->>CP: 提交动作和当前资源版本
    CP-->>UI: 202 和操作引用
    Note over UI,CP: 独立审批人在授权范围内作答
    CP->>CP: 复核权限、版本与审批结果
    CP->>Pool: 提交获批的回收操作
    Pool-->>CP: 排空及清理结果
    UI->>CP: 查询操作状态
    CP-->>UI: 已完成、失败或待核对
```

## 联调验收场景

| 场景 | 可观察结果 |
| --- | --- |
| A、B 组织切换时 A 的列表请求迟到，另一标签仍打开 A 的表单 | UI 丢弃 A 的迟到数据。旧标签直提请求在作用域校验时被拒绝，读取列表和审批使用新会话范围。 |
| 分别使用默认与自定义前缀部署，访问两端的 `GET /context` 及一个授权操作详情 | 当前入口将前缀路径原样转给控制面，页面和返回的 API 链接使用同一配置。另一端分组及未挂载路径返回路由错误，页面回退规则不接管 API 请求。 |
| 用平台后台把测试 seam 从 Provider A 切换到兼容 Provider B | 原有 Consumer、DSH 工具 schema 和两端 API 无变化；预检、灰度、健康门槛、会话/租约边界排空及审计可查，故障时按兼容条件回退。 |
| 配置一个协议版本不兼容或 manifest 与实际实例不符的 Provider | 预检或就绪核对失败，激活被阻断且流量仍留在旧绑定；界面显示失败原因，不暴露 Secret。 |
| 团队或平台 Cookie 被用于另一端的接口、订阅或审批直链 | 服务端拒绝错误用途的会话，响应不泄露另一端数据。拥有两种角色的人员分别登录。 |
| 组织管理员尝试读取另一租户工作区，或运维尝试读取租户文件或会话正文 | 服务端按角色和资源范围拒绝，响应、分页总数和实时状态中不泄露受限内容。 |
| 列表空、状态暂缺或控制面响应失败 | 页面分别显示空状态、过期快照或可重试错误，焦点与加载状态可用键盘和读屏操作。 |
| 两个管理员同时修改同一资源，或审批后目标发生变化 | 旧版本修改失败且保留表单输入。过期审批不推进执行，审计记录失效原因。 |
| 重复提交回收或审批，刷新后重新进入操作页 | 同一请求仅产生一次业务操作，页面从服务端恢复状态。审批批准和回收成功分别显示。 |
| 执行 Pod 休眠、排空或失联，DSH 核心在等待审批 | 两个资源池的状态独立显示。休眠不显示为文件丢失。SSH 结果未知时显示待核对。打开的 DSH turn 继续占用原核心槽位。 |
| Skill 正在校验，插件处于版本切换，MCP 网关短时不可用 | UI 分别显示制品进度、当前会话实际使用的版本和网关可用性。页面从受授权的控制面接口获得状态。 |
