# Repository Guidelines

## 1. 项目概述

Seamfold 是面向 DSH 兼容 Agent 的 Kubernetes 原生多租户运行时。OSS `ctx.fs` 和沙箱 `ctx.subprocess` 两个 Provider 定义同一个执行世界。`read` 读到的工作区文件，`bash` 必须能在同一租户的沙箱中打开。保留现有模型侧工具及其 schema。

运行时和 SaaS 平台均沿用 DSH 的能力 seam 设计。复用 DSH 原生契约，由部署配置装配 Provider。平台能力明确 Service Definition、Service Provider 和 Consumer，Consumer 通过契约调用。参考 [能力 Seam 设计](docs/design/backend/capability-seams.md)。

架构和路线图见 [README.md](README.md)，许可证见 [LICENSE](LICENSE)。接口名称沿用 DSH 的大小写，例如 `processPath`。以下是仓库目录约定，按功能逐步建立。

| 路径 | 内容 |
| --- | --- |
| `docs/specs/<NNN>-<slug>/` | 每个功能的 SDD 产物，示例 `001-oss-workspace/` |
| `docs/design/backend/`、`docs/design/frontend/` | 后端长期设计、前端 `DESIGN.md` |
| `docs/adr/` | 架构决策记录 |
| `docs/reference/` | 上游源码基线与兼容性参考 |
| `providers/` | DSH Provider 及契约测试，使用 TypeScript |
| `control-plane/` | 独立控制面服务，使用 Go |
| `web/` | React 租户控制台和运维视图，组件库由团队选定 |
| `deploy/` | Kubernetes manifests，控制面配置放在 `deploy/control-plane/` |

沙箱使用 gVisor 或 Kata，工作区文件存入 OSS，元数据和审计记录存入 PostgreSQL。

## 2. SDD 工作流

**SDD（Spec-Driven Development）是唯一允许的功能开发流程。取得规格、适用设计和任务拆分的人工审批后，才能编写实现代码。** 按以下顺序推进，在每个审批点获得明确批准后再进入下一阶段。功能产物默认放在对应的 `docs/specs/<NNN>-<slug>/` 下。下表中的 `/sdd-*` 是阶段名。

| 阶段 | 产物 | 人工审批 |
| --- | --- | --- |
| `/sdd-intent` | `intent.md`，明确目标、范围和非目标 | 必须 |
| `/sdd-specify` | `prd.md`，以 `REQ-NNN` 标识需求，并为每条需求写明可验证的验收条件（AC），技术选型留到规划阶段 | 必须 |
| `/sdd-plan` | `plan.md` 和适用的 `docs/adr/` 决策记录，互相链接 | 必须 |
| `/sdd-design` | 后端变更新增 `design.md`，前端变更更新 `docs/design/frontend/DESIGN.md` 并从 `plan.md` 链接 | 必须 |
| `/sdd-tasks` | `tasks.md`，用 `TASK-NNN` 标识可独立验收的任务，并关联需求和测试 | 必须 |
| `/sdd-implement` | 按已批任务实现代码和测试，按任务提交 | 无独立审批 |
| `/sdd-verify` | `verify-report.md`，逐条列出 `REQ-NNN` 的验收结果和验证证据 | 必须，通过后方可合并 |

`/sdd-quick` 仅用于范围限于单个端点、实体、字段或配置项的琐碎变更。提交不超过 40 行的 `quick-spec.md`，写明范围、设计要点和验收条件。获批后实施，并将验收结果写入 `verify-report.md` 并取得人工审批。涉及 seam 契约、租户路由、凭证处理或执行世界一致性时，必须走完整流程。纯文档维护按文档检查验收。

## 3. 后端设计

在 `docs/specs/<NNN>-<slug>/design.md` 中记录以下内容，并在实现前取得审批。

- **能力边界**。列明受影响的 DSH 或平台契约、Provider、Consumer 和装配位置。记录对实际调用路径、授权和失败行为的影响。
- **执行世界**。说明对象键、虚拟路径和沙箱挂载路径之间的映射，验证 `processPath` 与 `spawn` 的工作目录指向同一工作区。无法提供沙箱可达路径时，定义明确的错误。
- **契约测试**。按锁定的 DSH 源码版本逐项列出 `ctx.fs` 的抽象方法和所需的基类能力，列明覆盖用例及限制。单独说明 `processPath`、实际调用选路、适用的单次调用策略，以及子进程句柄、stdio、退出和受管进程清理。参考 [DSH 兼容性参考](docs/reference/dsh-compatibility.md)。
- **并发与失败**。定义版本守卫的来源、`writeText` 和 `editText` 的条件写入及错误，确保 `spawn` 同步返回句柄并可异步完成远程启动。分别定义命令退出、受管进程清理和失联时无法确认的结果。
- **租户边界**。说明验证后的凭证如何确定租户，以及 control-plane 和 MCP 如何强制执行授权。MCP 工具列表与执行共用所有权检查。

