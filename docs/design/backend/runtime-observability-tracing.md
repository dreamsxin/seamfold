# 平台运行观测与 Agent Trace 设计

**状态：项目级设计草案，待产品、安全与架构评审。** 本文用于规划，不构成产品规格批准、数据留存授权或实现许可。具体切片须先完成 SDD intent/PRD/plan/design/tasks 审批。观测必须沿用 [DSH 能力 seam](capability-seams.md)：Instrumentation 是 Consumer/Provider 外围的可插拔适配能力，不改变 DSH 工具 schema、Consumer 调用或租户授权边界。

## 1. 目标与原则

把线上 Agent 从“黑盒请求”变成可关联、可解释、可回归的运行记录，形成闭环：

**线上请求 → Trace 采集 → 指标/异常发现 → 授权回放 → 归因修复 → 脱敏样本集 → 离线回归 → 小流量灰度 → 持续观察/止损。**

目标包括：

- 重建一次运行的用户输入、Agent 决策边界、模型调用、工具调用、审批/交接、结果和最终输出的先后因果；能指出失败发生在哪个步骤及使用的配置版本。
- 以聚合指标监测任务完成率、步骤数、工具失败、重试、等待/接管、延迟、token/成本、取消、策略拒绝和安全拦截；区分租户、模型/Agent 配置、Provider 版本和发布批次，支持异常告警及发布止损。
- 在租户授权和数据保留策略内回放已脱敏样本，比较修复前后输出、步骤、工具结果、策略命中、延迟与成本；回归结果能绑定代码、Prompt、Skill、模型和 Provider 版本。
- 对操作员只展示获准的运营投影；租户内容、凭证和原始 Prompt 不因“可观测性”自动对平台运维开放。

非目标：把 trace 当作 DSH 会话恢复日志、授权凭证、法律审计账本或确定性证明；默认采集所有原始 Prompt、完整工具参数/返回内容；自动重放有外部副作用的工具；用一次离线评测替代线上持续监测。

## 2. 三类数据分离

| 数据面 | 记录内容 | 权威用途 | 保留/访问原则 |
| --- | --- | --- | --- |
| 技术分布式 Trace（OpenTelemetry） | HTTP/队列/Worker/DB/OSS/模型网关/执行 Provider 的 span、耗时、状态与错误类别 | 定位跨服务延迟、失败和依赖瓶颈 | 低基数属性；默认不含内容和凭证；由 Collector 脱敏/采样后进入技术后端 |
| Agent Run Trace（领域事件） | 每一步决策边界、模型请求元数据、工具调用生命周期、审批/交接、最终结果及配置快照引用 | 解释 Agent 行为、异常归因和安全复核 | 租户隔离、追加写、事件序号连续；正文独立分级加密和授权，不与普通运维日志混存 |
| Audit 与 Session Persistence | 人类/服务身份执行的管理动作；DSH 原生 `SessionEvent` 和恢复游标 | 审计问责；会话恢复 | 保持各自 schema、授权、保留及不可变语义；Trace 只引用其 ID/游标，不取代它们 |

OpenTelemetry Trace 用于跨进程因果关系，SpanContext 使用 trace/span 标识并通过受信任边界传播；Agent Run Trace 则补充模型/工具领域事件，不应把完整对话塞进高基数 span attributes。采用 OpenTelemetry 的 W3C Trace Context 兼容机制是建议，实际 SDK、Collector 和后端属于待选型决策。

## 3. 采集模型与关联

每次用户发起的 Agent 工作建立一个 `run_id`，每次模型决策建立 `turn_id`，每个领域事件有单调递增的 `sequence`。建议最小事件 envelope：

```text
run_id, turn_id, sequence, event_id, parent_event_id, trace_id, span_id
occurred_at, event_type, component, outcome, error_class
agent_config_revision, dsh_build, model_route_revision, provider_manifest_digest
skill_version_digests, workspace_snapshot_ref, policy_revision
payload_class, payload_ref?, payload_digest?, redaction_revision
```

租户/工作区/会话/主体的关系由授权后的控制面索引解析。ID 仅用于关联，不能作为授权证明。禁止将 `tenant_id`、用户 ID、会话 ID、Prompt、路径、工具正文等直接作为 Prometheus label 或无界 span attribute；如为查询必须存 tenant 维度，只能在受控 Trace 索引中使用受保护字段，先鉴权再过滤。跨核心 Pod、Worker 和执行 Pod 仅传播 trace context 和随机操作引用，不传播租户身份凭证或 Secret。

建议 Agent Run 事件：`run.accepted`、`input.recorded`、`decision.started/completed`、`model.request/response`、`tool.request/started/completed`、`approval.requested/decided`、`handoff.started/completed`、`policy.blocked`、`run.completed/failed/cancelled`。事件必须区分“已请求、已接纳、执行中、已确认完成、结果未知”；工具超时/连接中断不得伪造为失败后自动重放成功。每个事件同时记录 DSH 事件游标（若可用），建立 Trace 与恢复状态的只读关联。

