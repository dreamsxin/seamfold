# P0 验证报告

- **状态：候选验证进行中，待完整 P0 验收。**
- **阶段：** `/sdd-verify` 尚未完成
- **范围：** [P0 PRD](prd.md) 的 `REQ-001` 至 `REQ-006`
- **报告日期：** 2026-12-11

## 结论

当前不能声称 P0 已完成。候选 A 的六项 DSH 原生工具动作已在真实 gVisor 上完成合成联调，工具 schema、Provider 选路、只读和子目录 cwd 均有证据。该轮存储采用内存 OSS 传输。候选 B 的 DSH helper factory 与原生 SSH provider 已有内存协议验收，OpenSSH 运行、远端 gVisor Pod 和真实 OSS 工作区仍未验收。因此 ADR-P0-001 和 ADR-P0-002 继续保持“提案，待证据验证与人工批准”，不得进入生产设计或合并。

## 验收矩阵

| 需求 | 验收条件 | 证据 | 结论 |
| --- | --- | --- | --- |
| `REQ-001` | `write` 后原生 `bash` 立即读到 A | 候选 A 的真实 gVisor Pod 在 Bash 读取初始内容，随后由 `read` 确认同一存储内容。后端为内存 OSS。 | 候选 A 合成存储通过；真实 OSS/B 待验收 |
| `REQ-002` | `edit` 后原生 `bash` 立即读到 B | 候选 A 的真实 gVisor Pod 在原生 `edit` 后读取更新内容。后端为内存 OSS。 | 候选 A 合成存储通过；真实 OSS/B 待验收 |
| `REQ-003` | `bash` 创建后原生 `read` 读到内容 | 候选 A 的真实 gVisor Pod 创建文件并由原生 `read` 立即读回。后端为内存 OSS。 | 候选 A 合成存储通过；真实 OSS/B 待验收 |
| `REQ-004` | 旧观察的 `edit` 返回 `FS_STALE_VERSION` 且保留 Bash 写入 | 候选 A 的真实 gVisor Pod 修改文件，持有旧观察的 `edit` 返回 `FS_STALE_VERSION` 且 Bash 更新保留。后端为内存 OSS。 | 候选 A 合成存储通过；真实 OSS/B 待验收 |
| `REQ-005` | 无法映射路径在 shell 启动前返回可区分错误 | 撤销候选 A 的实际工作区绑定后原生 Bash 返回 `FS_PERMISSION_DENIED`；shell `spawn` 和 gVisor Pod 均未启动。 | 候选 A 通过；真实 OSS/B 待验收 |
| `REQ-006` | 原生 schema 兼容、实际 Provider 路由同一工作区、无租户字段 | 锁定 DSH schema 快照一致；原生工具经配对 Provider 路由到同一候选 A 工作区，含 gVisor 实际镜像和容器身份。schema 无租户参数。 | 候选 A 合成存储通过；真实 OSS/B 待验收 |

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

### 配额、出站与默认 runner

在 `seamfold-p0-preflight-20261211` 中以 `restricted` Pod Security 运行两个 `gvisor` 探针 Pod。Pod 禁用服务账号令牌挂载，使用非 root UID、`RuntimeDefault` seccomp、只读根文件系统和空 capabilities。结果如下。

| 探针 | 观测结果 |
| --- | --- |
| Pod 配额 | `ResourceQuota` 为 `pods: 2`。两个 Pod 就绪后用 API 服务端 dry-run 创建第三个，返回 `Forbidden: exceeded quota: pods`（`requested: pods=1, used: pods=2, limited: pods=2`）。 |
| 出站正负对照 | 尚未设置策略时，客户端经 TCP 8080 收到 `seamfold-ok`。创建仅允许指定标签目标的出站策略后，新连接在第 4 次采样超时。给目标加上允许标签后，首次重试恢复响应。结论限于同命名空间两个 gVisor Pod 的这条路径，候选的真实出站仍须独立验证。 |
| Bubblewrap | `0.13.1`，按锁定 DSH 探针参数运行 `bwrap --ro-bind / / --dev /dev --unshare-pid --proc /proc --die-with-parent -- true`，因无法创建 namespace 退出 `1`。同一参数换成写标记命令后，标记未生成。 |
| Landlock | 由锁定 DSH 提交的 `native/system/packages/entry/src/main.c` 构建静态 launcher，`landlock-run --probe` 退出 `125`，报告 ABI 不支持或未启用。以 `--ro / --rw /dev/null --rw /tmp --rw /checks/workspace` 执行写标记命令也退出 `125`，标记未生成。 |

