# P1-A API 设计：双端身份与租户数据

- [P1-A 设计联审记录](design-review.md)列明本版的审查范围和结论。
- **阶段：** `/sdd-design`
- **需求：** [P1-A PRD](prd.md) `REQ-001` 至 `REQ-009`
- **总设计：** [后端设计](design.md) · [数据库设计](database-design.md)
- **基路径：** `{apiPrefix}/api/v1/team`、`{apiPrefix}/api/v1/platform`；默认 `apiPrefix=/seamfold`；OIDC 浏览器流程固定在入口根路径 `/auth/oidc/*`，不由租户或客户端改写

## OIDC 浏览器流程

Team/Platform OIDC authorization-code + PKCE 各自使用独立 client、issuer allowlist、redirect URI 和 session cookie。`GET /auth/oidc/start` 创建一次性 login transaction；`GET /auth/oidc/callback` 校验 state/nonce/PKCE/code、issuer、audience 后建立仅本入口 session，再 303 回同源页面。回调不接受请求指定的 redirect URI。两入口 logout 使用各自 API 的 `POST /session/logout`，不共享 logout 状态。

## 契约与调用顺序

[团队 OpenAPI](../../../control-plane/openapi/team.yaml) 与[平台 OpenAPI](../../../control-plane/openapi/platform.yaml) 定义全部同源 JSON 请求、成功响应、错误样例和必需请求头。OIDC 浏览器导航由入口单独处理。以下路径相对于各自基路径。映射见[事务与投影](database-design.md)。

1. 两端分别使用 `__Host-sf-team` 和 `__Host-sf-platform`。先 `GET /context` 取得当前会话及响应头 `X-CSRF-Token`。所有写请求带此头并校验同源 Origin。`POST /session/logout` 仅撤销本入口会话。响应均 `Cache-Control: no-store`。错误只含 `code`、安全 `message` 和 `requestId`。
2. 团队端无活动组织也可查询上下文、本人资料和组织选项，或接受邀请、切换组织、退出。其他团队读写都带 `X-Organization-Context-Version`。切换和接受邀请改用请求体 `expectedContextVersion` 做原子比较。成功后清除旧缓存、轮换防伪凭据、重新取上下文。过期版本返回 `409 CONTEXT_STALE`，禁止自动换组织重放旧操作。
3. 除切换、接受和退出外，每个写请求带 `Idempotency-Key`。先校验当前主体、作用域及动作可见性，再查原记录。唯一范围为入口、组织或固定平台作用域、主体、方法、路由模板及键摘要。请求指纹覆盖实际路径参数、规范化请求体和原 `If-Match`，排除 Cookie、CSRF 及请求编号。同键异指纹返回 `409 IDEMPOTENCY_CONFLICT`。同指纹返回安全的原回执。原资源已不可见时拒绝返回。仅新请求检查版本并执行。至少保留 24 小时，未结算操作不清理。
4. `If-Match` 传一个带双引号的十进制版本。成员与成员邀请从列表中取 `version` 并加引号。首位邀请从 `current` 读 ETag，额度从额度详情读 ETag，工作区授权使用工作区详情或授权列表的工作区 ETag。旧版本返回 `412 VERSION_MISMATCH`，重新读取、核对后用新键提交。缺必填字段或头、非法游标返回 `400 INVALID_REQUEST`。
5. 登录或用途错误返回 401。已知动作无权限返回 403。不可见对象与不存在对象统一 `404 NOT_FOUND`。分页按创建时间和 ID 降序，审计按事件时间和 ID。组织选项按成员加入时间和组织 ID，授权按授予时间和主体 ID。游标签名绑定入口、主体、当前授权和上下文版本、资源、查询、排序边界及适用的集合版本。每页重新授权。`nextCursor=null` 结束。限流返回 429，服务不可用返回 503。提交结果不明时仅核对原操作或凭原键恢复回执。

## 平台端

平台角色由受控流程预置。`platform_auditor` 与 `platform_admin` 均可读获授权的治理摘要。只有后者可管理首位邀请、开通和调整额度。