## 4. 端到端 Span 与接入位置

```mermaid
flowchart LR
  U[Team request] --> G[Ingress / auth]
  G --> R[Run + tenant/workspace authorization]
  R --> C[DSH core / Agent loop]
  C --> M[Model call]
  C --> T[Tool / approval / handoff]
  T --> P[DSH seam Provider]
  P --> X[Control plane / OSS / SSH execution]
  C --> O[Final outcome]
  G -. W3C trace context .-> C
  C -. trace context + operation ref .-> P
  G --> I[OTel Collector]
  C --> I
  P --> I
  I --> Q[Trace backend]
  C --> E[Append-only run event writer]
  E --> S[Run index + encrypted payload store]
  S --> D[Authorized replay / evaluation]
  D --> K[Canary gate and stop-loss]
```

- **Ingress/session gateway**：创建 root span，鉴权后才绑定内部 `run_id`、租户和会话索引；拒绝请求也记录不含敏感正文的原因类别。
- **DSH Agent loop**：在不改变模型工具 schema 的前提下，通过已批准的 DSH 生命周期 hook/adapter 记录决策和工具状态。先验证锁定 DSH 版本有没有足够 hook；不可仅凭会话消息重建内部决策。若缺 hook，先提 DSH seam/扩展方案和 ADR。
- **模型/工具 Provider**：Consumer/Provider 外层包 span；工具输入/输出只记录大小、类型、摘要、错误类别和受控 payload 引用。记录实际 Provider manifest、模型路由、Skill digest 和策略版本。
- **执行与控制面**：传播 trace context 到 gateway/Worker/SSH helper；以 `operation_id`、租约世代和执行 attempt 关联异步工作。不要将 SSH 主机、命令输出或环境变量明文写入平台运维 trace。
- **Collector/Writer**：技术 spans 与 Agent 事件走不同 pipeline。入口完成分类、删改、限流和队列上限后再落存储。消费者重复写入按 `(run_id, sequence)` 幂等，缺序号或 flush 未确认时标记 trace incomplete，不得伪装完整。

## 5. 敏感数据与多租户隔离

默认采用**metadata-first、content-off**：保存事件类型、时间、耗时、状态、版本、token/成本、工具名称、错误码和内容摘要；Prompt、模型消息、工具参数/返回、文件片段、MCP 结果、命令 stdout/stderr 默认不进入普通 telemetry。

若排障确实需要正文，按租户单独开启限时 capture policy：由租户有权管理员明确授权，说明用途和范围；仅对指定 run/字段/时段生效；执行自动 Secret/PII 清洗、大小截断和内容加密；加密对象放入受租户密钥控制的 payload store，索引仅保存不可逆摘要和引用。管理后台默认不显示正文。查看或导出需单独权限并形成审计事件；撤销后禁止新读取并按已批准期限删除缓存/对象。禁止在 URL、普通应用日志、错误堆栈、指标 label 或跨租户工单中泄露正文。

保留期、区域驻留、删除/导出、客户授权和法务要求尚未由产品规格确定，必须在功能 PRD/数据设计中逐项批准。Trace 不得比源会话或租户策略存活更久，除非存在单独合法且经批准的保留依据。低采样或技术采样不能作为内容采集同意。

## 6. 指标和平台看板

平台端新增“运行质量与 Trace”运营视图，默认呈现聚合值和脱敏诊断，不展示租户正文。视图按时间、发布批次、DSH/Prompt/Provider 版本过滤；租户筛选只用于授权运营范围内的汇总，不能绕过租户隔离。

| 指标 | 定义示例 | 用途 |
| --- | --- | --- |
| 完成率 | `run.completed / accepted runs`；排除或单列用户取消、平台取消 | 总体成功与回归哨兵 |
| 步数分布 | 每 run 的决策、模型和工具调用数 P50/P95 | 检测绕圈、计划膨胀 |
| 工具失败率 | 按 seam、Provider、错误类别分组的失败/未知比例 | 定位 Provider/配置变更 |
| 审批与人工接管 | 请求率、等待时长、拒绝/超时/人工接管率 | 观察自主性与风险 |
| 安全拦截 | 按策略版本和类别统计拦截量及误报复核 | 防止为了完成率削弱安全 |
| 延迟 | Run、首个模型 token、工具和总时长 P50/P95/P99 | 用户体验和容量 |
| 成本/资源 | Token、模型费用估算、CPU/内存、执行 Pod 等待 | 配额和容量治理 |
| 执行池回收与唤醒 | 按等待原因统计空闲时长，记录 Pod 工作集和请求、回收耗时、预热命中率、首次工具 P95/P99、OOM/驱逐 | 对照[执行沙箱内存回收策略](sandbox-memory-management.md)与固定空闲超时 |
| Trace 完整度 | 丢失、迟到、序列缺口、payload 脱敏/写入失败 | 监控观测系统自身质量 |

