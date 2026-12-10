# Seamfold 能力 Seam 设计

Seamfold 在整个 SaaS 系统中沿用 DSH 的 capability seam 思想。一个 seam 是完整的可替换能力，由 **Service Definition** 定义行为和词汇，**Service Provider** 提供实现，**Consumer** 通过契约使用能力。每个角色有明确的职责。DSH 运行时按 Cordis profile 装配，平台组件通过控制面的版本化 API 调用跨进程能力。参考 [DSH capability seams][dsh-seams]。

## DSH 运行时接入

| Service Definition | Service Provider 或装配 | Consumer 与验收 |
| --- | --- | --- |
| `ctx.fs`、`ctx.subprocess`、`ctx.sandbox` | 配对文件、进程和策略实现。P0 验证 OSS 方案，SaaS 草案以 POSIX SSH 配对访问同一工作区，在线存储方案由 ADR 确定。 | `tool-fs`、shell executor 等消费原生能力。`read`、`write`、`edit` 和 `bash` 的工具 schema 保持兼容。`processPath`、`cwd`、可执行文件查找和每次调用策略在同一租户执行环境验证。 |
| `ctx.sessionPersistence` | SaaS 持久化 Provider 调用受租户约束的存储服务，持久化原生 `SessionEvent`、写者世代和 `flush` 游标。 | DSH Agent loop 和会话查询沿用事件契约。计划替换后以已提交游标恢复，过期写者被拒绝。 |
| `ctx.skills` | 租户授权的 Skill 目录和版本化制品通过 Provider 注册到原生服务。 | `tool-skill` 按原生目录和调用规则发现能力，按需读取固定版本的指令和资源。 |
| `ctx.approval` | SaaS 会话网关接入 `approval/request` 答复链，绑定当前租户、会话和请求。 | DSH 工具在当前 turn 得到一次性审批结果，DSH 记录原生审批事件。 |
| `ctx.llm` | 由原生 DSH adapter 对接模型端点，模型路由和预算由平台配置和后续 AI Gateway 管理。 | Agent loop 和 compaction 消费统一的模型调用契约。 |
| `ctx.subagents`、`ctx.workflowEngine` | 使用通过目标 SSH 与沙箱验证的 DSH Provider 和 PTC 实现，按部署启用。 | 原生工具和会话消费执行、进度与取消结果，原生会话记录保留中断证据。 |

`ctx.shell`、终端和 LSP 各自保留 DSH 的服务契约。迁移时检查真实的 Provider 选路及依赖。P0 验证同工作区的文件与 Bash 链路。PTY、LSP 和 ACP 分别验收。具体行为和版本见 [DSH 兼容性参考](../../reference/dsh-compatibility.md)。

## SaaS 控制面的能力契约

下表定义平台的能力边界及首版实现方向。表中的能力名称用于设计讨论，接口命名、版本和发布粒度由后续规格确定。控制面可在同一个服务内承载多个角色，并按实际替换需求划分模块。

| Service Definition | 首版 Service Provider | Consumer 与必须保持的语义 |
| --- | --- | --- |
| 租户身份与授权 | OIDC 身份认证和 PostgreSQL 成员关系、工作区授权判定。 | 会话网关、控制面 API、制品代理和执行分配服务。以已验证的主体和资源归属约束访问，列表、读取、执行、导出和订阅都使用相同授权语义。 |
| 工作区与会话存储 | PostgreSQL 保存索引及会话事件，CSI 和 OSS 承载工作区与对象制品，活跃工作区方案将在存储 ADR 中确定。 | DSH 文件及会话 Provider、控制面和备份任务。明确原子发布、读写可见性、快照完成条件、版本冲突和恢复边界。 |
| 核心与执行资源分配 | 核心池控制器和 HPA 提供核心容量。执行控制器按工作区队列提供带租约的 SSH Pod。 | 会话网关及受管 DSH 组合。分配携带租户、工作区及世代，排空前停止新绑定，失败时区分未执行与结果未知。 |
| Skill 与插件制品 | 私有制品仓库或 OSS 保存不可变制品，PostgreSQL 保存版本和启用策略。 | `ctx.skills` Provider、DSH 启动装配和发布服务。制品加载按租户及摘要授权，已撤销版本在后续访问时被拒绝。 |
| 审批与审计 | 授权网关承接 DSH 原生审批答复，独立平台审批承接租户资源的破坏性操作。PostgreSQL 保存平台审计记录。 | DSH 答复端、控制面管理 API 和授权审计查询。批准仅作用于相应主体、操作和资源，重复答复按同一请求处理。 |
| MCP 工具访问 | MCP 网关先提供按租户路由，后续接入工具授权和凭证注入。 | 原生 DSH MCP 客户端。工具发现和调用使用相同的授权判定，模型侧工具和租户身份分别由 DSH 和受信任入口提供。 |

## 契约设计与替换验证

- **定义行为。** 记录拥有者、调用方、输入输出、授权来源、错误、取消、超时、幂等性和兼容范围。租约或持久化能力另外记录写入确认点和故障接替行为。
- **装配实现。** 在 DSH profile 或平台启动配置中绑定 Provider。Consumer 依赖契约或客户端接口，Provider 负责具体 SDK、协议及存储。Consumer 调用的授权和作用域在受信任入口及服务端校验。
- **验证同一语义。** 用同一份契约测试验证适用 Provider。集成测试记录实际装配，使用同一套 `read`、`write`、`edit` 和 `bash` 工具验证双向可见，覆盖守卫冲突、取消和目标路径一致性。控制面的替换验证覆盖跨租户拒绝、旧租约失效及节点故障后的接替。
- **管理兼容性。** 记录上游 DSH 版本和受支持的 Provider 组合。影响依赖方的契约变化通过 SDD 记录、评审并验收。运行时角色可以共用模块，跨进程连接应有明确部署和资源边界。

[dsh-seams]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/capability-seams.md