| 方法与路径 | 行为及版本来源 |
| --- | --- |
| `GET /context`、`POST /session/logout` | 平台上下文只有角色和入口，没有活动租户。 |
| `POST /tenants` | 仅管理员提交 `displayName` 和 `initialAdminEmail`。创建待确认租户、正数默认额度、初始邀请和投递操作。202 返回租户引用、初始额度及策略修订、邀请引用、操作引用和查询地址。配置缺失或无效时 503，无部分开通。 |
| `GET /tenants`、`GET /tenants/{tenantId}` | 只返回 PRD AC-012 允许的运营字段。`operationState` 指最近一次首位邀请投递操作。 |
| `GET /tenants/{tenantId}/workspace-quota`、`PATCH /tenants/{tenantId}/workspace-quota` | 修改用额度版本和 `limit`，不可低于当前数量。成功返回 200 和新 ETag。 |
| `GET /tenants/{tenantId}/initial-admin-invitations/current` | 仅管理员读最近邀请的 ID、状态和单调递增版本，包含已失效邀请。 |
| `POST /tenants/{tenantId}/initial-admin-invitations` | 仅待确认租户可替换。提交最近邀请版本并重新输入 `initialAdminEmail`，不回显原地址。原邀请失效与新邀请创建同事务，返回 202。 |
| `DELETE /tenants/{tenantId}/initial-admin-invitations/{inviteId}` | 按原 ID 和版本撤销未接受邀请，返回 204。此操作不删除租户。 |
| `GET /operations/{operationId}`、`GET /tenants/{tenantId}/audit-events` | 仅本入口的投递状态与治理审计。平台返回值禁止邮箱、邀请链接、身份声明和工作区内容。 |

## 团队端

| 方法与路径 | 行为及版本来源 |
| --- | --- |
| `GET /context`、`GET /profile`、`POST /session/logout` | 任一团队登录主体。无组织时 `activeOrganization=null`，不提示其他邀请。个人资料只返回本人引用、显示名和已验证邮箱，缺失属性为空。 |
| `GET /context/organizations`、`POST /context/switch` | 仅列本人有效组织。提交服务端签发的短期 `option`，绑定当前会话、主体、版本和目标成员关系。不得用组织 ID 替代。 |
| `POST /invitations/accept` | 本人确认后提交 `token` 和上下文版本。要求当前团队身份的 `email_verified=true` 且邮箱匹配。无效、过期、撤销、已用、邮箱不符或已有有效成员关系统一 `409 INVITATION_INVALID_OR_USED`。成功返回 200 和新上下文。响应丢失时查询上下文和组织列表。 |
| `GET /quota` | 仅组织管理员读取当前组织的工作区总数、上限和更新时间。 |
| `GET /members`、`PATCH /members/{principalId}/role`、`DELETE /members/{principalId}` | 仅组织管理员。读取有效成员与版本，按版本调整角色或撤销成员关系。最后管理员保护返回 `409 LAST_ADMIN`，撤销同时清除授权。 |
| `GET /member-invitations`、`POST /member-invitations`、`DELETE /member-invitations/{inviteId}` | 仅组织管理员。创建时提供 `recipientEmail` 和 `role`，返回 202。撤销需版本。只列本组织后续成员邀请，终态收件邮箱为空。 |
| `GET /workspaces`、`GET /workspaces/{workspaceId}`、`POST /workspaces` | 管理员查看全部元数据并可创建。普通成员只看获 `workspace.view` 的记录。创建返回 201 和 ETag，已满返回 `409 WORKSPACE_QUOTA_EXCEEDED`。`active` 只代表元数据可管理。 |
| `GET /workspaces/{workspaceId}/grants`、`PUT /workspaces/{workspaceId}/grants/{principalId}`、`DELETE /workspaces/{workspaceId}/grants/{principalId}` | 仅组织管理员。成员必须在本组织有效。写入仅限 `workspace.view`，返回 204 和工作区 ETag。 |
| `GET /operations/{operationId}`、`GET /audit-events` | 仅组织管理员看本组织治理摘要，成员仅看本人或当前获授权工作区相关的安全摘要。资源授权失效后隐藏相应资源信息。 |

## 回执与兼容性

`202` 只确认事务接纳。客户端按原 `operationId` 轮询 `statusUrl`，服务端以配置的前缀和本入口生成相对地址。`accepted → running → succeeded / failed / outcome_unknown` 描述投递进度。只有确认 Provider 接纳才记录 `succeeded`，不能据此推断收件或成员激活。待核对时不自动重发。邀请、操作及租户的状态转换见[后端设计](design.md)。页面只保存非敏感操作引用，刷新后重新授权查询。

两端的 `GET /context` 和 `POST /session/logout` 各自独立发布。前缀变更不影响服务端授权与幂等范围。P1-A 仅提供轮询，未来的推送连接也须按相同作用域授权。新增字段须同步两端适用契约、样例和兼容测试，破坏性变更另行版本化。
