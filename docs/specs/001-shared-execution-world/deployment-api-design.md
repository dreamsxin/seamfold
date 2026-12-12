# P0 内部部署接口草案

待人工审批。对应 [P0 部署设计](production-design.md) 的 `TASK-015/016` 和 `DEP-001` 至 `DEP-004`。接口仅供受信任的 DSH、执行控制端和节点适配器使用，不是模型工具、SaaS 管理 API 或公网入口。不新增 PostgreSQL；记录以部署设计中的工作区 OSS 日志为准。

## 传输与身份

初版采用内部 HTTPS JSON 与定长二进制载荷，路径统一使用 `/internal/p0/v1` 前缀。各监听端以 mTLS 验证部署身份，再按操作和服务端工作区绑定授权。请求不提供桶、租户、工作区前缀、宿主路径或凭证。路径字段仅接受规范化的工作区相对路径；空路径只用于根目录，拒绝绝对路径、反斜杠、空字节和 `.` / `..` 路径段。对象标识与版本均不透明，不作为权限凭据。健康检查只返回就绪、协议版本和容量，不返回拓扑或密钥。

## DSH 到执行控制端

| 端点 | 请求 → 成功结果 | 契约 |
| --- | --- | --- |
| `POST /fs/read` | `path`、可选 `snapshot` → `version`、长度、文件字节 | 普通读取获取已确认的版本；携带快照时只能读取该清单引用的版本，快照未知或过期则拒绝，不能退回最新内容。 |
| `POST /fs/list` | `path`、可选 `cursor` → `snapshot`、`entries[]`、`nextCursor` | 从已确认的单一日志快照分页。条目含相对路径、类型、版本与长度，不回传目录中所有文件字节。游标仅对原绑定和原查询有效。 |
| `POST /fs/write` | `operationId`、`path`、`guard`、文件字节 → 已确认的 `version` | `guard` 为 `unconditional`、`absent` 或 `version`。`version` 要求提供版本，其他类型禁止附加版本。成功必须对应权威日志已确认的发布。 |
| `POST /fs/delete` | `operationId`、`path`、`guard` → `deleted` | 是工作区文件逻辑删除，不授权直接删除 OSS 对象。保留与原生文件 Provider 一致的守卫及不存在语义。 |
| `POST /operations/{id}/status` | 无业务参数 → `pending`、`confirmed`（含原结果）、`rejected` 或 `unknown` | 用于核对文件操作结果，不重新执行。状态不可确认或记录超出支持窗口时返回 `unknown`。 |
| `POST /executions` | `executionId`、`relativeCwd`、`argv`、`mode`、白名单内的 `env` 和 `timeoutMs` → `accepted` | 控制端结合部署绑定重新校验路径、策略和资源预算；原 ID 与不同请求摘要冲突。`accepted` 表示占用及请求身份已确认，不表示进程已启动。 |
| `GET /executions/{id}` | → `phase`、可选 `exit`、`publication`、`cleanup` | 退出仅反映命令进程结果；发布与清理各有独立状态。若无法核对原执行，不声称进程已经退出。 |
| `GET /executions/{id}/output` | `stream`、`offset`、`limit` → 原始字节、`nextOffset`、`sealed`、`truncated` | `stdout` / `stderr` 分开，按字节偏移读取，允许短轮询而不重放执行。超出保留窗口必须明确标注截断。 |
| `POST /executions/{id}/cancel` | → `requested` 或当前终态 | 可幂等请求取消。应答不证明旧进程停止，也不保证已确认写入被撤销。 |

`/fs/write` 的请求及 `/fs/read`、`/output` 的成功响应使用 `application/octet-stream`，用 `Content-Length` 标注字节数，并用单个 `Seamfold-Metadata` 头携带无填充 Base64URL 编码的 UTF-8 JSON 元数据（解码后最多 4 KiB）。元数据字段以上表为准。拒绝重复元数据头、缺失或冲突的长度、文件超限及不支持的编码。其他请求与状态响应使用 `application/json`，节点投影见下节。`list`/`read` 适配 `VersionedObjectStore` 时，用快照钉住所有延迟读，避免不同版本拼接。对当前未验证的原生工具能力不作生产承诺。

文件修改以绑定、操作 ID 和规范化请求摘要识别。首个请求在 OSS 日志中条件追加已确认的操作意图，意图及终态计入日志预算。同 ID 不同内容拒绝；同 ID 同内容只返回已记录结果或原操作状态，不再次发布。未找到操作 ID 只表示结果未知，不授权重发。P0 不压缩日志，也不回收当前日志内的幂等记录；日志不兼容、无法读回或容量不足时拒绝新操作。

`ctx.subprocess.spawn` 在本地同步返回 DSH 句柄。异步提交原 `executionId`，只核对原执行，不自动重发提交。`done` 仅在退出和部署设计要求的发布、清理确认后返回正常结果；否则报告取消、已知失败或结果未知。`terminate` 发取消请求；`waitForExit` 由同一执行 ID 的已确认停止证据完成，不把 RPC 成功、客户端超时或 Pod 消失当成停止。取消早于提交时不得启动远端。提交在途时，取消与接单必须对同一 `executionId` 竞争写入 OSS 日志：若取消先确认，迟到提交不得认领或启动；若接单先确认，则用原绑定取消，并在明确停止前保留结果未知。若取消意图无法持久确认，返回未知而非已取消，不以新 ID 重试。初版只承诺前台 Bash、无 stdin、分离的有界输出；交互 stdin、控制通道及 PTY 在分配执行前显式拒绝，保留约定的原生工具 schema。

## 执行控制端到节点适配器

对 `/nodes/executions/{id}/prepare`、`/release`、`/stop`、`/capture`、`/status` 使用同一执行绑定：`executionId`、任期、世代、Pod UID、节点 UID、规格摘要和当前操作。校验客户端身份、日志授权及本机容器和卷归属后才能操作。`prepare` / `capture` 按部署预算交换定长投影：4 字节大端清单长度、UTF-8 JSON 清单、按清单顺序连续排列的文件字节；清单逐项声明路径、文件长度和 SHA-256，采集额外记录受信任的文件身份与变更证据。四字节前缀计入元数据预算。接收方核对总长度、摘要与路径集合；`release` 仅消费一次对应许可；`stop` 与 `status` 可按原绑定核对；`capture` 只接受已确认停机且无写者的原投影。删除仍由执行控制端使用 Kubernetes UID 前置条件执行，不提供任意节点文件或 Pod 删除接口。

## 错误与验收

| 分类 | 处理与证据 |
| --- | --- |
| 请求、能力、容量不支持 | 明确拒绝并提供稳定错误码；未授权、越界和不支持模式不分配 Pod。覆盖 `AC-005`、`DEP-002/003`。 |
| 版本冲突 | 分别保留 DSH 的 `FS_STALE_VERSION` 与 `FS_NOT_OBSERVED`；不做无守卫重试。覆盖 `AC-004`。 |
| 授权或兼容失败 | 拒绝访问或就绪，日志仅保留操作 ID、分类及脱敏摘要。覆盖 `DEP-002/004`。 |
| 确认失败 | 读回区分已提交与未知；未知时保留占用，不启动第二执行。覆盖 `DEP-001`。 |

在锁定 DSH 上验证同步句柄、原生工具错误、stdout/stderr 分离、取消前后确认以及断连后结果核对。所有端点目前是设计，尚无目标部署实现或实测。
