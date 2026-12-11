# Repository Guidelines

## 1. 项目概述

Seamfold 是面向 DSH 兼容 Agent 的 Kubernetes 原生多租户运行时。OSS `ctx.fs` 和沙箱 `ctx.subprocess` 两个 Provider 定义同一个执行世界。`read` 读到的工作区文件，`bash` 必须能在同一租户的沙箱中打开。保留现有模型侧工具及其 schema。

运行时和 SaaS 平台均沿用 DSH 的能力 seam 设计。**所有 Provider（包括平台服务适配器）都必须符合对应的 DSH seam 协议**，非 DSH 系统只能通过适配器接入。由部署配置装配 Provider，后台切换只更改服务端绑定，不改变 Consumer、工具 schema 或前端 API。平台能力明确 Service Definition、Service Provider 和 Consumer，Consumer 通过契约调用。参考 [能力 Seam 设计](docs/design/backend/capability-seams.md)。

架构和路线图见 [README.md](README.md)，许可证见 [LICENSE](LICENSE)。接口名称沿用 DSH 的大小写，例如 `processPath`。以下是仓库目录约定，按功能逐步建立。完整目录、模块边界和建立顺序见 [项目目录规划](docs/design/project-layout.md)。

| 路径 | 内容 |
| --- | --- |
| `docs/specs/<NNN>-<slug>/` | 每个功能的 SDD 产物，示例 `001-oss-workspace/` |
| `docs/design/backend/`、`docs/design/frontend/` | 后端长期设计、前端 `DESIGN.md` |
| `docs/adr/` | 架构决策记录 |
| `docs/reference/`、`docs/releases/` | 上游兼容性参考、按 Git 标签归档的发布记录 |
| `providers/` | DSH Provider 及契约测试，使用 TypeScript |
| `control-plane/` | Go 控制面 API、Worker、OpenAPI 和数据库迁移 |
| `web/` | 独立的 React 团队后台与平台后台，共用基础组件 |
| `deploy/`、`tests/e2e/` | Kubernetes 部署配置、跨组件端到端验证 |

P0 面向 OSS 工作区与 gVisor 沙箱。P1 的在线工作区方案须通过存储 ADR 确认。控制面元数据与审计使用 PostgreSQL。

## 2. SDD 工作流

**SDD（Spec-Driven Development）是唯一允许的功能开发流程。取得规格、适用设计和任务拆分的人工审批后，才能编写实现代码。** 按以下顺序推进，在每个审批点获得明确批准后再进入下一阶段。功能产物默认放在对应的 `docs/specs/<NNN>-<slug>/` 下。下表中的 `/sdd-*` 是阶段名。

| 阶段 | 产物 | 人工审批 |
| --- | --- | --- |
| `/sdd-intent` | `intent.md`，明确目标、范围和非目标 | 必须 |
| `/sdd-specify` | `prd.md`，以 `REQ-NNN` 标识需求，并为每条需求写明可验证的验收条件（AC），技术选型留到规划阶段 | 必须 |
| `/sdd-plan` | `plan.md` 和适用的 `docs/adr/` 决策记录，互相链接 | 必须 |
| `/sdd-design` | 后端变更新增 `design.md`，按变更范围附 `api-design.md` 和 `database-design.md`。前端变更更新 `docs/design/frontend/DESIGN.md`。从 `plan.md` 链接适用产物 | 必须 |
| `/sdd-tasks` | `tasks.md`，用 `TASK-NNN` 标识可独立验收的任务，并关联需求和测试 | 必须 |
| `/sdd-implement` | 按已批任务实现代码和测试，按任务提交 | 无独立审批 |
| `/sdd-verify` | `verify-report.md`，逐条列出 `REQ-NNN` 的验收结果和验证证据 | 必须，通过后方可合并 |

`/sdd-quick` 仅用于范围限于单个端点、实体、字段或配置项的琐碎变更。提交不超过 40 行的 `quick-spec.md`，写明范围、设计要点和验收条件。获批后实施，并将验收结果写入 `verify-report.md` 并取得人工审批。涉及 seam 契约、租户路由、凭证处理或执行世界一致性时，必须走完整流程。纯文档维护按文档检查验收。