runner 探针镜像配置摘要为 `sha256:628ab07799fad8a19754480b33ac381be8c5530d480f9e4eb98db188b2c8520d`。两个失败探针和无 runner 时可写出标记的正对照使用同一 `emptyDir`。这些结果来自 runner 直接调用，DSH 原生 Bash 和 POSIX SSH helper 的失败分类仍待验证。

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

## OSS 候选存储实现进度

已实现 `OssWorkspaceStore` 和 `AliOssWorkspaceObjects`。本地 `npm --prefix providers/oss-fs test` 覆盖重建、同字节重写、条件写入竞争、旧世代拒绝、应答核对、待核对状态和损坏检测，并覆盖投影读取的大小限制和旧修订拒绝，共 11 项存储契约通过，另有 7 项主管契约通过。测试端使用内存传输和受控 SDK 替身。真实 OSS 的 `test:oss` 包含未决预留阻断、独立客户端取消、旧世代发布拒绝和两个客户端争用执行占用。脚本语法检查通过，运行所需的非生产 OSS 配置尚未确认。未决预留已进入 OSS 提交记录。本地用例证明服务重建后仍拒绝写入与接替，受信任的取消操作完成后才能继续。实际 OSS 主服务与执行主管装配待验证。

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

四个对照使用内存 OSS 传输、固定命令和本机节点访问。独立命名空间的测试资源及节点上的临时采集器已清理。同一节点驱动已用于 [DSH 原生工具联调](#原生-dsh-与真实-gvisor-联调)。POSIX SSH helper 仍待接入。持久 OSS、候选实际出站许可和集群部署凭据均需要在后续候选验收中单独验证。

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
cp "$source"/{p0-gvisor-driver.mjs,p0-native-gvisor.integration.spec.ts,seamfold-p0-tool-schemas.json} "$fixture/tests/"
SEAMFOLD_P0_OBSERVER_WIN='D:/seamfold-p0-driver-20261211/observer' \
SEAMFOLD_P0_BASH_IMAGE_ID='sha256:87b525b5dc81d946c9c098e6ebab87aa7a1680906a584c5a84e3d591ec37273f' \
  pnpm exec vitest run --maxWorkers=1 "$fixture/tests/p0-native-gvisor.integration.spec.ts"
```

已执行的验收范围限于候选 A 的本地合成部署。完整验收需要真实非生产 OSS、候选 B 的 SSH helper、部署边界和批准后的生产装配。

## 候选 B DSH SSH helper 注入验证

锁定 DSH `0.2.3-alpha.4` helper 原先在内部固定装配本地 sandbox/subprocess。仓库新增最小 helper 服务工厂注入补丁，可选择自定义本地 `Context` 服务装配；默认 `runSshHelper(transport)` 仍绑定原工厂。补丁不改 helper RPC schema 或模型工具。补丁 `--dry-run` 已针对未修改的 `D:\\work\\deepseek-harness` 源文件通过；未改动该 DSH checkout。

隔离 Linux DSH 源码副本应用补丁后，候选 B 集成测试真实执行上游 `SshSandboxProvider`、`SshSubprocessRuntime` 与 helper。`SshRpcPeer` 管理握手和 RPC；实际 Unix socket stream 通过上游一次性 capability 验证。注入 helper factory 中装配候选配对 Provider 与合成运行驱动。同一原生 DSH 会话依次通过 OSS `read`、远程 Bash 读取和修改、旧观察 `edit` 返回 `FS_STALE_VERSION`、Bash 创建并由 `read` 读回。锁定 checkout 上 SSH helper/subprocess/sandbox 回归 9 个文件、83 个测试通过，helper 注入集成另 1 个测试通过；SSH 包 TypeScript project-reference 构建通过。

此结果只验证 POSIX SSH RPC/helper seam 与一个注入 factory 的候选合成工作区。测试进程内存对照之外，已增加一次 loopback OpenSSH → helper → 真实 gVisor 命令 Pod 的隔离测试；对象存储仍是本机临时 HTTP 合成服务，不是真实 OSS。OpenSSH 使用临时 host/client key、临时 `sshd_config` 和 namespace-local privilege-separation 文件，测试结束后清理。该轮证明了认证、helper 版本握手、Unix socket capability 流、原生 DSH `read`/`bash`/`edit`、旧版本拒绝和 Bash 创建后的 `read`。仍未证明跨节点生产部署、租户认证链或 Alibaba OSS。测试文件见 [`p0-sshd-native.integration.spec.ts`](fixtures/p0-sshd-native.integration.spec.ts)、[`p0-ssh-live-helper.ts`](fixtures/p0-ssh-live-helper.ts) 和 [`p0-ssh-workspace-objects.mjs`](fixtures/p0-ssh-workspace-objects.mjs)；最小补丁见 [`p0-dsh-ssh-helper-services.patch`](fixtures/p0-dsh-ssh-helper-services.patch)。在锁定 DSH 的**隔离副本**根目录准备依赖源，应用补丁并按以下命令复跑；不要修改原始 DSH checkout：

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

- 使用临时 `openssh-server` 包、独立 loopback 端口、临时 host/client key、临时 `sshd_config` 和临时 `authorized_keys`。不启用系统级 SSH 服务，不写入生产用户配置；测试为 privilege separation 提供 namespace-local 的 `/etc/passwd`、`/etc/group` 和 `/run/sshd`。
- helper 由 OpenSSH 的 `node-script` 命令启动，使用锁定 DSH 版本和 helper factory 注入补丁。helper 通过本地服务工厂装配候选的 `ctx.sandbox`/`ctx.subprocess`，然后由 `SshConnection` 以既有 RPC 和 Unix socket capability 流连接。
- 原生 DSH 依次执行 `write`、Bash 读、Bash 更新、旧观察 `edit`、Bash 创建和原生 `read`。Bash 命令在真实 `gvisor` RuntimeClass Pod 中执行，Pod 终止和投影采集由候选主管确认。对象存储为同一 WSL 进程内的临时 HTTP 合成服务，访问使用随机 bearer token，资源结束时关闭。
- 实测通过：loopback OpenSSH、helper 握手、真实 gVisor Pod、工作区投影、`FS_STALE_VERSION` 和退出清理。未使用真实 OSS credentials，不能将本轮标记为正式 P0 的 OSS 验收。

复现所需环境变量包括 `SEAMFOLD_P0_SSHD`、`SEAMFOLD_P0_SSHD_ROOT`、`SEAMFOLD_P0_SSHD_LIBRARY`、`SEAMFOLD_P0_NODE`、`SEAMFOLD_P0_TSX_LOADER`、`SEAMFOLD_P0_OBSERVER_WIN`、`SEAMFOLD_P0_BASH_IMAGE_ID` 和 `SEAMFOLD_REPO`。在 WSL Ubuntu 的锁定 DSH checkout 中复制 `providers/oss-fs` 源、补丁和 fixtures 后运行：

```bash
pnpm exec vitest run --maxWorkers=1 \
  packages/ssh/ssh/tests/seamfold-p0/p0-sshd-native.integration.spec.ts
```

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
2. 在候选 A 的本地证据基础上完成 `TASK-003` 的候选 B 原生调用与部署隔离验证。真实 OSS 验证仍需要专用非生产桶、独占前缀、受限凭证引用与清理范围。
3. 装配两个保留 OSS `ctx.fs` 的候选，用同一 DSH 基线验证六项 AC、每次调用策略、旧写者与进程清理、故障语义和实际选路。
4. 基于候选证据审议两份 ADR。生产设计和任务获批后，实现生产组合并重新完成 P0 原生验收。

## 审批结论

本报告不构成 P0 通过、ADR 批准或生产发布授权。收到上述环境和运行证据后重新生成，所有适用 AC 为通过并取得人工审批后才可进入合并。
