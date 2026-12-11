# P0 验证报告

- **状态：未通过，阻塞实施；不是合并批准。**
- **阶段：** `/sdd-verify` 尚未完成
- **范围：** [P0 PRD](prd.md) 的 `REQ-001` 至 `REQ-006`
- **报告日期：** 2026-12-11

## 结论

当前不能声称 P0 已完成。现有证据覆盖 DSH 源码勘察、Linux 上游基线、本地原生工具探针、Kubernetes gVisor 运行时预检和文档质量检查。六项 AC 仍待在同一个 DSH 原生会话、真实 OSS 工作区及目标沙箱环境中运行。因此 ADR-P0-001 和 ADR-P0-002 继续保持“提案，待证据验证与人工批准”，不得进入生产设计或合并。

## 验收矩阵

| 需求 | 验收条件 | 证据 | 结论 |
| --- | --- | --- | --- |
| `REQ-001` | `write` 后原生 `bash` 立即读到 A | 尚无 P0 Provider 装配、OSS 测试工作区或原生端到端日志 | 未验证 |
| `REQ-002` | `edit` 后原生 `bash` 立即读到 B | 尚无 P0 Provider 装配、OSS 测试工作区或原生端到端日志 | 未验证 |
| `REQ-003` | `bash` 创建后原生 `read` 读到内容 | 尚无 P0 Provider 装配、OSS 测试工作区或原生端到端日志 | 未验证 |
| `REQ-004` | 旧观察的 `edit` 返回 `FS_STALE_VERSION` 且保留 Bash 写入 | 本地原生 `read → bash → edit` 返回 `FS_STALE_VERSION`，并保留 Bash 的写入。候选 OSS 版本传播待验证 | 未验证 |
| `REQ-005` | 无法映射路径在 shell 启动前返回可区分错误 | 本地原生 `bash` 进入工作目录恢复时，注入的 `processPath` 拒绝以 `FS_PERMISSION_DENIED` 返回，无 `spawn` 调用、目录变更或标记文件。候选的实际执行映射待验证 | 未验证 |
| `REQ-006` | 原生 schema 兼容、实际 Provider 路由同一工作区、无租户字段 | 本地装配已接入 Seamfold `ctx.fs`、观察策略与原生文件工具。目标 profile 的实际双 Provider 选路仍待验证 | 未验证 |

## 已执行检查

