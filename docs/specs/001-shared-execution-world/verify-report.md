# P0 验证报告

- **状态：真实 OSS 候选验证通过；架构审批及 AI 安全设计自审已记录，目标部署验收和最终 `/sdd-verify` 待完成。**
- **阶段：** `/sdd-verify` 尚未完成
- **范围：** [P0 PRD](prd.md) 的 `REQ-001` 至 `REQ-006`
- **报告日期：** 2026-12-12

## 结论

候选 A、B 均在 Docker Desktop gVisor 与真实 Alibaba OSS `libro` 上通过六项原生工具验收。候选 A 直连 OSS 适配器。候选 B 经回环 OpenSSH 启动 helper，helper 通过受限回环桥访问同一个 OSS 权威工作区。推荐候选 A 作为 P0 默认装配，见 [部署设计](production-design.md)。目标部署、节点身份及最终 `/sdd-verify` 仍待完成。

## 验收矩阵

| 需求 | 候选 A 实测 | 候选 B 实测 | 候选结论 |
| --- | --- | --- | --- |
| `REQ-001` `write` 后 Bash 立即读到 A | `gvisor-1` → `gvisor-2` | `openssh-p0-1` → `openssh-p0-2` | 通过 |
| `REQ-002` `edit` 后 Bash 立即读到 B | `gvisor-4` → `gvisor-5` | `openssh-p0-7` → `openssh-p0-8` → `openssh-p0-9` | 通过 |
| `REQ-003` Bash 创建后原生 `read` 读回 | `gvisor-6` → `gvisor-7` | `openssh-p0-11` → `openssh-p0-12` | 通过 |
| `REQ-004` 旧观察 `edit` 返回 `FS_STALE_VERSION`，保留 Bash 写入 | `gvisor-8` → `gvisor-9` → `gvisor-10` → `gvisor-11`。保留版本 `6b8a74f6-99e6-4ea1-97d4-1e667b14445f` | `openssh-p0-3` → `openssh-p0-4` → `openssh-p0-5` → `openssh-p0-6`。保留版本 `ecc76645-e8cc-477e-a3e7-6fbfdbad921f` | 通过，原生读回确认 |
| `REQ-005` 路径失效时拒绝启动 | `gvisor-17` 返回 `FS_PERMISSION_DENIED`，未分配命令 Pod | `openssh-p0-14` 返回 `FS_PERMISSION_DENIED`，未触发 helper 命令 | 通过，未调用 `spawn`，会话未改绑 |
| `REQ-006` 原生 schema 与实际 Provider 选路 | OSS `ctx.fs` + `ProjectedSubprocessRuntime` | OSS `ctx.fs` + `SshSubprocessRuntime` → 配对 `ProjectedSubprocessRuntime` | 通过，两条路径的工具 schema 摘要一致，参数无租户标识 |

## 已执行检查

- Seamfold：`python scripts/check_docs.py` 通过。
- Seamfold：`git diff --check` — 通过。
- OSS live preflight：已实现并用离线测试覆盖只接受 `GetBucketVersioning` 未返回状态的 bucket；`Enabled`、`Suspended`、缺失响应和未知状态均在创建对象前拒绝。此预检不是 OSS 在线证据。
- 2026-12-12 候选 A/B 原生 gVisor 测试均通过。同轮补测 B 的完整工具 schema 和失效绑定拒绝。两套原生测试在显式开启 OSS 且缺少 STS token 时均退出。用户指定 `libro/dsh/` 为测试范围。新源身份的 STS 签发和只读桶预检均通过，正式存储结果见下文。
- `providers/oss-fs`：19 项本地存储、版本控制预检与执行主管契约通过。SDK 替身验证了区域端点组装和错误脱敏。回环桥通过二进制读取、前缀越界拒绝与追加冲突映射检查。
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

### 配额、出站与默认 runner

在 `seamfold-p0-preflight-20261211` 中以 `restricted` Pod Security 运行两个 `gvisor` 探针 Pod。Pod 禁用服务账号令牌挂载，使用非 root UID、`RuntimeDefault` seccomp、只读根文件系统和空 capabilities。结果如下。

| 探针 | 观测结果 |
| --- | --- |
| Pod 配额 | `ResourceQuota` 为 `pods: 2`。两个 Pod 就绪后用 API 服务端 dry-run 创建第三个，返回 `Forbidden: exceeded quota: pods`（`requested: pods=1, used: pods=2, limited: pods=2`）。 |
| 出站正负对照 | 尚未设置策略时，客户端经 TCP 8080 收到 `seamfold-ok`。创建仅允许指定标签目标的出站策略后，新连接在第 4 次采样超时。给目标加上允许标签后，首次重试恢复响应。结论限于同命名空间两个 gVisor Pod 的这条路径，候选的真实出站仍须独立验证。 |
| Bubblewrap | `0.13.1`，按锁定 DSH 探针参数运行 `bwrap --ro-bind / / --dev /dev --unshare-pid --proc /proc --die-with-parent -- true`，因无法创建 namespace 退出 `1`。同一参数换成写标记命令后，标记未生成。 |
| Landlock | 由锁定 DSH 提交的 `native/system/packages/entry/src/main.c` 构建静态 launcher，`landlock-run --probe` 退出 `125`，报告 ABI 不支持或未启用。以 `--ro / --rw /dev/null --rw /tmp --rw /checks/workspace` 执行写标记命令也退出 `125`，标记未生成。 |

runner 探针镜像配置摘要为 `sha256:628ab07799fad8a19754480b33ac381be8c5530d480f9e4eb98db188b2c8520d`。两个失败探针和无 runner 时可写出标记的正对照使用同一 `emptyDir`。这些结果来自 runner 直接调用，DSH 原生 Bash 和 POSIX SSH helper 的失败分类仍待验证。

### 候选实际执行命名空间的准入验证

