# P0 验证报告

- **状态：未通过，阻塞实施；不是合并批准。**
- **阶段：** `/sdd-verify` 尚未完成
- **范围：** [P0 PRD](prd.md) 的 `REQ-001` 至 `REQ-006`
- **报告日期：** 2026-12-11

## 结论

当前不能声称 P0 已完成。现有证据只覆盖 DSH 基线静态勘察、部分上游契约测试和文档质量检查；尚未在同一个 DSH 原生会话、真实 OSS 工作区及目标沙箱环境中运行六项 AC。因此 ADR-P0-001 和 ADR-P0-002 继续保持“提案，待证据验证与人工批准”，不得进入生产设计或合并。

## 验收矩阵

| 需求 | 验收条件 | 证据 | 结论 |
| --- | --- | --- | --- |
| `REQ-001` | `write` 后原生 `bash` 立即读到 A | 尚无 P0 Provider 装配、OSS 测试工作区或原生端到端日志 | 未验证 |
| `REQ-002` | `edit` 后原生 `bash` 立即读到 B | 尚无 P0 Provider 装配、OSS 测试工作区或原生端到端日志 | 未验证 |
| `REQ-003` | `bash` 创建后原生 `read` 读到内容 | 尚无 P0 Provider 装配、OSS 测试工作区或原生端到端日志 | 未验证 |
| `REQ-004` | 旧观察的 `edit` 返回 `FS_STALE_VERSION` 且保留 Bash 写入 | 已确认上游存在观察策略和条件写入契约；尚无真实 profile 中的版本传播证据 | 未验证 |
| `REQ-005` | 无法映射路径在 shell 启动前返回可区分错误 | 上游 `processPath` 为字符串契约；尚未找到已批准的原生触发场景 | 未验证；设计阻塞 |
| `REQ-006` | 原生 schema 兼容、实际 Provider 路由同一工作区、无租户字段 | 已完成静态调用链勘察；无实际 Seamfold 装配和运行路由证据 | 未验证 |

## 已执行检查

- Seamfold：`python scripts/check_docs.py` — 通过（27 份 Markdown）。
- Seamfold：`git diff --check` — 通过。
- `providers/oss-fs`：版本化对象存储 seam 的创建、条件替换、旧版本拒绝、更新保留和路径越界冒烟检查 — 通过；尚未接入 DSH `FileSystem` 或真实 OSS。
- DSH 基线提交：`da0d9842537f4ce472691d53ad9467eaa5a0b0a8` — 本地 checkout 匹配。
- DSH `fs-observation-policy` 单文件测试：`24/24` 通过（Node `v24.22.3`）。
- DSH Windows 目标套件：SSH 文件 Provider 的路径/字节写测试出现 6 个平台相关失败；Bash 环境套件因 `@deepseek-ai/dsh-environment` 构建入口不可解析未运行。不能将此结果作为 P0 验收通过。
- Kubernetes：当前上下文 `docker-desktop` 可连接，节点 Ready，但 `kubectl get runtimeclass` 为空。不能提供 gVisor 证据。

## 阻塞与解锁条件

1. 提供符合 DSH 基线 engines 的 Linux/WSL Node 工具链并完成目标套件复跑。
2. 提供已批准的 gVisor 集群和 `RuntimeClass`，并验证 sandbox 失败关闭、路径隔离和受管进程清理。
3. 提供非生产 OSS 测试凭证、隔离 bucket/prefix 和可清理策略。
4. 完成 P0 Provider 装配和可复现部署，确认两个候选均保留 OSS `ctx.fs`。
5. 在 `/sdd-design` 明确 `AC-005` 原生调用；若不存在，先修改 PRD 并取得批准。
6. 运行同一 DSH profile 的 A/B 原生 AC 矩阵，完成整体设计审查，再分别审议两份 ADR。

## 审批结论

本报告不构成 P0 通过、ADR 批准或生产发布授权。收到上述环境和运行证据后重新生成，所有适用 AC 为通过并取得人工审批后才可进入合并。