- Seamfold：`python scripts/check_docs.py` 通过。
- Seamfold：`git diff --check` — 通过。
- `providers/oss-fs`：版本化对象存储 seam 的创建、条件替换、旧版本拒绝、更新保留和路径越界冒烟检查 — 通过；上层 DSH 绑定已通过本地测试，真实 OSS 仍待验证。
- DSH 基线提交：`da0d9842537f4ce472691d53ad9467eaa5a0b0a8` — 本地 checkout 匹配。
- DSH `fs-observation-policy` 单文件测试：`24/24` 通过（Node `v24.22.3`）。
- DSH Windows 目标套件：SSH 文件 Provider 的路径/字节写测试出现 6 个平台相关失败；Bash 环境套件因 `@deepseek-ai/dsh-environment` 构建入口不可解析未运行。不能将此结果作为 P0 验收通过。
- DSH 增补 Linux 上游基线：使用同一锁定版本运行 `pnpm exec vitest run --maxWorkers=3 packages/sandbox/sandbox-local/tests packages/sandbox/sandbox-policy/tests packages/shell/bash-sandbox/tests`，9 个文件、164 个测试通过。目标 Pod 的 runner 和策略仍待 `TASK-003` 验证。
- Kubernetes：[gVisor 运行时预检](#docker-desktop-gvisor-预检)通过。

## Docker Desktop gVisor 预检

- 2026-12-11 在 `docker-desktop` 的 `desktop-control-plane`（Kubernetes `v1.36.1`、containerd `v2.3.1`）安装经 SHA-512 校验的 gVisor `release-20261207.2`。`RuntimeClass/gvisor` 使用 `runsc`，节点默认运行时保留 `runc`。
- 一次性非特权 Pod `default/seamfold-gvisor-smoke-20261211` 使用 `runtimeClassName: gvisor`，禁用服务账号令牌挂载。Pod Ready，`uname` 返回 `4.19.0-gvisor`。节点 `crictl inspectp` 返回 `SANDBOX_READY`、`runtimeHandler: runsc` 和 `runtimeType: io.containerd.runsc.v1`，进程列表中的 `containerd-shim-runsc-v1` 使用相同 sandbox ID。
- API `/readyz` 返回 `ok`，节点 Ready，系统 Pod 全部 Running。探针 Pod 和对应 shim 已退出，保留 `RuntimeClass/gvisor`。
- 配置位于当前 kind 节点内，Docker Desktop 重建节点后须重新安装并复跑探针。原始配置备份在节点内的 `/etc/containerd/config.toml.seamfold-pre-gvisor-20261207.2`。需要回退时先排空使用该 handler 的 Pod，再恢复备份并重启该节点的 containerd，最后验证节点健康。

`TASK-003` 仍待验证候选 namespace 的配额和网络策略、未就绪绑定的拒绝路径，以及 A/B 执行端的 DSH runner、策略正负对照和失败关闭。

## OSS 候选存储实现进度

已实现 `OssWorkspaceStore` 和 `AliOssWorkspaceObjects`。本地 `npm --prefix providers/oss-fs test` 覆盖重建、同字节重写、条件写入竞争、旧世代拒绝、应答核对、待核对状态和损坏检测，共 7 项通过。测试端使用内存传输和受控 SDK 替身。仓库附 `test:oss` 合成数据实验入口，尚缺获准的非生产 OSS 配置。未决预留已进入 OSS 提交记录。本地用例证明服务重建后仍拒绝写入与接替，受信任的取消操作完成后才能继续。实际 OSS 主服务与执行主管装配待验证。

本地 DSH `ctx.fs` 候选也已装配并通过两个测试文件、10 项测试。原生工具用例将 DSH `read`、`write`、`edit` 和观察策略接到候选存储。覆盖首次写、读取、外部更新后旧 `edit` 拒绝、重新观察后的成功编辑，以及执行绑定失效时禁止发布。用例使用内存 OSS 传输，未在 gVisor 内由候选 `bash` 写入。[复现命令](../../../providers/oss-fs/README.md#dsh-contract-tests)。

## Linux 基线复现

从锁定提交导出独立源码副本，使用 WSL Ubuntu 的 Linux Node `v24.22.3` 和 pnpm `11.28.5`，在该副本根目录运行以下命令。全量依赖安装被前端文档预览的 SheetJS 下载超时阻断。过滤安装只排除该前端包，保留原锁文件及其余测试依赖。

```bash
pnpm install --frozen-lockfile --filter '!@deepseek-ai/dsh-client-ui-sidebar-documentpreview'
pnpm run build:native-system
pnpm exec vitest run --maxWorkers=3 \
  packages/fs/fs-observation-policy/tests/policy.spec.ts \
  packages/fs/tool-fs/tests packages/session/working-directory/tests \
  packages/ssh/fs-ssh/tests/provider.spec.ts packages/ssh/subprocess-ssh/tests \
  packages/ssh/sandbox-ssh/tests/provider.spec.ts packages/shell/tool-bash/tests \
  packages/api/workspace-files/tests
```

构建宿主 `system.node` 后，默认并行度的一轮中 SSH PTY `shell-discovery` 用例等待终端输出超时。以上命令复跑的 47 个文件、1,017 个测试全部通过。PTY 结果仅作为上游基线证据。

本地原生探针使用临时目录、DSH `LocalFileSystem`、`LocalSubprocessRuntime` 和真实工具注册表。保护链路用原生 `read` 记录版本，`bash` 更新文件后用 `edit` 修改仍然存在的文本，断言返回冲突且 Bash 写入内容仍在。映射链路按 [AC-005 设计](design.md#ac-005-原生触发与断言) 注入 `processPath` 拒绝，验证工具结果、`spawn` 调用计数和文件状态。该探针使用本地执行环境，不接触真实 OSS 或 gVisor。

### 原生工具探针与 schema 快照

[探针](fixtures/seamfold-p0-local-probe.spec.ts) 与 [schema 快照](fixtures/seamfold-p0-tool-schemas.json) 共用锁定的 DSH 版本。完成上述依赖安装和宿主原生模块构建后，在 Bash 中从独立 DSH 源码副本的根目录运行。`SEAMFOLD_REPO` 指向 Seamfold 的检出目录。

```bash
fixture_dir="$SEAMFOLD_REPO/docs/specs/001-shared-execution-world/fixtures"
cp "$fixture_dir/seamfold-p0-local-probe.spec.ts" \
   "$fixture_dir/seamfold-p0-tool-schemas.json" packages/shell/tool-bash/tests/
pnpm exec vitest run packages/shell/tool-bash/tests/seamfold-p0-local-probe.spec.ts
```

两个用例分别验证原生调用链与会话作用域中的 schema。schema 用例用上游沙箱文件 Provider 与 Bash executor 注册原生工具，比较 `read`、`write`、`edit`、`bash` 的完整定义。调用链用例用临时目录和上游本地执行器运行合成命令。候选验收还须采集实际装配的 schema、OSS 写入与沙箱证据。

## 阻塞与解锁条件

1. 候选计划、设计及任务已由受用户授权的项目经理批准。按计划实现候选、运行本地契约测试。
2. 在已通过运行时预检的测试集群完成 `TASK-003` 的候选隔离和 DSH 单次调用策略验证。另需确认非生产 OSS 工作区、受限凭证引用和清理范围。
3. 装配两个保留 OSS `ctx.fs` 的候选，用同一 DSH 基线验证六项 AC、每次调用策略、旧写者与进程清理、故障语义和实际选路。
4. 基于候选证据审议两份 ADR。生产设计和任务获批后，实现生产组合并重新完成 P0 原生验收。

## 审批结论

本报告不构成 P0 通过、ADR 批准或生产发布授权。收到上述环境和运行证据后重新生成，所有适用 AC 为通过并取得人工审批后才可进入合并。