共享驱动在每次 A/B 运行的独立命名空间创建 `pods: 1` 的配额，以及覆盖全部 Pod 的默认拒绝策略。首个命令 Pod 就绪后，以 server-side dry-run 确认第二个 Pod 因配额而被拒绝。每次放行前核对 API 准入后的固定容器、环境、卷、令牌挂载和安全上下文，并从命令容器核对只读根文件系统和四个显式挂载。程序在任一项不匹配时拒绝放行命令。

2026-12-12 候选 A、B 原生夹具与共享主管四项回归均通过。A、B 的正向 Bash 对照成功写入工作区标记，写入 `/`、`/control`、`/tmp` 和 `/dev/shm` 的尝试均被拒绝。

### 候选实际出站的数据面对照

共享驱动在独立命名空间启动合成 HTTP 服务。首个待放行的真实 gVisor 命令 Pod 使用临时目标限定规则读取随机应答。撤销该规则后，对同一目的地连续两次连接超时或被拒绝，另从服务容器内核对应答保持可用。后续命令 Pod 也须通过负向探针。所有连接检查均在工作区加载前执行，失败时不开放命令启动门。

2026-12-12 候选 A 的 8 次执行、候选 B 的 7 次执行及共享主管回归均通过此门禁。已确认执行与探针命名空间、节点采集器均清理。证据范围为当前 Docker Desktop 上的跨命名空间 IPv4/TCP 合成路径。目标集群的 CNI、真实 OSS 出站和部署凭据仍需验收。

### 每次调用使用独立 gVisor Pod 的文件效果预检

以同一镜像配置 `sha256:8940f961eb43a83dceedd92c19159e263d03d87d6dea374d105a6baf66b9d506` 启动两个一次性 Pod。init container 给 `/workspace/data` 写入相同合成数据并设置为可写。命令容器的根文件系统只读，始终拒绝写入镜像中权限为 `0777` 的 `/opt/seamfold-outside`。工作区只读挂载时可读取原数据，创建和截断均返回 `Read-only file system`。工作区可写挂载时可新建文件和修改种子内容。

只读根文件系统单独配置时，`/tmp` 和 `/dev/shm` 仍为可写 tmpfs。给只读探针显式设置这两个位置的只读挂载后，`/proc/mounts` 显示 `ro`，两处创建文件均返回 `Read-only file system`。这些是容器挂载效果的对照。还需验证全部可写挂载、DSH 调用、执行绑定、进程清理、可信写入证据与 OSS 提交。

