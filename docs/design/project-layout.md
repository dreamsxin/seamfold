# Seamfold 项目目录规划

**状态：规划。** 目录树描述各交付阶段的代码与文档归属，目录随对应功能落地。系统按 [能力 Seam 设计](backend/capability-seams.md) 组织。DSH 运行时通过原生契约装配，SaaS 控制面独立部署，团队后台与平台后台独立构建和发布。

```text
seamfold/
├── AGENTS.md
├── README.md
├── docs/
│   ├── specs/<NNN>-<slug>/       # SDD 产物，按需含 api-design.md、database-design.md
│   ├── design/
│   │   ├── backend/             # 控制面、运行时与 API 交互设计
│   │   └── frontend/            # DESIGN.md、两套后台设计与实施方案
│   ├── adr/                     # 存储、版本兼容及其他架构决策
│   ├── reference/               # 上游 DSH 基线与兼容性参考
│   └── releases/<git-tag>.md    # 发布版本、迁移目标、兼容范围与回退记录
├── providers/                    # TypeScript DSH Provider、profile 与契约测试
├── control-plane/                # Go 控制面
│   ├── cmd/
│   │   ├── api/                 # API 服务装配入口
│   │   ├── worker/              # 异步操作和控制器装配入口
│   │   └── migrate/             # 独立数据库迁移任务入口
│   ├── internal/
│   │   ├── httpapi/
│   │   │   ├── team/            # 团队路由、校验和 DTO
│   │   │   └── platform/        # 平台路由、校验和 DTO
│   │   ├── identity/            # 登录会话、身份与授权
│   │   ├── sessiongateway/      # 团队会话入口与 DSH 租约路由
│   │   ├── workspace/           # 工作区、会话索引与执行分配
│   │   ├── operations/          # 异步操作、审批、审计与分发
│   │   ├── catalog/             # Skill、插件与发布策略
│   │   └── postgres/            # 存储实现、事务与租户作用域
│   ├── migrations/              # 连续编号的 SQL 迁移
│   └── openapi/
│       ├── team.yaml            # 团队 API 契约
│       └── platform.yaml        # 平台 API 契约
├── web/
│   ├── team-console/            # 团队入口、会话与 API 客户端
│   ├── platform-console/        # 平台内部入口、会话与 API 客户端
│   └── packages/ui/             # 共用令牌与无业务状态的组件
├── deploy/
│   ├── runtime/                 # DSH 核心、执行环境和 Provider 配置引用
│   ├── control-plane/           # API、Worker 与迁移 Job
│   ├── web/                     # 两套后台与各自入口转发配置
│   └── overlays/                # 按环境组合配置
└── tests/
    └── e2e/                     # 跨组件、跨入口与集群端到端验证
```

## 归属与依赖规则

- **Provider 装配。** 部署配置随对应组件放在 `deploy/`，关联镜像、配置修订和 Provider 实现。装配约定见 [各组件的 Provider 装配](backend/capability-seams.md#各组件的-provider-装配)。
- **DSH 接入。** Provider 源码、profile 和契约测试放在 `providers/`，按能力和实现组织。Consumer 依赖 DSH 原生契约。`deploy/runtime/` 将镜像、profile、工作区与执行环境装配到目标集群。
- **控制面。** `internal/` 按领域保存契约和实现，`cmd/` 负责装配。团队会话网关建议由 `internal/sessiongateway/` 承载核心路由逻辑，经团队入口发布。最终的装配与部署单元在 P1-B 设计确认。`control-plane/migrations/` 是数据库迁移 SQL 的来源，`cmd/migrate/` 执行迁移，`deploy/control-plane/` 提供对应的 Job 定义。数据与 API 设计分别见 [后台数据结构](backend/admin-data-model.md) 和 [后台技术方案](backend/admin-technical-design.md)。
- **两套后台。** 页面、身份上下文、查询缓存与 API 客户端归各应用。每端从自己的 OpenAPI 生成或校验类型。`web/packages/ui/` 只承载共用令牌与展示组件。部署配置统一提供 `apiPrefix`，入口和各自的 API 基路径见 [转发约定](backend/admin-ui-interaction.md#api-prefix)。
- **测试。** Go 单元与集成测试随对应模块维护，Provider 契约测试随 Provider，前端组件和页面测试随各应用。涉及两个服务、两套入口或真实集群的场景放在 `tests/e2e/`。验收证据归各功能的 `verify-report.md`。
- **发版。** `docs/releases/<git-tag>.md` 按 Git 标签保存提交号、镜像摘要、迁移目标和应用可承接请求或任务的 schema 版本范围。数据库当前版本由 `schema_version` 维护。发版、迁移及恢复规则见 [贡献指南](../../AGENTS.md)。

## 随里程碑建立

| 阶段 | 先建立的目录与内容 |
| --- | --- |
| P0 | `docs/specs/001-shared-execution-world/` 的 SDD 文档，首批 `providers/`、`deploy/runtime/` 和共享工作区端到端验证。 |
| P1-A | 首先提交功能级 `api-design.md`、`database-design.md` 及两份首批 OpenAPI。设计与任务获批后，交付身份、存储和迁移能力。 |
| P1-B 至 P1-D | 补齐会话网关、租约、Worker、制品、对应的 Provider 与部署文件，并扩充两份 API 契约。 |
| P1-E | 按已确认的契约建立 `web/team-console/`、`web/platform-console/` 和实际共用的 `web/packages/ui/`，完成跨入口验收。 |

首个发布记录随首次发版落地。功能交付顺序与依赖见 [分阶段实施方案](implementation-plan.md) 和 [两套后台实施路线图](console-implementation-roadmap.md)。