偏离现有 `docs/design/` 或已批准 ADR 时，先在 `docs/adr/` 记录决策并获批，再修改代码。

## 4. 前端设计

前端设计使用 Google Labs 格式的 `docs/design/frontend/DESIGN.md`。文档获批后方可编写前端实现，至少包含以下内容。

- **设计令牌**。以 token 定义颜色、字体、间距、圆角和阴影，在组件中引用这些 token。
- **组件与状态**。列出租户列表、Sandbox 状态、配额和 MCP 工具可见性等组件，覆盖加载、空数据、错误和权限不足状态。
- **API 对应关系**。为每个视图列出使用的 control-plane 端点。浏览器统一通过 control-plane API 访问数据，禁止直连 OSS、Sandbox 或 Provider。
- **租户隔离**。由服务端从已验证会话解析租户上下文，禁止在 URL 或客户端状态中保存可篡改的租户身份。切换租户时，使旧租户的缓存失效并丢弃旧请求结果。

从仓库根目录运行 `npx @google/design.md lint docs/design/frontend/DESIGN.md`。

## 5. 架构与安全约束

1. **`processPath` 必须真实可达**。返回可用的沙箱路径，或在无法映射时返回明确错误。工作区共享是 Provider 的验收条件。
2. **工具 schema 禁止租户参数**。禁止 `tenant_id` 及同义字段。租户从入口验证过的凭证确定，由 Agent 下层强制执行。
3. **清洗远程进程环境**。从干净环境启动，按大小写无关的匹配移除 `DSH_*`、`*KEY*`、`*PASSWORD*`、`*SECRET*` 和 `*TOKEN*` 等变量。仅透传 Agent 显式请求且通过清洗的条目。
4. **验收失败阻断合并**。只有获批的技术债 ADR 才能豁免明确列出的非安全验收项。报告须保留失败结果，引用 ADR 并记录补救计划。安全门禁和失败的 CI 检查禁止豁免。
5. **control-plane 独立部署**。多租户、配额和 MCP 网关管理由独立的 Deployment 承担，DSH 实例通过 API 消费。
6. **破坏性操作要求独立审批**。删除 Sandbox、清空 OSS 前缀和吊销凭证须通过独立审批 seam。参数校验仍需执行。

发生冲突时，优先级为安全、执行世界一致性、可测试性、简洁性。

## 6. Agent 角色边界

| 角色 | 修改范围 | 边界 |
| --- | --- | --- |
| Backend Agent | `providers/`、`control-plane/`、`docs/design/backend/` | `web/` 和前端 `DESIGN.md` 归 Frontend Agent。seam 契约变更须先批准 ADR |
| Frontend Agent | `web/`、`docs/design/frontend/` | Provider、control-plane 和 MCP 网关后端归 Backend Agent |
| QA Agent | `**/*.test.ts`、`**/*.spec.ts` | 生产代码由对应实现角色修改 |
| Docs Agent | 根目录 `*.md`、`docs/**` | 源代码由对应实现角色修改，功能设计由相应角色确认 |

跨边界变更由 Backend Agent 发起，先提交 ADR 并取得批准，再按角色分派。

## 7. 验证与合并

当前仓库尚无构建、测试或 CI 配置。文档变更须预览 Markdown、核对相对链接并运行 `git diff --check`。引入可运行模块时，在同一 PR 中记录构建、测试和本地运行命令，并接入适用的 CI 门禁。部署示例 `kubectl apply -k deploy/control-plane` 需要相应 manifests 和 Kubernetes 集群。

每个功能 PR 须完成适用的检查，并将结果纳入 `verify-report.md`。

- TypeScript 运行 `pnpm typecheck`，Go 在控制面模块运行 `go vet ./...`。前端变更运行项目 lint 和 `DESIGN.md` lint。
- Provider 契约测试随实现放在 `providers/`。按锁定版本覆盖文件方法与调用策略，包括实际组合启用的过期版本守卫，以及子进程 `spawn` 即时返回句柄、stdio、取消和受管进程清理。
- 执行世界一致性测试须覆盖同一租户工作区的双向可见。分别验证 `write` 或 `edit` 后经 `bash` 读回，以及 `bash` 创建后经 `read` 读回，并确认各工具实际选用的 Provider。租户边界变更须验证跨租户访问被拒绝。
- 逐条核对验收条件，记录通过或失败及证据。CI 失败须修复并重跑，全部适用门禁通过后方可合并。

提交标题简短明确，沿用 `Create README.md` 一类的历史风格。大型 PR 先开 issue，并在 PR 中链接 issue、SDD 产物和验证报告。说明受影响的契约和验证结果，界面变更附截图。环境清洗、路径解析、租户路由等安全敏感变更须由第二位审阅者复核。