试验命名空间及其中资源均已清理。默认 runner 在本次受限配置下不可用。候选 A 另经配对 Provider 和独立 Pod 取得 [DSH 单次调用证据](#原生-dsh-与真实-gvisor-联调)，候选 B 仍待验证。

### 节点侧写入对照

在 `docker-desktop` 的 `gvisor` RuntimeClass 用合成数据验证磁盘 `emptyDir`。命令 Pod 使用非 root UID、`RuntimeDefault` seccomp、只读根文件系统、空 capabilities、无服务账户令牌，并置于独立的默认拒绝网络命名空间。运行时显示 `/workspace` 为 `9p`、`directfs`、`remote_revalidating`。扩展探针镜像配置 ID 为 `sha256:2b86247efe9630e883eb9783ef14872de30f7f38efe07025b02eb9d1e1c87459`。

在命令启动前和 `kubectl exec` 返回后，由节点读取该 Pod UID 对应 `emptyDir` 的文件 inode、纳秒 `ctime` 和 SHA-256。三轮扩展探针和另一次归档清单复跑得到一致结果。

| 命令操作 | 节点观测 |
| --- | --- |
| `pwrite` 写入相同字节 | `ctime` 改变，内容摘要相同。 |
| 共享映射写入相同字节，分别使用和省略 `msync` | 两者 `ctime` 均改变，内容摘要均相同。 |
| 共享映射写入不同字节 | `ctime` 与内容摘要均改变。 |
| 删除后以相同字节重建 | `ctime` 改变，扩展探针三轮均复用 inode，内容摘要相同。 |
| 仅打开、仅建立可写共享映射、仅同步可写共享映射、未访问 | 四组的 `ctime` 与内容摘要均保持相同。 |

复现使用[探针源码](fixtures/p0-projection-write-probe.c)和[清单](fixtures/p0-projection-write-probe.yaml)。在 Linux 使用 `gcc -std=c11 -Wall -Wextra -Werror -O2 -static p0-projection-write-probe.c -o write-probe`，将二进制以 `0755` 放到 Alpine 镜像的 `/usr/local/bin/write-probe`。实验以 `alpine:3@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc` 为基础镜像。将镜像以清单指定的标签导入目标节点 containerd 的 `k8s.io` namespace，再创建清单资源。等待 Pod Ready，取得其 UID。分别在运行以下命令前后，从受信任节点进入 `/var/lib/kubelet/pods/<UID>/volumes/kubernetes.io~empty-dir/projection`，对每个文件运行 `stat -c 'device=%d;inode=%i;ctime=%z'` 和 `sha256sum`。记录后清理专用探针命名空间。

```sh
kubectl --context docker-desktop -n seamfold-p0-write-probe-20261211 \
  exec projection-write-evidence -- sh -ec 'cd /workspace; exec /usr/local/bin/write-probe'
```

探针命名空间和 Pod 已清理。该结果验证了指定卷类型与运行时配置在合成样本中的可观测性。真实执行还须从主管确认单一写者、卷身份和受管进程清理，验证时钟间隔、目录操作和异常路径。DSH 请求链、OSS 发布和进程清理未在此探针中执行。

## OSS 准入门与本地存储回归

候选 live test 在创建任何对象前调用 ali-oss `GetBucketVersioning`，未启用状态才继续。仅有 versioning 未启用的响应可通过；Enabled、Suspended、未知或不可解析的结果均失败关闭。测试账号须获批 `GetBucketVersioning` 和专用测试前缀所需的最小权限，不应提供 delete 或 bucket 配置修改权限。离线门禁随 `npm --prefix providers/oss-fs test` 运行。当前授权范围为 `libro/dsh/`。新源身份的受限会话通过桶预检。首轮六项存储探针通过，后续扩展至七项并全数通过。

## OSS 候选存储实现进度

已实现 `OssWorkspaceStore` 和 `AliOssWorkspaceObjects`。本地 `npm --prefix providers/oss-fs test` 覆盖重建、同字节重写、条件写入竞争、旧世代拒绝、应答核对、待核对状态和损坏检测，并覆盖投影读取的大小限制和旧修订拒绝，共 11 项存储契约通过，另有 7 项主管契约通过。测试端使用内存传输和受控 SDK 替身。真实 OSS 的 `test:oss` 包含不可覆盖的条件创建、两个写者竞争同一逻辑版本、按位置竞争追加、同字节重写与应答丢失核对、未决预留和持久执行占用。六项探针通过 SDK 替身复跑。替身返回与 SDK 一致的 `Buffer`，避免把字节类型差异误报为内容不一致。真实 OSS 运行配置仍待确认。未决预留已进入 OSS 提交记录。本地用例证明服务重建后仍拒绝写入与接替，受信任的取消操作完成后才能继续。实际 OSS 主服务与执行主管装配待验证。

存储回归用例先在一个已确认修订开始读取投影，再由独立写者重写相同字节。投影仍包含原修订的文件与版本，启动前复核拒绝该凭据。用例确认未修改路径的版本保持不变，并拒绝其他工作区凭据、旧世代及未决预留。超出 32 MiB 的投影在下载任何内容对象前被拒绝。以上证据覆盖候选存储契约。将投影装配到实际 Pod 并提交命令效果仍待验证。

`TASK-011` 的变更计算接收受信任节点观察，逐项验证初始清单匹配 OSS。测试将同字节重写、创建、删除与未修改对照生成的效果交给实际候选存储。新版本拒绝旧写入，未改路径保留版本。异常用例拒绝错误初始内容、重复或越界路径、设备变化和时钟回退。存储测试覆盖的是观察到发布的本地接口，主管仍须把真实 Pod 采集和退出证据接入。

`TASK-012` 以独立存储实例竞争同一日志位置，确认仅一个主管占用成功，重建后仍拒绝另一次执行或世代变更。合成驱动证明种子不匹配或提交已变更会在执行前拒绝。确认进程清理后才采集并发布，非零退出和取消也验证可确认的文件效果。只读违规、无法确认清理或未决发布会保留占用。另测日志容量临界处预留释放空间。锁定 Linux Node `v24.22.3` 上复跑 18 项本地契约及严格 TypeScript 检查，均通过。该轮使用合成驱动。[真实 Pod 对照](#真实-gvisor-pod-与主管联调)另行验证退出和受信任采集。

本地 DSH `ctx.fs` 候选也已装配并通过两个测试文件、10 项测试。原生工具用例将 DSH `read`、`write`、`edit` 和观察策略接到候选存储。覆盖首次写、读取、外部更新后旧 `edit` 拒绝、重新观察后的成功编辑，以及执行绑定失效时禁止发布。用例使用内存 OSS 传输，未在 gVisor 内由候选 `bash` 写入。[复现命令](../../../providers/oss-fs/README.md#dsh-contract-tests)。

## 真实 gVisor Pod 与主管联调

`TASK-013` 在 `docker-desktop` 使用 `gvisor`、containerd `v2.3.1` 和隔离命名空间。每次调用创建独立 Pod，由部署者通过节点访问读取本次投影，命令容器只读控制卷。核对 Pod UID、`runsc` 状态、命令镜像和容器内有效挂载后，主管才放行命令。命令容器退出后由 keeper 保留投影卷。退出证据来自 CRI 的 `CONTAINER_EXITED`、containerd 的命令任务缺失及 `runsc state` 的容器状态文件缺失。正对照同时确认 keeper 任务仍处于 `RUNNING`。

| 固定命令 | 实际结果 |
| --- | --- |
| 可写 Pod 修改文件、启动输出确认标记的后台子进程，主进程返回 `7` | 清理门禁通过后采集同一卷，主管完成候选存储发布。调用返回 `7`，读取立即得到新字节、新版本。 |
| 只读 Pod 读取已发布文件后尝试覆盖 | 读取成功，覆盖被挂载阻断。主管通过检查并保留原版本。 |
| 命令写入后阻塞，收到调用取消 | 主管使用独立清理信号停止命令容器，确认退出后发布可见写入，返回取消并释放执行占用。 |
| 命令创建符号链接并写入候选新内容 | 节点采集拒绝符号链接。存储保留上一版，执行占用保留供核对。实验命名空间随后按归属清理。 |

[主管夹具](fixtures/p0-gvisor-supervisor.live.mjs)和[节点采集器](fixtures/p0-volume-observer_linux.go)覆盖 Docker Desktop 的本地部署者路径。执行时须提前导入 `docker.io/library/alpine:3` 到目标节点的 `k8s.io` 镜像空间。本次镜像配置 ID 为 `sha256:444018b91268b305464e953ed17c2a36d0ef10f23f4a621e1f12a922272a73cd`。复现时在仓库根目录通过 PowerShell 构建 Linux 节点采集器。试验用 Go `1.27.3` 构建，Windows Node `24.22.1` 运行。下例使用 Docker Desktop 节点能读到的 D 盘路径。

```powershell
$fixture = 'docs/specs/001-shared-execution-world/fixtures'
$buildDir = 'D:\seamfold-p0-driver-20261211'
New-Item -ItemType Directory -Force $buildDir | Out-Null
$env:GOOS = 'linux'
$env:GOARCH = 'amd64'
$env:CGO_ENABLED = '0'
go build -trimpath -buildvcs=false -o "$buildDir\observer" "$fixture/p0-volume-observer_linux.go"
node "$fixture/p0-gvisor-supervisor.live.mjs" "$buildDir\observer"
```

四个对照使用内存 OSS 传输、固定命令和本机节点访问。2026-12-12 新增运行中标记观察后，原有非零退出、只读拒绝、取消及无效投影用例均复跑通过。独立命名空间的测试资源及节点上的临时采集器已清理。同一节点驱动已用于 [DSH 原生工具联调](#原生-dsh-与真实-gvisor-联调)和[候选 B SSH 传输中断对照](#候选-b-ssh-传输中断对照)。持久 OSS、目标环境实际出站和集群部署凭据仍需单独验证。

## 候选 A 原生 DSH 调用链

`TASK-014` 在锁定 DSH checkout 装配 `DshOssFileSystem`、观察策略、候选 `ctx.sandbox` 和 `ctx.subprocess`，再加载上游 `bash-sandbox` 与原生工具。测试使用同一 DSH 会话、候选执行主管、合成驱动和内存 OSS 传输。

| 检查 | 结果 |
| --- | --- |
| 原生 `write` 或 `edit` 后立即 Bash 读取，Bash 创建后立即原生 `read` | 同一工作区和执行世代内通过。测试驱动收到 `/bin/bash -c`、预绑定 cwd 与策略，执行期间可以读到主管确立的占用。 |
| 原生 `read → bash → edit` | Bash 更新发布后，保留旧观察的 `edit` 返回 `FS_STALE_VERSION`，工作区保留更新。 |
| 工作目录恢复的 `processPath` 拒绝和工具 schema | 撤销绑定后返回 `FS_PERMISSION_DENIED`，未到达 `spawn`。原生工具快照与锁定快照一致。 |
| Provider 调用消费和生命周期 | 拒绝缺失、跨装配、重复、旧世代和越界路径。同步句柄通过 stdin、独立 stdout/stderr、退出状态、取消和清理等待对照。运行环境仅收到通过清洗的显式变量。 |

[DSH 契约复现命令](../../../providers/oss-fs/README.md#dsh-contract-tests)运行 13 项测试，其中新增 3 项配对 Provider 用例。生产源码按上游 TypeScript 项目引用检查通过。这组 DSH 契约测试使用合成驱动执行预定义效果；下方另有同一原生工具链在真实 gVisor 上的集成记录。两组均使用内存 OSS 传输。

## 原生 DSH 与真实 gVisor 联调

**结果：** 候选 A 对应的六项原生调用验收均已在真实 gVisor 上通过合成存储驱动。此结果不是持久 OSS 验收、候选 B 验收或 P0 完成批准。

在锁定 DSH checkout 从原生工具注册表调用 `read`、`write`、`edit` 和 `bash`。候选 A 使用配对 Provider、执行主管和真实 Docker Desktop gVisor Pod。原生工具与节点驱动通过主管交接工作区投影，存储端采用内存 OSS 传输。锁定 DSH `0.2.3-alpha.4`，Node `v24.22.3` / pnpm `11.28.5`。

- 同一会话覆盖 AC-001 至 AC-006 对应的动作，包括新子目录的 Bash cwd 映射。`read`/`edit`/`write` 与真实 Bash 共享内容，旧观察返回 `FS_STALE_VERSION`。绑定失效时命令未进入 `spawn`。原生工具 schema 与锁定快照一致。
- 切换同一会话到 `read-only` 后，真实 Bash 仍能读回文本，覆盖被只读挂载拒绝，原版本保持一致。切回 `workspace-write` 后，子目录调用显示正确 `$PWD` 并读到子目录文件。准备投影时对 `fsGroup` 导致的种子目录 setgid 继承做权限规范化。
- 主管核对一共分配的 7 个 Pod，与每次已批准的原生命令对应。驱动校验固定镜像、实际挂载、命令容器的 CRI 终止及任务已移除后才读取投影。Bash 变量和命令替换保持原义，退出后的 CRI 日志按 stdout/stderr 分流。所有资源在试验后清理。

复现先按[节点采集器步骤](#真实-gvisor-pod-与主管联调)构建 Linux `observer`。使用[Bash 探针镜像定义](fixtures/Dockerfile.p0-bash)构建 `seamfold-p0-bash-probe:20261211`，Pod CRI 报告的镜像配置 ID 为 `sha256:87b525b5dc81d946c9c098e6ebab87aa7a1680906a584c5a84e3d591ec37273f`。在目标节点重建、导入并通过原生集成测试复核。本地构建后用 `docker save` 导出，由部署者导入节点的 containerd `k8s.io` 镜像空间。重建镜像后须复核摘要并显式设置 `SEAMFOLD_P0_BASH_IMAGE_ID`。

先在 Windows PowerShell 设置并将 Bash 镜像导入 Kubernetes 节点：

```powershell
$fixture = 'D:\work\seamfold\docs\specs\001-shared-execution-world\fixtures'
$tag = 'seamfold-p0-bash-probe:20261211'
docker --context desktop-linux build --pull=false -f "$fixture\Dockerfile.p0-bash" -t $tag "$fixture"
docker --context desktop-linux image save -o 'D:\seamfold-p0-driver-20261211\bash.tar' $tag
wsl.exe -d docker-desktop -u root -- sh -lc 'k=$(pidof kubelet); nsenter -t "$k" -m -p -u -i -n -r -w -- ctr -n k8s.io images import --platform linux/amd64 - < /mnt/host/d/seamfold-p0-driver-20261211/bash.tar'
```

镜像配置摘要应与夹具的默认值相同；变更摘要前须复核新建镜像内容。随后从已准备的锁定 DSH checkout 根目录运行以下命令。`SEAMFOLD_REPO` 指向 Seamfold 的检出目录。WSL Ubuntu 通过 Windows `kubectl.exe` 和 `wsl.exe` 访问本地目标集群。

```bash
fixture=packages/fs/tool-fs/tests/seamfold-oss-fs
source="$SEAMFOLD_REPO/docs/specs/001-shared-execution-world/fixtures"
mkdir -p "$fixture/src" "$fixture/tests"
cp "$SEAMFOLD_REPO"/providers/oss-fs/src/*.ts "$fixture/src/"
cp "$SEAMFOLD_REPO"/providers/oss-fs/tests/memory-objects.ts "$fixture/tests/"
cp "$source"/{p0-gvisor-driver.mjs,p0-native-gvisor.integration.spec.ts,p0-native-live-oss.mjs,p0-native-evidence.mjs,seamfold-p0-tool-schemas.json} "$fixture/tests/"
SEAMFOLD_P0_OBSERVER_WIN='D:/seamfold-p0-driver-20261211/observer' \
SEAMFOLD_P0_BASH_IMAGE_ID='sha256:87b525b5dc81d946c9c098e6ebab87aa7a1680906a584c5a84e3d591ec37273f' \
  pnpm exec vitest run --maxWorkers=1 "$fixture/tests/p0-native-gvisor.integration.spec.ts"
```

候选 A 的此项结果来自本地合成存储与真实 gVisor 组合。候选 B 的 SSH helper 对照见下节。完整验收需要两套候选的真实非生产 OSS 证据、部署边界和获批的生产装配。

## 候选 B DSH SSH helper 注入验证

锁定 DSH `0.2.3-alpha.4` helper 原先在内部固定装配本地 sandbox/subprocess。仓库新增最小 helper 服务工厂注入补丁，可选择自定义本地 `Context` 服务装配；默认 `runSshHelper(transport)` 仍绑定原工厂。补丁不改 helper RPC schema 或模型工具。补丁 `--dry-run` 已针对未修改的 `D:\\work\\deepseek-harness` 源文件通过；未改动该 DSH checkout。

隔离 Linux DSH 源码副本应用补丁后，候选 B 集成测试真实执行上游 `SshSandboxProvider`、`SshSubprocessRuntime` 与 helper。`SshRpcPeer` 管理握手和 RPC；实际 Unix socket stream 通过上游一次性 capability 验证。注入 helper factory 中装配候选配对 Provider 与合成运行驱动。同一原生 DSH 会话依次通过 OSS `read`、远程 Bash 读取和修改、旧观察 `edit` 返回 `FS_STALE_VERSION`、Bash 创建并由 `read` 读回。锁定 checkout 上 SSH helper/subprocess/sandbox 回归 9 个文件、83 个测试通过，helper 注入集成另 1 个测试通过；SSH 包 TypeScript project-reference 构建通过。

此结果超出进程内 RPC 对照：本地临时 OpenSSH 客户端真实连接独立 `sshd`，启动锁定 DSH SSH helper；helper 经注入工厂使用候选的 sandbox/subprocess，实际在 Docker Desktop gVisor 命令 Pod 执行。临时 `sshd` 限定 loopback，采用独立 host/client key 和可信 host key，不安装/启用系统 SSH 服务，退出前恢复原 SSH 配置及 known-hosts 文件。对象存储仍由同一 WSL 测试进程内随机 bearer token 保护的 HTTP 合成服务提供，**不是 Alibaba OSS**。测试覆盖 SSH 身份/版本握手、RPC、Unix socket capability stream、原生 DSH `read`、`write`、`edit` 与 `bash`、`FS_STALE_VERSION` 及 Bash 新建文件回读。测试后删除命名空间、临时用户 key/config、节点 observer 和临时 sshd。它证明候选 B 的隔离开发链路，仍不证明生产 SSH 身份管理、跨节点部署或真实 OSS。夹具见 [`p0-sshd-native.integration.spec.ts`](fixtures/p0-sshd-native.integration.spec.ts)、[`p0-ssh-live-helper.ts`](fixtures/p0-ssh-live-helper.ts) 及 [`p0-ssh-workspace-objects.mjs`](fixtures/p0-ssh-workspace-objects.mjs)；helper 注入补丁见 [`p0-dsh-ssh-helper-services.patch`](fixtures/p0-dsh-ssh-helper-services.patch)。在锁定 DSH 的**隔离副本**根目录准备依赖源，应用补丁并按以下命令复跑；不要修改原始 DSH checkout：

```bash
mkdir -p providers/oss-fs/src providers/oss-fs/tests packages/ssh/ssh/tests/seamfold-p0
cp "$SEAMFOLD_REPO"/providers/oss-fs/src/*.ts providers/oss-fs/src/
cp "$SEAMFOLD_REPO"/providers/oss-fs/tests/memory-objects.ts providers/oss-fs/tests/
cp "$SEAMFOLD_REPO"/docs/specs/001-shared-execution-world/fixtures/p0-dsh-ssh-helper-services.integration.spec.ts \
  packages/ssh/ssh/tests/seamfold-p0/
sed -i 's#../../../../providers/oss-fs#../../../../../providers/oss-fs#g' \
  packages/ssh/ssh/tests/seamfold-p0/p0-dsh-ssh-helper-services.integration.spec.ts
patch --dry-run -p1 < "$SEAMFOLD_REPO/docs/specs/001-shared-execution-world/fixtures/p0-dsh-ssh-helper-services.patch"
patch -p1 < "$SEAMFOLD_REPO/docs/specs/001-shared-execution-world/fixtures/p0-dsh-ssh-helper-services.patch"
pnpm exec tsc -b packages/ssh/ssh/tsconfig.json --pretty false
pnpm exec vitest run --maxWorkers=2 \
  packages/ssh/ssh/tests/helper-runtime.spec.ts \
  packages/ssh/ssh/tests/helper-boundaries.spec.ts \
  packages/ssh/ssh/tests/stream-security.spec.ts \
  packages/ssh/subprocess-ssh/tests packages/ssh/sandbox-ssh/tests \
  packages/ssh/ssh/tests/seamfold-p0/p0-dsh-ssh-helper-services.integration.spec.ts
```

## 候选 B loopback OpenSSH 与真实 gVisor 联调

- 已使用用户态解包的临时 `openssh-server`，未执行系统级安装或启用服务。`sshd` 仅绑定 loopback 动态端口，使用独立 host/client Ed25519 key 和密钥校验 host key。用独立 mount namespace 临时挂载 OpenSSH session 二进制和 privilege-separation 所需账号/运行目录，不改系统 `/etc/passwd`、`/etc/group` 或 `/run/sshd`。
- `SshConnection` 经真实 OpenSSH 启动锁定 DSH 的 node-script helper。helper 装配候选配对 Provider 与主管，然后通过既有 RPC 和已认证 Unix socket stream 将原生 DSH subprocess 请求路由到真实 gVisor Pod。
- 同一 DSH 会话验证 `write → Bash read`、`Bash update → stale edit`、成功 `edit → Bash read`、`Bash create → read`。旧观察的 `edit` 返回 `FS_STALE_VERSION`，已确认内容未丢失。命令退出和投影发布均由主管处理。完整工具 schema 与锁定快照一致。撤销绑定后，原生 Bash 返回 `FS_PERMISSION_DENIED`，`spawn` 调用和 helper 执行记录均未增加，标记文件未生成。
- 临时对象服务仅在 WSL loopback 提供随机 bearer-token HTTP API，支持本轮日志所需的条件追加；命令 Pod 使用默认拒绝 NetworkPolicy，不持有 token 或云凭据。对象存储不是 Alibaba OSS。本轮通过 OpenSSH、helper、原生 DSH、真实 gVisor 执行和临时提交服务端到端对照。另在同一原生 DSH helper 会话切换 `workspace-write → read-only`：覆盖被实际只读 volume mount 拒绝，存储版本与切换前相同。helper trace 确认每次 sandbox RPC 收到的 mode/世代。此结果仍不能替代 `TASK-004`/`TASK-010` 的非生产 OSS 正式验收。

### loopback OpenSSH / gVisor 复现

先按[候选 A 原生工具复现步骤](#原生-dsh-与真实-gvisor-联调)准备锁定 DSH checkout、Node、Bash image 和 observer，再解包隔离的 OpenSSH server（不执行 dpkg install，不注册系统 service）：

**复现步骤补充（锁定 Node `v24.22.3`）：**

```bash
packages=$(mktemp -d "$HOME/p0-openssh-packages.XXXXXX")
cd "$packages"
apt-get download openssh-server libwrap0
for package in ./*.deb; do dpkg-deb -x "$package" extracted; done
export SEAMFOLD_P0_SSHD="$packages/extracted/usr/sbin/sshd"
export SEAMFOLD_P0_SSHD_ROOT="$packages/extracted"
export SEAMFOLD_P0_SSHD_LIBRARY="$packages/extracted/usr/lib/x86_64-linux-gnu"
export SEAMFOLD_P0_NODE="$NODE_BINARY_24_22_3"
export SEAMFOLD_P0_TSX_LOADER="$(cd "$DSH_REPO" && "$NODE_BINARY_24_22_3" -p "require.resolve('tsx/esm')")"
export SEAMFOLD_P0_OBSERVER_WIN='D:/seamfold-p0-driver-20261211/observer'
export SEAMFOLD_P0_BASH_IMAGE_ID='sha256:87b525b5dc81d946c9c098e6ebab87aa7a1680906a584c5a84e3d591ec37273f'
export SEAMFOLD_REPO='/mnt/d/work/seamfold'
# Run from the isolated, patched DSH checkout root.
fixture=packages/ssh/ssh/tests/seamfold-p0
source="$SEAMFOLD_REPO/docs/specs/001-shared-execution-world/fixtures"
mkdir -p "$fixture/oss-fs/src"
cp "$SEAMFOLD_REPO"/providers/oss-fs/src/*.ts "$fixture/oss-fs/src/"
cp "$source"/{p0-sshd-native.integration.spec.ts,p0-ssh-live-helper.ts,p0-ssh-workspace-objects.mjs,p0-gvisor-driver.mjs,p0-native-live-oss.mjs,p0-native-evidence.mjs,seamfold-p0-tool-schemas.json} "$fixture/"
# Apply once to a fresh isolated checkout.
patch -p1 < "$source/p0-dsh-ssh-helper-services.patch"
pnpm exec tsc -b packages/ssh/ssh/tsconfig.json --pretty false
pnpm exec vitest run --maxWorkers=1 packages/ssh/ssh/tests/seamfold-p0/p0-sshd-native.integration.spec.ts
```

测试会创建独立 SSH key/config，只绑定动态 loopback 端口，身份文件和 OpenSSH privilege-separation 挂载均临时化；不接入外部 SSH host alias、agent 或生产密钥。测试临时修改本机 `~/.ssh/config` 与 `known_hosts`：保留原内容及权限，注入只指向临时 loopback host 的独立 key/host key，测试退出后恢复原文件。若 runner 退出不确定，核对测试输出中的清理状态、OpenSSH 进程和 Docker Desktop Kubernetes namespace 后再继续。

## 2026-12-12 原生探针增补证据

在 Docker Desktop 的 `RuntimeClass/gvisor` 分别复跑两套原生夹具，沿用锁定的 DSH 和合成对象存储。候选 A 记录 16 次工具调用、8 次执行，候选 B 记录 13 次工具调用、6 次执行。两套记录各含 5 个文件版本检查点，完整工具 schema 摘要一致，为 `21d62f2000b8721bd247e6c433d929ac70d38a6d0ccb69e9cb0c546ae145ef83`。

候选 B 的 stale edit 保留待替换文本，并由原生 `read` 建立旧观察。两套夹具均记录 `FS_STALE_VERSION`，确认 Bash 发布的新版本保留。失效绑定对照各有一次正常运行和零次拒绝后启动，拒绝返回 `FS_PERMISSION_DENIED` 并保留已提交的工作目录。此前失败及超时运行的遗留命名空间和节点观察器均已核对清理。

## 候选 B SSH 传输中断对照

2026-12-12 按[中断对照设计](design.md#ssh-传输中断对照)复跑回环 OpenSSH 原生夹具。测试确认 gVisor 命令已写入合成标记且持有执行占用后，中断本次测试的 OpenSSH 客户端。`SubprocessHandle.done`、客户端 `waitForExit` 和原生 Bash 分别报告失败。客户端的结果为未知，清理为未确认。

helper 在客户端断开后通过同一 Pod UID 的 CRI 终止、containerd 任务移除和 `runsc` 状态消失确认命令停止。按相同执行 ID 校验节点确认、Pod 删除及占用释放。工作区仅发布一次已确认的合成写入，客户端 `spawn` 和 helper 实际执行均只发生一次。该次 Vitest 通过，记录 14 次原生工具调用和 7 次实际执行，日志含 `disconnect` 证据对象。已核对临时测试命名空间清理。本次使用回环合成对象后端。真实 OSS 和目标部署身份仍按各自门禁验收。

## 工作目录恢复的调用策略

锁定的 DSH Bash 工具先取得本次调用的 sandbox policy，再调用 `workingDirectory.ensure`。在撤销绑定的探针中，`processPath` 返回 `FS_PERMISSION_DENIED`，会话保留原先的子目录。恢复绑定后直接再次调用 `bash`，目录恢复逻辑可选回根目录，但该次调用携带的策略仍以消失的子目录为根。在候选 B 的原生回环集成里，配对 Provider 以 `SANDBOX_UNAVAILABLE` 拒绝这种不一致。生产装配评审须明确这一恢复行为；沿用 [ADR-P0-002 的失败关闭约束](../../adr/ADR-P0-002-sandbox-execution-boundary.md)。

正向对照从正常工作目录执行同一标记命令，凭实际分配或 helper 执行记录与可读的标记文件证明探针有效。随后移除标记、切换到即将失效的子目录，再独立触发拒绝用例。

本机 Kubernetes 连续分配和清理执行 Pod 曾使候选 A 达到 150 秒的整套上限，也曾触及 35 秒的单次 Bash 上限。原生 Bash 的本地测试上限为每次 90 秒。加入逐 Pod 出站检查后，候选 A 的 Vitest 整套上限为 15 分钟，候选 B 为 10 分钟，沿用原有进程清理时限。夹具超时后须核对该次运行的命名空间、节点观察器和 SSH 临时资源。

## 原生端到端 OSS 验收入口

沿用已批准候选及合成联调的锁定 DSH、gVisor 和 OpenSSH 夹具。获批的非生产 OSS 需先完成 [存储 API 实验](../../../providers/oss-fs/README.md#verification)。原生夹具仅在 `SEAMFOLD_P0_LIVE_OSS=1` 时连接真实 OSS，且在分配执行环境前校验配置及桶的版本控制状态。A 直接使用锁定的 `ali-oss` 适配器。B 的测试 runner 持有 SDK 和云凭证，SSH helper 仅持有独立回环对象桥的临时 token，桥只接受本次 B 工作区前缀下的对象请求。命令 Pod 无云凭证。两个候选分别输出独占运行前缀，供独立获批的清理身份处理。

按上面的 A/B 复现步骤准备夹具。按 [Provider README](../../../providers/oss-fs/README.md#verification) 将锁定 SDK 安装到 Seamfold checkout，将非生产配置注入 **运行 Vitest 的 WSL 进程环境**。从锁定 DSH 隔离副本根目录运行：

```bash
SEAMFOLD_P0_LIVE_OSS=1 pnpm exec vitest run --maxWorkers=1 \
  packages/fs/tool-fs/tests/seamfold-oss-fs/tests/p0-native-gvisor.integration.spec.ts \
  packages/ssh/ssh/tests/seamfold-p0/p0-sshd-native.integration.spec.ts
```

保留两条 `P0 native evidence:` JSON 记录及 Vitest 退出状态。记录包含候选、实际存储后端、工作区前缀、会话、镜像和 schema 摘要、工具调用 ID、UTC 时间、错误码、进程退出码、文件版本与摘要，以及路径恢复对照。B 另附断连的客户端结果、清理确认和重放结果。记录只包含固定探针的证据字段。验收归档还须关联本轮 DSH 构建及 profile、实际 Provider 选路和独立的清理回执。

存储探针与两个原生候选共用 SDK 请求记录。保留 `P0 OSS request:` JSON 行，按候选和本次运行前缀关联 `P0 native evidence:`。记录使用对象键 SHA-256、请求序号、追加位置、结果和可用的 OSS 请求 ID。SDK 返回成功仍须结合存储断言和日志回读才能确认提交已发布。测试凭证、原始请求头和对象内容不进入这些记录。

2026-12-12 的 SDK 替身复核了请求脱敏及前缀检查。真实 OSS 数据面随后完成存储和两套原生工具验证。目标部署身份和回退仍需核验。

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

## 2026-12-12 实际 STS 预检

对已授权的 `brodata/dsh/` 申请短期会话时，阿里云 STS 实际返回 `HTTP 403 / NoPermission`，错误说明调用方未获授权。第二次诊断请求 ID 为 `01A267DB-F71F-5EB7-ACFE-84E32402B9FB`。检查源 RAM 身份的 `sts:AssumeRole` 授权及目标角色的信任策略，或提供已签发且权限范围等价的短期凭证。STS 未签发会话，OSS 版本控制预检和对象操作均未执行，无本次运行的 OSS 对象需要清理。

用户随后将验收目标改为 `libro/dsh/`。针对新桶的 `AssumeRole` 仍返回 `HTTP 403 / NoPermission`，请求 ID 为 `01A267E0-BFEA-5782-8096-33BE2BC26FFF`。对 `libro` 的独立只读 `GetBucketVersioning` 返回 200，确认从未启用版本控制，请求 ID 为 `6B1CA4083490953835C6C048`。该调用使用源身份读取桶元数据，未执行任何对象操作。

## 2026-12-12 真实 OSS 存储验收

新源身份通过 `AssumeRole` 取得短期会话。探针会话只允许读取 `libro` 的版本控制状态和读写 `dsh/` 下的测试对象。确认桶从未启用版本控制后，`test:oss` 使用 `dsh/p0-storage-01fff622-b6df-446c-965b-8eef4c4d0e41/` 执行。六项测试通过，覆盖不可覆盖的创建、同位置追加竞争、应答丢失后读回确认与同字节版本推进、同版本并发替换、未决预留恢复和跨客户端的执行占用。

测试结束后以独立清理会话按该运行前缀删除 14 个对象。复查 0 个对象，OSS 请求 ID 为 `6B1CB73D501FBA3336626E56`。清理会话仅授权这一运行的前缀。

增补运行 `dsh/p0-storage-57611794-7262-4c80-bca8-6b14212d9a4c/` 共 **7 项通过、124 次 OSS 请求**，桶预检请求 ID 为 `6B1CBA2CC1D22431390E3F79`。新用例让 OSS 实际接受 `claim-execution`，在客户端模拟应答丢失及确认读不可用。原主管返回 `WorkspaceCommitUnknown`，未创建执行驱动。独立客户端读到相同执行 ID 和世代，并拒绝启动另一执行或推进世代。确认合成用例从未分配运行资源后，才按该执行 ID 释放占用。已清理 15 个对象，复查为 0，OSS 请求 ID 为 `6B1CBA3D2133903935B0AB35`。本用例证明 OSS 层护栏，目标节点失联后的运行状态仍须在 `TASK-018` 验证。

## 2026-12-12 真实 OSS 原生联调及清理回执

使用锁定 DSH `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`、Linux Node `v24.22.3`、gVisor `runsc` 和固定 Bash 镜像摘要。两套原生联调均运行两轮，第二轮增加旧版本拒绝后原生 `read` 的精确文本断言。第二轮 A 完成 17 次调用与 8 次实际执行，B 完成 15 次调用与 7 次实际执行。锁定 schema 摘要均为 `21d62f2000b8721bd247e6c433d929ac70d38a6d0ccb69e9cb0c546ae145ef83`。B 的断连探针验证客户端结果未知，helper 独立确认清理并只发布一次写入，无重放。执行命名空间及合成网络探针命名空间已核对删除。

| 运行前缀 | 脱敏 OSS 证据 | 清理及归零请求 ID |
| --- | --- | --- |
| `dsh/p0-a-79f0b445-3de1-4884-9c26-b696fe5e67c0/` | 175 次请求，桶预检 `6B1CB70203090B3639B037C3` | 删除 7 个，`6B1CB7AEBFFD443434BF50F9` |
| `dsh/p0-b-81279046-956b-4576-912c-7fc1337d017c/` | 183 次请求，桶预检 `6B1CB76B0857DE3837BA5AA4` | 删除 8 个，`6B1CB7D66E92FC3239F771B7` |
| `dsh/p0-a-a9a4b161-8f1e-4815-b5d7-4d40885983c1/` | 179 次请求，桶预检 `6B1CB7E4A9C2FB373499D7AC` | 删除 7 个，`6B1CB87ACBC3093437F6FE74` |
| `dsh/p0-b-7d5db08f-f848-4f5b-803f-b04421222455/` | 187 次请求，桶预检 `6B1CB84AA4A7D436388B4461` | 删除 8 个，`6B1CB8C2CBC30939360D1676` |

## 候选 A 原生 Bash 取消实测

增补运行 `dsh/p0-a-41766e62-e926-4817-bbdf-653eaa9ce333/` 在同一 DSH 会话通过完整候选 A 验收和前台取消对照。`gvisor-17` 启动命令，真实 gVisor Pod 写入合成文件并输出运行标记后，夹具取消原生工具的调用信号。工具返回 DSH 的 `ABORTED`；执行主管确认命令范围停止，采集并发布已确认写入，随后释放执行占用。`gvisor-18` 原生 `read` 读回准确内容，文件版本为 `fa7e7421-31ca-445a-af23-6b61c206e11b`。`gvisor-19` 的失效路径仍返回 `FS_PERMISSION_DENIED`，未分配命令 Pod。共 9 次实际执行，原生工具 schema 摘要保持不变。

本次桶预检请求 ID 为 `6B1CBACC57BF4734357791F5`。执行与网络探针命名空间已核对清理。独立清理会话删除 8 个对象，复查为 0，OSS 请求 ID 为 `6B1CBB4E349095303646929F`。此结果覆盖候选 A 的本地真实 gVisor 和 OSS，目标部署仍需复跑取消及失联恢复。

## 设计复核与后续门禁

[部署开工技术审核](production-review.md)记录了候选 A 选型、架构批准和 AI 安全设计自审。部署设计已对 `R-01` 至 `R-06` 补充处置及 `DEP-001` 至 `DEP-005` 验收条件；目标环境执行尚未完成。候选验收不能替代生产门禁。

- 需求和 seam。候选测试覆盖六项原生验收，两个存储访问路径以同一 OSS 提交日志为准。生产组合仍须以自身发行镜像及配置复跑。
- 凭证和隔离。写入会话限定 `libro/dsh/*`，每次运行客户端限定独占子前缀。清理会话限定各自运行前缀，无对象需要继续清理。目标部署身份、节点权限和实际出站尚未验证。
- 失败与恢复。位置竞争、结果未知、断连、清理和无重放已在候选环境观测。[启动结果未知与执行占用恢复](production-design.md#启动结果未知与执行占用恢复) 定义生产组合待验证的 Pod 创建、放行和清理边界；尚未实施或通过。
- 发布影响。当前交付候选证据、探针和设计草案。P0 不涉及 SaaS API、数据库或迁移。

两份 ADR、[部署设计](production-design.md) 与内部部署接口的架构批准及 AI 安全设计自审结论已记录在[部署开工技术审核](production-review.md)。按[实施任务](production-design.md#实施任务草案)交付可部署组合后，仍须在目标环境完成 `DEP-001` 至 `DEP-005` 和 `/sdd-verify`。本报告仅证明候选通过，不代表目标部署或最终验收通过。