指标必须显示样本数、窗口、采样率和置信提示；小样本不作自动发布判决。避免将高基数 ID 作为 metric label。每个图表可下钻到授权的 Run 摘要，再按额外权限申请 payload。

## 7. 异常、回放与持续回归

异常检测用版本分组的滚动基线和明确阈值，初版先告警，不自动改 Prompt 或路由。触发案例进入 `triage`：查看脱敏时间线 → 定位首个偏差步骤 → 按类别归因（Prompt/模型、工具契约、Provider、状态/权限、Skill/知识、外部依赖、数据漂移或评测器）→ 形成修复版本 → 选择已授权 Trace 构成离线回归样本。

回放分为两种：

1. **只读重演**：消费原始领域事件及确定性工具结果 stub，比较决策序列、输出、策略结果和成本；不连接生产工具、模型写操作或租户工作区。
2. **隔离重跑**：在临时租户/工作区、固定 Provider/模型/Skill/Prompt 版本下重新运行；所有外部工具默认 mock/deny。真实副作用须由独立审批 seam 明确授权，不能因“回放”继承线上审批。

每个离线样本有来源授权、脱敏版本、预期结果/判分规则和版本；保留失败与边界样本，修改标签需审计。评测器版本固定，模型本身存在非确定性时记录重复运行分布，不宣称字节级确定性。新版本先离线回归，再影子/灰度运行。Canary 对照同类流量，按预先批准的完成率、工具失败、安全拦截、成本和延迟门槛逐步扩大；安全策略违规、严重数据隔离问题或连续失败达阈值时自动停止扩量并回退。人工接管作为受支持终态记录，不应为追求完成率而被视作单纯失败。

## 8. API、索引及能力 seam

平台 API 建议新增 `/seamfold/api/v1/platform/runs`、`/runs/:id/trace`、`/runs/:id/replay`、`/evaluations` 和 `/rollouts/:id/quality`。团队 API 只在所属组织和会话授权范围内提供本组织 Run 状态及经授权的 Trace；无权查看正文时只返回脱敏摘要。具体端点、分页、角色矩阵和错误语义留待功能 API 设计。

数据候选而非定案：PostgreSQL 保存 `run_index`、`trace_event_index`、`evaluation_runs`、`dataset_membership`、`rollout_quality_windows` 等元数据和租户归属；OTLP backend 存技术 spans；对象存储存受控加密 payload。分区键、RLS、保留删除、冷热分层、跨区及备份由 database-design 和 ADR 决定。DSH session event 仍是会话恢复权威，Audit event 仍是操作问责权威。

上述每项观测集成是对应 DSH seam 的 Consumer-side instrumentation/Provider decorator；需遵守 [统一 Provider 协议](capability-seams.md#dsh-provider-protocol)，不能增加模型可调用的 `tenant_id` 或把采集代码耦合到某个 SDK。日志/span 导出适配器可替换，但 Agent 事件 envelope 和授权语义保持稳定。

## 9. 交付阶段与审批门禁

| 阶段 | 交付 | 门禁 |
| --- | --- | --- |
| Design | 选定 DSH hooks、事件 schema、数据分级、角色矩阵、Trace/审计/Session 边界及指标定义 | 功能 PRD/plan/design/API/database/tasks 获批；隐私与安全评审通过 |
| Foundation | trace context、OTel Collector pipeline、run/event index、指标和 trace 完整度告警 | 跨服务关联、脱敏默认关闭正文、采样和丢失演练 |
| Agent instrumentation | Agent/tool/provider/model/approval/handoff spans 和有序 run events | 原生 DSH 工具 schema 不变；同一 run 序列、取消/结果未知语义正确 |
| Platform console | 聚合指标、告警、run timeline、受控下钻和导出审计 | 两端权限隔离；平台运营视图不含租户正文 |
| Replay/evaluation | 脱敏样本集、只读回放、隔离重跑、版本比较、canary/stop-loss | 回放默认无副作用；授权、删除、保留和评测器审计通过 |

Trace 存储后端、payload 加密/密钥归属、数据保留期限、内容 capture 的用户同意方式、跨区策略、OTel 采样与长时间 replay 的架构决定须以 ADR 逐项批准。不得借由本项目级草案直接开工编码。

## 参考

- [OpenTelemetry traces](https://opentelemetry.io/docs/concepts/signals/traces/)
- [OpenTelemetry context propagation](https://opentelemetry.io/docs/concepts/context-propagation/)
- [OpenTelemetry GenAI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/)
- [OpenTelemetry handling sensitive data](https://opentelemetry.io/docs/security/handling-sensitive-data/)