## 3. 后端设计

在 `docs/specs/<NNN>-<slug>/design.md` 中记录以下内容，并在实现前取得审批。SaaS 功能在产品规格与技术方案获批后，先评审适用的 API 接口和数据库设计，再进入 `/sdd-tasks`。联审内容见 [SaaS 开工前的 API 与数据库设计](docs/design/implementation-plan.md#saas-design-gate)。

- **能力边界与装配**。列明受影响的 DSH seam 协议、Provider、Consumer 和组件装配入口。新增实现必须提供协议 manifest、兼容范围、依赖和配置校验。设计须说明实际选路、后台无障碍切换、状态调用的边界排空、回退方式及验证证据。可参照 [统一 Provider 协议](docs/design/backend/capability-seams.md#dsh-provider-protocol) 和 [各组件的 Provider 装配](docs/design/backend/capability-seams.md#各组件的-provider-装配)。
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
7. **Provider 协议与切换不可绕过**。所有 Provider 必须通过 DSH seam 契约、manifest 和兼容性测试。后台切换不得要求 Consumer、模型工具 schema 或前端 API 改动；有状态调用必须在安全边界排空或按已批准迁移协议切换。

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

仓库文档检查由 `python scripts/check_docs.py` 自动执行，并在每个 Pull Request 的 GitHub Actions 中运行。脚本校验 Markdown 文件的相对链接、锚点、尾随空格和结尾换行；文档变更提交前本地运行该命令及 `git diff --check`。自动检查不能替代内容审查：文档须逐项对照已批准的意图、PRD、设计、ADR 和实施路线，确认没有相互矛盾、越权或未经批准的决策。纯文档变更也要完成 Markdown 预览与设计一致性审查。

功能实施严格按以下门禁顺序推进，不得因为测试通过而跳过架构审查：

1. 按已批准的 `TASK-NNN` 完成实现，运行该功能的单元、契约、集成及适用安全测试。失败时修复并重跑，不提交带失败的结果。
2. 测试通过后执行**整体设计符合性审查**：对照批准的 intent/PRD、design、ADR 和路线图，检查 seam 契约及 Provider 装配、租户/凭证边界、执行世界一致性、API/数据库迁移、失败与回退语义，以及文档和测试是否同步。逐条列出差异；任何未获批准的设计偏离或安全问题均阻断提交。必要的架构调整先走 SDD/ADR 审批。
3. 将测试证据和整体设计审查结论写入 `verify-report.md`，通过适用的 CI 与人工门禁后，按已批准任务创建简洁、可审计的 Git 提交，并推送当前功能分支。推送前确认分支、暂存区和提交内容只包含本任务变更；不得误提交其他工作、密钥、凭证或客户数据。CI 失败须修复、重跑并更新报告后再合并。

每个功能 PR 须完成适用的检查，并将结果纳入 `verify-report.md`。当前仓库尚无构建或测试项目配置；引入可运行模块时，在同一 PR 中记录实际构建、测试和本地运行命令，并接入适用的 CI 门禁。部署示例 `kubectl apply -k deploy/control-plane` 需要相应 manifests 和 Kubernetes 集群。

- TypeScript 运行 `pnpm typecheck`，Go 在控制面模块运行 `go vet ./...`。前端变更运行项目 lint 和 `DESIGN.md` lint。
- Provider 契约测试随实现放在 `providers/`。按锁定版本覆盖文件方法与调用策略，包括实际组合启用的过期版本守卫，以及子进程 `spawn` 即时返回句柄、stdio、取消和受管进程清理。
- 执行世界一致性测试须覆盖同一租户工作区的双向可见。分别验证 `write` 或 `edit` 后经 `bash` 读回，以及 `bash` 创建后经 `read` 读回，并确认各工具实际选用的 Provider。租户边界变更须验证跨租户访问被拒绝。
- 逐条核对验收条件，记录通过或失败及证据。CI 失败须修复并重跑，全部适用门禁通过后方可合并。

提交标题简短明确，沿用 `Create README.md` 一类的历史风格。大型 PR 先开 issue，并在 PR 中链接 issue、SDD 产物和验证报告。说明受影响的契约和验证结果，界面变更附截图。环境清洗、路径解析、租户路由等安全敏感变更须由第二位审阅者复核。

## 8. 日常开发与发版

1. 从 `main` 创建功能分支，分支名可用 `codex/<slug>`。按已批准的 `TASK-NNN` 实现与提交。同一 PR 同步更新受影响的 API 契约、数据库迁移、测试和配置说明。联调使用独立开发数据库与测试凭证。
2. 发版前确认 CI、`verify-report.md` 和适用审阅均已通过。从已合并的提交构建发布产物。发布记录存放在 `docs/releases/<git-tag>.md`，包含 Git 标签（如 `v0.1.0`）、标签指向的构建提交号、镜像摘要、迁移目标、应用支持的 schema 版本范围、已知限制与回退步骤。构建提交确定后归档发布记录。标签继续指向实际构建的提交。
3. 在预发布环境用同一批产物演练升级、冒烟验证和回退。生产按「数据库兼容迁移 → 控制面 API 与 Worker → 两套前端独立发布」执行。涉及 DSH 或执行环境时，按租户排空并滚动替换，验证会话恢复和工作区可见性后再扩大范围。
4. 迁移失败或冒烟检查未通过时暂停后续发布。应用回退前确认上一版兼容已迁移的数据库结构、数据和 API。数据库恢复按发布记录中的恢复方案执行，记录结果与恢复依据。

## 9. PostgreSQL 数据库迁移

- **版本记录。** 在控制面数据库建立单行 `schema_version` 表，以 `PRIMARY KEY (id)` 和 `CHECK (id = 1)` 保证最多一行。`version` 为非负整数，表示最后成功提交的数据库结构版本，`updated_at` 记录提交时间。迁移任务持迁移锁确认目标应用 schema 为空后，将版本初始化为 `0`，随后按版本应用初始结构。已有应用数据但缺少版本记录时停止并核对库状态。Git 发版编号、DSH 事件格式版本和数据库迁移编号各自管理。发布记录关联 Git 标签、迁移目标和应用支持的 schema 版本范围。例如 `v0.1.0` 与 `v0.1.1` 可共用目标 `000003`，`v0.2.0` 可按顺序执行 `000004`、`000005`。滚动升级前确认迁移目标处于部署期间仍承接请求或任务的各版本兼容范围内。仅回退应用时，确认数据库实际版本处于回退版本的兼容范围内。
- **开发与验证。** 迁移文件放在 `control-plane/migrations/`，使用连续编号，如 `000001_init.sql`。已发版的迁移文件保持原样，修正通过新增迁移交付。CI 验证编号重复和缺失，并用空库及上一发布版本的测试数据验证迁移、失败回滚、重复运行和版本兼容。涉及租户表时验证数据、约束和 RLS 策略。
- **执行流程。** 发布流程启动独立迁移任务，例如 Kubernetes Job，使用专用迁移角色。先在专用数据库连接上获取同一数据库的一把会话级 advisory lock，再读取当前版本。按 `当前版本 + 1` 逐个迁移到发布声明的目标。每一步的 SQL 与 `schema_version` 更新在同一事务提交。服务实例只检查声明的版本兼容范围，兼容后才承接 HTTP 请求或领取任务。参考 [PostgreSQL 显式锁定](https://www.postgresql.org/docs/current/explicit-locking.html#ADVISORY-LOCKS)。
- **失败与重跑。** 当前版本等于目标时结束。遇缺号、未知版本或高于目标的库版本时停止并报告。事务失败保留上一个成功版本，修复后由迁移任务从该版本继续。连接中断且提交结果不明时重新获取锁并读取 `schema_version` 再决定下一步。迁移日志记录起始版本、目标版本、失败步骤和错误。
- **兼容与恢复。** 默认使用事务内迁移。必须使用事务外操作时，持同一迁移锁，预先定义可重入步骤、状态核对和失败恢复方案，验证完成后再推进版本。滚动发版优先添加兼容结构，分批回填并核验，再切换读写。旧消费者退出且回退窗口结束后，在后续发布清理旧结构。生产迁移前确认可用恢复点。数据回退按经演练的修复迁移或备份恢复执行，`schema_version` 随实际库状态推进或一并恢复。
