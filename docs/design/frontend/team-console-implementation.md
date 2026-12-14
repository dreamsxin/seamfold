# 团队使用后台实施方案

**状态：P1-E 评审草案。** 面向组织成员、工作区管理员、组织管理员和被分派的审批人。依据 [团队后台设计](team-console.md)、[团队 API 草案](../backend/admin-ui-interaction.md#team-api) 和 [分阶段实施方案](../implementation-plan.md)。路由、目录与切片为建议，进入实现前按 [SDD 流程](../../../AGENTS.md) 确认功能规格、设计与任务。

跨端交付、依赖与联调门槛见 [团队与平台后台实施路线图](../console-implementation-roadmap.md)。

P1-A 以[双端 API 契约](../../specs/002-saas-identity-and-tenant-data/api-design.md)和[数据库设计](../../specs/002-saas-identity-and-tenant-data/database-design.md)为准。跨阶段示例里的 `queued` 和 `needs_reconciliation` 在本切片分别对应 `accepted` 和 `outcome_unknown`。会话、容量、维护和制品等后续能力不在首批接口内。

## 应用边界与代码布局

建议以 React 和 TypeScript 在 `web/team-console/` 建立独立应用、构建入口和部署产物。客户域名示例为 `console.<domain>`。团队应用使用客户 OIDC 客户端、团队会话及主机限定 Cookie，访问同源 `/seamfold/api/v1/team` 与受团队会话保护的 DSH 会话网关。可与 [平台后台](platform-console-implementation.md) 共用视觉令牌和展示组件。组织上下文、角色、查询缓存、API 类型入口和路由由团队应用独立持有。视觉和键盘交互遵循 [DESIGN.md](DESIGN.md)。

前端通过控制面 API 使用已授权的工作区、会话、Skill 和审批投影。DSH 会话网关接入原生对话、工具和 turn 生命周期。组织管理员可以管理成员及已授权的资源，工作区文件和会话内容通过独立资源权限判断。平台配置入口、全局配额调整和集群维护权限由平台后台持有。

## 路由与交付顺序

下表端点相对本端 API 基路径，默认为 `/seamfold/api/v1/team`。统一从部署配置读取前缀，见 [API 前缀与转发](../backend/admin-ui-interaction.md#api-prefix)。首条链路为接受组织授权 → 进入工作区 → 打开 DSH 原生会话 → 查看运行状态并继续使用。

| 切片与建议路由 | 页面实现与 API | 联调依赖及完成标准 |
| --- | --- | --- |
| 工作台与组织切换 `/` | `GET /context` 和 `GET /context/organizations`（`GET /overview` 留给后续切片）。仅展示已授权组织，通过 `POST /context/switch` 切换。工作台给出工作区、近期可访问会话和个人待办入口。 | P1-A 团队身份及成员关系。覆盖无可用组织、到期、角色撤销和切换请求迟到。 |
| 工作区与执行 `/workspaces`、`/workspaces/:id` | `GET /workspaces`、`GET /workspaces/:id`、`GET /workspaces/:id/execution`；获授权者 `POST /workspaces` 创建工作区或 `POST /workspaces/:id/actions` 请求排空或维护。 | P1-A/C 工作区和执行池。区别等待配额、启动、排空、休眠和待核对。休眠说明数据保留及启动行为。 |
| 会话 `/sessions`、`/sessions/:id` | `GET /sessions`、`GET /sessions/:id` 查看授权投影。通过控制面和团队会话网关提供的同源入口打开或创建 DSH 原生会话。会话页展示队列、恢复或审批等待状态。 | P1-B/C 持久化、租约和网关。新建与恢复入口待确认，回归核心替换后按已提交游标续接，避免浏览器自行拼接内部路由。 |
| 审批与操作 `/approvals`、`/operations/:id` | `GET /approvals`、`GET /approvals/:id` 和 `GET /operations/:id`。通过 `POST /approvals/:id/decisions` 回答已分派的 DSH 或团队资源请求。 | P1-B/C。DSH 工具答复绑定活动 turn 和写者世代。资源申请流转到平台处理时，团队仅见自身申请投影和结果。 |
| Skill、插件与 MCP `/skills`、`/plugins`、`/mcp` | 读取 `/skills`、`/plugins` 的列表及详情。通过 `POST /skills`、`POST /skills/:id/versions`、`POST /skills/:id/actions` 创建、上传、发布或撤销 Skill。通过 `PATCH /plugins/:id/config` 启用平台允许的版本。`GET /mcp/connections`、`GET /mcp/tools` 在 P1 只读。 | P1-D 制品与基础 MCP。覆盖校验失败、发布或撤销、启用状态与下次会话生效；现有会话显示后端确认的实际版本。P2 接入团队 MCP 策略。 |
| 组织设置 `/settings/members`、`/settings/usage`、`/settings/audit` | `GET /members`、`GET /quota`、`GET /audit-events`。`PATCH /members/:principalId/role` 管理已确认的成员授权字段，展示本组织配额和用量。 | P1-A。仅组织管理员查看额度和管理授权。角色更新失败时保留表单输入并以服务端权限刷新导航。 |

## 作用域、操作与错误处理

1. 组织切换时冻结旧页面的提交与订阅。服务端确认后取消未完成读取、关闭实时连接、清空查询缓存与临时表单，按新作用域重取 `GET /context`。所有响应以签发的作用域校验值和本地请求代数过滤；旧标签遇 `409 CONTEXT_STALE` 时重新加载当前作用域，不自动重发旧修改。
2. 以服务端的 `availableActions` 语义展示动作，写入使用防伪凭据及适用的 `If-Match`、`Idempotency-Key`。`412 VERSION_MISMATCH` 保留表单并刷新版本；`202` 按操作引用恢复进度。等待审批的 DSH turn 由 DSH 管理。失效的审批提示重新发起，结果未知的操作显示待核对，刷新页面仍以服务器状态为准。
3. `401` 回团队登录，`403` 显示权限不足，`404` 统一呈现资源不可访问，`429` 遵循 `Retry-After`。列表区分首次加载、无数据、无筛选结果和刷新失败。操作轮询及会话订阅在卸载、切换或权限撤销后退出，保留安全的错误摘要与请求编号。

## 开发与上线验收

- **契约先行。** P1-A 与控制面确认组织切换校验字段、工作区 ACL 更新与角色矩阵。P1-B 确认会话创建、恢复和同源网关入口。P1-D 确认 Skill 上传限制、错误语义和实际使用版本的投影。页面先用与契约一致的样例验证状态，再接入真实 API。
- **端到端验证。** 用两个组织及权限不同的成员测试组织切换、跨租户或跨入口拒绝、工作区创建、DSH 会话打开及续接。覆盖审批重复答复、Pod 回收后文件仍在、Skill 上传和版本撤销、组织权限撤销后的订阅关闭。验证键盘与窄屏下的主要操作。
- **独立发布。** 预发布检查团队入口、回调及 Cookie、默认与自定义前缀下的团队 API 转发以及 DSH 会话网关。主动模拟迟到响应、旧标签提交、上传失败、轮询中断。团队前端独立回退时验证与已发布 API 的兼容性，将实际版本、截图与结果记录到功能 `verify-report.md`。
